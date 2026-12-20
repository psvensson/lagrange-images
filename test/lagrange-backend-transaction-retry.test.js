import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LagrangeBackend,
  PUBLICATION_NON_COMMIT_SETTLEMENT,
  StreamRevisionConflictError,
  VersionConflictError,
} from '../src/backend/index.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {records} from '../src/image/storage-layout.js';
import {migrateImageObjectsToShape} from '../src/object/migration.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {
  CORE_OUTCOME,
  CORE_PROVENANCE,
  CORE_SETTLEMENT,
  createCoreV044ErrorContract,
} from './support/backend-transaction-probe.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// ADR 0105. The Lagrange adapter runs a whole transaction callback again only when Core's final
// rejection says that storage did not commit and that a retry is storage-safe. These proofs run
// on SQLite with a scripted Core rejection per attempt; the required real lane runs the same
// adapter over real Core.

const SAFE = Object.freeze({
  provenance: CORE_PROVENANCE.SQL_STATEMENT,
  transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
  transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
  storageRetrySafe: true,
  rollbackError: null,
});

// One scripted attempt. `at` says where Core fails it:
//   - 'begin'     before the callback runs;
//   - 'statement' at the callback's first write. As Core v0.4.4 does, the callback sees a
//                 statement error whose outcome is still unknown, and the transaction then
//                 rejects with a DIFFERENT object that carries the settled outcome;
//   - 'read'      the same, at the callback's first statement, which is always a read;
//   - 'commit'    after the callback returned, without committing;
//   - 'answer'    after the commit: the transaction IS committed and its answer is lost;
//   - 'rollback'  only its rollback, after the callback itself failed.
// `code` and `fields` are those of the final rejection. An attempt without a script commits.
function scriptedBackend(script, {random = () => 0, realTiming = false} = {}) {
  const contract = createCoreV044ErrorContract();
  const sqlite = createSqliteApplicationRuntime();
  const steps = [...script];
  const log = {attempts: 0, callbacks: 0, waits: [], rejections: []};
  const clock = {now: 0};
  // `onAttempt` runs once, inside the next transaction call and before its first statement: what it
  // commits is committed after the caller's call began, and every read of that attempt sees it.
  const hooks = {onWait: null, onAttempt: null};
  const final = ({code = 'TRANSACTION_CONFLICT', fields = {}, operation = 'query'}, extra = {}) => {
    const error = contract.createCoreError(code, `scripted ${code}`, {operation, ...SAFE, ...fields, ...extra});
    log.rejections.push(error);
    return error;
  };
  const runtime = {
    ...sqlite,
    openApplicationDatabase(...args) {
      const database = sqlite.openApplicationDatabase(...args);
      return Object.freeze({
        query: (sql, params) => database.query(sql, params),
        async transaction(work) {
          log.attempts += 1;
          const step = steps.shift() ?? null;
          const {onAttempt} = hooks;
          hooks.onAttempt = null;
          await onAttempt?.();
          if (step?.at === 'begin') throw final({operation: 'begin', ...step});
          let statementFailed = false;
          let callbackError = null;
          let result;
          try {
            result = await database.transaction(async (transaction) => {
              log.callbacks += 1;
              let value;
              try {
                value = await work(Object.freeze({
                  async query(sql, params) {
                    const failsHere = step?.at === 'read' || (step?.at === 'statement' && !sql.startsWith('SELECT'));
                    if (statementFailed || failsHere) {
                      statementFailed = true;
                      throw contract.createCoreError(step.code ?? 'TRANSACTION_CONFLICT', 'scripted statement failure', {
                        operation: 'query', provenance: CORE_PROVENANCE.SQL_STATEMENT,
                      });
                    }
                    return await transaction.query(sql, params);
                  },
                }));
              } catch (error) {
                callbackError = {error};
                throw error;
              }
              if (step?.at === 'commit' || statementFailed) throw new Error('scripted rollback');
              return value;
            });
          } catch (error) {
            if (statementFailed || (step?.at === 'commit' && !callbackError)) {
              throw final({operation: step.at === 'commit' ? 'commit' : 'query', ...step});
            }
            if (!callbackError) throw error;
            throw final({code: 'QUERY_FAILED', operation: 'transaction'}, {
              provenance: CORE_PROVENANCE.APPLICATION_CALLBACK,
              cause: callbackError.error,
              hasCallbackException: true,
              callbackException: callbackError.error,
              ...(step?.at === 'rollback' ? step.fields : {}),
            });
          }
          if (step?.at === 'answer') throw final({operation: 'commit', ...step});
          return result;
        },
      });
    },
  };
  const backend = new LagrangeBackend({
    runtime,
    ApplicationDatabaseError: contract.ApplicationDatabaseError,
    recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
    ...(realTiming ? {} : {transactionRetryTiming: {
      now: () => clock.now,
      random,
      async wait(ms) {
        log.waits.push(ms);
        clock.now += ms;
        await hooks.onWait?.(ms);
      },
    }}),
  });
  return {backend, contract, log, clock, hooks, script: (...next) => steps.push(...next)};
}

