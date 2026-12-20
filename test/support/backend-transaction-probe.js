import {types as utilTypes} from 'node:util';
import {createSqliteApplicationRuntime} from './sqlite-application-runtime.js';

// Test seams over `backend.transaction`, for proofs about what one backend transaction leaves
// behind (ADR 0109 and its Core v0.4.4 amendment). They replace the method on the backend INSTANCE
// for the duration of a body, the way fixtures/guarded-publication-scenario.js does, so the code
// under test runs unchanged.

// Replaces `backend.transaction` while `body` runs. `replacement(transact, work)` receives the
// real transaction entry and the caller's work, and decides what happens around them.
async function withTransaction(backend, replacement, body) {
  const original = backend.transaction;
  backend.transaction = (work) => replacement((inner) => original.call(backend, inner), work);
  try {
    return await body();
  } finally {
    backend.transaction = original;
  }
}

const MUTATING_CALLS = Object.freeze(['put', 'append', 'appendAtRevision']);

// A scoped transaction whose mutating calls run `around(name, call)`.
function instrumented(transaction, around) {
  const wrapped = {...transaction};
  for (const name of MUTATING_CALLS) {
    wrapped[name] = (...args) => around(name, () => transaction[name](...args));
  }
  return wrapped;
}

// Runs `body` with every mutating call of every transaction passed through `around`.
const withMutatingCalls = (backend, around, body) => withTransaction(
  backend,
  (transact, work) => transact((transaction) => work(instrumented(transaction, around))),
  body,
);

// An `around` that fails the failAt-th mutating call, before making it or after it returned.
function failingAt(failAt, mode) {
  let calls = 0;
  return (name, call) => {
    calls += 1;
    if (calls !== failAt) return call();
    if (mode === 'before the call') throw new Error(`injected failure before ${name} ${failAt}`);
    return call().then(() => { throw new Error(`injected failure after ${name} ${failAt}`); });
  };
}

// Runs `body` with the failAt-th mutating call of EVERY run of a transaction callback failing. An
// adapter that runs the callback again (ADR 0105) then meets the same failure each time, so what
// the caller is finally told is still that failure.
const withEveryRunFailingAt = (backend, failAt, mode, body) => withTransaction(
  backend,
  (transact, work) => transact((transaction) => work(instrumented(transaction, failingAt(failAt, mode)))),
  body,
);

// The adapter's retry without its real waits. Its bounds are unchanged.
const IMMEDIATE_RETRY_TIMING = Object.freeze({now: () => 0, random: () => 0, wait: async () => {}});

const FAILURE_MODES = Object.freeze(['before the call', 'after the call returned']);

// Replaces `backend.transaction` while `body` runs so that a transaction which rejects (and, on
// the backend under it, was rolled back) rejects with `envelope(original)` instead.
const withRejectionEnvelope = (backend, envelope, body) => withTransaction(
  backend,
  (transact, work) => transact(work).catch((original) => { throw envelope(original); }),
  body,
);

// Faithful in-process replica of Core v0.4.4 (`dee0bcb7`) public error branding and
// `recoverApplicationCallbackError` contract (`src/query/application-database-error.js`).
// Used in ordinary unit/contract tests where the optional `lagrange-server` peer is not installed;
// real Core v0.4.4 (`dee0bcb7`) is exercised directly by `test/lagrange-backend-real.test.js` in
// CI's `lagrange-backend-integration` lane.
const CORE_PROVENANCE = Object.freeze({
  APPLICATION_CALLBACK: 'application_callback',
  SQL_STATEMENT: 'sql_statement',
  TRANSACTION_ADMISSION: 'transaction_admission',
  INFRASTRUCTURE_AUTHORITY: 'infrastructure_authority',
  ROLLBACK_FAILURE: 'rollback_failure',
  AMBIGUOUS_OUTCOME: 'ambiguous_outcome',
});

const CORE_OUTCOME = Object.freeze({
  NOT_COMMITTED: 'not_committed',
  COMMITTED: 'committed',
  UNKNOWN: 'unknown',
});

