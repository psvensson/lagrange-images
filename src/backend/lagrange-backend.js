import {
  BackendContractError,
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

// The rows of a read that something is decided from. An answer that carries no rows at all is not
// an answer of "no row": read as one, a read that failed would say that a record is absent.
function answeredRows(result, what) {
  if (!Array.isArray(result?.rows)) throw new BackendContractError(`${what} answered without rows`);
  return result.rows;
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
// Codes that are left to the caller even after a clean rollback: the two Core uses for a failure it
// could not type, and a write that lost to another writer, whose stated expectation is then stale.
const SURFACED_CORE_FAILURES = new Set(['INTERNAL_ERROR', 'QUERY_FAILED', 'WRITE_CONFLICT']);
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

// ADR 0105. Whether a `transaction()` call may be run again at all. What the caller checked before
// the call is not checked again by a re-run, so by default nothing is run again. A caller that
// passes `preconditionsStated` declares that everything its work depends on is immutable or is
// compared, in every run, with what it observed ORIGINALLY: each put states its version and each
// append its revision. This holds the callback to that. Anything else it does (a read, a put or an
// append without an expectation, going on after a conflict) ends the permission, and a re-run that
// does it commits nothing.
class RerunRule {
  #rerun = false;
  #statedRevision = false;
  // Head revisions changed by an append of this attempt whose event is not stored yet. Every
  // append operation counts here, so a stream's head and its events stay a pair whatever the
  // callback makes of a failure in between (backend contract, bead lagrange-images-101a).
  #revisionsWithoutEvent = 0;
  // Streams whose next revision `appendAfter` holds while its work runs.
  #held = new Set();
  // Appends issued and not yet settled.
  #unfinished = 0;
  // Why a re-run must not commit, whatever its callback makes of the error it was given.
  refusal = null;

  constructor(preconditionsStated) {
    this.repeatable = preconditionsStated;
  }

  startRerun() {
    this.#rerun = true;
    this.#statedRevision = false;
    this.#revisionsWithoutEvent = 0;
    this.#held.clear();
    this.#unfinished = 0;
  }

  revisionTaken() { this.#revisionsWithoutEvent += 1; }
  // The statement that would have changed the head changed nothing.
  revisionNotTaken() { this.#revisionsWithoutEvent -= 1; }
  eventStored() { this.#revisionsWithoutEvent -= 1; }

  // Called when an append is issued, before anything else it does. A stream whose revision is
  // taken accepts no other append until the event of that revision is stored: the work of
  // `appendAfter` calling back into its own stream, a call issued beside it, or one made through a
  // handle kept from elsewhere. The refusal is final for the transaction.
  appendIssued(streamId, stream) {
    if (this.#held.has(streamId)) {
      this.#refuse(new BackendContractError(
        `the next revision of stream ${stream} is taken: nothing else is appended to it until its event is stored`,
      ));
    }
    this.#unfinished += 1;
  }
  appendSettled() { this.#unfinished -= 1; }
  hold(streamId) { this.#held.add(streamId); }
  release(streamId) { this.#held.delete(streamId); }

  // Called before a read, and before a write that takes its expectation from stored state.
  usesStoredState() {
    this.repeatable = false;
    if (this.#rerun) this.#refuse(new UnstatedPreconditionError());
  }

  // A conflict tells the callback what is stored. In a re-run it is final.
  conflict(error) {
    this.repeatable = false;
    if (this.#rerun) this.#refuse(error);
    return error;
  }

  appendedAtStatedRevision() {
    this.#statedRevision = true;
  }

  // The stream revision is what covers the records a re-run depends on and does not write, so a
  // re-run that compared none must not commit.
  beforeCommit() {
    // A revision without its event would leave a gap in the stream, whatever the callback made of
    // the failure that left it so.
    if (this.#revisionsWithoutEvent > 0) {
      this.refusal ??= new BackendContractError('a stream revision was taken and its event was not stored');
    }
    if (this.#unfinished > 0) {
      this.refusal ??= new BackendContractError('the work of a transaction returned while an append was unfinished');
    }
    if (this.#rerun && !this.#statedRevision) this.refusal ??= new UnstatedPreconditionError();
    if (this.refusal) throw this.refusal;
  }

  #refuse(error) {
    this.refusal ??= error;
    throw this.refusal;
  }
}

// Ends a re-run that its declaration does not cover. The caller receives the earlier attempt's
// rejection, unless Core could not confirm this attempt's rollback: then Core's error says so,
// with this one as its cause.
class UnstatedPreconditionError extends Error {
  constructor() {
    super('a transaction that was run again used stored state it stated no expectation of (ADR 0105)');
    this.name = 'UnstatedPreconditionError';
  }
}

// ADR 0115. Core runs in this process, and a read that its own replica answers resolves without the
// event loop turning once. A long run of awaited reads therefore holds back every timer, Core's raft
// clock included, until this node loses the partitions it leads. So a read outside a transaction
// first lets the loop turn (timers, sockets, immediates) if none of these reads has for this long:
// half of Core's 20 ms raft tick. Never inside a transaction, whose claims Core holds meanwhile.
// Fixed here: no option, environment variable or caller changes it.
const READ_TURN_INTERVAL_MS = 10;

class ReadTurns {
  #lastTurnAt = performance.now();
  #turn = null;

  // The turn the next read has to wait for, shared by concurrent reads, or null if none is due.
  due() {
    if (this.#turn === null && performance.now() - this.#lastTurnAt >= READ_TURN_INTERVAL_MS) {
      this.#turn = new Promise((resolve) => {
        setImmediate(() => {
          this.#turn = null;
          this.#lastTurnAt = performance.now();
          resolve();
        });
      });
    }
    return this.#turn;
  }
}

async function selectRecord(database, target) {
  const result = await database.query(
    `SELECT version, payload FROM ${target.table} WHERE id = ?`,
    [target.id],
  );
  return answeredRows(result, 'a record read')[0] ?? null;
}

async function putRecord(database, collection, key, value, {expectedVersion} = {}, rule) {
  const target = collectionRecord(collection, key);
  if (expectedVersion === undefined) rule.usesStoredState();
  const current = await selectRecord(database, target);
  const actualVersion = current ? Number(current.version) : 0;
  if (expectedVersion !== undefined && expectedVersion !== actualVersion) {
    throw rule.conflict(new VersionConflictError({collection, key, expectedVersion, actualVersion}));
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
      throw rule.conflict(new VersionConflictError({
        collection,
        key,
        expectedVersion: actualVersion,
        actualVersion: null,
      }));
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
  return answeredRows(result, 'a scan')
    .map((row) => ({key: row.record_key, value: storedRecord(row)}))
    .filter(({key}) => key.startsWith(prefix))
    .sort(({key: left}, {key: right}) => left.localeCompare(right));
}

// One page of a collection in storage order, which is the order of the table's own id, not of the
// logical key. The cursor is the id of the last ROW the statement answered, so the next page starts
// after everything this one read, whatever the caller keeps of it.
async function scanRecordPage(database, collection, {after = null, limit} = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('scanPage limit must be a positive safe integer');
  if (after !== null && typeof after !== 'string') throw new TypeError('scanPage cursor must be one this backend answered');
  const range = collectionScanRange(collection, '');
  if (after !== null && !(after >= range.lower && after < range.upper)) {
    throw new TypeError('scanPage cursor must be one this backend answered for this collection');
  }
  // One row more than the page, so that "exhausted" is something the statement said.
  const result = after === null ?
    await database.query(
      `SELECT id, record_key, version, payload FROM ${range.table} WHERE id >= ? AND id < ? ORDER BY id LIMIT ?`,
      [range.lower, range.upper, limit + 1],
    ) :
    await database.query(
      `SELECT id, record_key, version, payload FROM ${range.table} WHERE id > ? AND id < ? ORDER BY id LIMIT ?`,
      [after, range.upper, limit + 1],
    );
  const answered = answeredRows(result, 'a page read');
  if (answered.length > limit + 1) throw new BackendContractError('a page read answered more rows than it asked for');
  const page = answered.slice(0, limit);
  for (const [index, row] of page.entries()) {
    const previous = index === 0 ? after : page[index - 1].id;
    if (typeof row.id !== 'string' || (previous !== null && !(row.id > previous)) || !(row.id < range.upper)) {
      throw new BackendContractError('a page read answered rows out of storage order');
    }
  }
  return {
    entries: page.map((row) => ({key: row.record_key, value: storedRecord(row)})),
    next: answered.length > limit ? page[page.length - 1].id : null,
  };
}

// ONE operation for "take the stream's next revision, do the work, store the event" (backend
// contract, proposed ADR 0119). The head row is advanced by the first statement, with no read
// before it, so Core has not seen this transaction read the row it writes: another transaction that
// advances the same head either committed before this statement was evaluated or waits behind
// this one. `produce` runs next and answers the event, which is stored at the revision taken. The
// revision is never handed out: a `produce` that fails, or a callback that goes on after this
// operation failed, leaves a transaction that cannot commit (`RerunRule.beforeCommit`). Every
// statement asks for the session again, so nothing is issued once the transaction has ended.
async function appendAfterWork(activeDatabase, route, produce, rule) {
  const database = activeDatabase();
  // The revision comes from stored state and is compared with nothing: never run again.
  rule.usesStoredState();
  rule.revisionTaken();
  const advanced = await database.query(
    `UPDATE ${LAGRANGE_IMAGE_TABLES.streamHeads} SET revision = revision + 1 WHERE id = ?`,
    [route.id],
  );
  let revision = 1;
  if (changed(advanced)) {
    const given = answeredRows(await activeDatabase().query(
      `SELECT revision FROM ${LAGRANGE_IMAGE_TABLES.streamHeads} WHERE id = ?`,
      [route.id],
    ), 'a stream head read')[0];
    revision = Number(given?.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new BackendContractError('the stream head advanced and its revision could not be read');
    }
  } else {
    await activeDatabase().query(
      `INSERT INTO ${LAGRANGE_IMAGE_TABLES.streamHeads} (id, revision) VALUES (?, ?)`,
      [route.id, revision],
    );
  }
  // The work is the caller's code. It is not started once the transaction has ended: the answer
  // to a head statement can arrive after a rollback (bead lagrange-images-octh).
  activeDatabase();
  const payload = encodePayload(await produce(), 'revision');
  await activeDatabase().query(
    `INSERT INTO ${LAGRANGE_IMAGE_TABLES.events} (id, stream_id, revision, payload) VALUES (?, ?, ?, ?)`,
    [eventId(route.id, revision), route.id, revision, payload],
  );
  rule.eventStored();
  return {...decodePayload(payload), revision};
}

// The append that reads the head and then changes it on condition. The event is encoded before
// anything is read or changed, so one that cannot be encoded fails with nothing done. From the
// statement that changes the head until the event is stored, the revision is counted as taken
// (`RerunRule`): a failure in between, whatever the callback makes of it, leaves a transaction
// that cannot commit.
async function appendEvent(activeDatabase, stream, route, event, rule, expectedRevision = undefined) {
  if (expectedRevision === undefined) rule.usesStoredState();
  const payload = encodePayload(event, 'revision');
  const result = await activeDatabase().query(
    `SELECT revision FROM ${LAGRANGE_IMAGE_TABLES.streamHeads} WHERE id = ?`,
    [route.id],
  );
  const current = answeredRows(result, 'a stream head read')[0] ?? null;
  const actualRevision = current ? Number(current.revision) : 0;
  if (expectedRevision !== undefined && actualRevision !== expectedRevision) {
    throw rule.conflict(new StreamRevisionConflictError({stream, expectedRevision, actualRevision}));
  }
  const revision = actualRevision + 1;
  rule.revisionTaken();
  if (current) {
    const update = await activeDatabase().query(
      `UPDATE ${LAGRANGE_IMAGE_TABLES.streamHeads} SET revision = ? WHERE id = ? AND revision = ?`,
      [revision, route.id, actualRevision],
    );
    if (!changed(update)) {
      rule.revisionNotTaken();
      if (expectedRevision !== undefined) {
        // The conditional update lost after the read; do not invent a current
        // revision or retry the approved observation.
        throw rule.conflict(new StreamRevisionConflictError({stream, expectedRevision, actualRevision: null}));
      }
      throw new Error(`stream revision conflict: ${stream}`);
    }
  } else {
    await activeDatabase().query(
      `INSERT INTO ${LAGRANGE_IMAGE_TABLES.streamHeads} (id, revision) VALUES (?, ?)`,
      [route.id, revision],
    );
  }

  await activeDatabase().query(
    `INSERT INTO ${LAGRANGE_IMAGE_TABLES.events} (id, stream_id, revision, payload) VALUES (?, ?, ?, ?)`,
    [eventId(route.id, revision), route.id, revision, payload],
  );
  rule.eventStored();
  if (expectedRevision !== undefined) rule.appendedAtStatedRevision();
  return {...decodePayload(payload), revision};
}

// The events of a stream after `afterRevision`, in revision order (the event id carries the
// revision at a fixed width); with `limit`, at most that many, so a long history can be read in
// bounded pages that continue from the last revision read.
async function readEvents(database, stream, {afterRevision = 0, limit = undefined} = {}) {
  if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) {
    throw new RangeError('afterRevision must be a non-negative safe integer');
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw new RangeError('readStream limit must be a positive safe integer');
  }
  const route = streamRoute(stream);
  const result = limit === undefined ?
    await database.query(
      `SELECT revision, payload FROM ${LAGRANGE_IMAGE_TABLES.events} WHERE id >= ? AND id < ? AND revision > ? ORDER BY id`,
      [route.lower, route.upper, afterRevision],
    ) :
    await database.query(
      `SELECT revision, payload FROM ${LAGRANGE_IMAGE_TABLES.events} WHERE id >= ? AND id < ? AND revision > ? ORDER BY id LIMIT ?`,
      [route.lower, route.upper, afterRevision, limit],
    );
  const answered = answeredRows(result, 'a stream read');
  if (limit !== undefined && answered.length > limit) {
    throw new BackendContractError('a stream read answered more events than it asked for');
  }
  return answered.map(storedEvent);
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
  const current = answeredRows(result, 'a stream head read')[0] ?? null;
  return current ? Number(current.revision) : 0;
}

function transactionView(database, isActive, rule) {
  const activeDatabase = () => {
    if (!isActive()) throw new TypeError('backend transaction is no longer active');
    return database;
  };
  // Appends to one stream that are issued together are carried out one after the other, in the
  // order issued; a stream whose revision `appendAfter` holds accepts none (`RerunRule`).
  const tails = new Map();
  const issueAppend = async (stream, holds, run) => {
    activeDatabase();
    const route = streamRoute(stream);
    rule.appendIssued(route.id, stream);
    if (holds) rule.hold(route.id);
    try {
      const previous = tails.get(route.id);
      const result = previous ? previous.then(() => run(route)) : run(route);
      tails.set(route.id, result.then(() => {}, () => {}));
      return await result;
    } finally {
      if (holds) rule.release(route.id);
      rule.appendSettled();
    }
  };
  return Object.freeze({
    async get(collection, key) {
      const database = activeDatabase();
      rule.usesStoredState();
      return await getRecord(database, collection, key);
    },
    async put(collection, key, value, options = {}) {
      return await putRecord(activeDatabase(), collection, key, value, options, rule);
    },
    async scan(collection, options = {}) {
      const database = activeDatabase();
      rule.usesStoredState();
      return await scanRecords(database, collection, options);
    },
    async append(stream, event) {
      return await issueAppend(stream, false, (route) => appendEvent(activeDatabase, stream, route, event, rule));
    },
    async appendAtRevision(stream, expectedRevision, event) {
      const stated = assertAppendRevision(expectedRevision);
      return await issueAppend(stream, false, (route) => appendEvent(activeDatabase, stream, route, event, rule, stated));
    },
    async readStream(stream, options = {}) {
      const database = activeDatabase();
      rule.usesStoredState();
      return await readEvents(database, stream, options);
    },
    async streamHead(stream) {
      const database = activeDatabase();
      rule.usesStoredState();
      return await readStreamHead(database, stream);
    },
    async appendAfter(stream, produce) {
      if (typeof produce !== 'function') throw new TypeError('appendAfter requires the work that answers the event');
      return await issueAppend(stream, true, (route) => appendAfterWork(activeDatabase, route, produce, rule));
    },
    async scanPage(collection, options = {}) {
      const database = activeDatabase();
      rule.usesStoredState();
      return await scanRecordPage(database, collection, options);
    },
  });
}

class LagrangeBackend {
  #rejectedTransactionErrors = new WeakSet();
  #readTurns = new ReadTurns();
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

  // Every read outside a transaction goes through here (`ReadTurns`). `issue` sends the query in the
  // same step as the last check: a stop may come during the turn, and nothing may be awaited between
  // the two. A read that need not wait is sent before this returns to the caller.
  // A stop is a failure of the host, so it is not a TypeError: callers take one for a verdict about
  // what they asked for.
  async #read(issue) {
    this.assertStarted();
    const turn = this.#readTurns.due();
    if (turn) await turn;
    if (this.#stopping) throw new Error('Lagrange backend is stopping');
    return await issue(this.database);
  }

  async get(collection, key) {
    return await this.#read((database) => getRecord(database, collection, key));
  }

  async put(collection, key, value, options = {}) {
    return await this.transaction((transaction) => transaction.put(collection, key, value, options));
  }

  // The options are read at the call, not after a turn.
  async scan(collection, {prefix} = {}) {
    return await this.#read((database) => scanRecords(database, collection, {prefix}));
  }

  async append(stream, event) {
    return await this.transaction((transaction) => transaction.append(stream, event));
  }

  async readStream(stream, {afterRevision, limit} = {}) {
    return await this.#read((database) => readEvents(database, stream, {afterRevision, limit}));
  }

  async streamHead(stream) {
    return await this.#read((database) => readStreamHead(database, stream));
  }

  // ADR 0105. Runs the WHOLE callback again, in a new transaction, when the caller declared
  // `preconditionsStated` (`RerunRule`) and Core's final rejection says that a retry is
  // storage-safe (`#mayRunAgain`), within the fixed bounds above. At most one attempt commits, and
  // its result is the one returned. Otherwise the caller receives exactly what the last attempt
  // that ran the callback was rejected with: Core's own error, unchanged, or the callback's
  // contract conflict.
  async transaction(work, {preconditionsStated = false} = {}) {
    assertWork(work);
    const database = this.assertStarted();
    const {now, random, wait} = this.#retryTiming;
    const startedAt = now();
    const rule = new RerunRule(preconditionsStated === true);
    let previous = null;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await this.#attemptTransaction(database, work, rule);
      if (outcome.committed) {
        if (previous) this.#retries.recovered += 1;
        return outcome.result;
      }
      // A re-run that came to nothing (its callback never ran, or its declaration did not cover
      // what it did) adds nothing to what is known of the call: that its last conclusive attempt
      // committed nothing.
      const error = previous && !outcome.conclusive ? previous.error : outcome.error;
      const waitMs = outcome.conclusive && this.#mayRunAgain(error)
        ? this.#retryWait(error, {attempt, repeatable: rule.repeatable, elapsedMs: now() - startedAt, random})
        : null;
      if (waitMs !== null) {
        if (!this.#stopping) await wait(waitMs, this.#waitsEnded);
        if (!this.#stopping && now() - startedAt <= RETRY_WINDOW_MS) {
          this.#retries.reruns += 1;
          previous = outcome;
          rule.startRerun();
          continue;
        }
      }
      if (previous || waitMs !== null) this.#retries.abandoned += 1;
      throw error;
    }
  }

  // Whether an abort may be followed by another attempt: the rejection is this backend's own,
  // storage did not commit and a retry is storage-safe (`nonCommitSettlement`). Core declares that
  // also after a callback failed by itself or a statement was refused before it reached storage,
  // which running it again would only repeat. The code is never read as the cause: Core reports a
  // lost session and a conflict found at COMMIT both as TRANSACTION_CONFLICT, so what makes a
  // re-run correct is the caller's stated expectations, not the kind of abort.
  #mayRunAgain(error) {
    return this.nonCommitSettlement(error) !== null
      && !CALLER_FAILURE_PROVENANCES.has(readOwnData(error, 'provenance'))
      && !SURFACED_CORE_FAILURES.has(readOwnData(error, 'code'));
  }

  // How long to wait before the next attempt, or null when the callback or the bounds allow none.
  #retryWait(error, {attempt, repeatable, elapsedMs, random}) {
    const retryAfterMs = readOwnData(error, 'retryAfterMs') ?? 0;
    const ceiling = RETRY_WAIT_CEILINGS_MS[attempt - 1];
    let waitMs = null;
    if (repeatable && ceiling !== undefined) {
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
      repeatable,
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
  // conclusive when Core never invoked the callback, or rolled back a re-run that its
  // declaration did not cover.
  async #attemptTransaction(database, work, rule) {
    let ran = false;
    let callbackConflict;
    let callbackThrown = null;
    let hasCallbackThrown = false;
    try {
      const result = await database.transaction(async (sqlTransaction) => {
        ran = true;
        let active = true;
        const transaction = transactionView(sqlTransaction, () => active, rule);
        try {
          const value = await work(transaction);
          rule.beforeCommit();
          return value;
        } catch (thrown) {
          const error = rule.refusal ?? thrown;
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
      const refusedByRule = rule.refusal instanceof UnstatedPreconditionError
        && recovery?.recovered === true && recovery.error === rule.refusal;
      // Record authentic Core errors that actually rejected this backend's
      // `database.transaction(...)` call (excluding an error thrown verbatim by
      // the callback on a non-wrapping runtime), so `nonCommitSettlement` and
      // `confirmsNoCommit` refuse cross-backend, autocommit `query()`,
      // extracted `rollbackError`, and unassociated errors.
      if (recovery !== null && (!hasCallbackThrown || error !== callbackThrown)) {
        this.#rejectedTransactionErrors.add(error);
      }
      return {committed: false, conclusive: ran && !refusedByRule, error};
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