async function started(script, options, body) {
  const harness = scriptedBackend([], options);
  await harness.backend.start();
  try {
    harness.script(...script);
    await body(harness);
  } finally {
    await harness.backend.stop();
  }
}

const rejection = (promise) => promise.then(() => null, (error) => error);

// A write of one record and one event, as every Image write does.
const writePair = (backend, value = 1, onRun = null) => backend.transaction(async (tx) => {
  onRun?.(tx);
  const stored = await tx.put('things', 'one', {value}, {expectedVersion: 0});
  const event = await tx.append('events', {type: 'thing.created', version: stored._version});
  return {stored, event};
});

const RETRY_SAFE_ABORTS = {
  'a statement refused by a transaction conflict': {at: 'statement'},
  'a participant failure whose outcome Core settled': {
    at: 'statement', code: 'DISTRIBUTED_PARTICIPANT_FAILURE', fields: {provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY},
  },
  'a COMMIT refused before its commit point': {at: 'commit', code: 'STALE_PARTITION_EPOCH'},
  'a durable abort whose cleanup is pending': {
    at: 'commit', fields: {transactionSettlement: CORE_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING},
  },
};

for (const [label, step] of Object.entries(RETRY_SAFE_ABORTS)) {
  test(`the adapter runs the whole callback again after ${label}, and commits exactly once`, async () => {
    await started([step], {}, async ({backend, log}) => {
      let runs = 0;
      const result = await writePair(backend, 1, () => { runs += 1; });
      assert.equal(runs, 2);
      assert.equal(log.attempts, 2);
      assert.deepEqual(result, {
        stored: {value: 1, _version: 1},
        event: {type: 'thing.created', version: 1, revision: 1},
      });
      assert.deepEqual(await backend.get('things', 'one'), result.stored);
      assert.deepEqual(await backend.readStream('events'), [result.event]);
      const stats = backend.transactionRetryStats();
      assert.deepEqual(
        {reruns: stats.reruns, recovered: stats.recovered, abandoned: stats.abandoned},
        {reruns: 1, recovered: 1, abandoned: 0},
      );
      assert.equal(stats.recentAborts.length, 1);
      assert.equal(stats.recentAborts[0].code, log.rejections[0].code);
      assert.equal(stats.recentAborts[0].attempt, 1);
    });
  });
}

test('the result is that of the attempt that committed, not of an earlier one', async () => {
  await started([{at: 'commit'}], {}, async ({backend}) => {
    let runs = 0;
    const result = await backend.transaction(async (tx) => {
      runs += 1;
      await tx.put('things', 'one', {run: runs}, {expectedVersion: 0});
      return runs;
    });
    assert.equal(result, 2);
    assert.deepEqual(await backend.get('things', 'one'), {run: 2, _version: 1});
  });
});

