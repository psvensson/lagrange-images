import assert from 'node:assert/strict';
import {ImageService} from '../src/image/graph-image-service.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {proveGuardedPublication} from './guarded-publication-scenario.js';
import {findSmalltalkKernel, installSmalltalkKernel} from '../src/language/smalltalk-kernel.js';
import {defineClass, ensureNamedClass} from '../src/language/smalltalk-class-builder.js';

export async function proveKernel(backend, mark = () => {}) {
  const images = new ImageService({backend});
  const createRecords = images.createRecords.bind(images);
  const batches = [];
  images.createRecords = async (imageId, inputs) => {
    const phase = batches.length + 1;
    mark('object-batch-starting', {phase, count: inputs.length});
    const stored = await createRecords(imageId, inputs);
    batches.push(stored.length);
    mark('object-batch-committed', {phase, count: stored.length});
    return stored;
  };
  await images.createImage({id: 'real-kernel'});
  mark('kernel-installing');
  await installSmalltalkKernel({images, imageId: 'real-kernel'});
  mark('kernel-installed');
  assert.deepEqual(batches, [22, 22]);
  const records = await images.listRecords('real-kernel');
  const events = await images.history('real-kernel');
  assert.equal(records.length, 52);
  assert.equal(events.length, 53, 'image.created plus 52 kernel record events');
  assert.ok(await findSmalltalkKernel({images, imageId: 'real-kernel'}));
  await installSmalltalkKernel({images, imageId: 'real-kernel'});
  assert.deepEqual(batches, [22, 22], 'reinstall publishes no batch');
  assert.deepEqual(await images.listRecords('real-kernel'), records);
  assert.deepEqual(await images.history('real-kernel'), events);
  mark('kernel-reused');
  mark('class-installing');
  const namedClass = await defineClass({images, imageId: 'real-kernel', name: 'RealPair'});
  assert.deepEqual(batches, [22, 22, 2, 2]);
  const classIds = [
    'smalltalk/metaclass/RealPair/methods', 'smalltalk/metaclass/RealPair',
    'smalltalk/class/RealPair/methods', 'smalltalk/class/RealPair',
  ];
  const classRecords = await images.listRecords('real-kernel');
  const classEvents = await images.history('real-kernel');
  assert.deepEqual(
    classEvents.filter((event) => classIds.includes(event.object?.id)).map((event) => event.object.id),
    classIds,
  );
  for (const id of classIds) assert.equal((await images.getObject('real-kernel', id))._version, 1);
  mark('class-installed');
  assert.deepEqual(
    await ensureNamedClass({images, imageId: 'real-kernel', name: 'RealPair'}), namedClass,
  );
  assert.deepEqual(batches, [22, 22, 2, 2], 'class rediscovery publishes no pair');
  assert.deepEqual(await images.listRecords('real-kernel'), classRecords);
  assert.deepEqual(await images.history('real-kernel'), classEvents);
  mark('class-reused');
  return {records: classRecords, events: classEvents};
}

export async function assertKernelResult(backend, expected) {
  const images = new ImageService({backend});
  assert.deepEqual(await images.listRecords('real-kernel'), expected.records);
  assert.deepEqual(await images.history('real-kernel'), expected.events);
}

export async function proveTransaction(backend) {
  await backend.transaction(async (transaction) => {
    const stored = await transaction.put(
      'things',
      'one',
      {value: 'committed'},
      {expectedVersion: 0},
    );
    await transaction.append('events', {
      type: 'thing.created',
      version: stored._version,
    });
  });
  await assertTransactionResult(backend);
  await proveGuardedPublication(backend);
  await proveVersionConflicts(backend);
}

// On real Core the public application transaction wraps a rejected callback after its rollback.
// The caller must still receive the backend contract's own VersionConflictError (ADR 0032
// amendment, Bead lagrange-images-btel), and nothing the refused transaction staged may remain.
const CONFLICTS = 'version-conflict-proof';

function versionConflict(key, expectedVersion, actualVersion) {
  return (error) => {
    // Matched by name, the way callers match it (docs/domain-agent-rules.md).
    assert.equal(error?.name, 'VersionConflictError', `received ${error?.name} ${error?.code ?? ''}`);
    assert.deepEqual(
      {collection: error.collection, key: error.key, expectedVersion: error.expectedVersion, actualVersion: error.actualVersion},
      {collection: CONFLICTS, key, expectedVersion, actualVersion},
    );
    return true;
  };
}

