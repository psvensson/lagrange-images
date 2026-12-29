// DIAGNOSTIC ONLY (branch diagnostic/life-witness-core-observation-20261210; never merged). The
// witness's Core observation (fixtures/real-lagrange-core-observation.js) without Core: it is off
// unless configured, its session observer passes every call through unchanged while telling a
// single query from a statement inside an explicit transaction, its topology reads are bounded and
// never change a phase's outcome or error, and its log summary stays bounded. What Core answers to
// those reads is observed only by the lagrange-application-witness CI job.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {LagrangeBackend} from '../src/backend/lagrange-backend.js';
import {createRuntime} from '../src/runtime.js';
import {
  CORE_OUTCOME,
  CORE_PROVENANCE,
  CORE_SETTLEMENT,
  createCoreV044ErrorContract,
} from './support/backend-transaction-probe.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';
import {
  CORE_OBSERVATION_ENV,
  createCoreObservation,
  createSessionObserver,
  createTopologyObserver,
  readCoreObservationSettings,
  summarizeCoreLogs,
} from '../fixtures/real-lagrange-core-observation.js';
import {runRealLagrangeSuite} from '../fixtures/real-lagrange-suite.js';

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), 'core-observation-'));
  try {
    return await run(directory);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
}

test('the observation is off unless an absolute directory is configured', async () => {
  assert.equal(readCoreObservationSettings({}), null);
  assert.equal(createCoreObservation(null), null);
  assert.throws(() => readCoreObservationSettings({[CORE_OBSERVATION_ENV.directory]: 'relative/dir'}), /absolute/);
  await withDirectory(async (directory) => {
    assert.throws(() => readCoreObservationSettings({[CORE_OBSERVATION_ENV.directory]: directory,
      [CORE_OBSERVATION_ENV.logLevel]: 'trace'}), /one of error, info, debug/);
    assert.deepEqual(readCoreObservationSettings({[CORE_OBSERVATION_ENV.directory]: directory}),
      {directory, logLevel: 'error'});
    const observation = createCoreObservation(readCoreObservationSettings({[CORE_OBSERVATION_ENV.directory]: directory,
      [CORE_OBSERVATION_ENV.logLevel]: 'debug'}));
    assert.equal(observation.formation.logLevel, null, 'debug keeps logging.level, so persistence stays at error');
    assert.deepEqual(observation.formation.environmentFor('seed'),
      {LAGRANGE_LOG_FILE: join(directory, 'core-seed.log'), LAGRANGE_DEBUG_LOGS: 'true'});
    observation.publish();
  });
});

test('the session observer passes calls through and names the failing statement of a transaction', async () => {
  const server = createSqliteApplicationRuntime();
  await server.start();
  try {
    const observer = createSessionObserver();
    const runtime = observer.observeRuntime(server);
    const database = runtime.openApplicationDatabase({applicationId: 'observed'});
    const raw = server.openApplicationDatabase();
    await database.query('CREATE TABLE t (id TEXT PRIMARY KEY, v INTEGER)');
    assert.deepEqual(await database.query('SELECT 1 AS one'), await raw.query('SELECT 1 AS one'));

    let statementError = null;
    const transactionError = await database.transaction(async (transaction) => {
      await transaction.query('INSERT INTO t (id, v) VALUES (?, ?)', ['a', 1]);
      try {
        await transaction.query('SELECT v FROM missing WHERE id = ?', ['a']);
      } catch (error) {
        statementError = error;
        throw error;
      }
    }).then(() => null, (error) => error);
    assert.ok(statementError);
    assert.equal(transactionError, statementError, 'the caller sees the very error the statement rejected with');
    assert.deepEqual((await raw.query('SELECT id FROM t')).rows, [], 'the transaction still rolled back');
    await assert.rejects(database.query('SELECT * FROM missing'), /no such table/);
    await delay(0);

    const {counts, failures, inFlight} = observer.summary();
    assert.deepEqual(counts, {singleQueries: 3, transactions: 1, transactionStatements: 2,
      failedSingleQueries: 1, failedTransactions: 1, failedTransactionStatements: 1});
    assert.equal(inFlight, 0);
    const [statement, transaction, single] = failures;
    assert.equal(statement.kind, 'statement inside an explicit transaction()');
    assert.deepEqual({transaction: statement.transaction, statement: statement.statement, sql: statement.sql,
      firstParam: statement.firstParam, precedingStatements: statement.precedingStatements}, {transaction: 1, statement: 2,
      sql: 'SELECT v FROM missing WHERE id = ?', firstParam: 'a',
      precedingStatements: ['INSERT INTO t (id, v) VALUES (?, ?)']});
    assert.match(statement.error.message, /no such table/);
    assert.equal(transaction.kind, 'explicit transaction() rejected');
    assert.equal(transaction.failedStatement, 2);
    assert.equal(transaction.sameErrorObjectAsFailedStatement, true);
    assert.equal(single.kind, 'single query (no explicit transaction)');

    // The adapter works unchanged over the observed runtime.
    const backend = new LagrangeBackend({runtime: observer.observeRuntime(server), ownsRuntime: false});
    await backend.start();
    await backend.put('objects', 'k', {value: 1});
    assert.deepEqual(await backend.get('objects', 'k'), {value: 1, _version: 1});
  } finally {
    await server.stop();
  }
});