const CORE_SETTLEMENT = Object.freeze({
  NOT_STARTED: 'not_started',
  ROLLED_BACK: 'rolled_back',
  ABORT_DECIDED_CLEANUP_PENDING: 'abort_decided_cleanup_pending',
  COMMITTED: 'committed',
  UNRESOLVED: 'unresolved',
});

const CORE_RECOVERY_REASON = Object.freeze({
  NOT_CORE_ERROR: 'not_core_error',
  NOT_CALLBACK_FAILURE: 'not_callback_failure',
  ROLLBACK_NOT_COMPLETED: 'rollback_not_completed',
  UNRESOLVED_ROLLBACK_FAILURE: 'unresolved_rollback_failure',
});

function createCoreV044ErrorContract() {
  const CORE_TOKEN = Symbol('coreV044ApplicationDatabaseError');
  const brandedErrors = new WeakSet();
  const callbackExceptions = new WeakMap();
  const {isProxy} = utilTypes;

  function isBranded(value) {
    return (
      value !== null &&
      typeof value === 'object' &&
      !isProxy(value) &&
      brandedErrors.has(value)
    );
  }

  class ApplicationDatabaseError extends Error {
    constructor(message = 'Application database query failed', options = {}, token = null) {
      const isCore = token === CORE_TOKEN;
      super(message, {cause: options?.cause});
      this.name = 'ApplicationDatabaseError';
      this.code = typeof options?.code === 'string' && options.code.length > 0 ? options.code : 'QUERY_FAILED';
      this.operation = typeof options?.operation === 'string' && options.operation.length > 0 ? options.operation : 'query';
      this.deferred = options?.deferred === true;
      this.retryAfterMs = options?.retryAfterMs ?? null;
      this.rollbackError = options?.rollbackError ?? null;
      if (isCore) {
        this.provenance = options.provenance ?? null;
        this.transactionOutcome = options.transactionOutcome ?? CORE_OUTCOME.UNKNOWN;
        this.transactionSettlement = options.transactionSettlement ?? CORE_SETTLEMENT.UNRESOLVED;
        this.storageRetrySafe =
          options.storageRetrySafe === true && this.transactionOutcome === CORE_OUTCOME.NOT_COMMITTED;
        brandedErrors.add(this);
        if (options.hasCallbackException === true) {
          callbackExceptions.set(this, options.callbackException);
        }
      } else {
        // Mirror Core v0.4.4 constructor invariant: caller-constructed instances are NEVER
        // Core-branded and are forced to unknown/unresolved/non-retry-safe.
        this.provenance = null;
        this.transactionOutcome = CORE_OUTCOME.UNKNOWN;
        this.transactionSettlement = CORE_SETTLEMENT.UNRESOLVED;
        this.storageRetrySafe = false;
      }
      Object.freeze(this);
    }
  }

  function createCoreError(code, message, options = {}) {
    return new ApplicationDatabaseError(message, {...options, code}, CORE_TOKEN);
  }

  function makeRefusal(reason) {
    const refusal = Object.create(null);
    refusal.recovered = false;
    refusal.reason = reason;
    return Object.freeze(refusal);
  }

  function recoverApplicationCallbackError(error) {
    if (!isBranded(error)) {
      return makeRefusal(CORE_RECOVERY_REASON.NOT_CORE_ERROR);
    }
    const hasCallback = callbackExceptions.has(error);
    const isCallbackProvenance = error.provenance === CORE_PROVENANCE.APPLICATION_CALLBACK;
    if (!isCallbackProvenance && !hasCallback) {
      return makeRefusal(CORE_RECOVERY_REASON.NOT_CALLBACK_FAILURE);
    }
    if (error.rollbackError !== null) {
      return makeRefusal(CORE_RECOVERY_REASON.UNRESOLVED_ROLLBACK_FAILURE);
    }
    if (!isCallbackProvenance || !hasCallback) {
      return makeRefusal(CORE_RECOVERY_REASON.NOT_CALLBACK_FAILURE);
    }
    if (
      error.transactionOutcome !== CORE_OUTCOME.NOT_COMMITTED ||
      error.transactionSettlement !== CORE_SETTLEMENT.ROLLED_BACK
    ) {
      return makeRefusal(CORE_RECOVERY_REASON.ROLLBACK_NOT_COMPLETED);
    }
    const recovered = Object.create(null);
    recovered.recovered = true;
    recovered.error = callbackExceptions.get(error);
    return Object.freeze(recovered);
  }

  return Object.freeze({
    ApplicationDatabaseError,
    recoverApplicationCallbackError,
    createCoreError,
  });
}

