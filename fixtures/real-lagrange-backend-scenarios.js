import assert from 'node:assert/strict';
import {ImageService} from '../src/image/graph-image-service.js';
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

// ADR 0105 on real Core. Two transactions append to one stream while both are open: Core refuses
// the second writer, says that nothing was committed and that a retry is storage-safe, and the
// adapter runs that writer's callback again after the first one committed. Both appends land, each
// exactly once, and neither caller sees a failure. The first writer is held open until the second
// one's first run was refused, so a pass always includes a re-run; `holdTimeoutMs` ends the hold on
// a backend that blocks the second writer instead, and the proof then fails.
const RETRIED = 'retried-appends';

export async function proveRetrySafeAbortIsRunAgain(backend, {holdTimeoutMs = 10_000} = {}) {
  const gate = () => {
    let open;
    const opened = new Promise((resolve) => { open = resolve; });
    return {opened, open};
  };
  const firstWrote = gate();
  const secondRefused = gate();
  const before = backend.transactionRetryStats();
  let secondRuns = 0;
  let holdExpired = false;
  const first = backend.transaction(async (transaction) => {
    const event = await transaction.append(RETRIED, {type: 'appended', by: 'first'});
    firstWrote.open();
    const timer = setTimeout(() => { holdExpired = true; secondRefused.open(); }, holdTimeoutMs);
    await secondRefused.opened;
    clearTimeout(timer);
    return event;
  });
  first.catch(() => firstWrote.open());
  await firstWrote.opened;
  const second = backend.transaction(async (transaction) => {
    secondRuns += 1;
    try {
      return await transaction.append(RETRIED, {type: 'appended', by: 'second'});
    } catch (error) {
      secondRefused.open();
      throw error;
    }
  });
  const [firstEvent, secondEvent] = await Promise.all([first, second]);
  assert.equal(holdExpired, false, 'the second writer was not refused while the first was open: nothing was retried');
  assert.ok(secondRuns >= 2, `the second writer's callback ran ${secondRuns} time(s)`);
  assert.deepEqual(firstEvent, {type: 'appended', by: 'first', revision: 1});
  assert.deepEqual(secondEvent, {type: 'appended', by: 'second', revision: 2});
  assert.deepEqual(await backend.readStream(RETRIED), [firstEvent, secondEvent]);
  const after = backend.transactionRetryStats();
  assert.equal(after.recovered - before.recovered, 1);
  return {
    verified: true,
    secondRuns,
    reruns: after.reruns - before.reruns,
    aborts: after.recentAborts.slice(-(secondRuns - 1)),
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