test('instrumented phases keep their names, budgets, order, values and original errors', async () => {
  await withDirectory(async (directory) => {
    const observation = createCoreObservation(readCoreObservationSettings({[CORE_OBSERVATION_ENV.directory]: directory}));
    const refused = {openApplicationDatabase: () => ({query: async () => { throw new Error('no system tables here'); }})};
    const original = new Error('the witness phase failed');
    const ran = [];
    const scenarios = [
      {name: 'transaction', timeoutMs: 1_000, run: async () => { ran.push('transaction'); return 'value'; }},
      {name: 'target-image', timeoutMs: 8_000, run: async () => { ran.push('target-image'); await delay(2_500); }},
      {name: 'release-publication', timeoutMs: 5_000, run: async () => { ran.push('release-publication'); throw original; }},
    ];
    const instrumented = observation.instrument(scenarios, () => null);
    assert.deepEqual(instrumented.map(({name, timeoutMs}) => ({name, timeoutMs})),
      scenarios.map(({name, timeoutMs}) => ({name, timeoutMs})));
    assert.equal(await instrumented[0].run({runtime: refused}), 'value');
    await assert.rejects(runRealLagrangeSuite({start: async () => ({runtime: refused}), stop: async () => {},
      scenarios: instrumented}), (error) => error === original);
    assert.deepEqual(ran, ['transaction', 'transaction', 'target-image', 'release-publication']);

    const summary = observation.publish();
    const {snapshots, sampling} = summary.topology;
    assert.deepEqual(snapshots.map(({label}) => label),
      ['before target-image', 'after target-image passed', 'release-publication failed']);
    for (const snapshot of snapshots) assert.match(snapshot.tables.error, /no system tables here/);
    assert.ok(sampling.samples >= 1 && sampling.failures === sampling.samples, JSON.stringify(sampling));
    assert.ok(sampling.stoppedAt, 'sampling stops with its phase');
    assert.equal(observation.publish(), summary, 'published once');
  });
});

test('a topology read that never answers is bounded and recorded', async () => {
  const silent = {openApplicationDatabase: () => ({query: () => new Promise(() => {})})};
  const observer = createTopologyObserver({runtime: silent});
  const snapshot = await observer.snapshot('silent', {failure: true});
  assert.ok(snapshot.elapsedMs < 6_000, `${snapshot.elapsedMs} ms`);
  assert.match(snapshot.tables.error, /no answer within 4000 ms/);
  assert.match(snapshot.partitions.error, /no answer within 4000 ms/);
});

test('the Core log summary lists split, routing and error records and stays bounded', async () => {
  await withDirectory(async (directory) => {
    const line = (level, msg, fields = {}) => JSON.stringify({level, time: '2026-12-10T00:00:00.000Z', msg, ...fields});
    await writeFile(join(directory, 'core-application.log'), [
      line(30, 'Starting partition split', {subsystem: 'partition-split-merge', partitionId: 'tbl-a-p1'}),
      line(20, 'Evaluated split criteria', {subsystem: 'partition-split-merge', shouldSplit: false}),
      line(30, 'Heartbeat sent', {subsystem: 'raft'}),
      'not json',
      line(30, 'Managed split cutover applied', {subsystem: 'sql-query-engine', workflowId: 'split-x', tableId: 'tbl-a'}),
      line(50, 'Query execution failed', {subsystem: 'sql-query-engine', sql: 'SELECT 1', errorCode: 'INTERNAL_ERROR'}),
      line(30, 'Heartbeat sent', {subsystem: 'raft'}),
    ].join('\n'));
    await writeFile(join(directory, 'core-seed.log'), Array.from({length: 200}, (_, index) =>
      line(50, 'Wait bound spent', {subsystem: 'partition', attempt: index, payload: 'x'.repeat(2_000)})).join('\n'));
    const {files} = summarizeCoreLogs(directory);
    const [application, seed] = files;
    assert.equal(application.file, 'core-application.log');
    assert.deepEqual({lines: application.lines, unparsed: application.unparsed, levels: application.levels},
      {lines: 7, unparsed: 1, levels: {info: 4, debug: 1, error: 1}});
    assert.deepEqual(application.firstKeyEvents.map(({msg}) => msg),
      ['Starting partition split', 'Managed split cutover applied', 'Query execution failed']);
    assert.equal(application.firstKeyEvents[2].sql, 'SELECT 1');
    assert.deepEqual(application.topMessages[0], {count: 2, message: 'info raft Heartbeat sent'});
    assert.equal(seed.keyEvents, 200);
    assert.deepEqual([seed.firstKeyEvents.length, seed.lastKeyEvents.length], [20, 40]);
    assert.equal(seed.lastKeyEvents.at(-1).attempt, 199);
    assert.ok(JSON.stringify(seed).length < 60_000, 'bounded summary');
  });
});