// A SQLite-backed Core v0.4.4 transactional runtime stand-in with a 2-participant coordinator
// decision log, participant abort tombstones, and recovery custody.
//
// `mode` selects what the coordinator does on the next transaction failure (or commit):
//   - 'rolled_back' (default): durable ROLLBACK completes across both participants.
//   - 'abort_decided_cleanup_pending': coordinator durably records ROLLBACK decision and installs
//     abort tombstones on both participants (preventing any subsequent prepare/commit of the
//     aborted transaction), participant p1 rolls back, participant p2 fails rollback transiently,
//     and custody transfers to recovery until `runRecoveryCleanup()` runs.
//   - 'unresolved_rollback': rollback fails without durable abort decision (TRANSACTION_DECISION_IN_DOUBT / ROLLBACK_FAILED).
//   - 'commit_decided': rollback learns COMMIT was already decided (TRANSACTION_COMMIT_DECIDED).
//   - 'commit_unknown': COMMIT outcome is unknown (TRANSACTION_OUTCOME_UNKNOWN).
//   - 'commit_before_commit_point': COMMIT fails before its commit point (NOT_COMMITTED / ROLLED_BACK).
//   - 'begin_failed': BEGIN fails before transaction starts (NOT_COMMITTED / NOT_STARTED).
function createCoreV044TransactionalRuntime({
  filename = ':memory:',
  contract = createCoreV044ErrorContract(),
  mode = 'rolled_back',
  failureOrigin = 'callback',
  statementCode = 'DISTRIBUTED_PARTICIPANT_FAILURE',
} = {}) {
  const sqlite = createSqliteApplicationRuntime(filename);
  let nextTxSeq = 0;
  let currentMode = mode;
  let currentOrigin = failureOrigin;
  let currentStatementCode = statementCode;
  const decisions = new Map();
  const participantTombstones = new Map([['p1', new Set()], ['p2', new Set()]]);
  const participantStates = new Map([['p1', new Map()], ['p2', new Map()]]);
  const pendingRecovery = new Set();
  const history = [];

  function recordAbortDecisionAndTombstones(txId) {
    decisions.set(txId, {decision: 'ROLLBACK', status: 'ROLLING_BACK'});
    for (const participantId of ['p1', 'p2']) {
      participantTombstones.get(participantId).add(txId);
    }
  }

  function attemptParticipantPrepare(participantId, txId) {
    const tombstones = participantTombstones.get(participantId);
    if (!tombstones) throw new TypeError(`unknown participant: ${participantId}`);
    if (tombstones.has(txId) || decisions.get(txId)?.decision === 'ROLLBACK') {
      return Object.freeze({
        success: false,
        operation: 'PREPARE',
        participantId,
        transactionId: txId,
        failureCode: 'TERMINAL',
        outcome: 'NOT_COMMITTED',
      });
    }
    return Object.freeze({success: true, operation: 'PREPARE', participantId, transactionId: txId});
  }

  function attemptParticipantCommit(participantId, txId) {
    const tombstones = participantTombstones.get(participantId);
    if (!tombstones) throw new TypeError(`unknown participant: ${participantId}`);
    if (tombstones.has(txId) || decisions.get(txId)?.decision === 'ROLLBACK') {
      return Object.freeze({
        success: false,
        operation: 'COMMIT',
        participantId,
        transactionId: txId,
        failureCode: 'TERMINAL',
        outcome: 'NOT_COMMITTED',
      });
    }
    return Object.freeze({success: true, operation: 'COMMIT', participantId, transactionId: txId});
  }

  function runRecoveryCleanup() {
    const settled = [];
    for (const txId of [...pendingRecovery]) {
      participantStates.get('p2').set(txId, 'ROLLED_BACK');
      const record = decisions.get(txId);
      if (record) record.status = 'ROLLED_BACK';
      pendingRecovery.delete(txId);
      settled.push(txId);
    }
    return settled;
  }

  function buildAbortError(txId, original) {
    const isCallback = currentOrigin === 'callback';
    const primaryCode = isCallback ? 'QUERY_FAILED' : currentStatementCode;
    const primaryOperation = isCallback ? 'transaction' : 'query';
    const primaryProvenance = isCallback
      ? CORE_PROVENANCE.APPLICATION_CALLBACK
      : CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY;
    const vault = isCallback
      ? {hasCallbackException: true, callbackException: original}
      : {hasCallbackException: false};

    if (currentMode === 'rolled_back') {
      recordAbortDecisionAndTombstones(txId);
      participantStates.get('p1').set(txId, 'ROLLED_BACK');
      participantStates.get('p2').set(txId, 'ROLLED_BACK');
      decisions.get(txId).status = 'ROLLED_BACK';
      return contract.createCoreError(primaryCode, original?.message ?? 'Application database query failed', {
        cause: isCallback ? original : null,
        operation: primaryOperation,
        provenance: primaryProvenance,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
        storageRetrySafe: true,
        rollbackError: null,
        ...vault,
      });
    }

    if (currentMode === 'abort_decided_cleanup_pending') {
      // Genuine coordinator-decided abort: durable ROLLBACK decision recorded and abort
      // tombstones installed on participants before p2's rollback delivery fails.
      recordAbortDecisionAndTombstones(txId);
      participantStates.get('p1').set(txId, 'ROLLED_BACK');
      participantStates.get('p2').set(txId, 'FAILED_CLEANUP_PENDING');
      pendingRecovery.add(txId);
      const rollbackError = contract.createCoreError('ROLLBACK_FAILED', 'Transaction rollback failed', {
        operation: 'rollback',
        provenance: CORE_PROVENANCE.ROLLBACK_FAILURE,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING,
        storageRetrySafe: true,
        rollbackError: null,
      });
      return contract.createCoreError(primaryCode, original?.message ?? 'Application database query failed', {
        cause: isCallback ? original : null,
        operation: primaryOperation,
        provenance: primaryProvenance,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING,
        storageRetrySafe: true,
        rollbackError,
        ...vault,
      });
    }

    if (currentMode === 'unresolved_rollback') {
      // No durable abort decision recorded -> fail closed to unknown / unresolved.
      const rollbackError = contract.createCoreError('ROLLBACK_FAILED', 'Transaction rollback failed', {
        operation: 'rollback',
        provenance: CORE_PROVENANCE.ROLLBACK_FAILURE,
        transactionOutcome: CORE_OUTCOME.UNKNOWN,
        transactionSettlement: CORE_SETTLEMENT.UNRESOLVED,
        storageRetrySafe: false,
        rollbackError: null,
      });
      return contract.createCoreError(primaryCode, original?.message ?? 'Application database query failed', {
        cause: isCallback ? original : null,
        operation: primaryOperation,
        provenance: CORE_PROVENANCE.ROLLBACK_FAILURE,
        transactionOutcome: CORE_OUTCOME.UNKNOWN,
        transactionSettlement: CORE_SETTLEMENT.UNRESOLVED,
        storageRetrySafe: false,
        rollbackError,
        ...vault,
      });
    }

    if (currentMode === 'commit_decided') {
      decisions.set(txId, {decision: 'COMMIT', status: 'COMMITTED'});
      const rollbackError = contract.createCoreError('TRANSACTION_COMMIT_DECIDED', 'Transaction commit already decided', {
        operation: 'rollback',
        provenance: CORE_PROVENANCE.AMBIGUOUS_OUTCOME,
        transactionOutcome: CORE_OUTCOME.COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.COMMITTED,
        storageRetrySafe: false,
        rollbackError: null,
      });
      return contract.createCoreError('TRANSACTION_COMMIT_DECIDED', 'Transaction commit already decided', {
        cause: isCallback ? original : null,
        operation: primaryOperation,
        provenance: CORE_PROVENANCE.AMBIGUOUS_OUTCOME,
        transactionOutcome: CORE_OUTCOME.COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.COMMITTED,
        storageRetrySafe: false,
        rollbackError,
        ...vault,
      });
    }

    if (currentMode === 'commit_unknown') {
      return contract.createCoreError(
        'TRANSACTION_OUTCOME_UNKNOWN',
        'the transaction\'s outcome is unknown; some changes may have been committed',
        {
          operation: 'commit',
          provenance: CORE_PROVENANCE.AMBIGUOUS_OUTCOME,
          transactionOutcome: CORE_OUTCOME.UNKNOWN,
          transactionSettlement: CORE_SETTLEMENT.UNRESOLVED,
          storageRetrySafe: false,
          rollbackError: null,
        },
      );
    }

    if (currentMode === 'commit_before_commit_point') {
      recordAbortDecisionAndTombstones(txId);
      participantStates.get('p1').set(txId, 'ROLLED_BACK');
      participantStates.get('p2').set(txId, 'ROLLED_BACK');
      decisions.get(txId).status = 'ROLLED_BACK';
      return contract.createCoreError(currentStatementCode, original?.message ?? 'Commit refused before commit point', {
        operation: 'commit',
        provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
        storageRetrySafe: true,
        rollbackError: null,
      });
    }

    if (currentMode === 'begin_failed') {
      return contract.createCoreError(currentStatementCode, 'Begin transaction failed', {
        operation: 'begin',
        provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.NOT_STARTED,
        storageRetrySafe: true,
        rollbackError: null,
      });
    }

    throw new TypeError(`unknown Core v0.4.4 runtime stand-in mode: ${currentMode}`);
  }

  const runtime = {
    start: () => sqlite.start(),
    stop: () => sqlite.stop(),
    listTables: () => sqlite.listTables(),
    openApplicationDatabase(...args) {
      const database = sqlite.openApplicationDatabase(...args);
      return Object.freeze({
        query: (sql, params) => database.query(sql, params),
        async transaction(work) {
          const txId = `tx-core-v044-${++nextTxSeq}`;
          participantStates.get('p1').set(txId, 'ACTIVE');
          participantStates.get('p2').set(txId, 'ACTIVE');
          if (currentMode === 'begin_failed') {
            const error = buildAbortError(txId, null);
            history.push({txId, mode: currentMode, original: null, thrown: error});
            throw error;
          }
          try {
            const value = await database.transaction(work);
            decisions.set(txId, {decision: 'COMMIT', status: 'COMMITTED'});
            participantStates.get('p1').set(txId, 'COMMITTED');
            participantStates.get('p2').set(txId, 'COMMITTED');
            history.push({txId, mode: 'committed', original: null, thrown: null});
            return value;
          } catch (original) {
            const error = buildAbortError(txId, original);
            history.push({txId, mode: currentMode, original, thrown: error});
            throw error;
          }
        },
      });
    },
  };

  return Object.freeze({
    runtime,
    contract,
    setMode(nextMode, options = {}) {
      currentMode = nextMode;
      if (options.failureOrigin !== undefined) currentOrigin = options.failureOrigin;
      if (options.statementCode !== undefined) currentStatementCode = options.statementCode;
    },
    lastTransaction: () => history.at(-1) ?? null,
    transactionCount: () => history.length,
    transactionIds: () => history.map(({txId}) => txId),
    decisionOf: (txId) => decisions.get(txId) ?? null,
    participantStateOf: (participantId, txId) => participantStates.get(participantId)?.get(txId) ?? null,
    pendingRecoveryIds: () => [...pendingRecovery],
    attemptParticipantPrepare,
    attemptParticipantCommit,
    runRecoveryCleanup,
  });
}

export {
  CORE_OUTCOME,
  CORE_PROVENANCE,
  CORE_RECOVERY_REASON,
  CORE_SETTLEMENT,
  FAILURE_MODES,
  IMMEDIATE_RETRY_TIMING,
  createCoreV044ErrorContract,
  createCoreV044TransactionalRuntime,
  failingAt,
  instrumented,
  withEveryRunFailingAt,
  withMutatingCalls,
  withRejectionEnvelope,
  withTransaction,
};
