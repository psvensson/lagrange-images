import assert from 'node:assert/strict';
import {ImageService} from '../src/image/graph-image-service.js';
import {history, records} from '../src/image/storage-layout.js';
import {integerValue, objectRef} from '../src/value/index.js';

// ADR 0109: two mixed publications at the SAME expected frontier, in two backend transactions
// that are open at the same time. Each updates the Object `shared`, inserts an Object of its own
// and removes the Object `victim`. Exactly one may be published.
//
// The overlap is forced, not hoped for. Both transactions are begun before either issues an
// operation, and a transaction whose operations all succeeded is held before its commit until
// the other one's operations have succeeded or failed too (or `holdTimeoutMs` passed, for a
// backend that blocks the second writer until the first commits). While a completed transaction
// is held, the Image is read from outside both: it must still be the Image as it was.
//
// Whether the two overlapped is an observation of the backend, reported as `overlapped`. A
// backend that serializes whole transactions (the mock) never overlaps them, and the scenario
// then proves nothing about isolation; `requireOverlap` makes that a failure. The real Lagrange
// lane runs it with `requireOverlap: true`.

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return {promise, resolve};
};

// True when `promise` settles within `ms`, false when the time runs out first.
async function within(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise((done) => { timer = setTimeout(() => done(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const isContractConflict = (error) =>
  error?.name === 'VersionConflictError' || error?.name === 'StreamRevisionConflictError';

export async function proveOverlappingPublications(backend, {
  imageId = 'overlapping-publications',
  requireOverlap = false,
  entryTimeoutMs = 15_000,
  holdTimeoutMs = 5_000,
  readTimeoutMs = 3_000,
} = {}) {
  const images = new ImageService({backend});
  const shape = objectRef(imageId, 'shape');
  const numbered = (id, n) => ({kind: 'object', id, shape, slots: {n: integerValue(n)}});
  await images.createImage({id: imageId});
  await images.putShape(imageId, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
  const shared = await images.putObject(imageId, numbered('shared', 0));
  const victim = await images.putObject(imageId, numbered('victim', 0));
  const frontier = await images.frontier(imageId);
  const VALUE = {a: 1, b: 2};
  const changesOf = (name) => [
    {update: numbered('shared', VALUE[name]), expectedVersion: shared._version},
    {insert: numbered(`only-${name}`, VALUE[name])},
    {remove: 'victim', expectedVersion: victim._version},
  ];

  const bothEntered = deferred();
  const bothBodiesSettled = deferred();
  const release = deferred();
  let entered = 0;
  let bodiesStarted = 0;
  let bodiesSettled = 0;
  let bodiesHeld = 0;
  let overlapped = false;
  const bodySettled = () => {
    bodiesSettled += 1;
    if (bodiesSettled === 2) bothBodiesSettled.resolve();
  };

  const original = backend.transaction;
  backend.transaction = function overlappingTransaction(work) {
    return original.call(backend, async (transaction) => {
      entered += 1;
      if (entered === 2) {
        // Both transactions are open and neither has issued an operation.
        overlapped = bodiesStarted === 0;
        bothEntered.resolve();
      }
      await within(bothEntered.promise, entryTimeoutMs);
      bodiesStarted += 1;
      let result;
      try {
        result = await work(transaction);
      } catch (error) {
        bodySettled();
        throw error;
      }
      bodiesHeld += 1;
      bodySettled();
      // Every operation of this publication succeeded; its commit waits for the other one.
      await release.promise;
      return result;
    });
  };

  let outsideRead = 'no completed transaction was held';
  let bodiesSettledBeforeRelease = false;
  let settled;
  try {
    const running = Promise.allSettled(['a', 'b'].map(
      (name) => images.publishRecordChangesAtFrontier(imageId, changesOf(name), frontier),
    ));
    await within(bothEntered.promise, entryTimeoutMs);
    bodiesSettledBeforeRelease = await within(bothBodiesSettled.promise, holdTimeoutMs);
    if (bodiesHeld > 0) {
      // Read from outside both transactions while at least one holds all its writes uncommitted.
      const read = (async () => ({
        head: await backend.streamHead(history(imageId)),
        onlyA: await backend.get(records(imageId), 'only-a'),
        onlyB: await backend.get(records(imageId), 'only-b'),
        shared: await backend.get(records(imageId), 'shared'),
      }))();
      let observed = null;
      read.then((value) => { observed = value; }, () => {});
      if (await within(read, readTimeoutMs) && observed) {
        const untouched = observed.head === frontier && !observed.onlyA && !observed.onlyB
          && observed.shared?._version === shared._version;
        outsideRead = untouched ? 'the Image as it was' : `uncommitted changes: ${JSON.stringify(observed)}`;
      } else {
        outsideRead = 'blocked or failed until a commit';
      }
    }
    release.resolve();
    settled = await running;
  } finally {
    release.resolve();
    backend.transaction = original;
  }

  const outcomes = {};
  const errors = {};
  for (const [index, name] of ['a', 'b'].entries()) {
    const {status, reason} = settled[index];
    if (status === 'fulfilled') {
      outcomes[name] = 'committed';
    } else if (isContractConflict(reason)) {
      outcomes[name] = `refused: ${reason.name}`;
    } else if (reason?.name === 'RecordPublicationOutcomeUnknownError') {
      outcomes[name] = 'unknown';
      errors[name] = {
        cause: reason.cause?.name ?? null,
        code: reason.cause?.code ?? null,
        message: String(reason.cause?.message ?? '').slice(0, 300),
      };
    } else {
      throw new Error(`publication ${name} failed outside the publication contract: ${reason?.name}: ${reason?.message}`, {cause: reason});
    }
  }
  if (requireOverlap) {
    assert.equal(overlapped, true, 'the two publications did not overlap: the backend did not hold two transactions open at once');
  }
  assert.ok(!outsideRead.startsWith('uncommitted'), `a reader outside the transactions saw ${outsideRead}`);

  // The Image decides. It must hold exactly one of the two publications, whole.
  const stored = async (id) => await backend.get(records(imageId), id);
  const present = [];
  for (const name of ['a', 'b']) if (await stored(`only-${name}`)) present.push(name);
  assert.equal(present.length, 1, `exactly one publication must be in the Image, found ${JSON.stringify(present)}: ${JSON.stringify(outcomes)}`);
  const [winner] = present;
  const loser = winner === 'a' ? 'b' : 'a';
  assert.equal(await images.frontier(imageId), frontier + 3);
  const events = (await images.history(imageId)).slice(frontier);
  assert.deepEqual(
    events.map((event) => ({type: event.type, id: event.objectId ?? event.recordId, revision: event.revision})),
    [
      {type: 'object.put', id: 'shared', revision: frontier + 1},
      {type: 'object.put', id: `only-${winner}`, revision: frontier + 2},
      {type: 'record.swept', id: 'victim', revision: frontier + 3},
    ],
  );
  const sharedNow = await stored('shared');
  assert.deepEqual(
    {version: sharedNow._version, n: sharedNow.slots.n},
    {version: shared._version + 1, n: integerValue(VALUE[winner])},
  );
  assert.deepEqual(events[0].object, sharedNow);
  const own = await stored(`only-${winner}`);
  assert.deepEqual({version: own._version, n: own.slots.n}, {version: 1, n: integerValue(VALUE[winner])});
  const tombstone = await stored('victim');
  assert.deepEqual({kind: tombstone.kind, version: tombstone._version}, {kind: 'swept', version: victim._version + 1});

  // Every answer must agree with the Image: a publication reported committed is the one stored,
  // a refused one is not, and an unknown outcome is resolved by what is stored, never assumed.
  assert.notEqual(outcomes[loser], 'committed', `both publications reported a commit: ${JSON.stringify(outcomes)}`);
  assert.ok(!outcomes[winner].startsWith('refused'), `the stored publication was reported refused: ${JSON.stringify(outcomes)}`);
  if (outcomes[winner] === 'unknown') outcomes[winner] = 'unknown, resolved by reading: committed';
  if (outcomes[loser] === 'unknown') outcomes[loser] = 'unknown, resolved by reading: not committed';

  return {overlapped, bodiesSettledBeforeRelease, outsideRead, winner, outcomes, unknownCauses: errors};
}