// ADR 0105 evidence. A scripted Core failure per Core transaction: at the n-th statement, at COMMIT
// ({commit: code}), or none.
function abortingRuntime(sqlite, contract, script) {
  return {openApplicationDatabase(options) {
    const database = sqlite.openApplicationDatabase(options);
    return Object.freeze({
      query: (...args) => database.query(...args),
      async transaction(work) {
        const step = script.shift() ?? null;
        let issued = 0;
        let callbackError = null;
        let aborted = false;
        const settled = {transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
          transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK, storageRetrySafe: true, rollbackError: null};
        try {
          return await database.transaction(async (transaction) => {
            let value;
            try {
              value = await work(Object.freeze({query: (...args) => {
                issued++;
                if (issued !== step) return transaction.query(...args);
                aborted = true;
                return Promise.reject(contract.createCoreError('TRANSACTION_CONFLICT', 'scripted', {
                  operation: 'query', provenance: CORE_PROVENANCE.SQL_STATEMENT}));
              }}));
            } catch (error) {
              callbackError = error;
              throw error;
            }
            if (step?.commit) throw new Error('scripted rollback');
            return value;
          });
        } catch (error) {
          if (aborted) throw contract.createCoreError('TRANSACTION_CONFLICT', 'scripted', {
            operation: 'query', provenance: CORE_PROVENANCE.SQL_STATEMENT, ...settled});
          if (!callbackError) throw contract.createCoreError(step.commit, 'scripted', {
            operation: 'commit', provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY, ...settled});
          throw contract.createCoreError('QUERY_FAILED', 'callback', {operation: 'transaction',
            provenance: CORE_PROVENANCE.APPLICATION_CALLBACK, ...settled, cause: callbackError,
            hasCallbackException: true, callbackException: callbackError});
        }
      },
    });
  }};
}

async function observedBackend(directory, body) {
  const observation = createCoreObservation(readCoreObservationSettings({[CORE_OBSERVATION_ENV.directory]: directory}));
  const sqlite = createSqliteApplicationRuntime();
  await sqlite.start();
  const contract = createCoreV044ErrorContract();
  const script = [];
  const hooks = {duringWait: null};
  try {
    const backend = new LagrangeBackend({
      runtime: observation.observeRuntime(abortingRuntime(sqlite, contract, script)), ownsRuntime: false,
      ApplicationDatabaseError: contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
      transactionRetryTiming: {now: () => 0, random: () => 0, wait: async () => { await hooks.duringWait?.(); }},
    });
    observation.observeBackend('witness', backend);
    await body({observation, backend, sqlite, script, hooks});
    await delay(0);
  } finally {
    await sqlite.stop();
  }
  return observation.publish();
}

