import {
  PUBLICATION_NON_COMMIT_SETTLEMENT,
  StreamRevisionConflictError,
  VersionConflictError,
  assertAppendRevision,
} from './backend-contract.js';
import {utf8DecodeLossy} from '../support/portable-bytes.js';
import {
  LAGRANGE_IMAGE_SCHEMA,
  LAGRANGE_IMAGE_TABLES,
  collectionRecord,
  collectionScanRange,
  eventId,
  streamRoute,
} from './lagrange-schema.js';

function cloneWithout(value, field) {
  const cloned = structuredClone(value);
  if (!cloned || typeof cloned !== 'object' || Array.isArray(cloned)) {
    throw new TypeError('backend values and events must be records');
  }
  delete cloned[field];
  return cloned;
}

function encodePayload(value, field) {
  const encoded = JSON.stringify(cloneWithout(value, field));
  if (encoded === undefined) throw new TypeError('backend value is not JSON encodable');
  return encoded;
}

function decodePayload(payload) {
  // A Node Buffer is a Uint8Array, so the portable decoder covers it; the lossy decode keeps
  // Buffer's own `toString('utf8')` substitution behaviour for the bytes a session may hand back.
  const source = payload instanceof Uint8Array ? utf8DecodeLossy(payload) : payload;
  if (typeof source !== 'string') throw new TypeError('stored payload must be text');
  return JSON.parse(source);
}

function rows(result) {
  return Array.isArray(result?.rows) ? result.rows : [];
}

function changed(result) {
  const count = result?.affectedRows ?? result?.rowCount ?? result?.changes ?? result?.count;
  return Number.isInteger(count) ? count > 0 : rows(result).length > 0;
}

function storedRecord(row) {
  return {...decodePayload(row.payload), _version: Number(row.version)};
}

function storedEvent(row) {
  return {...decodePayload(row.payload), revision: Number(row.revision)};
}

function assertWork(work) {
  if (typeof work !== 'function') throw new TypeError('backend transaction work must be a function');
}

function readOwnData(source, property) {
  if (source === null || typeof source !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, property);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

// Authenticate a Core v0.4.4 `ApplicationDatabaseError` exclusively through the
// public Core exports wired into `LagrangeBackend`:
//   - genuine instance of `ApplicationDatabaseError`, frozen as Core freezes it;
//   - Core's public `recoverApplicationCallbackError(error)` accepts its Core
//     vault branding (any return other than `reason === 'not_core_error'`).
// Forged plain objects, copied-field clones, prototype-manipulated objects,
// proxies, and caller-constructed `new ApplicationDatabaseError(...)` all fail
// Core's private vault check and return `null` here. Zero legacy fallback.
function inspectCoreError(backend, error) {
  if (
    error === null ||
    typeof error !== 'object' ||
    typeof backend.ApplicationDatabaseError !== 'function' ||
    typeof backend.recoverApplicationCallbackError !== 'function' ||
    !(error instanceof backend.ApplicationDatabaseError) ||
    !Object.isFrozen(error)
  ) {
    return null;
  }
  const recovery = backend.recoverApplicationCallbackError(error);
  if (!recovery || typeof recovery !== 'object') return null;
  if (recovery.recovered === true) return recovery;
  if (recovery.recovered === false && recovery.reason !== 'not_core_error') return recovery;
  return null;
}

// ADR 0105. When, how often and how long after a failed transaction its whole callback is run
// again. Fixed here: no option, environment variable or caller changes them.
// One entry per re-run, so three attempts at most. Each wait is drawn from the upper half of its
// entry, so that together they can outlast a Core leader election (1 to 3 s by default).
const RETRY_WAIT_CEILINGS_MS = Object.freeze([500, 3_000]);
// A re-run starts only if the time since the first attempt began, its wait included, fits.
const RETRY_WINDOW_MS = 10_000;
// Core's codes for a failure it could not type. They stay visible even after a clean rollback.
const UNTYPED_CORE_FAILURES = new Set(['INTERNAL_ERROR', 'QUERY_FAILED']);
// Where Core says the failure lies with what it was asked, not with the state it met.
const CALLER_FAILURE_PROVENANCES = new Set(['application_callback', 'transaction_admission']);
const RECENT_ABORTS_KEPT = 20;

const REAL_RETRY_TIMING = Object.freeze({
  now: () => performance.now(),
  random: () => Math.random(),
  wait: (ms, ended) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    ended.then(() => { clearTimeout(timer); resolve(); });
  }),
});

