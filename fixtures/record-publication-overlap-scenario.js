import assert from 'node:assert/strict';
import {ImageService} from '../src/image/graph-image-service.js';
import {history, records} from '../src/image/storage-layout.js';
import {integerValue, objectRef} from '../src/value/index.js';

// ADR 0109: two mixed publications at the SAME expected frontier, in two backend transactions
// that are open at the same time. Exactly one may be published.
//
// Colliding pair (the default): each updates the Object `shared`, inserts an Object of its own
// and removes the Object `victim`, so the two meet at their first put. Disjoint pair
// (`disjoint: true`): each updates, inserts and removes records of its own, so no record version
// can decide between them: only the conditional append at the shared frontier can.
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
//
// The loser's answer is one of three, and the scenario reports which: a contract conflict
// (refused), a confirmed non-commit (the backend failed and confirms that nothing was committed)
// or an unknown outcome, which the scenario then resolves by reading. `requireConfirmedLoser`
// makes an unknown loser a failure: after an ordinary overlap the caller must be TOLD that
// nothing was committed. For every answer that is not a commit the backend's failure is
// recorded (`failures`): its name, code, operation and whether it carries a rollback failure.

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

const NOT_COMMITTED = 'not committed, confirmed by the backend';
const UNKNOWN = 'unknown';

// What the backend failed with, without its text beyond a bounded message.
const failureOf = (error) => ({
  cause: error?.name ?? null,
  code: error?.code ?? null,
  operation: error?.operation ?? null,
  provenance: error?.provenance ?? null,
  transactionOutcome: error?.transactionOutcome ?? null,
  transactionSettlement: error?.transactionSettlement ?? null,
  storageRetrySafe: typeof error?.storageRetrySafe === 'boolean' ? error.storageRetrySafe : null,
  rollbackError: error?.rollbackError === undefined ? 'absent' : error.rollbackError === null ? null : 'present',
  message: String(error?.message ?? '').slice(0, 300),
});