export async function proveVersionConflicts(backend) {
  const original = await backend.put(CONFLICTS, 'existing', {value: 'original'}, {expectedVersion: 0});
  await assert.rejects(
    backend.put(CONFLICTS, 'existing', {value: 'stale'}, {expectedVersion: 0}),
    versionConflict('existing', 0, original._version),
  );
  await assert.rejects(
    backend.put(CONFLICTS, 'absent', {value: 'stale'}, {expectedVersion: 1}),
    versionConflict('absent', 1, 0),
  );
  let thrown;
  await assert.rejects(backend.transaction(async (transaction) => {
    await transaction.put(CONFLICTS, 'staged', {value: 'staged'}, {expectedVersion: 0});
    try {
      await transaction.put(CONFLICTS, 'existing', {value: 'stale'}, {expectedVersion: original._version + 1});
    } catch (error) {
      thrown = error;
      throw error;
    }
  }), (error) => {
    assert.equal(error, thrown, 'the caller receives the exact conflict instance its callback rejected with');
    return versionConflict('existing', original._version + 1, original._version)(error);
  });
  assert.deepEqual(await backend.get(CONFLICTS, 'existing'), original);
  assert.equal(await backend.get(CONFLICTS, 'absent'), undefined);
  assert.equal(await backend.get(CONFLICTS, 'staged'), undefined);
}

const gate = () => {
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  return {opened, open};
};
const settled = (call) => call.then((value) => ({value}), (error) => ({error}));

// Two transactions that are open at the same time on real Core. `first(transaction)` writes and is
// held open until `second(transaction)`, which writes the same thing, has ended, so Core settles
// the second one's refusal before the first one commits. `holdTimeoutMs` ends the hold on a
// backend that blocks the second writer instead; the proof then fails.
async function overlapped(backend, {first, second, holdTimeoutMs = 10_000}) {
  const firstWrote = gate();
  const secondEnded = gate();
  const runs = {first: 0, second: 0};
  let holdExpired = false;
  const firstCall = settled(backend.transaction(async (transaction) => {
    runs.first += 1;
    const result = await first(transaction);
    firstWrote.open();
    const timer = setTimeout(() => { holdExpired = true; secondEnded.open(); }, holdTimeoutMs);
    await secondEnded.opened;
    clearTimeout(timer);
    return result;
  }));
  firstCall.then(firstWrote.open);
  await firstWrote.opened;
  const secondCall = settled(backend.transaction(async (transaction) => {
    runs.second += 1;
    return await second(transaction);
  }));
  secondCall.then(secondEnded.open);
  const results = await Promise.all([firstCall, secondCall]);
  assert.equal(holdExpired, false, 'the second writer was neither refused nor done while the first was open');
  assert.deepEqual(runs, {first: 1, second: 1}, 'an undeclared transaction was run again');
  return results;
}

// ADR 0105 on real Core, what must NOT be run again: an overlap with another writer. Core settles
// each of these as a storage-safe non-commit, and a re-run would write over the other writer, or
// beside it. Exactly one of the two calls is told it succeeded, what it wrote is what is stored,
// and the other receives Core's own error. Three overlaps: two appends to one stream; a put that
// states no version against a writer that is still open; and the same put against a writer that
// committed after this transaction began, so that its first read can already see that version.
const OVERLAPPED = 'overlapped';

export async function proveOverlapIsNotRunAgain(backend, options = {}) {
  const before = backend.transactionRetryStats().reruns;
  const oneWinner = (label, results) => {
    const winners = results.filter(({error}) => !error);
    assert.equal(winners.length, 1, `${label}: ${winners.length} of two overlapping writers were told they succeeded`);
    const {error} = results.find((result) => result.error);
    assert.notEqual(backend.nonCommitSettlement(error), null, `${label}: ${error.name}: ${error.message}`);
    return {winner: winners[0].value, loser: error.code};
  };

  const appends = oneWinner('append', await overlapped(backend, {
    first: (transaction) => transaction.append(OVERLAPPED, {type: 'appended', by: 'first'}),
    second: (transaction) => transaction.append(OVERLAPPED, {type: 'appended', by: 'second'}),
    ...options,
  }));
  assert.deepEqual(await backend.readStream(OVERLAPPED), [appends.winner]);

  await backend.put(OVERLAPPED, 'open', {value: 100}, {expectedVersion: 0});
  const open = oneWinner('open', await overlapped(backend, {
    first: (transaction) => transaction.put(OVERLAPPED, 'open', {value: 250}, {expectedVersion: 1}),
    second: (transaction) => transaction.put(OVERLAPPED, 'open', {value: 101}),
    ...options,
  }));
  assert.deepEqual(await backend.get(OVERLAPPED, 'open'), open.winner, 'open: the winner was overwritten');

  await backend.put(OVERLAPPED, 'committed', {value: 100}, {expectedVersion: 0});
  const started = gate();
  const released = gate();
  let runs = 0;
  const overwriting = settled(backend.transaction(async (transaction) => {
    runs += 1;
    await transaction.put(OVERLAPPED, 'other', {value: runs}, {expectedVersion: 0});
    started.open();
    await released.opened;
    return await transaction.put(OVERLAPPED, 'committed', {value: 101});
  }));
  overwriting.then(started.open);
  await started.opened;
  const other = await settled(backend.put(OVERLAPPED, 'committed', {value: 250}, {expectedVersion: 1}));
  released.open();
  const committed = oneWinner('committed', [other, await overwriting]);
  assert.equal(runs, 1, 'committed: an undeclared transaction was run again');
  assert.deepEqual(await backend.get(OVERLAPPED, 'committed'), committed.winner, 'committed: the winner was overwritten');
  assert.equal(backend.transactionRetryStats().reruns, before);
  return {verified: true, losers: {append: appends.loser, open: open.loser, committed: committed.loser}};
}

