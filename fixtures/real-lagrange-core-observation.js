// DIAGNOSTIC ONLY (branch diagnostic/life-witness-core-observation-20261210; never merged). Narrow
// observations of Core topology and query routing for the application witness, so one CI run can
// establish whether a split occurred, whether its cutover completed, and whether the failing
// statement belonged to an explicit transaction. Nothing here decides, retries, waits for or
// changes anything the witness asserts: it reads Core-owned facts and records what Images itself
// issued.
//
// Off unless LAGRANGE_IMAGES_CORE_OBSERVATION_DIR names an absolute directory, and read only by the
// `application` mode of fixtures/real-lagrange-backend-process.js. The required lane never sets it.
// LAGRANGE_IMAGES_CORE_OBSERVATION_LOG_LEVEL is the one switch for the heavier part, Core's own
// verbosity, on all three Core processes (Core has one global level and no per-subsystem filter:
// src/logging/logging-service.js:109-120,260-275 at fdfeb23):
//   error  the lane's unchanged `logging.level: 'error'`; only the destination moves to a file.
//   info   `logging.level: 'info'`. Core then also PERSISTS info records into its replicated logs
//          table (persist level = console level, logging-service.js:118; lagrange-runtime-
//          startup.js:651-654), which is extra replicated write load during the workload.
//   debug  LAGRANGE_DEBUG_LOGS=true with `logging.level` unchanged: debug to the file, persistence
//          stays at 'error' (lagrange-runtime-startup.js:646-654). Largest file volume.
// Every Core process writes its pino output to <dir>/core-<role>.log through LAGRANGE_LOG_FILE
// (logging-service.js:165-177: a synchronous file destination, read from process.env at start).
// The Core transaction coordinator logs to `console` (distributed-transaction-coordinator.js:142),
// so its records stay on the processes' stderr exactly as before.
import {closeSync, mkdirSync, openSync, readSync, readdirSync, statSync, writeFileSync, writeSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {StringDecoder} from 'node:string_decoder';
import {LAGRANGE_IMAGE_TABLES} from '../src/backend/lagrange-schema.js';

export const CORE_OBSERVATION_ENV = Object.freeze({
  directory: 'LAGRANGE_IMAGES_CORE_OBSERVATION_DIR',
  logLevel: 'LAGRANGE_IMAGES_CORE_OBSERVATION_LOG_LEVEL',
});
const LOG_LEVELS = Object.freeze(['error', 'info', 'debug']);
const OBSERVATION_APPLICATION_ID = 'lagrange-images-core-observation';
const IMAGE_TABLE_NAMES = Object.freeze(Object.values(LAGRANGE_IMAGE_TABLES));
const IN_TABLES = IMAGE_TABLE_NAMES.map(() => '?').join(', ');
// Bounds chosen before the run: each read, the sampling cadence, and every list the summary keeps.
const LIMIT = Object.freeze({
  readMs: 4_000, sampleIntervalMs: 1_000, sampleChanges: 40, sampleErrors: 3, failures: 60, retriedCalls: 60,
  precedingStatements: 12, text: 160, metadata: 1_500, adminEntry: 1_200, participantsPerPartition: 4,
  participantPartitions: 4, transactions: 6, eventsHead: 20, eventsTail: 40, eventChars: 600, histogram: 25,
});
// Core records worth listing one by one (src/partition/partition-constants.js:450-470,620-665;
// src/query/query-constants.js:155,292,309,359-360; group-retirement and replica-removal records).
// Every error-level record is listed too; everything else is only counted. The debug-level
// "Evaluated split criteria" record (partition-split-merge-manager-core-methods.js:569) follows
// every write burst, so it is listed only when it decides to split.
const KEY_EVENT = /split|cutover|dissolution|retirement|no (?:active |leader )?service|partition service not found|query execution failed|query routing failed|replica removal|routing candidates|participant (?:retry|cleanup)/i;
const isKeyEvent = (record, message) => record?.level >= 50 || (KEY_EVENT.test(message) &&
  (message !== 'Evaluated split criteria' || record.shouldSplit === true));
const EVENT_FIELDS = Object.freeze([
  'workflowId', 'partitionId', 'sourcePartitionId', 'tableId', 'tableName', 'targetVersion', 'targetPartitionIds',
  'leftPartitionId', 'rightPartitionId', 'dissolvedReplicaIds', 'unacknowledgedReplicaIds', 'ackStatus', 'phase',
  'sizeBytes', 'queriesPerMinute', 'shouldSplit', 'transactionId', 'stage', 'attempt', 'wait', 'scope',
  'lastObserved', 'code', 'errorCode', 'error', 'sql', 'sessionId',
]);
const PINO_LEVEL = Object.freeze({10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal'});

export function readCoreObservationSettings(environment = process.env) {
  const directory = environment[CORE_OBSERVATION_ENV.directory];
  if (!directory) return null;
  if (!isAbsolute(directory)) throw new TypeError(`${CORE_OBSERVATION_ENV.directory} must be an absolute directory`);
  const logLevel = environment[CORE_OBSERVATION_ENV.logLevel] || 'error';
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new TypeError(`${CORE_OBSERVATION_ENV.logLevel} must be one of ${LOG_LEVELS.join(', ')}`);
  }
  mkdirSync(directory, {recursive: true});
  return Object.freeze({directory, logLevel});
}

export function coreLogPath({directory}, role) {
  return join(directory, `core-${role}.log`);
}

// ---- Bounded, never-throwing reads ----

function text(value, limit = LIMIT.text) {
  const string = String(value);
  return string.length > limit ? `${string.slice(0, limit)}...(${string.length})` : string;
}

function describeError(error) {
  return text(`${error?.code ?? error?.name ?? 'Error'}: ${error?.message ?? error}`, 300);
}

// One cell of a Core row, made JSON-safe and short.
function cell(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return `<${value.length} bytes>`;
  if (typeof value === 'string') return text(value);
  return value ?? null;
}

function project(row, columns) {
  return Object.fromEntries(columns.map((column) => [column, cell(row?.[column])]));
}

async function bounded(operation, timeoutMs = LIMIT.readMs) {
  let timer = null;
  const pending = Promise.resolve().then(operation);
  try {
    return await Promise.race([
      pending.then((value) => ({ok: true, value}), (error) => ({ok: false, error: describeError(error)})),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ok: false, error: `no answer within ${timeoutMs} ms (left pending)`}), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ---- What Images issued: a pass-through session observer ----

// The public fields of Core's ApplicationDatabaseError (src/query/application-database-error.js:
// 12-27; no transaction id, partition id or partition version is exposed there).
export function publicErrorFields(error) {
  if (!error || typeof error !== 'object') return {thrown: text(error)};
  const nested = (value) => (value && typeof value === 'object' ?
    {name: value.name ?? null, code: value.code ?? null, message: value.message == null ? null : text(value.message, 300)} :
    value ?? null);
  return {
    name: error.name ?? null, code: error.code ?? null, message: text(error.message, 500),
    deferred: error.deferred ?? null, operation: error.operation ?? null, retryAfterMs: error.retryAfterMs ?? null,
    // Core v0.4.4 outcome fields (null before that contract).
    provenance: error.provenance ?? null, transactionOutcome: error.transactionOutcome ?? null,
    transactionSettlement: error.transactionSettlement ?? null, storageRetrySafe: error.storageRetrySafe ?? null,
    context: error.context ?? null, cause: nested(error.cause), rollbackError: nested(error.rollbackError),
  };
}

// Name, code and the backend contract's conflict fields of what a transaction callback rejected with.
function describeCallbackError(error) {
  if (!error || typeof error !== 'object') return {name: null, message: text(error)};
  const described = {name: error.name ?? null, code: error.code ?? null, message: text(error.message, 300)};
  for (const field of ['collection', 'key', 'expectedVersion', 'actualVersion', 'stream', 'expectedRevision', 'actualRevision']) {
    if (error[field] !== undefined) described[field] = cell(error[field]);
  }
  return described;
}

function statementOf(args) {
  const [sql, params] = args;
  const first = Array.isArray(params) ? params[0] : undefined;
  return {sql: text(sql, 200), firstParam: first === undefined ? null : cell(first)};
}

// Wraps only the session the witness's attached Images runtime opens. Every call goes to the same
// Core method with the same arguments and returns the very promise Core returned; the observer only
// counts and remembers failures. It tells a single query from a statement inside an explicit
// transaction(), which Core's public error cannot (it carries no transaction identity).
export function createSessionObserver() {
  const counts = {singleQueries: 0, transactions: 0, transactionStatements: 0,
    failedSingleQueries: 0, failedTransactions: 0, failedTransactionStatements: 0};
  const failures = [];
  let failuresDropped = 0;
  let inFlight = 0;
  // ADR 0105 evidence: every public transaction() call of an attached backend that was not settled by
  // a first committed attempt, with its attempts. `opening` is the Core transaction whose callback is
  // being entered: the adapter calls its caller's work synchronously there, which links the two.
  const backends = [];
  const retriedCalls = [];
  let retriedCallsDropped = 0;
  let opening = null;
  // ADR 0105 `preconditionsStated`, as the observed calls carried it into the adapter.
  const declarations = {calls: 0, preconditionsStated: 0};
  const transactionsByOrdinal = new Map();
  const note = (record) => {
    if (failures.length < LIMIT.failures) failures.push(record);
    else failuresDropped++;
  };
  function observe(call, onFailure) {
    let promise;
    try {
      promise = call();
    } catch (error) {
      onFailure(error);
      throw error;
    }
    inFlight++;
    Promise.resolve(promise).then(() => { inFlight--; }, (error) => {
      inFlight--;
      onFailure(error);
    });
    return promise;
  }

  function observeDatabase(database) {
    return Object.freeze({
      query(...args) {
        counts.singleQueries++;
        const startedAt = performance.now();
        return observe(() => database.query(...args), (error) => {
          counts.failedSingleQueries++;
          note({at: new Date().toISOString(), kind: 'single query (no explicit transaction)', ...statementOf(args),
            elapsedMs: Math.round(performance.now() - startedAt), error: publicErrorFields(error)});
        });
      },
      transaction(work, ...rest) {
        const ordinal = ++counts.transactions;
        const startedAt = performance.now();
        const statements = [];
        let failed = null;
        // What the adapter's callback rejected with. The re-run guard's UnseenReadError ends an
              // What the adapter's callback rejected with. The rule's UnstatedPreconditionError ends a re-run
        // without reaching the caller, so only this shows that it did.
        let callbackError = null;
        const enter = (scoped, more) => {
          const outer = opening;
          opening = ordinal;
          try {
            const answer = work(scoped, ...more);
            Promise.resolve(answer).catch((error) => { callbackError = describeCallbackError(error); });
            return answer;
          } finally {
            opening = outer;
          }
        };
        return observe(() => database.transaction((transaction, ...more) => enter(Object.freeze({
          query(...args) {
            counts.transactionStatements++;
            statements.push(text(args[0], 80));
            const index = statements.length;
            const statementStartedAt = performance.now();
            return observe(() => transaction.query(...args), (error) => {
              counts.failedTransactionStatements++;
              failed ??= {index, error};
              note({at: new Date().toISOString(), kind: 'statement inside an explicit transaction()',
                transaction: ordinal, statement: index, ...statementOf(args),
                elapsedMs: Math.round(performance.now() - statementStartedAt),
                transactionElapsedMs: Math.round(performance.now() - startedAt),
                precedingStatements: statements.slice(0, index - 1).slice(-LIMIT.precedingStatements),
                error: publicErrorFields(error)});
            });
          },
        }), more), ...rest), (error) => {
          counts.failedTransactions++;
          const record = {at: new Date().toISOString(), kind: 'explicit transaction() rejected', transaction: ordinal,
            statementsIssued: statements.length, failedStatement: failed?.index ?? null,
            sameErrorObjectAsFailedStatement: failed ? failed.error === error : null,
            elapsedMs: Math.round(performance.now() - startedAt), callbackError, error: publicErrorFields(error)};
          note(record);
          transactionsByOrdinal.set(ordinal, record);
        });
      },
    });
  }

  // What one run of a callback asked of its transaction, in the terms of ADR 0105's rule: puts that
  // state a version and those that do not, appends, and the callback's own reads. Each call is passed
  // on with the same arguments and answers the very promise the adapter returned.
  function observeOperations(transaction, operations) {
    const observed = {...transaction};
    for (const [name, method] of Object.entries(transaction)) {
      if (typeof method !== 'function') continue;
      observed[name] = (...args) => {
        const kind = name !== 'put' ? name : `put, version ${args[3]?.expectedVersion === undefined ? 'NOT stated' : 'stated'}`;
        operations[kind] = (operations[kind] ?? 0) + 1;
        return method(...args);
      };
    }
    return Object.freeze(observed);
  }

  // The Images frames above this call. Held as an Error; its text is built only for a listed call.
  function captureCaller() {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 30;
    try { return new Error('call site'); } finally { Error.stackTraceLimit = limit; }
  }
  const callSite = ({stack}) => String(stack).split('\n').slice(1)
    .filter((line) => /\/(?:src|fixtures|test)\//.test(line) && !/real-lagrange-core-observation\.js|\/\.integration\//.test(line))
    .map((line) => line.trim().replace(/^at /, '').replace(/file:\/\/\S*?\/(?=(?:src|fixtures|test)\/)/, ''));

  // Pass-through on one attached backend: `put` and `append` go through `this.transaction`, so they
  // are seen too. The caller's work gets the same arguments, and the caller the same promise.
  function observeBackend(label, backend) {
    const transaction = backend.transaction;
    backends.push({label, backend});
    backend.transaction = function observedTransaction(work, ...rest) {
      const startedAt = performance.now();
      const startedWall = Date.now();
      const attempts = [];
      const caller = captureCaller();
      // The options travel on untouched in `rest`: dropping them would silently turn the retry off.
      const preconditionsStated = rest[0]?.preconditionsStated === true;
      declarations.calls++;
      if (preconditionsStated) declarations.preconditionsStated++;
      const entered = typeof work === 'function' ? (transactionView, ...args) => {
        const operations = {};
        attempts.push({transaction: opening, sinceCallMs: Math.round(performance.now() - startedAt), operations});
        return work(observeOperations(transactionView, operations), ...args);
      } : work;
      const promise = transaction.call(this, entered, ...rest);
      const settle = (committed, error) => {
        if (committed && attempts.length <= 1) return;
        if (retriedCalls.length >= LIMIT.retriedCalls) { retriedCallsDropped++; return; }
        retriedCalls.push({backend: label, startedAt: new Date(startedWall).toISOString(),
          elapsedMs: Math.round(performance.now() - startedAt), committed, preconditionsStated,
          callSite: callSite(caller), attempts,
          error: committed ? null : {...publicErrorFields(error), ...describeCallbackError(error)}});
      };
      promise.then(() => settle(true), (error) => settle(false, error));
      return promise;
    };
  }

  const retryStats = () => backends.map(({label, backend}) => ({backend: label, ...backend.transactionRetryStats()}));

  return {
    observeBackend,
    retryStats,
    observeRuntime(runtime) {
      return Object.freeze({
        openApplicationDatabase: (options) => observeDatabase(runtime.openApplicationDatabase(options)),
        start: (...args) => runtime.start(...args),
        stop: (...args) => runtime.stop(...args),
      });
    },
    summary() {
      return {scope: 'sessions opened by the witness\'s attached Images runtimes (target-image onwards)',
        counts: {...counts}, declarations: {...declarations}, inFlight, failures, failuresDropped,
        retriedCalls: retriedCalls.map((call) => ({...call, attempts: call.attempts.map((attempt) => {
          const aborted = transactionsByOrdinal.get(attempt.transaction) ?? null;
          return {...attempt, committed: aborted === null && call.committed, aborted: aborted && {time: aborted.at,
            elapsedMs: aborted.elapsedMs, statementsIssued: aborted.statementsIssued, failedStatement: aborted.failedStatement,
            // No statement failed and the callback did not reject: Core refused the COMMIT.
            at: aborted.failedStatement !== null ? `statement ${aborted.failedStatement}`
              : (aborted.callbackError === null ? 'COMMIT' : 'callback'), operation: aborted.error.operation,
            callbackError: aborted.callbackError, code: aborted.error.code, provenance: aborted.error.provenance,
            transactionOutcome: aborted.error.transactionOutcome, transactionSettlement: aborted.error.transactionSettlement,
            storageRetrySafe: aborted.error.storageRetrySafe}};
        })})), retriedCallsDropped, retryStats: retryStats()};
    },
  };
}

// ---- Core-owned topology facts, read through a separate public application session ----

const TABLE_COLUMNS = Object.freeze(['table_id', 'table_name', 'partition_count', 'active_partition_version',
  'pending_partition_version', 'partition_transition_state', 'partition_transition_generation', 'updated_at']);
const PARTITION_COLUMNS = Object.freeze(['partition_id', 'table_id', 'table_name', 'partition_key_start',
  'partition_key_end', 'partition_version', 'split_descriptor_attempt', 'state', 'leader_node_id', 'leader_term',
  'size_bytes', 'updated_at']);
const SERVICE_COLUMNS = Object.freeze(['service_id', 'node_id', 'partition_id', 'replica_id', 'raft_role', 'status',
  'previous_state', 'trigger_reason', 'error_message', 'updated_at']);
const PARTICIPANT_COLUMNS = Object.freeze(['participant_id', 'transaction_id', 'partition_id', 'status',
  'last_error', 'created_at', 'updated_at']);
const TRANSACTION_COLUMNS = Object.freeze(['transaction_id', 'session_id', 'status', 'transaction_epoch',
  'transaction_mode', 'participant_set_state', 'commit_mode', 'decision', 'created_at', 'updated_at']);
// partition_transition_metadata keys (src/partition/partition-constants.js:285-318).
const METADATA_KEYS = Object.freeze(['workflowId', 'sourcePartitionId', 'targetPartitionIds', 'siblingPartitionIds',
  'targetPartitionVersion', 'workflowAttempt', 'cutoverAppliedAt', 'failure', 'participants', 'postCutoverIncidents']);

function summarizeMetadata(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const picked = Object.fromEntries(METADATA_KEYS.filter((key) => key in parsed).map((key) => [key, parsed[key]]));
    return text(JSON.stringify(picked), LIMIT.metadata);
  } catch {
    return text(raw, LIMIT.metadata);
  }
}

// A compact, comparable line per row for the sampled timeline.
const tableLine = (row) => `${row.table_name} ${row.table_id} active=${row.active_partition_version} ` +
  `pending=${row.pending_partition_version} transition=${row.partition_transition_state} ` +
  `generation=${row.partition_transition_generation} partitions=${row.partition_count}`;
const partitionLine = (row) => `${row.partition_id} v${row.partition_version} ${row.state} ` +
  `leader=${row.leader_node_id}@${row.leader_term} attempt=${row.split_descriptor_attempt}`;

export function createTopologyObserver({runtime, adminPort = null}) {
  let database = null;
  const seenPartitions = new Set();
  const splitSources = new Set();
  const tableIds = new Set();
  const snapshots = [];
  const sampling = {intervalMs: LIMIT.sampleIntervalMs, samples: 0, skipped: 0, failures: 0, errors: [],
    changes: [], changesDropped: 0, startedAt: null, stoppedAt: null};
  let lastKey = null;
  let timer = null;
  let inFlight = false;
  const session = () => (database ??= runtime.openApplicationDatabase({applicationId: OBSERVATION_APPLICATION_ID}));

  async function read(sql, params, columns) {
    const startedAt = performance.now();
    const settled = await bounded(() => session().query(sql, params));
    const ms = Math.round(performance.now() - startedAt);
    if (!settled.ok) return {error: settled.error, ms};
    const rows = Array.isArray(settled.value?.rows) ? settled.value.rows : [];
    return {rows: rows.map((row) => project(row, columns)), raw: rows, ms};
  }

  const readTables = (withMetadata) => read(
    `SELECT ${[...TABLE_COLUMNS, ...(withMetadata ? ['partition_transition_metadata'] : [])].join(', ')} ` +
    `FROM tables WHERE table_name IN (${IN_TABLES})`, IMAGE_TABLE_NAMES, TABLE_COLUMNS);
  const readPartitions = () => read(`SELECT ${PARTITION_COLUMNS.join(', ')} FROM partitions ` +
    `WHERE table_name IN (${IN_TABLES})`, IMAGE_TABLE_NAMES, PARTITION_COLUMNS);

  function remember(tables, partitions) {
    for (const row of tables.rows ?? []) if (row.table_id) tableIds.add(row.table_id);
    for (const row of partitions.rows ?? []) if (row.partition_id) seenPartitions.add(row.partition_id);
  }

  async function sampleOnce() {
    const [tables, partitions] = await Promise.all([readTables(false), readPartitions()]);
    remember(tables, partitions);
    sampling.samples++;
    if (tables.error || partitions.error) {
      sampling.failures++;
      if (sampling.errors.length < LIMIT.sampleErrors) {
        sampling.errors.push({at: new Date().toISOString(), tables: tables.error ?? null, partitions: partitions.error ?? null});
      }
      return;
    }
    const state = {
      tables: tables.rows.map(tableLine).sort(),
      partitions: partitions.rows.map(partitionLine).sort(),
    };
    const key = JSON.stringify(state);
    if (key === lastKey) return;
    lastKey = key;
    if (sampling.changes.length < LIMIT.sampleChanges) sampling.changes.push({at: new Date().toISOString(), ...state});
    else sampling.changesDropped++;
  }

  async function readAdminPlacement() {
    if (!adminPort || tableIds.size === 0) return null;
    // The node's own admin listener (configured by admin.websocketPort, bound to 127.0.0.1):
    // node-local placement built from this node's system-table cache, the cache delivery resolves
    // candidates from (src/admin/admin-control-snapshot-local-diagnostics-methods.js:483-540).
    const settled = await bounded(async () => {
      const response = await fetch(`http://127.0.0.1:${adminPort}/api/admin/diagnostics/partitions?view=placement`,
        {signal: AbortSignal.timeout(LIMIT.readMs)});
      return {status: response.status, body: await response.json()};
    });
    if (!settled.ok) return {error: settled.error};
    const {status, body} = settled.value;
    const ours = Object.entries(body?.partitionsById ?? {})
      .filter(([id]) => [...tableIds].some((tableId) => id.startsWith(`${tableId}-`)))
      .map(([id, entry]) => [id, text(JSON.stringify(entry), LIMIT.adminEntry)]);
    return {status, nodeId: body?.nodeId ?? null, capturedAt: body?.capturedAt ?? null,
      partitionCount: body?.partitionCount ?? null, partitionsById: Object.fromEntries(ours)};
  }

  // A point-in-time reading at a phase boundary. Never throws; every read is bounded.
  async function snapshot(label, {failure = false} = {}) {
    const startedAt = performance.now();
    const record = {label, at: new Date().toISOString()};
    try {
      const [tables, partitions] = await Promise.all([readTables(true), readPartitions()]);
      remember(tables, partitions);
      record.tables = tables.error ? {error: tables.error} : tables.rows.map((row, index) => ({
        ...row, partition_transition_metadata: summarizeMetadata(tables.raw[index]?.partition_transition_metadata),
      }));
      record.partitions = partitions.error ? {error: partitions.error} : partitions.rows;
      for (const row of tables.raw ?? []) {
        try {
          const source = JSON.parse(row.partition_transition_metadata ?? 'null')?.sourcePartitionId;
          if (typeof source === 'string') splitSources.add(source);
        } catch {}
      }
      const ids = [...seenPartitions];
      const present = new Set((partitions.rows ?? []).map((row) => row.partition_id));
      const [services, admin] = await Promise.all([
        ids.length ? read(`SELECT ${SERVICE_COLUMNS.join(', ')} FROM services WHERE partition_id IN ` +
          `(${ids.map(() => '?').join(', ')})`, ids, SERVICE_COLUMNS) : null,
        readAdminPlacement(),
      ]);
      record.services = services === null ? null : (services.error ? {error: services.error} : services.rows);
      record.applicationNodeCache = admin;
      if (failure) {
        // Participants on partitions Core names as a split source, or that left `partitions`:
        // which transaction, which status, and (from sql_transactions) EXPLICIT or AUTOCOMMIT.
        const suspects = ids.filter((id) => splitSources.has(id) || !present.has(id)).slice(0, LIMIT.participantPartitions);
        const participants = await Promise.all(suspects.map((id) => read(
          `SELECT ${PARTICIPANT_COLUMNS.join(', ')} FROM sql_transaction_participants WHERE partition_id = ? ` +
          `ORDER BY updated_at DESC LIMIT ${LIMIT.participantsPerPartition}`, [id], PARTICIPANT_COLUMNS)));
        record.participants = Object.fromEntries(suspects.map((id, index) => [id,
          participants[index].error ? {error: participants[index].error} : participants[index].rows]));
        const transactionIds = [...new Set(participants.flatMap(({rows = []}) => rows.map((row) => row.transaction_id))
          .filter(Boolean))].slice(0, LIMIT.transactions);
        if (transactionIds.length) {
          const transactions = await read(`SELECT ${TRANSACTION_COLUMNS.join(', ')} FROM sql_transactions WHERE ` +
            `transaction_id IN (${transactionIds.map(() => '?').join(', ')})`, transactionIds, TRANSACTION_COLUMNS);
          record.transactions = transactions.error ? {error: transactions.error} : transactions.rows;
        }
      }
    } catch (error) {
      record.observationError = describeError(error);
    }
    record.elapsedMs = Math.round(performance.now() - startedAt);
    snapshots.push(record);
    return record;
  }

  return {
    snapshot,
    startSampling() {
      if (timer) return;
      sampling.startedAt = new Date().toISOString();
      timer = setInterval(() => {
        // One sample at a time: a slow read skips ticks instead of piling up reads on Core.
        if (inFlight) {
          sampling.skipped++;
          return;
        }
        inFlight = true;
        sampleOnce().catch((error) => {
          sampling.failures++;
          if (sampling.errors.length < LIMIT.sampleErrors) sampling.errors.push({at: new Date().toISOString(), error: describeError(error)});
        }).finally(() => { inFlight = false; });
      }, LIMIT.sampleIntervalMs);
      timer.unref?.();
    },
    stopSampling() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      sampling.stoppedAt = new Date().toISOString();
    },
    summary() {
      return {readsThrough: `public openApplicationDatabase({applicationId: '${OBSERVATION_APPLICATION_ID}'}) on the application node`,
        snapshots, sampling, seenPartitionIds: [...seenPartitions], splitSourcesNamedByCore: [...splitSources]};
    },
  };
}

// ---- Core's own records, from the per-process log files ----

function forEachLineSync(path, visit) {
  const descriptor = openSync(path, 'r');
  const decoder = new StringDecoder('utf8');
  const buffer = Buffer.allocUnsafe(1 << 20);
  let carry = '';
  try {
    for (;;) {
      const read = readSync(descriptor, buffer, 0, buffer.length, null);
      if (read === 0) break;
      const lines = (carry + decoder.write(buffer.subarray(0, read))).split('\n');
      carry = lines.pop();
      for (const line of lines) visit(line);
    }
    carry += decoder.end();
    if (carry) visit(carry);
  } finally {
    closeSync(descriptor);
  }
}

function eventOf(record, role) {
  const event = {t: record.time ?? null, node: role, level: PINO_LEVEL[record.level] ?? record.level,
    subsystem: record.subsystem ?? null, msg: record.msg ?? null};
  for (const field of EVENT_FIELDS) if (record[field] !== undefined) event[field] = record[field];
  const encoded = JSON.stringify(event);
  return encoded.length <= LIMIT.eventChars ? event : {...event, truncated: text(encoded, LIMIT.eventChars)};
}

// Synchronous, so it also runs from an 'exit' handler after a phase watchdog ends the process.
export function summarizeCoreLogs(directory) {
  const startedAt = performance.now();
  let names = [];
  try {
    names = readdirSync(directory).filter((name) => /^core-.+\.log$/.test(name)).sort();
  } catch (error) {
    return {error: describeError(error)};
  }
  const files = names.map((name) => {
    const role = name.slice('core-'.length, -'.log'.length);
    const path = join(directory, name);
    const file = {file: name, bytes: statSync(path).size, lines: 0, unparsed: 0, levels: {}, keyEvents: 0,
      firstKeyEvents: [], lastKeyEvents: []};
    const histogram = new Map();
    forEachLineSync(path, (line) => {
      if (!line) return;
      file.lines++;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        file.unparsed++;
        return;
      }
      const level = PINO_LEVEL[record?.level] ?? String(record?.level);
      file.levels[level] = (file.levels[level] ?? 0) + 1;
      const message = typeof record?.msg === 'string' ? record.msg : '';
      const key = `${level} ${record?.subsystem ?? '-'} ${message.slice(0, 100)}`;
      if (histogram.has(key) || histogram.size < 5_000) histogram.set(key, (histogram.get(key) ?? 0) + 1);
      if (!isKeyEvent(record, message)) return;
      file.keyEvents++;
      const event = eventOf(record, role);
      if (file.firstKeyEvents.length < LIMIT.eventsHead) file.firstKeyEvents.push(event);
      else {
        file.lastKeyEvents.push(event);
        if (file.lastKeyEvents.length > LIMIT.eventsTail) file.lastKeyEvents.shift();
      }
    });
    file.topMessages = [...histogram.entries()].sort((left, right) => right[1] - left[1])
      .slice(0, LIMIT.histogram).map(([message, count]) => ({count, message}));
    return file;
  });
  return {directory, files, elapsedMs: Math.round(performance.now() - startedAt)};
}

// ---- The witness-facing composition ----

// Answers null when the observation is off, so the caller composes nothing.
export function createCoreObservation(settings) {
  if (!settings) return null;
  const sessions = createSessionObserver();
  let topology = null;
  let published = null;
  // Wall-clock bounds of each phase, with the adapter's retry counters as the phase ended or failed.
  const phases = [];
  const topologyFor = (backend, adminPort) => (topology ??= createTopologyObserver({runtime: backend.runtime, adminPort}));

  function summarize() {
    return {
      schema: 'images-core-observation/v1',
      scope: 'diagnostic only; reads Core-owned facts and records what Images issued; changes no witness assertion, budget or outcome',
      settings: {...settings, coreLogFiles: ['seed', 'joiner', 'application'].map((role) => coreLogPath(settings, role))},
      phases,
      sessions: sessions.summary(),
      topology: topology?.summary() ?? null,
      coreLogs: summarizeCoreLogs(settings.directory),
    };
  }

  function publishOnce() {
    if (published) return published;
    published = summarize();
    try {
      writeFileSync(join(settings.directory, 'summary.json'), `${JSON.stringify(published, null, 2)}\n`);
    } catch {}
    return published;
  }

  // A phase watchdog ends the process with process.exit(124); the summary is still written.
  process.on('exit', () => {
    if (published) return;
    const summary = publishOnce();
    try {
      writeSync(2, `${JSON.stringify({proof: 'application', stage: 'core-observation', at: new Date().toISOString(),
        exitPath: true, ...summary})}\n`);
    } catch {}
  });

  return {
    settings,
    // Input for composeCoreFormation: the nodes' logging level and each Core process's environment.
    formation: Object.freeze({
      logLevel: settings.logLevel === 'info' ? 'info' : null,
      environmentFor: (role) => ({
        LAGRANGE_LOG_FILE: coreLogPath(settings, role),
        ...(settings.logLevel === 'debug' ? {LAGRANGE_DEBUG_LOGS: 'true'} : {}),
      }),
    }),
    observeRuntime: sessions.observeRuntime,
    observeBackend: sessions.observeBackend,
    // Same names, budgets and order; each run only gains bounded reads around it. Before
    // target-image, after it passes, and after any failed phase: a snapshot. During target-image:
    // the sampled timeline. adminPort may be a function: the port is known only after setup.
    instrument(scenarios, adminPort = null) {
      return scenarios.map(({name, timeoutMs, run}) => ({name, timeoutMs, async run(backend) {
        const observer = topologyFor(backend, typeof adminPort === 'function' ? adminPort() : adminPort);
        if (name === 'target-image') {
          await observer.snapshot('before target-image');
          observer.startSampling();
        }
        let value;
        const phase = {phase: name, startedAt: new Date().toISOString(), endedAt: null, state: 'running'};
        phases.push(phase);
        const endPhase = (state) => Object.assign(phase, {state, endedAt: new Date().toISOString(),
          laneBackendRetries: backend.transactionRetryStats?.() ?? null, witnessBackendRetries: sessions.retryStats()});
        try {
          value = await run(backend);
          endPhase('passed');
        } catch (error) {
          endPhase('failed');
          observer.stopSampling();
          await observer.snapshot(`${name} failed`, {failure: true});
          throw error;
        } finally {
          observer.stopSampling();
        }
        if (name === 'target-image') await observer.snapshot('after target-image passed');
        return value;
      }}));
    },
    publish: publishOnce,
  };
}