export async function proveOverlappingPublications(backend, {
  disjoint = false,
  imageId = disjoint ? 'overlapping-disjoint-publications' : 'overlapping-publications',
  requireOverlap = false,
  requireConfirmedLoser = false,
  entryTimeoutMs = 15_000,
  holdTimeoutMs = 5_000,
  readTimeoutMs = 3_000,
} = {}) {
  const images = new ImageService({backend});
  const shape = objectRef(imageId, 'shape');
  const numbered = (id, n) => ({kind: 'object', id, shape, slots: {n: integerValue(n)}});
  await images.createImage({id: imageId});
  await images.putShape(imageId, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
  // The record a publication updates and the one it removes: shared by both, or its own.
  const updatedBy = (name) => (disjoint ? `own-${name}` : 'shared');
  const removedBy = (name) => (disjoint ? `victim-${name}` : 'victim');
  const initial = {};
  for (const id of new Set(['a', 'b'].flatMap((name) => [updatedBy(name), removedBy(name)]))) {
    initial[id] = await images.putObject(imageId, numbered(id, 0));
  }
  const frontier = await images.frontier(imageId);
  const VALUE = {a: 1, b: 2};
  const changesOf = (name) => [
    {update: numbered(updatedBy(name), VALUE[name]), expectedVersion: initial[updatedBy(name)]._version},
    {insert: numbered(`only-${name}`, VALUE[name])},
    {remove: removedBy(name), expectedVersion: initial[removedBy(name)]._version},
  ];

  const bothEntered = deferred();
  const bothBodiesSettled = deferred();
  const release = deferred();
  let entered = 0;
  let bodiesStarted = 0;
  // By publication, not by run: an adapter that runs a retry-safe loser again (ADR 0105) must not
  // count as the other publication having finished.
  const settledPublications = new Set();
  let bodiesHeld = 0;
  let overlapped = false;
  const bodySettled = (work) => {
    settledPublications.add(work);
    if (settledPublications.size === 2) bothBodiesSettled.resolve();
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
        bodySettled(work);
        throw error;
      }
      bodiesHeld += 1;
      bodySettled(work);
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
      const read = (async () => {
        const seen = {head: await backend.streamHead(history(imageId)), inserted: [], versions: {}};
        for (const name of ['a', 'b']) {
          if (await backend.get(records(imageId), `only-${name}`)) seen.inserted.push(name);
        }
        for (const id of Object.keys(initial)) {
          const stored = await backend.get(records(imageId), id);
          seen.versions[id] = {kind: stored?.kind, version: stored?._version};
        }
        return seen;
      })();
      let observed = null;
      read.then((value) => { observed = value; }, () => {});
      if (await within(read, readTimeoutMs) && observed) {
        const untouched = observed.head === frontier && observed.inserted.length === 0
          && Object.entries(initial).every(([id, record]) =>
            observed.versions[id].kind === 'object' && observed.versions[id].version === record._version);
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
  const failures = {};
  const settlements = {};
  for (const [index, name] of ['a', 'b'].entries()) {
    const {status, reason} = settled[index];
    if (status === 'fulfilled') {
      outcomes[name] = 'committed';
    } else if (isContractConflict(reason)) {
      outcomes[name] = `refused: ${reason.name}`;
    } else if (reason?.name === 'RecordPublicationNotCommittedError') {
      outcomes[name] = NOT_COMMITTED;
      settlements[name] = reason.settlement ?? null;
      failures[name] = failureOf(reason.cause);
    } else if (reason?.name === 'RecordPublicationOutcomeUnknownError') {
      outcomes[name] = UNKNOWN;
      failures[name] = failureOf(reason.cause);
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
      {type: 'object.put', id: updatedBy(winner), revision: frontier + 1},
      {type: 'object.put', id: `only-${winner}`, revision: frontier + 2},
      {type: 'record.swept', id: removedBy(winner), revision: frontier + 3},
    ],
  );
  const updated = await stored(updatedBy(winner));
  assert.deepEqual(
    {version: updated._version, n: updated.slots.n},
    {version: initial[updatedBy(winner)]._version + 1, n: integerValue(VALUE[winner])},
  );
  assert.deepEqual(events[0].object, updated);
  const own = await stored(`only-${winner}`);
  assert.deepEqual({version: own._version, n: own.slots.n}, {version: 1, n: integerValue(VALUE[winner])});
  const tombstone = await stored(removedBy(winner));
  assert.deepEqual(
    {kind: tombstone.kind, version: tombstone._version},
    {kind: 'swept', version: initial[removedBy(winner)]._version + 1},
  );
  if (disjoint) {
    // Nothing of the loser: the records it named are as they were.
    for (const id of [updatedBy(loser), removedBy(loser)]) {
      const untouched = await stored(id);
      assert.deepEqual(
        {kind: untouched.kind, version: untouched._version, n: untouched.slots.n},
        {kind: 'object', version: initial[id]._version, n: integerValue(0)},
        `the loser's record ${id} was changed`,
      );
    }
  }

  // Every answer must agree with the Image: a publication reported committed is the one stored,
  // one reported refused or not committed is not, and an unknown outcome is resolved by what is
  // stored, never assumed.
  assert.notEqual(outcomes[loser], 'committed', `both publications reported a commit: ${JSON.stringify(outcomes)}`);
  assert.ok(
    !outcomes[winner].startsWith('refused') && outcomes[winner] !== NOT_COMMITTED,
    `the stored publication was reported as not committed: ${JSON.stringify(outcomes)}`,
  );
  if (requireConfirmedLoser) {
    assert.notEqual(
      outcomes[loser], UNKNOWN,
      `the loser of the overlap was not told that nothing was committed: ${JSON.stringify(failures[loser])}`,
    );
  }
  if (outcomes[winner] === UNKNOWN) outcomes[winner] = 'unknown, resolved by reading: committed';
  if (outcomes[loser] === UNKNOWN) outcomes[loser] = 'unknown, resolved by reading: not committed';

  return {disjoint, overlapped, bodiesSettledBeforeRelease, outsideRead, winner, loser, outcomes, settlements, failures};
}

// A publication whose transaction commits and whose answer is then lost. Nothing confirms
// anything about it, so it must be reported as an unknown outcome, and never as a refusal or a
// confirmed non-commit, although the Image holds it whole.
export async function proveLostAnswerIsUnknown(backend, {imageId = 'lost-publication-answer'} = {}) {
  const images = new ImageService({backend});
  const shape = objectRef(imageId, 'shape');
  const numbered = (id, n) => ({kind: 'object', id, shape, slots: {n: integerValue(n)}});
  await images.createImage({id: imageId});
  await images.putShape(imageId, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
  const kept = await images.putObject(imageId, numbered('kept', 0));
  const frontier = await images.frontier(imageId);
  const changes = [{update: numbered('kept', 1), expectedVersion: kept._version}, {insert: numbered('added', 1)}];

  const original = backend.transaction;
  let committed = false;
  backend.transaction = async function lostAnswer(work) {
    await original.call(backend, work);
    committed = true;
    throw new Error('the answer to a committed transaction was lost');
  };
  let failure;
  try {
    failure = await images.publishRecordChangesAtFrontier(imageId, changes, frontier).then(() => null, (error) => error);
  } finally {
    backend.transaction = original;
  }
  assert.equal(committed, true, 'the transaction did not commit: the scenario proved nothing');
  assert.equal(
    failure?.name, 'RecordPublicationOutcomeUnknownError',
    `a lost answer was reported as ${failure?.name ?? 'a success'}`,
  );
  assert.equal(await images.frontier(imageId), frontier + 2);
  assert.deepEqual((await images.getObject(imageId, 'kept')).slots.n, integerValue(1));
  assert.deepEqual((await images.getObject(imageId, 'added')).slots.n, integerValue(1));
  return {reported: UNKNOWN, stored: 'committed'};
}

// What a report of the three proofs above must show before it counts (the real Lagrange lane
// reads its child's report through this). The scenario's own assertions ran where the report was
// made; this refuses a report in which a claim would be vacuous:
//   - the two transactions were open at the same time (`overlapped`), for both pairs;
//   - a completed transaction really was held while the Image was read from outside, and the
//     reader saw the Image as it was (not "nothing was held", not "the read was blocked");
//   - both transactions had finished their operations before either commit was released, for
//     both pairs: otherwise the loser may simply have run after the winner committed;
//   - the loser was told that nothing was committed (a contract conflict or a confirmed
//     non-commit), never left with an unknown outcome;
//   - the lost answer of a committed publication was reported unknown.
export function assertPublicationProofs(report) {
  const pairs = [
    ['colliding', report?.publicationOverlap, false],
    ['disjoint', report?.publicationOverlapDisjoint, true],
  ];
  for (const [label, proof, disjoint] of pairs) {
    const shown = `${label} pair: ${JSON.stringify(proof)}`;
    assert.equal(proof?.disjoint, disjoint, `the overlap proof did not run for the ${shown}`);
    assert.equal(proof.overlapped, true, `the two publications did not overlap, ${shown}`);
    assert.equal(proof.outsideRead, 'the Image as it was', `the outside reader's claim is vacuous or false, ${shown}`);
    assert.equal(proof.bodiesSettledBeforeRelease, true, `a commit was released before both transactions had run, ${shown}`);
    assert.ok(['a', 'b'].includes(proof.winner) && ['a', 'b'].includes(proof.loser) && proof.winner !== proof.loser, shown);
    assert.equal(proof.outcomes?.[proof.winner], 'committed', `the stored publication was not reported committed, ${shown}`);
    const loser = String(proof.outcomes?.[proof.loser]);
    assert.ok(
      loser === NOT_COMMITTED || /^refused: (VersionConflictError|StreamRevisionConflictError)$/.test(loser),
      `the loser was not told that nothing was committed, ${shown}`,
    );
  }
  assert.deepEqual(
    report?.publicationLostAnswer, {reported: UNKNOWN, stored: 'committed'},
    `a lost answer was not reported unknown: ${JSON.stringify(report?.publicationLostAnswer)}`,
  );
}