test('put and append go through the same retry', async () => {
  await started([{at: 'statement'}, null, {at: 'commit'}, null], {}, async ({backend, log}) => {
    assert.deepEqual(await backend.put('things', 'one', {value: 1}, {expectedVersion: 0}), {value: 1, _version: 1});
    assert.equal(log.attempts, 2);
    assert.deepEqual(await backend.append('events', {type: 'happened'}), {type: 'happened', revision: 1});
    assert.equal(log.attempts, 4);
    assert.equal((await backend.readStream('events')).length, 1);
  });
});

// Everything that is not Core's own statement that a retry is storage-safe, and everything the
// callback itself produced, runs the callback at most once and surfaces the rejection untouched.
const unsafe = {storageRetrySafe: false, transactionOutcome: CORE_OUTCOME.UNKNOWN, transactionSettlement: CORE_SETTLEMENT.UNRESOLVED};
const NEVER_AGAIN = {
  'an unknown COMMIT outcome': {at: 'commit', code: 'TRANSACTION_OUTCOME_UNKNOWN', fields: {...unsafe, provenance: CORE_PROVENANCE.AMBIGUOUS_OUTCOME}},
  'an unresolved rollback': {at: 'statement', fields: {...unsafe, provenance: CORE_PROVENANCE.ROLLBACK_FAILURE}},
  'a rollback that found the COMMIT decided': {
    at: 'statement', code: 'TRANSACTION_COMMIT_DECIDED',
    fields: {storageRetrySafe: false, transactionOutcome: CORE_OUTCOME.COMMITTED, transactionSettlement: CORE_SETTLEMENT.COMMITTED},
  },
  'a participant failure Core did not settle': {at: 'statement', code: 'DISTRIBUTED_PARTICIPANT_FAILURE', fields: unsafe},
  'deferred: true without a safe outcome': {at: 'statement', code: 'TOPOLOGY_TRANSITION_ACTIVE', fields: {...unsafe, deferred: true, retryAfterMs: 5}},
  'not committed, but not declared retry-safe': {at: 'statement', fields: {storageRetrySafe: false}},
  'an ambiguous provenance': {at: 'statement', fields: {provenance: CORE_PROVENANCE.AMBIGUOUS_OUTCOME}},
  'an untyped INTERNAL_ERROR, even when its rollback completed': {at: 'statement', code: 'INTERNAL_ERROR', fields: {deferred: true}},
  'an untyped QUERY_FAILED, even when its rollback completed': {at: 'statement', code: 'QUERY_FAILED'},
  'a failure Core traces to the callback, under any code': {at: 'statement', fields: {provenance: CORE_PROVENANCE.APPLICATION_CALLBACK}},
  'a statement Core refused to admit': {at: 'statement', code: 'INVALID_ARGUMENT', fields: {provenance: CORE_PROVENANCE.TRANSACTION_ADMISSION}},
  'a BEGIN that never started': {at: 'begin', fields: {transactionSettlement: CORE_SETTLEMENT.NOT_STARTED}},
};

for (const [label, step] of Object.entries(NEVER_AGAIN)) {
  test(`the adapter never runs the callback again after ${label}`, async () => {
    await started([step], {}, async ({backend, log}) => {
      const error = await rejection(writePair(backend));
      assert.equal(log.rejections.length, 1, 'the scripted rejection was reached');
      assert.equal(error, log.rejections[0], 'the caller receives exactly Core\'s rejection');
      assert.equal(log.attempts, 1);
      assert.equal(log.callbacks, step.at === 'begin' ? 0 : 1);
      assert.deepEqual(log.waits, []);
      assert.equal(backend.transactionRetryStats().reruns, 0);
      assert.equal(await backend.get('things', 'one'), undefined);
    });
  });
}