// Makes the next transaction of `backend` fail inside real Core: its `failAt`-th statement is
// replaced by one over a table that does not exist. Only that cause is injected. The refusal, the
// rollback, the settlement Core declares and every later attempt are Core's own. `afterAbort` runs
// when Core has rejected the transaction, before the adapter sees the rejection.
async function withInjectedStatementFailure(backend, {failAt, afterAbort = null}, body) {
  const {database} = backend;
  const injected = {error: null};
  let armed = true;
  backend.database = {
    query: (sql, params) => database.query(sql, params),
    async transaction(work) {
      if (!armed) return await database.transaction(work);
      armed = false;
      let statements = 0;
      try {
        return await database.transaction((transaction) => work({
          query: (sql, params) => {
            statements += 1;
            return statements === failAt
              ? transaction.query('SELECT id FROM lagrange_images_injected_failure WHERE id = ?', ['none'])
              : transaction.query(sql, params);
          },
        }));
      } catch (error) {
        injected.error = error;
        await afterAbort?.();
        throw error;
      }
    },
  };
  try {
    return {result: await settled(body()), injected: injected.error};
  } finally {
    backend.database = database;
  }
}

// ADR 0105 on real Core, what IS run again: a guarded creation batch, the one operation that
// declares its preconditions. Its first attempt is aborted after it wrote records and history (an
// injected cause, see above). Run again, it leaves each record once and each history event once, at
// the frontier it was approved for. When another writer moved the frontier in between, the re-run
// is refused and leaves nothing.
export async function proveGuardedCreationIsRunAgain(backend) {
  const images = new ImageService({backend});
  const imageId = 'guarded-creation-run-again';
  const object = (id, value) => ({kind: 'object', id, shape: objectRef(imageId, 'shape'), slots: {n: value}});
  await images.createImage({id: imageId});
  await images.putShape(imageId, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
  const create = (prefix, frontier) => images.createRecordsAtFrontier(imageId, [
    object(`${prefix}-one`, integerValue(1)),
    object(`${prefix}-two`, objectRef(imageId, `${prefix}-one`)),
  ], frontier);
  // The second record's put: the first record and its history event are already written.
  const failAt = 7;

  const before = backend.transactionRetryStats();
  const frontier = await images.frontier(imageId);
  const completed = await withInjectedStatementFailure(backend, {failAt}, () => create('kept', frontier));
  assert.notEqual(completed.injected, null, 'the injected failure was not reached');
  assert.notEqual(backend.nonCommitSettlement(completed.injected), null, `Core did not confirm the abort: ${completed.injected.code}`);
  assert.equal(completed.result.error, undefined, `the creation failed: ${completed.result.error?.message}`);
  assert.deepEqual(completed.result.value.map(({id, _version}) => [id, _version]), [['kept-one', 1], ['kept-two', 1]]);
  const events = (await images.history(imageId)).slice(frontier);
  assert.deepEqual(events.map(({revision, objectId}) => [revision, objectId]), [[frontier + 1, 'kept-one'], [frontier + 2, 'kept-two']]);
  assert.deepEqual((await images.listObjects(imageId)).map(({id}) => id).sort(), ['kept-one', 'kept-two']);
  const after = backend.transactionRetryStats();
  assert.ok(after.reruns > before.reruns && after.recovered === before.recovered + 1, 'the creation was not run again');

  const approved = await images.frontier(imageId);
  const refused = await withInjectedStatementFailure(backend, {
    failAt,
    afterAbort: () => images.sweepRecords(imageId, ['kept-two']),
  }, () => create('stale', approved));
  assert.notEqual(refused.injected, null, 'the second injected failure was not reached');
  assert.equal(refused.result.error?.name, 'StreamRevisionConflictError', `got ${refused.result.error?.message}`);
  assert.equal(await images.frontier(imageId), approved + 1);
  assert.deepEqual((await images.listObjects(imageId)).map(({id}) => id), ['kept-one']);
  return {
    verified: true,
    cause: 'injected: a statement over a table that does not exist',
    abort: {code: completed.injected.code, provenance: completed.injected.provenance, settlement: completed.injected.transactionSettlement},
    reruns: after.reruns - before.reruns,
    movedFrontier: refused.result.error.name,
  };
}

export async function proveCoreOutcomeControls(backend) {
  assert.equal(typeof backend.ApplicationDatabaseError, 'function', 'Core v0.4.4 ApplicationDatabaseError must be wired');
  assert.equal(typeof backend.recoverApplicationCallbackError, 'function', 'Core v0.4.4 recoverApplicationCallbackError must be wired');

  const unrelated = new Error('unrelated callback rejection for Core v0.4.4 outcome check');
  const envelope = await backend.transaction(async (transaction) => {
    await transaction.put(CONFLICTS, 'rolled-back-control', {value: 'must-not-commit'}, {expectedVersion: 0});
    throw unrelated;
  }).then(() => null, (error) => error);

  assert.ok(envelope instanceof backend.ApplicationDatabaseError, 'unrelated callback error stays in Core envelope');
  assert.equal(envelope.provenance, 'application_callback');
  assert.equal(envelope.transactionOutcome, 'not_committed');
  assert.equal(envelope.transactionSettlement, 'rolled_back');
  assert.equal(envelope.storageRetrySafe, true);
  assert.equal(envelope.rollbackError, null);
  assert.equal(backend.nonCommitSettlement(envelope), 'rolled-back');
  assert.equal(backend.confirmsNoCommit(envelope), true);
  const recovery = backend.recoverApplicationCallbackError(envelope);
  assert.equal(recovery.recovered, true);
  assert.equal(recovery.error, unrelated);
  assert.equal(await backend.get(CONFLICTS, 'rolled-back-control'), undefined);

  const callerConstructed = new backend.ApplicationDatabaseError('caller-constructed', {
    code: 'QUERY_FAILED',
    operation: 'transaction',
    provenance: 'application_callback',
    transactionOutcome: 'not_committed',
    transactionSettlement: 'rolled_back',
    storageRetrySafe: true,
    rollbackError: null,
  });
  const negativeControls = [
    ['forged plain object', Object.freeze({
      name: 'ApplicationDatabaseError',
      code: 'QUERY_FAILED',
      operation: 'transaction',
      provenance: 'application_callback',
      transactionOutcome: 'not_committed',
      transactionSettlement: 'rolled_back',
      storageRetrySafe: true,
      rollbackError: null,
    })],
    ['shallow spread copy', Object.freeze({...envelope})],
    ['prototype descriptor clone', Object.freeze(Object.defineProperties(
      Object.create(Object.getPrototypeOf(envelope)),
      Object.getOwnPropertyDescriptors(envelope),
    ))],
    ['proxy over authentic error', new Proxy(envelope, {})],
    ['caller-constructed ApplicationDatabaseError', callerConstructed],
  ];
  for (const [label, candidate] of negativeControls) {
    const rec = backend.recoverApplicationCallbackError(candidate);
    assert.equal(rec.recovered, false, `${label}: must not recover callback`);
    assert.equal(rec.reason, 'not_core_error', `${label}: must fail Core branding`);
    assert.equal(backend.nonCommitSettlement(candidate), null, `${label}: must not classify settlement`);
    assert.equal(backend.confirmsNoCommit(candidate), false, `${label}: must not confirm non-commit`);
  }
  return {
    verified: true,
    observedEnvelope: {
      provenance: envelope.provenance,
      transactionOutcome: envelope.transactionOutcome,
      transactionSettlement: envelope.transactionSettlement,
      storageRetrySafe: envelope.storageRetrySafe,
    },
    negativeControlsRejected: negativeControls.length,
  };
}

export async function assertTransactionResult(backend) {
  assert.deepEqual(
    await backend.get('things', 'one'),
    {value: 'committed', _version: 1},
  );
  assert.deepEqual(
    await backend.readStream('events'),
    [{type: 'thing.created', version: 1, revision: 1}],
  );
}