// ADR 0105. What the attempts of one `transaction()` call have read, so that a re-run cannot write
// over work the call never saw. Core refuses a write that lost to another writer; run again without
// this, the same write would read the winner's version and replace its committed record, and both
// callers would be told they succeeded. So in a re-run the first read of a record must find the
// version the first attempt found, and a read the first attempt did not get to, or whose answer is
// not one record version, refuses the attempt. A put that states its version needs none of this.
class RerunGuard {
  #seen = new Map();
  #touched = new Set();
  #rerun = false;
  // False once an attempt has read something a re-run could not compare.
  repeatable = true;
  // Why this attempt must not commit, whatever its callback makes of the error it was given.
  refusal = null;

  startRerun() {
    this.#rerun = true;
    this.#touched = new Set();
  }

  sawRecord(collection, key, version) {
    const record = JSON.stringify([collection, key]);
    if (this.#touched.has(record)) return;
    this.#touched.add(record);
    if (!this.#rerun) {
      this.#seen.set(record, version);
    } else if (!this.#seen.has(record)) {
      this.#refuse(new UnseenReadError());
    } else if (this.#seen.get(record) !== version) {
      this.#refuse(new VersionConflictError({
        collection, key, expectedVersion: this.#seen.get(record), actualVersion: version,
      }));
    }
  }

  statedVersion(collection, key) {
    this.#touched.add(JSON.stringify([collection, key]));
  }

  readsMoreThanOneRecord() {
    if (this.#rerun) this.#refuse(new UnseenReadError());
    this.repeatable = false;
  }

  #refuse(error) {
    this.refusal ??= error;
    throw this.refusal;
  }
}

// Never reaches a caller: it ends a re-run, and the earlier attempt's rejection is surfaced.
class UnseenReadError extends Error {
  constructor() {
    super('a re-run transaction read something its first attempt had not');
    this.name = 'UnseenReadError';
  }
}

async function selectRecord(database, target) {
  const result = await database.query(
    `SELECT version, payload FROM ${target.table} WHERE id = ?`,
    [target.id],
  );
  return rows(result)[0] ?? null;
}

async function putRecord(database, collection, key, value, {expectedVersion} = {}, guard) {
  const target = collectionRecord(collection, key);
  const current = await selectRecord(database, target);
  const actualVersion = current ? Number(current.version) : 0;
  if (expectedVersion === undefined) guard.sawRecord(collection, key, actualVersion);
  else guard.statedVersion(collection, key);
  if (expectedVersion !== undefined && expectedVersion !== actualVersion) {
    throw new VersionConflictError({collection, key, expectedVersion, actualVersion});
  }

  const version = actualVersion + 1;
  const payload = encodePayload(value, '_version');
  if (!current) {
    await database.query(
      `INSERT INTO ${target.table} (id, record_key, version, payload) VALUES (?, ?, ?, ?)`,
      [target.id, target.recordKey, version, payload],
    );
  } else {
    const result = await database.query(
      `UPDATE ${target.table} SET payload = ?, version = ? WHERE id = ? AND version = ?`,
      [payload, version, target.id, actualVersion],
    );
    if (!changed(result)) {
      throw new VersionConflictError({
        collection,
        key,
        expectedVersion: actualVersion,
        actualVersion: null,
      });
    }
  }
  return {...decodePayload(payload), _version: version};
}

async function getRecord(database, collection, key) {
  const row = await selectRecord(database, collectionRecord(collection, key));
  return row ? storedRecord(row) : undefined;
}

async function scanRecords(database, collection, {prefix = ''} = {}) {
  const range = collectionScanRange(collection, prefix);
  const result = range.lower === null ?
    await database.query(
      `SELECT id, record_key, version, payload FROM ${range.table} ORDER BY id`,
    ) :
    await database.query(
      `SELECT id, record_key, version, payload FROM ${range.table} WHERE id >= ? AND id < ? ORDER BY id`,
      [range.lower, range.upper],
    );
  return rows(result)
    .map((row) => ({key: row.record_key, value: storedRecord(row)}))
    .filter(({key}) => key.startsWith(prefix))
    .sort(({key: left}, {key: right}) => left.localeCompare(right));
}