test('a completed rollback that still carries a rollback error is never retried', async () => {
  await started([], {}, async ({backend, contract, log, script}) => {
    const rollbackError = contract.createCoreError('ROLLBACK_FAILED', 'rollback broke', {operation: 'rollback'});
    script({at: 'statement', fields: {rollbackError}});
    assert.equal(await rejection(writePair(backend)), log.rejections[0]);
    assert.equal(log.attempts, 1);
  });
});

test('an error the callback produced is never a reason to run it again', async () => {
  const own = new Error('the callback\'s own failure');
  const cases = {
    'its own error': [async () => { throw own; }, (error) => error.cause === own],
    'a record version conflict': [
      async (tx) => { await tx.put('things', 'absent', {value: 1}, {expectedVersion: 7}); },
      (error) => error instanceof VersionConflictError,
    ],
    'a stream revision conflict': [
      async (tx) => { await tx.appendAtRevision('events', 7, {type: 'stale'}); },
      (error) => error instanceof StreamRevisionConflictError,
    ],
  };
  for (const [label, [work, expected]] of Object.entries(cases)) {
    await started([], {}, async ({backend, log}) => {
      let runs = 0;
      const error = await rejection(backend.transaction(async (tx) => { runs += 1; await work(tx); }));
      assert.ok(expected(error), `${label}: got ${error?.name}: ${error?.message}`);
      assert.equal(runs, 1, label);
      assert.equal(log.attempts, 1, label);
    });
  }
});

test('a callback that hides the failed statement behind its own error does not stop the retry', async () => {
  // Core reports the first failed statement whatever the callback threw afterwards.
  await started([{at: 'statement'}], {}, async ({backend}) => {
    let runs = 0;
    const result = await backend.transaction(async (tx) => {
      runs += 1;
      try {
        return await tx.put('things', 'one', {value: 1}, {expectedVersion: 0});
      } catch (error) {
        throw new Error('storage was busy', {cause: error});
      }
    });
    assert.equal(runs, 2);
    assert.deepEqual(result, {value: 1, _version: 1});
  });
});

test('a lookalike, and a Core error the callback rethrows on a runtime that does not wrap it, are never retried', async () => {
  const contract = createCoreV044ErrorContract();
  const authentic = contract.createCoreError('TRANSACTION_CONFLICT', 'from elsewhere', {operation: 'query', ...SAFE});
  for (const [label, thrown] of [
    ['a copy of an authentic error', Object.freeze({...authentic, name: 'ApplicationDatabaseError'})],
    ['an authentic error of another transaction', authentic],
  ]) {
    const waits = [];
    const backend = new LagrangeBackend({
      runtime: createSqliteApplicationRuntime(),
      ApplicationDatabaseError: contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
      transactionRetryTiming: {now: () => 0, random: () => 0, wait: async (ms) => { waits.push(ms); }},
    });
    await backend.start();
    try {
      let runs = 0;
      const error = await rejection(backend.transaction(async () => { runs += 1; throw thrown; }));
      assert.equal(error, thrown, label);
      assert.equal(runs, 1, label);
      assert.deepEqual(waits, [], label);
    } finally {
      await backend.stop();
    }
  }
});

test('three attempts at most: the last rejection is surfaced unchanged and still confirms the non-commit', async () => {
  const step = {at: 'statement'};
  await started([step, step, step, step], {}, async ({backend, log}) => {
    const error = await rejection(writePair(backend));
    assert.equal(log.attempts, 3);
    assert.equal(error, log.rejections[2]);
    assert.equal(backend.nonCommitSettlement(error), PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK);
    const stats = backend.transactionRetryStats();
    assert.deepEqual(
      {reruns: stats.reruns, recovered: stats.recovered, abandoned: stats.abandoned},
      {reruns: 2, recovered: 0, abandoned: 1},
    );
    assert.deepEqual(stats.recentAborts.map(({attempt}) => attempt), [1, 2, 3]);
    assert.equal(await backend.get('things', 'one'), undefined);
    assert.deepEqual(await backend.readStream('events'), []);
  });
});

