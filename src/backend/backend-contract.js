const REQUIRED_TRANSACTION_METHODS = Object.freeze([
  'get',
  'put',
  'scan',
  'append',
  'readStream',
  // Read-only stream-head read: the current committed high-water revision of a
  // stream. The backend owns stream persistence/head mechanics; this is a direct
  // head read, never a scan/reconstruction. Kept about STREAM HEADS only — the
  // backend has no notion of an Image frontier or a Project.
  'streamHead',
]);

const REQUIRED_BACKEND_METHODS = Object.freeze([
  'start',
  'stop',
  ...REQUIRED_TRANSACTION_METHODS,
  'transaction',
]);

class BackendContractError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BackendContractError';
  }
}

class VersionConflictError extends Error {
  constructor({collection, key, expectedVersion, actualVersion}) {
    super(
      `version conflict for ${collection}/${key}: expected ${expectedVersion}, actual ${actualVersion}`,
    );
    this.name = 'VersionConflictError';
    this.collection = collection;
    this.key = key;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

// Conditional append is an explicit optional transaction capability. An
// older adapter cannot silently ignore an options field on ordinary append.
class StreamRevisionConflictError extends Error {
  constructor({stream, expectedRevision, actualRevision}) {
    super(`stream revision conflict for ${stream}: expected ${expectedRevision}, actual ${actualRevision}`);
    this.name = 'StreamRevisionConflictError';
    this.stream = stream;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

// `transaction(work, {preconditionsStated: true})` declares that everything `work` depends on is
// immutable or is compared, in every run, with what the caller observed originally, and that `work`
// is safe to run again (ADR 0105). A backend may then run it again after an attempt that committed
// nothing. At most one attempt commits, and its result is the one returned. Without the declaration
// `work` runs at most once.
//
// What a rejected transaction establishes is an explicit optional backend capability (ADR 0109):
// `confirmsNoCommit(error)` answers true only when `error`, as this backend's `transaction()`
// rejected with it, authoritatively establishes that the transaction committed nothing. A backend
// without the method, and any other answer, says nothing: the caller must treat the outcome as
// unknown.
//
// `nonCommitSettlement(error)` is an explicit optional refinement alongside `confirmsNoCommit`:
// it answers one of `PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK` ('rolled-back') or
// `PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING` ('cleanup-pending') when confirmed, or
// `null` otherwise. A backend implementing only `confirmsNoCommit(error) => true` leaves the
// settlement as `PUBLICATION_NON_COMMIT_SETTLEMENT.UNSPECIFIED` ('unspecified'). The two contract
// conflicts above are refusals in their own right and are decided before non-commit confirmation.
const PUBLICATION_NON_COMMIT_SETTLEMENT = Object.freeze({
  ROLLED_BACK: 'rolled-back',
  CLEANUP_PENDING: 'cleanup-pending',
  UNSPECIFIED: 'unspecified',
});

function assertAppendRevision(revision) {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError('expected stream revision must be a non-negative safe integer with room to append');
  }
  return revision;
}

function assertMethods(value, methods, label) {
  if (!value || typeof value !== 'object') {
    throw new BackendContractError(`${label} must be an object`);
  }

  const missing = methods.filter(
    (method) => typeof value[method] !== 'function',
  );

  if (missing.length > 0) {
    throw new BackendContractError(
      `${label} is missing required methods: ${missing.join(', ')}`,
    );
  }

  return value;
}

function assertBackendTransaction(transaction) {
  return assertMethods(transaction, REQUIRED_TRANSACTION_METHODS, 'backend transaction');
}

function assertBackend(backend) {
  return assertMethods(backend, REQUIRED_BACKEND_METHODS, 'backend');
}

export {
  BackendContractError,
  PUBLICATION_NON_COMMIT_SETTLEMENT,
  REQUIRED_BACKEND_METHODS,
  REQUIRED_TRANSACTION_METHODS,
  VersionConflictError,
  StreamRevisionConflictError,
  assertAppendRevision,
  assertBackend,
  assertBackendTransaction,
};