async function appendEvent(database, stream, event, expectedRevision = undefined) {
  const route = streamRoute(stream);
  const result = await database.query(
    `SELECT revision FROM ${LAGRANGE_IMAGE_TABLES.streamHeads} WHERE id = ?`,
    [route.id],
  );
  const current = rows(result)[0] ?? null;
  const actualRevision = current ? Number(current.revision) : 0;
  if (expectedRevision !== undefined && actualRevision !== expectedRevision) {
    throw new StreamRevisionConflictError({stream, expectedRevision, actualRevision});
  }
  const revision = actualRevision + 1;
  if (current) {
    const update = await database.query(
      `UPDATE ${LAGRANGE_IMAGE_TABLES.streamHeads} SET revision = ? WHERE id = ? AND revision = ?`,
      [revision, route.id, actualRevision],
    );
    if (!changed(update)) {
      if (expectedRevision !== undefined) {
        // The conditional update lost after the read; do not invent a current
        // revision or retry the approved observation.
        throw new StreamRevisionConflictError({stream, expectedRevision, actualRevision: null});
      }
      throw new Error(`stream revision conflict: ${stream}`);
    }
  } else {
    await database.query(
      `INSERT INTO ${LAGRANGE_IMAGE_TABLES.streamHeads} (id, revision) VALUES (?, ?)`,
      [route.id, revision],
    );
  }

  const payload = encodePayload(event, 'revision');
  await database.query(
    `INSERT INTO ${LAGRANGE_IMAGE_TABLES.events} (id, stream_id, revision, payload) VALUES (?, ?, ?, ?)`,
    [eventId(route.id, revision), route.id, revision, payload],
  );
  return {...decodePayload(payload), revision};
}

async function readEvents(database, stream, {afterRevision = 0} = {}) {
  if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) {
    throw new RangeError('afterRevision must be a non-negative safe integer');
  }
  const route = streamRoute(stream);
  const result = await database.query(
    `SELECT revision, payload FROM ${LAGRANGE_IMAGE_TABLES.events} WHERE id >= ? AND id < ? AND revision > ? ORDER BY id`,
    [route.lower, route.upper, afterRevision],
  );
  return rows(result).map(storedEvent);
}

// The current committed head revision of a stream: the dedicated stream-heads row
// this backend already maintains at append (CAS high-water mark), read directly —
// O(1), never a scan/reconstruction of the event log. 0 for a stream with no
// committed events (no row yet).
async function readStreamHead(database, stream) {
  const route = streamRoute(stream);
  const result = await database.query(
    `SELECT revision FROM ${LAGRANGE_IMAGE_TABLES.streamHeads} WHERE id = ?`,
    [route.id],
  );
  const current = rows(result)[0] ?? null;
  return current ? Number(current.revision) : 0;
}

function transactionView(database, isActive, guard) {
  const activeDatabase = () => {
    if (!isActive()) throw new TypeError('backend transaction is no longer active');
    return database;
  };
  return Object.freeze({
    async get(collection, key) {
      const record = await getRecord(activeDatabase(), collection, key);
      guard.sawRecord(collection, key, record?._version ?? 0);
      return record;
    },
    async put(collection, key, value, options = {}) {
      return await putRecord(activeDatabase(), collection, key, value, options, guard);
    },
    async scan(collection, options = {}) {
      guard.readsMoreThanOneRecord();
      return await scanRecords(activeDatabase(), collection, options);
    },
    async append(stream, event) {
      return await appendEvent(activeDatabase(), stream, event);
    },
    async appendAtRevision(stream, expectedRevision, event) {
      return await appendEvent(activeDatabase(), stream, event, assertAppendRevision(expectedRevision));
    },
    async readStream(stream, options = {}) {
      guard.readsMoreThanOneRecord();
      return await readEvents(activeDatabase(), stream, options);
    },
    async streamHead(stream) {
      guard.readsMoreThanOneRecord();
      return await readStreamHead(activeDatabase(), stream);
    },
  });
}