test('the waits span a Core leader election and honour retryAfterMs', async () => {
  const twoAborts = [{at: 'statement'}, {at: 'statement'}];
  await started(twoAborts, {random: () => 0}, async ({backend, log}) => {
    await writePair(backend);
    assert.deepEqual(log.waits, [250, 1500]);
  });
  await started(twoAborts, {random: () => 1}, async ({backend, log}) => {
    await writePair(backend);
    assert.deepEqual(log.waits, [500, 3000]);
  });
  await started([{at: 'statement', fields: {retryAfterMs: 2_000}}], {}, async ({backend, log}) => {
    await writePair(backend);
    assert.deepEqual(log.waits, [2_000]);
  });
});

test('no re-run starts outside the retry window', async () => {
  await started([{at: 'statement', fields: {retryAfterMs: 10_001}}], {}, async ({backend, log}) => {
    assert.equal(await rejection(writePair(backend)), log.rejections[0]);
    assert.equal(log.attempts, 1);
    assert.deepEqual(log.waits, []);
  });
  // The time the failed attempts took counts too.
  await started([{at: 'statement'}, {at: 'statement'}], {}, async ({backend, log, clock}) => {
    const error = await rejection(writePair(backend, 1, () => { clock.now += 9_000; }));
    assert.equal(log.attempts, 2);
    assert.equal(log.waits.length, 1, 'it did not wait for an attempt that could not start');
    assert.equal(error, log.rejections[1]);
  });
});

test('a handle that escaped an aborted attempt cannot write into the next one', async () => {
  await started([{at: 'commit'}], {}, async ({backend}) => {
    const handles = [];
    let late = null;
    await backend.transaction(async (tx) => {
      handles.push(tx);
      if (handles.length === 2) late = await rejection(handles[0].put('things', 'late', {value: 1}));
      await tx.put('things', 'one', {value: 1}, {expectedVersion: 0});
    });
    assert.match(late?.message ?? '', /transaction is no longer active/);
    assert.equal(await backend.get('things', 'late'), undefined);
  });
});

test('a backend stopped while it waits does not run the callback again', async () => {
  const harness = scriptedBackend([]);
  await harness.backend.start();
  harness.script({at: 'statement'});
  harness.hooks.onWait = () => harness.backend.stop();
  const error = await rejection(writePair(harness.backend));
  assert.equal(error, harness.log.rejections[0]);
  assert.equal(harness.log.attempts, 1);
});

