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

// ADR 0105. The Lagrange adapter runs a whole transaction callback again only when its caller
// declared that every precondition is stated, and Core's final rejection says that storage did not
// commit and that a retry is storage-safe. These proofs run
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
// `code` and `fields` are those of the final rejection. With `loseUpdate` every UPDATE of the attempt
// changes no row, as when another writer moved the row after it was read. An attempt without a script commits.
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
                    if (step?.loseUpdate && sql.startsWith('UPDATE')) return {rows: [], affectedRows: 0};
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

// A transaction whose caller declares that its stated versions and revisions cover all it needs.
const declared = (backend, work) => backend.transaction(work, {preconditionsStated: true});

// A write of one record and one event, each conditional on what the caller knows: neither exists.
const writePair = (backend, value = 1, onRun = null) => declared(backend, async (tx) => {
  onRun?.(tx);
  const stored = await tx.put('things', 'one', {value}, {expectedVersion: 0});
  const event = await tx.appendAtRevision('events', 0, {type: 'thing.created', version: stored._version});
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
    const result = await declared(backend, async (tx) => {
      runs += 1;
      await tx.put('things', 'one', {run: runs}, {expectedVersion: 0});
      await tx.appendAtRevision('events', 0, {type: 'run'});
      return runs;
    });
    assert.equal(result, 2);
    assert.deepEqual(await backend.get('things', 'one'), {run: 2, _version: 1});
  });
});