class LagrangeBackend {
  #rejectedTransactionErrors = new WeakSet();
  #retryTiming;
  #retries = {reruns: 0, recovered: 0, abandoned: 0, recentAborts: []};
  #stopping = false;
  #endWaits;
  // Resolves when the backend starts to stop, so that no call waits for an attempt it cannot make.
  #waitsEnded = new Promise((resolve) => { this.#endWaits = resolve; });

  constructor({
    createEmbeddedLagrange,
    configuration = {},
    namespace = 'lagrange-images',
    runtime = null,
    ownsRuntime = true,
    ApplicationDatabaseError = null,
    recoverApplicationCallbackError = null,
    // The clock, jitter and timer of the transaction retry, for tests. Not its policy.
    transactionRetryTiming = REAL_RETRY_TIMING,
  } = {}) {
    if (!runtime && typeof createEmbeddedLagrange !== 'function') {
      throw new TypeError('createEmbeddedLagrange must be a function');
    }
    if (typeof namespace !== 'string' || namespace.length === 0) {
      throw new TypeError('namespace must be a non-empty string');
    }
    if (typeof ownsRuntime !== 'boolean') {
      throw new TypeError('ownsRuntime must be a boolean');
    }
    if (!ownsRuntime && !runtime) {
      throw new TypeError('ownsRuntime false requires an existing runtime');
    }
    if (ApplicationDatabaseError !== null && typeof ApplicationDatabaseError !== 'function') {
      throw new TypeError('ApplicationDatabaseError must be a constructor function or null');
    }
    if (recoverApplicationCallbackError !== null && typeof recoverApplicationCallbackError !== 'function') {
      throw new TypeError('recoverApplicationCallbackError must be a function or null');
    }
    this.#retryTiming = transactionRetryTiming;
    this.kind = 'lagrange';
    this.durable = true;
    this.integration = Object.freeze({namespace});
    this.createEmbeddedLagrange = createEmbeddedLagrange;
    this.configuration = structuredClone(configuration);
    this.namespace = namespace;
    this.runtime = runtime;
    this.ownsRuntime = ownsRuntime;
    this.ApplicationDatabaseError = ApplicationDatabaseError;
    this.recoverApplicationCallbackError = recoverApplicationCallbackError;
    this.database = null;
    this.state = 'created';
  }

  assertStarted() {
    if (this.state !== 'started' || !this.database) throw new TypeError('Lagrange backend is not started');
    return this.database;
  }

  async start() {
    if (this.state === 'started') return this;
    if (this.state !== 'created') throw new TypeError('Lagrange backend cannot be restarted');
    this.runtime ??= this.createEmbeddedLagrange({configuration: this.configuration});
    this.state = 'starting';
    try {
      if (this.ownsRuntime) await this.runtime.start();
      this.database = this.runtime.openApplicationDatabase({applicationId: this.namespace});
      for (const statement of LAGRANGE_IMAGE_SCHEMA) await this.database.query(statement);
      this.state = 'started';
      return this;
    } catch (error) {
      this.state = 'failed';
      if (this.ownsRuntime) {
        try {
          await this.runtime.stop();
        } catch {
          // Preserve the startup/schema failure as the primary failure.
        }
      }
      throw error;
    }
  }

  async stop() {
    if (this.state === 'stopped') return;
    this.#stopping = true;
    this.#endWaits();
    if (this.state === 'created') {
      this.state = 'stopped';
      return;
    }
    try {
      if (this.ownsRuntime) await this.runtime?.stop();
    } finally {
      this.database = null;
      this.state = 'stopped';
    }
  }

  async get(collection, key) {
    return await getRecord(this.assertStarted(), collection, key);
  }

  async put(collection, key, value, options = {}) {
    return await this.transaction((transaction) => transaction.put(collection, key, value, options));
  }

  async scan(collection, options = {}) {
    return await scanRecords(this.assertStarted(), collection, options);
  }

  async append(stream, event) {
    return await this.transaction((transaction) => transaction.append(stream, event));
  }

  async readStream(stream, options = {}) {
    return await readEvents(this.assertStarted(), stream, options);
  }

  async streamHead(stream) {
    return await readStreamHead(this.assertStarted(), stream);
  }