test('the observer records each aborted call, its declaration, where Core refused it, and the stats per phase', async () => {
  await withDirectory(async (directory) => {
    const {sessions, phases} = await observedBackend(directory, async ({observation, backend, sqlite, script, hooks}) => {
      await backend.start();
      const raw = sqlite.openApplicationDatabase();
      const declared = {preconditionsStated: true};
      // One record and one event with every expectation stated, as a guarded creation writes them.
      const write = (key, version, revision, options, after = async () => {}) => backend.transaction(async (transaction) => {
        const stored = await transaction.put('things', key, {value: key}, {expectedVersion: version});
        await transaction.appendAtRevision('events', revision, {type: 'thing'});
        await after(transaction);
        return stored;
      }, options);
      const refused = {runtime: {openApplicationDatabase: () => ({query: async () => { throw new Error('none'); }})}};
      const [survived, ended] = observation.instrument([
        {name: 'survived', timeoutMs: 1_000, run: async () => {
          await write('calm', 0, 0, declared);
          script.push(2);
          assert.equal((await write('one', 0, 1, declared)).value, 'one');
        }},
        {name: 'ended', timeoutMs: 1_000, run: async () => {
          script.push(2);
          await assert.rejects(write('two', 0, 2), {code: 'TRANSACTION_CONFLICT'});
          script.push({commit: 'WRITE_CONFLICT'});
          await assert.rejects(write('two', 0, 2, declared), {code: 'WRITE_CONFLICT'});
          script.push(1);
          await assert.rejects(write('two', 0, 2, declared, (transaction) => transaction.get('things', 'one')),
            {code: 'TRANSACTION_CONFLICT'});
          script.push(2);
          hooks.duringWait = async () => { await raw.query('UPDATE lagrange_images_records SET version = version + 1'); };
          await assert.rejects(write('one', 1, 2, declared), {name: 'VersionConflictError'});
        }},
      ], () => null);
      await survived.run(refused);
      await ended.run(refused);
    });
    const aborted = (at, code = 'TRANSACTION_CONFLICT') => `${code} at ${at}`;
    const described = sessions.retriedCalls.map((call) => ({declared: call.preconditionsStated, committed: call.committed,
      attempts: call.attempts.map(({committed, aborted: abort}) => (committed ? 'committed' : `${abort.code} at ${abort.at}`))}));
    assert.deepEqual(described, [
      {declared: true, committed: true, attempts: [aborted('statement 2'), 'committed']},
      {declared: false, committed: false, attempts: [aborted('statement 2')]},
      {declared: true, committed: false, attempts: [aborted('COMMIT', 'WRITE_CONFLICT')]},
      {declared: true, committed: false, attempts: [aborted('statement 1'), aborted('callback', 'QUERY_FAILED')]},
      {declared: true, committed: false, attempts: [aborted('statement 2'), aborted('callback', 'QUERY_FAILED')]},
    ], 'a call settled by its first attempt is not listed');
    assert.deepEqual(sessions.declarations, {calls: 6, preconditionsStated: 5});
    const [rerun, , , unstated, changed] = sessions.retriedCalls;
    assert.deepEqual(rerun.attempts.map(({operations}) => operations),
      [{'put, version stated': 1}, {'put, version stated': 1, appendAtRevision: 1}]);
    assert.equal(unstated.attempts[1].aborted.callbackError.name, 'UnstatedPreconditionError');
    assert.equal(unstated.error.code, 'TRANSACTION_CONFLICT', 'the caller is told the first abort, not the rule');
    assert.deepEqual([changed.error.name, changed.error.expectedVersion, changed.error.actualVersion], ['VersionConflictError', 1, 2]);
    const stats = phases.map(({phase, state, witnessBackendRetries: [{backend, reruns, recovered, abandoned, recentAborts}]}) =>
      ({phase, state, backend, reruns, recovered, abandoned, repeatable: recentAborts.map(({repeatable}) => repeatable)}));
    assert.deepEqual(stats, [
      {phase: 'survived', state: 'passed', backend: 'witness', reruns: 1, recovered: 1, abandoned: 0, repeatable: [true]},
      // The WRITE_CONFLICT is not in the adapter's own list, only in the observer's.
      {phase: 'ended', state: 'passed', backend: 'witness', reruns: 3, recovered: 1, abandoned: 2, repeatable: [true, false, true, true]},
    ]);
  });
});

// The observer replaces `backend.transaction` on the instance the witness uses. If it dropped the
// second argument, the adapter would see no declaration and the retry would be off without a trace.
test('the declaration of the real createRecordsAtFrontier reaches the adapter through the observer', async () => {
  await withDirectory(async (directory) => {
    let runtime = null;
    const {sessions} = await observedBackend(directory, async ({backend, script}) => {
      runtime = await createRuntime({backend: {instance: backend}});
      await runtime.images.createImage({id: 'observed'});
      const frontier = await runtime.images.frontier('observed');
      script.push(2);
      const [shape] = await runtime.images.createRecordsAtFrontier('observed',
        [{kind: 'shape', id: 'observed-shape', slots: []}], frontier);
      assert.equal(shape._version, 1);
      assert.equal(await runtime.images.frontier('observed'), frontier + 1, 'published once');
      script.push(2);
      await assert.rejects(runtime.images.putShape('observed', {id: 'other-shape', slots: []}), {code: 'TRANSACTION_CONFLICT'});
      await runtime.close();
    });
    const [guarded, ordinary] = sessions.retriedCalls;
    assert.deepEqual([guarded.preconditionsStated, guarded.committed, guarded.attempts.length], [true, true, 2]);
    assert.ok(guarded.callSite.some((line) => line.includes('createRecordsAtFrontier')), guarded.callSite.join('; '));
    assert.deepEqual([ordinary.preconditionsStated, ordinary.committed, ordinary.attempts.length], [false, false, 1]);
    const [{reruns, recovered, recentAborts}] = sessions.retryStats;
    assert.deepEqual({reruns, recovered, repeatable: recentAborts.map(({repeatable}) => repeatable)},
      {reruns: 1, recovered: 1, repeatable: [true, false]});
  });
});