test('nothing is run again unless its caller declares it, even when every expectation is stated', async () => {
  const pair = async (tx) => {
    await tx.put('things', 'one', {value: 1}, {expectedVersion: 0});
    await tx.appendAtRevision('events', 0, {type: 'happened'});
  };
  for (const [label, call] of Object.entries({
    'a transaction': (backend) => backend.transaction(pair),
    'a declaration that is not exactly true': (backend) => backend.transaction(pair, {preconditionsStated: 'yes'}),
    put: (backend) => backend.put('things', 'one', {value: 1}, {expectedVersion: 0}),
    append: (backend) => backend.append('events', {type: 'happened'}),
  })) {
    for (const code of ['TRANSACTION_CONFLICT', 'WRITE_CONFLICT']) {
      await started([{at: 'statement', code}], {}, async ({backend, log}) => {
        assert.equal(await rejection(call(backend)), log.rejections[0], label);
        assert.equal(log.attempts, 1, label);
        assert.deepEqual(log.waits, [], label);
        assert.equal(backend.transactionRetryStats().reruns, 0, label);
      });
    }
  }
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
  'a write that lost to another writer': {at: 'statement', code: 'WRITE_CONFLICT'},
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
      const error = await rejection(declared(backend, async (tx) => { runs += 1; await work(tx); }));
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
    const result = await declared(backend, async (tx) => {
      runs += 1;
      await tx.appendAtRevision('events', 0, {type: 'run'}).catch(() => {});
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
      const error = await rejection(declared(backend, async () => { runs += 1; throw thrown; }));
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
    await declared(backend, async (tx) => {
      handles.push(tx);
      if (handles.length === 2) {
        // Neither a write nor a read through the old handle reaches storage or spoils this run.
        late = await Promise.all([handles[0].put('things', 'late', {value: 1}), handles[0].get('things', 'one'),
          handles[0].scan('things'), handles[0].readStream('events'), handles[0].streamHead('events')].map(rejection));
      }
      await tx.put('things', 'one', {value: 1}, {expectedVersion: 0});
      await tx.appendAtRevision('events', 0, {type: 'run'});
    });
    assert.equal(late.length, 5);
    for (const error of late) assert.match(error?.message ?? '', /transaction is no longer active/);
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

// The one operation of src/ that declares it: a guarded creation batch. It refuses edges into other
// Images, so the Image frontier it commits at covers every record it depends on.
async function creationFixture(backend) {
  const images = new ImageService({backend});
  const imageId = 'guarded-creation';
  const shape = objectRef(imageId, 'shape');
  const numbered = (id, n) => ({kind: 'object', id, shape, slots: {n: integerValue(n)}});
  await images.createImage({id: imageId});
  await images.putShape(imageId, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
  await images.putObject(imageId, numbered('kept', 0));
  const frontier = await images.frontier(imageId);
  const create = () => images.createRecordsAtFrontier(imageId, [
    numbered('added', 1),
    {...numbered('linked', 2), slots: {n: objectRef(imageId, 'kept')}},
  ], frontier);
  const stored = async () => ({
    moved: (await images.frontier(imageId)) - frontier,
    added: (await images.listObjects(imageId)).map(({id}) => id).filter((id) => id !== 'kept').sort(),
  });
  return {images, imageId, numbered, frontier, create, stored};
}

test('a guarded creation that is run again creates its records once, with one history event each', async () => {
  for (const step of Object.values(RETRY_SAFE_ABORTS)) {
    await started([], {}, async ({backend, script, log}) => {
      const {images, imageId, create, stored, frontier} = await creationFixture(backend);
      const before = log.attempts;
      script(step);
      const created = await create();
      assert.equal(log.attempts - before, 2);
      assert.deepEqual(created.map(({id, _version}) => [id, _version]), [['added', 1], ['linked', 1]]);
      assert.deepEqual(await stored(), {moved: 2, added: ['added', 'linked']});
      const events = (await images.history(imageId)).slice(frontier);
      assert.deepEqual(events.map(({revision, objectId, recordId}) => [revision, objectId ?? recordId]), [
        [frontier + 1, 'added'], [frontier + 2, 'linked'],
      ]);
    });
  }
});

test('whatever changed in the Image during the wait refuses the re-run of a guarded creation', async () => {
  for (const [label, change] of Object.entries({
    'an unrelated record': ({images, imageId, numbered}) => images.putObject(imageId, numbered('other', 5), {expectedVersion: 0}),
    'a record the batch refers to, swept': ({images, imageId}) => images.sweepRecords(imageId, ['kept']),
    'a record at an id the batch creates': ({images, imageId, numbered}) => images.putObject(imageId, numbered('added', 9), {expectedVersion: 0}),
    'the Image root': ({images, imageId}) => images.setRoot(imageId, 'kept'),
  })) {
    await started([], {}, async ({backend, script, hooks}) => {
      const fixture = await creationFixture(backend);
      script({at: 'commit'});
      let after;
      hooks.onWait = async () => {
        hooks.onWait = null;
        await change(fixture);
        after = await fixture.stored();
      };
      const error = await rejection(fixture.create());
      assert.match(error?.name ?? '', /^(StreamRevisionConflictError|VersionConflictError)$/, `${label}: ${error?.message}`);
      assert.equal(after.moved, 1, label);
      assert.deepEqual(await fixture.stored(), after, `${label}: the re-run wrote nothing`);
    });
  }
});

test('a guarded creation checks in every run that its Image is still local', async () => {
  await started([], {}, async ({backend, script, hooks, log}) => {
    const {images, create, stored} = await creationFixture(backend);
    script({at: 'commit'});
    const before = log.attempts;
    hooks.onWait = () => { images.locator.hasPeers = () => true; };
    const error = await rejection(create());
    assert.equal(log.attempts - before, 2);
    assert.match(error?.cause?.message ?? '', /requires a local Image with no peer topology/);
    assert.equal(backend.confirmsNoCommit(error), true);
    delete images.locator.hasPeers;
    assert.deepEqual(await stored(), {moved: 0, added: []});
  });
});

test('an unknown outcome of a re-run is the outcome of the call, whatever the first attempt confirmed', async () => {
  await started([], {}, async ({backend, script, log}) => {
    const {create, stored} = await creationFixture(backend);
    script({at: 'statement'}, {
      at: 'answer', code: 'TRANSACTION_OUTCOME_UNKNOWN', fields: {...unsafe, provenance: CORE_PROVENANCE.AMBIGUOUS_OUTCOME},
    });
    const error = await rejection(create());
    assert.equal(error, log.rejections.at(-1));
    assert.equal(backend.confirmsNoCommit(error), false);
    assert.equal((await stored()).moved, 2, 'it was in fact committed');
  });
});

test('a re-run that never started leaves the confirmed non-commit of the attempt that ran', async () => {
  await started([], {}, async ({backend, script, log}) => {
    const {create, stored} = await creationFixture(backend);
    const before = log.rejections.length;
    script({at: 'statement'}, {at: 'begin', code: 'FORMATION_PENDING', fields: {transactionSettlement: CORE_SETTLEMENT.NOT_STARTED}});
    const error = await rejection(create());
    assert.equal(log.rejections.length - before, 2, 'both scripted rejections were reached');
    assert.equal(error, log.rejections[before]);
    assert.equal(backend.confirmsNoCommit(error), true);
    assert.deepEqual(await stored(), {moved: 0, added: []});
  });
});

test('a publication that may depend on another Image is not run again', async () => {
  // Its frontier is that of one Image, and it admits references into others.
  await started([], {}, async ({backend, script, log}) => {
    const {images, imageId, numbered, frontier, stored} = await creationFixture(backend);
    const before = [log.attempts, log.rejections.length];
    script({at: 'commit'});
    const error = await rejection(images.publishRecordChangesAtFrontier(imageId, [{insert: numbered('added', 1)}], frontier));
    assert.equal(error?.name, 'RecordPublicationNotCommittedError');
    assert.equal(error.cause, log.rejections[before[1]]);
    assert.equal(log.attempts - before[0], 1);
    assert.deepEqual(await stored(), {moved: 0, added: []});
  });
});

test('setRoot is not run again after garbage collection removed the object it checked', async () => {
  // The object is checked before the transaction, and the Image version it states does not cover
  // it. Both codes are settled non-commits; Core uses the second also for a lost session.
  for (const code of ['WRITE_CONFLICT', 'TRANSACTION_CONFLICT']) {
    await started([], {}, async ({backend, script, hooks, log}) => {
      const {images, imageId} = await creationFixture(backend);
      script({at: 'statement', code});
      const collect = async () => { hooks.onWait = null; await images.sweepRecords(imageId, ['kept']); };
      hooks.onWait = collect;
      const earlier = log.rejections.length;
      const error = await rejection(images.setRoot(imageId, 'kept'));
      assert.equal(error, log.rejections[earlier], `${code}: the original error is surfaced`);
      assert.equal(backend.nonCommitSettlement(error), PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK);
      if (hooks.onWait) await collect();
      assert.equal(await images.getObject(imageId, 'kept'), null);
      assert.notEqual((await images.getImage(imageId)).rootObjectId, 'kept', `${code}: the root dangles`);
      assert.deepEqual((await images.history(imageId)).filter(({type}) => type === 'image.root-set'), []);
    });
  }
});

// A write Core refused because another writer got there first must not be run again over that
// writer's committed work, with both told that they succeeded. What the first attempt read is no
// protection: on Core it can already be the other writer's version. None of these calls declares
// its preconditions, and none could.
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
    for (const [intervenes, code] of [true, false].flatMap((each) => [[each, 'WRITE_CONFLICT'], [each, 'TRANSACTION_CONFLICT']])) {
      await started([], {}, async ({backend, script, hooks, log}) => {
        const fixture = await counterImage(backend);
        const {images, imageId, counter} = fixture;
        script({at: 'statement', code});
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
        // An abort that could have been followed by another attempt says why none was.
        const aborts = backend.transactionRetryStats().recentAborts.map((abort) => [abort.code, abort.repeatable, abort.waitMs]);
        assert.deepEqual(aborts, code === 'WRITE_CONFLICT' ? [] : [[code, false, null]]);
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
  'an append without a stated revision': (tx) => tx.append('events', {type: 'mine'}),
  'a conflict over a record version': (tx) => tx.put(...thing, {value: 'mine'}, {expectedVersion: 7}).catch(() => {}),
  'a conflict over a stream revision': (tx) => tx.appendAtRevision('events', 7, {type: 'mine'}).catch(() => {}),
};

for (const [label, read] of Object.entries(READS)) {
  test(`a declared callback that used stored state through ${label} is not run again`, async () => {
    await started([], {}, async ({backend, script, log}) => {
      await backend.put(...thing, {value: 'before'}, {expectedVersion: 0});
      const before = log.attempts;
      script({at: 'commit'});
      const error = await rejection(declared(backend, async (tx) => {
        await read(tx);
        await tx.appendAtRevision('decisions', 0, {type: 'decided'});
      }));
      assert.equal(error, log.rejections.at(-1));
      assert.equal(log.attempts - before, 1);
      assert.deepEqual(log.waits, []);
    });
  });

  test(`a re-run that uses stored state through ${label} commits nothing`, async () => {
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
        const error = await rejection(declared(backend, async (tx) => {
          await tx.put('things', 'two', {value: 'mine'}, {expectedVersion: 0});
          await tx.appendAtRevision('decisions', 0, {type: 'decided'});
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
    script({at: 'statement'});
    hooks.onAttempt = () => backend.put(...thing, {value: 'theirs'}, {expectedVersion: 1});
    const error = await rejection(declared(backend, async (tx) => {
      const conflict = await rejection(tx.put(...thing, {value: 'mine'}, {expectedVersion: 1}));
      await tx.put(...thing, {value: 'mine'}, {expectedVersion: conflict.actualVersion});
    }));
    assert.equal(error, log.rejections[0]);
    assert.deepEqual(await backend.get(...thing), {value: 'theirs', _version: 2});
  });
});

test('a conflict found only when the row was updated ends the permission too', async () => {
  for (const [label, work] of [
    ['a record', (tx) => tx.put(...thing, {value: 'mine'}, {expectedVersion: 1})],
    ['a stream', (tx) => tx.appendAtRevision('events', 1, {type: 'mine'})],
  ]) {
    await started([], {}, async ({backend, script, log}) => {
      await backend.put(...thing, {value: 'before'}, {expectedVersion: 0});
      await backend.append('events', {type: 'before'});
      const before = log.attempts;
      script({at: 'commit', loseUpdate: true});
      let conflict;
      const error = await rejection(declared(backend, async (tx) => {
        conflict = await rejection(work(tx));
        await tx.appendAtRevision('decisions', 0, {type: 'decided'});
      }));
      assert.match(conflict?.name ?? '', /ConflictError$/, label);
      assert.equal(error, log.rejections.at(-1), label);
      assert.equal(log.attempts - before, 1, label);
    });
  }
});

test('a re-run that compared no stream revision commits nothing', async () => {
  // Stated record versions cover the records it writes and none of those it depends on.
  await started([{at: 'statement'}], {}, async ({backend, log}) => {
    const error = await rejection(declared(backend, (tx) => tx.put(...thing, {value: 'mine'}, {expectedVersion: 0})));
    assert.equal(error, log.rejections[0]);
    assert.equal(log.attempts, 2);
    assert.equal(await backend.get(...thing), undefined);
  });
});

test('each re-run must compare a stream revision itself, whatever the attempt before it compared', async () => {
  await started([{at: 'commit'}], {}, async ({backend, log}) => {
    let runs = 0;
    const error = await rejection(declared(backend, async (tx) => {
      await tx.put(...thing, {value: 'mine'}, {expectedVersion: 0});
      if ((runs += 1) === 1) await tx.appendAtRevision('decisions', 0, {type: 'decided'});
    }));
    assert.equal(error, log.rejections[0]);
    assert.equal(log.attempts, 2);
    assert.equal(await backend.get(...thing), undefined);
  });
});

test('a refused re-run whose rollback Core could not confirm is an unknown outcome, not the earlier abort', async () => {
  await started([], {}, async ({backend, script, log}) => {
    script({at: 'read'}, {at: 'rollback', fields: {
      transactionOutcome: CORE_OUTCOME.UNKNOWN, transactionSettlement: CORE_SETTLEMENT.UNRESOLVED, storageRetrySafe: false,
    }});
    const error = await rejection(declared(backend, async (tx) => {
      await tx.put('things', 'two', {value: 'mine'}, {expectedVersion: 0});
      await tx.get(...thing);
    }));
    assert.equal(log.attempts, 2);
    assert.equal(error, log.rejections[1]);
    assert.equal(backend.confirmsNoCommit(error), false);
    assert.match(error.cause.message, /used stored state it stated no expectation of/);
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

// Proposed ADR 0119, bead lagrange-images-78l3. A commit under the history head takes its revision
// from stored state and states none, so ADR 0105 is unchanged by it: it is never run again, by
// the adapter or by anyone else, whatever Core says of the abort. `createRecordsAtFrontier` stays
// the one operation that qualifies.
test('a write under the history head is not run again after an abort Core calls retry-safe', async () => {
  for (const [label, step] of Object.entries({
    ...RETRY_SAFE_ABORTS,
    'a partition split at the first statement': {at: 'statement', code: 'STALE_PARTITION_EPOCH'},
    'an abort at commit': {at: 'commit'},
  })) {
    await started([], {}, async ({backend, script, log}) => {
      const {images, imageId, numbered} = await creationFixture(backend);
      const writes = {
        putObject: () => images.putObject(imageId, numbered('new', 1)),
        setRoot: () => images.setRoot(imageId, 'kept'),
        putObjects: () => images.putObjects(imageId, [numbered('p1', 1), numbered('p2', 2)]),
        createRecords: () => images.createRecords(imageId, [numbered('c1', 1)]),
        sweepRecords: () => images.sweepRecords(imageId, ['kept']),
      };
      for (const [name, write] of Object.entries(writes)) {
        const before = {callbacks: log.callbacks, attempts: log.attempts, head: await images.frontier(imageId)};
        script(step);
        const error = await rejection(write());
        assert.equal(error, log.rejections.at(-1), `${label}, ${name}: Core's rejection is surfaced unchanged`);
        assert.notEqual(backend.nonCommitSettlement(error), null, `${label}, ${name}: Core confirms that nothing was committed`);
        assert.deepEqual([log.attempts - before.attempts, log.callbacks - before.callbacks], [1, step.at === 'begin' ? 0 : 1], `${label}, ${name}: one attempt`);
        assert.deepEqual(log.waits, [], `${label}, ${name}: no wait for a re-run`);
        assert.equal(await images.frontier(imageId), before.head, `${label}, ${name}: the head did not move`);
      }
      assert.equal(backend.transactionRetryStats().reruns, 0);
    });
  }
});

test('taking the head ends the permission to run again, even for a caller that declared its preconditions', async () => {
  await started([{at: 'commit'}], {}, async ({backend, log}) => {
    let runs = 0;
    const error = await rejection(declared(backend, async (tx) => {
      runs += 1;
      await tx.put('things', 'one', {value: 1}, {expectedVersion: 0});
      await tx.appendAfter('events', async () => ({type: 'thing.created'}));
    }));
    assert.equal(error, log.rejections[0]);
    assert.deepEqual([runs, log.attempts], [1, 1]);
    assert.equal(await backend.streamHead('events'), 0);
  });
});

// The refusal of a check made under the head is thrown inside the transaction, and Core's session
// wraps what a callback throws (PR #442 measured QUERY_FAILED). It is the caller's answer only
// where Core settled a completed rollback; otherwise Core's rejection stands with what it says of
// the outcome. Nothing is unwrapped for a failed statement.
test('a refusal under the head is answered as itself only where Core settled a completed rollback', async () => {
  const cases = {
    'a completed rollback': [null, true],
    'an abort whose cleanup is pending': [{transactionSettlement: CORE_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING}, false],
    'an outcome Core could not settle': [
      {transactionOutcome: CORE_OUTCOME.UNKNOWN, transactionSettlement: CORE_SETTLEMENT.UNRESOLVED, storageRetrySafe: false}, false,
    ],
  };
  for (const [label, [fields, answersRefusal]] of Object.entries(cases)) {
    await started([], {}, async ({backend, script, hooks, log}) => {
      const {images, imageId} = await creationFixture(backend);
      await images.putShape(imageId, {id: 'unused', slots: [{id: 'n', name: 'n'}]});
      // The Shape is swept after the write's own check and before its transaction's first statement.
      if (fields) script({at: 'rollback', fields});
      hooks.onAttempt = () => images.sweepRecords(imageId, ['unused']);
      const error = await rejection(images.putObject(imageId, {
        id: 'late', shape: objectRef(imageId, 'unused'), slots: {n: integerValue(1)},
      }));
      if (answersRefusal) {
        assert.ok(error instanceof TypeError && /shape not found/.test(error.message), `${label}: got ${error?.name}: ${error?.message}`);
      } else {
        assert.equal(error, log.rejections.at(-1), `${label}: Core's rejection stands`);
        assert.notEqual(backend.nonCommitSettlement(error), PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK, label);
      }
      assert.equal(await images.getObject(imageId, 'late'), null, label);
      assert.equal(backend.transactionRetryStats().reruns, 0, label);
    });
  }
});