  // ADR 0105. Runs the WHOLE callback again, in a new transaction, when Core's final rejection
  // says that a retry is storage-safe (`#mayRunAgain`), within the fixed bounds above. At most one
  // attempt commits, and its result is the one returned. Otherwise the caller receives exactly
  // what the last attempt that ran the callback was rejected with: Core's own error, unchanged,
  // or the callback's contract conflict.
  async transaction(work) {
    assertWork(work);
    const database = this.assertStarted();
    const {now, random, wait} = this.#retryTiming;
    const startedAt = now();
    const guard = new RerunGuard();
    let previous = null;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await this.#attemptTransaction(database, work, guard);
      if (outcome.committed) {
        if (previous) this.#retries.recovered += 1;
        return outcome.result;
      }
      // An attempt that issued nothing to be judged by (its callback never ran, or it was refused
      // for a read the first attempt had not made) adds nothing to what is known of the call:
      // that its last conclusive attempt committed nothing.
      const error = previous && !outcome.conclusive ? previous.error : outcome.error;
      const waitMs = outcome.conclusive && guard.repeatable && this.#mayRunAgain(error)
        ? this.#retryWait(error, {attempt, elapsedMs: now() - startedAt, random})
        : null;
      if (waitMs !== null) {
        if (!this.#stopping) await wait(waitMs, this.#waitsEnded);
        const usable = !this.#stopping && this.state === 'started' && this.database === database;
        if (usable && now() - startedAt <= RETRY_WINDOW_MS) {
          this.#retries.reruns += 1;
          previous = outcome;
          guard.startRerun();
          continue;
        }
      }
      if (previous || waitMs !== null) this.#retries.abandoned += 1;
      throw error;
    }
  }

