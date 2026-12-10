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