// The publication owner (ADR 0109) over the retrying adapter: what the caller is told stays true
// of the whole call, not of its last attempt only.
async function publicationFixture(backend) {
  const images = new ImageService({backend});
  const imageId = 'retried-publication';
  const shape = objectRef(imageId, 'shape');
  const numbered = (id, n) => ({kind: 'object', id, shape, slots: {n: integerValue(n)}});
  await images.createImage({id: imageId});
  await images.putShape(imageId, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
  const kept = await images.putObject(imageId, numbered('kept', 0));
  const frontier = await images.frontier(imageId);
  const publish = () => images.publishRecordChangesAtFrontier(imageId, [
    {update: numbered('kept', 1), expectedVersion: kept._version},
    {insert: numbered('added', 1)},
  ], frontier);
  const stored = async () => ({
    head: await images.frontier(imageId),
    kept: (await images.getObject(imageId, 'kept')).slots.n,
    added: (await images.listObjects(imageId)).some(({id}) => id === 'added'),
  });
  return {images, imageId, numbered, kept, frontier, publish, stored};
}

test('a retried publication is published once, at the frontier it was approved for', async () => {
  await started([], {}, async ({backend, script, log}) => {
    const {publish, stored, frontier} = await publicationFixture(backend);
    const before = log.attempts;
    script({at: 'commit'});
    const published = await publish();
    assert.equal(log.attempts - before, 2);
    assert.equal(published.frontier, frontier + 2);
    assert.deepEqual(await stored(), {head: frontier + 2, kept: integerValue(1), added: true});
  });
});

test('a re-run that meets a moved frontier is refused with the contract conflict, and never refreshes its approval', async () => {
  for (const [label, move] of [
    ['another record', ({images, imageId, numbered}) => images.putObject(imageId, numbered('other', 5))],
    ['the same record', ({images, imageId, numbered, kept}) =>
      images.putObject(imageId, numbered('kept', 9), {expectedVersion: kept._version})],
  ]) {
    await started([], {}, async ({backend, script, hooks}) => {
      const fixture = await publicationFixture(backend);
      script({at: 'commit'});
      hooks.onWait = async () => { hooks.onWait = null; await move(fixture); };
      const error = await rejection(fixture.publish());
      assert.ok(
        error instanceof StreamRevisionConflictError || error instanceof VersionConflictError,
        `${label}: got ${error?.name}: ${error?.message}`,
      );
      const stored = await fixture.stored();
      assert.equal(stored.head, fixture.frontier + 1, label);
      assert.equal(stored.added, false, label);
      assert.deepEqual(stored.kept, integerValue(label === 'the same record' ? 9 : 0), label);
    });
  }
});

test('an unknown outcome of a re-run makes the whole publication unknown, whatever the first attempt confirmed', async () => {
  await started([], {}, async ({backend, script}) => {
    const {publish, stored, frontier} = await publicationFixture(backend);
    script({at: 'statement'}, {
      at: 'answer', code: 'TRANSACTION_OUTCOME_UNKNOWN', fields: {...unsafe, provenance: CORE_PROVENANCE.AMBIGUOUS_OUTCOME},
    });
    assert.equal((await rejection(publish()))?.name, 'RecordPublicationOutcomeUnknownError');
    assert.equal((await stored()).head, frontier + 2, 'it was in fact committed');
  });
});

test('a re-run that never started leaves the confirmed non-commit of the attempt that ran', async () => {
  await started([], {}, async ({backend, script, log}) => {
    const {publish, stored, frontier} = await publicationFixture(backend);
    const before = log.rejections.length;
    script({at: 'statement'}, {at: 'begin', code: 'FORMATION_PENDING', fields: {transactionSettlement: CORE_SETTLEMENT.NOT_STARTED}});
    const error = await rejection(publish());
    assert.equal(log.rejections.length - before, 2, 'both scripted rejections were reached');
    assert.equal(error?.name, 'RecordPublicationNotCommittedError');
    assert.equal(error.cause, log.rejections[before]);
    assert.deepEqual(await stored(), {head: frontier, kept: integerValue(0), added: false});
  });
});

// A write Core refused because another writer got there first must not be run again over that
// writer's committed work, with both told that they succeeded. What the first attempt read is no
// protection: on Core it can already be the other writer's version. So a callback that learned
// anything about stored state is not run again at all.
async function counterImage(backend) {
  const images = new ImageService({backend});
  const imageId = 'overlap';
  const shape = objectRef(imageId, 'shape');
  const counter = (id, n) => ({kind: 'object', id, shape, slots: {n: integerValue(n)}});
  await images.createImage({id: imageId});
  await images.putShape(imageId, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
  await images.putShape(imageId, {id: 'shape-2', slots: [{id: 'n', name: 'n'}, {id: 'm', name: 'm'}]});
  for (const id of ['a', 'counter']) await images.putObject(imageId, counter(id, 100), {expectedVersion: 0});
  return {images, imageId, counter};
}

const OVERWRITING_CALLS = {
  'a put that states no version': ({images, imageId, counter}) => images.putObject(imageId, counter('counter', 101)),
  'a sweep of two records, which reads each inside its transaction': ({images, imageId}) => images.sweepRecords(imageId, ['a', 'counter']),
  'a migration planned from an earlier read': ({images, imageId}) => migrateImageObjectsToShape({
    images, imageId, fromShapeId: 'shape', toShapeId: 'shape-2', defaultSlotValues: {m: integerValue(0)},
  }),
};

for (const [label, overwrite] of Object.entries(OVERWRITING_CALLS)) {
  test(`${label} is not run again, so it cannot replace what another writer committed`, async () => {
    for (const intervenes of [true, false]) {
      await started([], {}, async ({backend, script, hooks, log}) => {
        const fixture = await counterImage(backend);
        const {images, imageId, counter} = fixture;
        script({at: 'statement', code: 'WRITE_CONFLICT'});
        hooks.onAttempt = async () => {
          if (intervenes) await images.putObject(imageId, counter('counter', 250), {expectedVersion: 1});
        };
        const earlier = log.rejections.length;
        const error = await rejection(Promise.resolve().then(() => overwrite(fixture)));
        assert.equal(error, log.rejections[earlier], `got ${error?.name}: ${error?.message}`);
        assert.equal(backend.nonCommitSettlement(error), PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK);
        assert.deepEqual(log.waits, []);
        const stored = await backend.get(records(imageId), 'counter');
        assert.deepEqual([stored.kind, stored._version, stored.slots.n], ['object', intervenes ? 2 : 1, integerValue(intervenes ? 250 : 100)]);
        // The abort is still reported, with the reason no attempt followed.
        const [abort] = backend.transactionRetryStats().recentAborts.slice(-1);
        assert.deepEqual([abort.code, abort.repeatable, abort.waitMs], ['WRITE_CONFLICT', false, null]);
      });
    }
  });
}

const thing = ['things', 'one'];
const READS = {
  get: (tx) => tx.get(...thing),
  scan: (tx) => tx.scan('things'),
  readStream: (tx) => tx.readStream('events'),
  streamHead: (tx) => tx.streamHead('events'),
  'a put without a stated version': (tx) => tx.put(...thing, {value: 'mine'}),
  'a conflict over a record version': (tx) => tx.put(...thing, {value: 'mine'}, {expectedVersion: 7}).catch(() => {}),
  'a conflict over a stream revision': (tx) => tx.appendAtRevision('events', 7, {type: 'mine'}).catch(() => {}),
};

for (const [label, read] of Object.entries(READS)) {
  test(`a callback that learned of stored state through ${label} is not run again`, async () => {
    await started([], {}, async ({backend, script, log}) => {
      await backend.put(...thing, {value: 'before'}, {expectedVersion: 0});
      const before = log.attempts;
      script({at: 'commit'});
      const error = await rejection(backend.transaction(async (tx) => {
        await read(tx);
        await tx.append('decisions', {type: 'decided'});
      }));
      assert.equal(error, log.rejections.at(-1));
      assert.equal(log.attempts - before, 1);
      assert.deepEqual(log.waits, []);
    });
  });

  test(`a re-run that learns of stored state through ${label} commits nothing`, async () => {
    // The first attempt failed at its first statement, so nothing showed yet that it would read.
    for (const [handling, work] of Object.entries({
      'lets it through': (tx) => read(tx),
      'swallows it': (tx) => read(tx).catch(() => {}),
      'reports its own failure': (tx) => read(tx).catch(() => { throw new Error('the callback says something else'); }),
    })) {
      await started([], {}, async ({backend, script, log, hooks}) => {
        await backend.put(...thing, {value: 'before'}, {expectedVersion: 0});
        const [earlier, before] = [log.rejections.length, log.attempts];
        script({at: 'read'});
        hooks.onWait = async () => {
          hooks.onWait = null;
          await backend.put(...thing, {value: 'theirs'}, {expectedVersion: 1});
        };
        const error = await rejection(backend.transaction(async (tx) => {
          await tx.put('things', 'two', {value: 'mine'}, {expectedVersion: 0});
          await work(tx);
        }));
        assert.equal(log.attempts - before, 3, 'the call, the other writer, and one re-run');
        if (label.startsWith('a conflict')) {
          assert.match(error.name, /^(VersionConflictError|StreamRevisionConflictError)$/, handling);
        } else {
          assert.equal(error, log.rejections[earlier], `${handling}: the confirmed abort of the first attempt stands`);
          assert.equal(backend.nonCommitSettlement(error), PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK);
        }
        assert.deepEqual(await backend.get(...thing), {value: 'theirs', _version: 2}, handling);
        assert.equal(await backend.get('things', 'two'), undefined, handling);
      });
    }
  });
}

test('a conflict tells the stored version, so writing with it counts as writing what was read', async () => {
  await started([], {}, async ({backend, script, log, hooks}) => {
    await backend.put(...thing, {value: 'before'}, {expectedVersion: 0});
    script({at: 'statement', code: 'WRITE_CONFLICT'});
    hooks.onAttempt = () => backend.put(...thing, {value: 'theirs'}, {expectedVersion: 1});
    const error = await rejection(backend.transaction(async (tx) => {
      const conflict = await rejection(tx.put(...thing, {value: 'mine'}, {expectedVersion: 1}));
      await tx.put(...thing, {value: 'mine'}, {expectedVersion: conflict.actualVersion});
    }));
    assert.equal(error, log.rejections[0]);
    assert.deepEqual(await backend.get(...thing), {value: 'theirs', _version: 2});
  });
});

test('a refused re-run whose rollback Core could not confirm is an unknown outcome, not the earlier abort', async () => {
  await started([], {}, async ({backend, script, log}) => {
    script({at: 'read'}, {at: 'rollback', fields: {
      transactionOutcome: CORE_OUTCOME.UNKNOWN, transactionSettlement: CORE_SETTLEMENT.UNRESOLVED, storageRetrySafe: false,
    }});
    const error = await rejection(backend.transaction(async (tx) => {
      await tx.put('things', 'two', {value: 'mine'}, {expectedVersion: 0});
      await tx.get(...thing);
    }));
    assert.equal(log.attempts, 2);
    assert.equal(error, log.rejections[1]);
    assert.equal(backend.confirmsNoCommit(error), false);
    assert.match(error.cause.message, /must not read stored state/);
  });
});

test('the window is measured when the re-run would start, not when its wait was chosen', async () => {
  await started([{at: 'statement'}], {}, async ({backend, log, clock, hooks}) => {
    hooks.onWait = () => { clock.now += 20_000; };
    assert.equal(await rejection(writePair(backend)), log.rejections[0]);
    assert.equal(log.attempts, 1);
  });
});

test('stopping the backend ends a wait at once', async () => {
  const harness = scriptedBackend([], {realTiming: true});
  await harness.backend.start();
  harness.script({at: 'statement', fields: {retryAfterMs: 8_000}});
  const startedAt = performance.now();
  const call = rejection(writePair(harness.backend));
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(harness.log.rejections.length, 1, 'the call is waiting');
  await harness.backend.stop();
  assert.equal(await call, harness.log.rejections[0]);
  assert.ok(performance.now() - startedAt < 4_000, 'the call settled long before its wait was over');
  assert.equal(harness.log.attempts, 1);
});

test('a call does not start an attempt on a backend that has begun to stop', async () => {
  const harness = scriptedBackend([]);
  const {backend, log, hooks} = harness;
  await backend.start();
  const {runtime} = backend;
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  backend.runtime = {stop: async () => { await released; await runtime.stop(); }};
  harness.script({at: 'statement'});
  let stopped;
  hooks.onWait = () => { stopped = backend.stop(); };
  const error = await rejection(writePair(backend));
  assert.equal(backend.state, 'started', 'the runtime is still stopping');
  assert.equal(error, log.rejections[0]);
  assert.equal(log.attempts, 1);
  release();
  await stopped;
});