  // Core's declaration decides, never the cause: the rejection is this backend's own, storage did
  // not commit and a retry is storage-safe (`nonCommitSettlement`). That declaration is also made
  // after a callback failed by itself or a statement was refused before it reached storage, which
  // running it again would only repeat, and it says nothing about a failure Core could not type.
  // Those are left to the caller.
  #mayRunAgain(error) {
    return this.nonCommitSettlement(error) !== null
      && !CALLER_FAILURE_PROVENANCES.has(readOwnData(error, 'provenance'))
      && !UNTYPED_CORE_FAILURES.has(readOwnData(error, 'code'));
  }

  // How long to wait before the next attempt, or null when the bounds allow none.
  #retryWait(error, {attempt, elapsedMs, random}) {
    const retryAfterMs = readOwnData(error, 'retryAfterMs') ?? 0;
    const ceiling = RETRY_WAIT_CEILINGS_MS[attempt - 1];
    let waitMs = null;
    if (ceiling !== undefined) {
      const candidate = Math.max(retryAfterMs, ceiling / 2 + random() * (ceiling / 2));
      if (elapsedMs + candidate <= RETRY_WINDOW_MS) waitMs = candidate;
    }
    const {recentAborts} = this.#retries;
    recentAborts.push(Object.freeze({
      attempt,
      code: readOwnData(error, 'code'),
      operation: readOwnData(error, 'operation'),
      provenance: readOwnData(error, 'provenance'),
      transactionSettlement: readOwnData(error, 'transactionSettlement'),
      elapsedMs,
      waitMs,
    }));
    if (recentAborts.length > RECENT_ABORTS_KEPT) recentAborts.shift();
    return waitMs;
  }

  // What the retry did, for reports: re-runs started, calls a re-run completed, calls that failed
  // after a retry-safe abort was acted on, and the latest retry-safe aborts (`waitMs` null: no
  // re-run was allowed). Evidence only; nothing reads it to decide anything.
  transactionRetryStats() {
    const {reruns, recovered, abandoned, recentAborts} = this.#retries;
    return Object.freeze({reruns, recovered, abandoned, recentAborts: Object.freeze([...recentAborts])});
  }

  // One attempt: `{committed: true, result}`, or `{committed: false, conclusive, error}`. It is not
  // conclusive when Core never invoked the callback, or rolled back a re-run the guard refused
  // for reading something the first attempt had not.
  async #attemptTransaction(database, work, guard) {
    let ran = false;
    let callbackConflict;
    let callbackThrown = null;
    let hasCallbackThrown = false;
    try {
      const result = await database.transaction(async (sqlTransaction) => {
        ran = true;
        let active = true;
        const transaction = transactionView(sqlTransaction, () => active, guard);
        try {
          const value = await work(transaction);
          if (guard.refusal) throw guard.refusal;
          return value;
        } catch (thrown) {
          const error = guard.refusal ?? thrown;
          hasCallbackThrown = true;
          callbackThrown = error;
          if (error instanceof StreamRevisionConflictError || error instanceof VersionConflictError) {
            callbackConflict = error;
          }
          throw error;
        } finally {
          active = false;
        }
      });
      return {committed: true, result};
    } catch (error) {
      // Core v0.4.4 public ApplicationDatabase callback-recovery contract:
      // recover ONLY the exact backend-contract conflict instance (record
      // version or stream revision) that this transaction's callback rejected
      // with, and ONLY when Core's public `recoverApplicationCallbackError`
      // verifies Core branding and completed rollback
      // (`transactionOutcome === 'not_committed'`,
      // `transactionSettlement === 'rolled_back'`, `rollbackError === null`).
      // Never unwrap on `abort_decided_cleanup_pending`, rollback failures,
      // uncertain commit outcomes, forged errors, or unrelated callback errors.
      // A conflict is the caller's refused observation, so it is never a reason
      // to run the callback again. Zero legacy fallback.
      const recovery = inspectCoreError(this, error);
      if (callbackConflict && recovery?.recovered === true && recovery.error === callbackConflict) {
        return {committed: false, conclusive: true, error: callbackConflict};
      }
      const refusedUnseen = guard.refusal instanceof UnseenReadError
        && recovery?.recovered === true && recovery.error === guard.refusal;
      // Record authentic Core errors that actually rejected this backend's
      // `database.transaction(...)` call (excluding an error thrown verbatim by
      // the callback on a non-wrapping runtime), so `nonCommitSettlement` and
      // `confirmsNoCommit` refuse cross-backend, autocommit `query()`,
      // extracted `rollbackError`, and unassociated errors.
      if (recovery !== null && (!hasCallbackThrown || error !== callbackThrown)) {
        this.#rejectedTransactionErrors.add(error);
      }
      return {committed: false, conclusive: ran && !refusedUnseen, error};
    }
  }

  // Authoritative Core v0.4.4 non-commit settlement classification (ADR 0109
  // amendment). The adapter is the sole reader of Core's public
  // `ApplicationDatabaseError` contract, strictly bound to authentic errors
  // actually rejected by THIS backend's `transaction()`:
  //   - authentic Core-branded error from `this.transaction()` with
  //     `transactionOutcome === 'not_committed'`, `storageRetrySafe === true`,
  //     `transactionSettlement === 'rolled_back'`, and `rollbackError === null`
  //     -> 'rolled-back';
  //   - authentic Core-branded error from `this.transaction()` with
  //     `transactionOutcome === 'not_committed'`, `storageRetrySafe === true`,
  //     and `transactionSettlement === 'abort_decided_cleanup_pending'`
  //     -> 'cleanup-pending';
  //   - everything else (`not_started`, `unresolved`, `committed`,
  //     `transactionOutcome !== 'not_committed'`, `storageRetrySafe !== true`,
  //     `provenance === 'ambiguous_outcome'`, errors from another backend /
  //     autocommit query / extracted `rollbackError` / rethrown callback error,
  //     unauthenticated/forged/copied/caller-constructed errors, or missing
  //     Core contract exports) -> null.
  nonCommitSettlement(error) {
    if (!this.#rejectedTransactionErrors.has(error)) return null;
    if (!inspectCoreError(this, error)) return null;
    if (readOwnData(error, 'transactionOutcome') !== 'not_committed') return null;
    if (readOwnData(error, 'storageRetrySafe') !== true) return null;
    if (readOwnData(error, 'provenance') === 'ambiguous_outcome') return null;
    const settlement = readOwnData(error, 'transactionSettlement');
    if (settlement === 'rolled_back') {
      return readOwnData(error, 'rollbackError') === null
        ? PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK
        : null;
    }
    if (settlement === 'abort_decided_cleanup_pending') {
      return PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING;
    }
    return null;
  }

  confirmsNoCommit(error) {
    return this.nonCommitSettlement(error) !== null;
  }
}

export {LagrangeBackend};
