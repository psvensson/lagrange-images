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

// `appendAfter(stream, produce)` is an explicit optional transaction capability (proposed
// ADR 0119): ONE operation for "take the stream's next revision, let the caller do its work, store
// the event that work answers at the revision taken". The head is advanced FIRST, with no read of
// it before, so from that statement on every other transaction that advances the same head is
// either committed before this one or behind it. `produce` then runs inside the same transaction
// and answers the event. The revision is never handed out. A transaction in which a revision was
// taken and its event not stored cannot commit, whatever its callback makes of the failure
// (`BackendContractError`). It states no revision, so it is never run again (ADR 0105).
//
// While `produce` runs, the stream's revision is TAKEN and its event is not stored yet. In that
// time the transaction reads the stream's head as the revision taken and its events as those
// stored before it; other streams and records are used freely; and the stream accepts no other
// append, of any kind, from `produce` itself, from a call issued beside it, or through a handle
// kept from elsewhere. Such a call is refused with `BackendContractError`, and the refusal is
// final: the transaction cannot commit, whatever its work makes of it. The stream stays taken
// until the event is STORED, so also while the event `produce` answered is encoded. `produce`
// is not started once the transaction has ended.
//
// Not promised: when an event or a value handed to an operation is copied. A caller that changes
// one after issuing the operation and before it settles gets what the backend happens to do.
// Whether a copy at the call is promised is an open decision (proposed ADR 0119).
//
// A stream's head and its events are a pair for EVERY append operation (`append`,
// `appendAtRevision`, `appendAfter`): after a transaction, the head is the revision of the last
// event and the revisions are 1..head. An event that cannot be encoded fails before the head is
// read or changed. Once an append has changed the head, the transaction commits only with that
// revision's event stored. Appends to one stream issued together are carried out in the order
// issued. The work of a transaction awaits what it issued: one that returns while an append is
// unfinished does not commit.
//
// `scanPage(collection, {after, limit})`, also optional and transaction-scoped, answers
// `{entries, next}`: at most `limit` stored entries in the backend's own storage order, strictly
// after the cursor `after` (null from the start), and `next`, which is always present: the cursor
// to continue from, a non-empty string, after a page of exactly `limit` entries, or an explicit
// null when the collection is exhausted. A caller reads nothing else as the end. The cursor is
// the last STORED position the page read; it is opaque to the caller and does not depend on what
// the caller keeps of the page.
//
// `readStream(stream, {afterRevision, limit})`: `limit`, optional, bounds the events answered, in
// revision order, so a long stream is read in pages that continue from the last revision read. A
// caller that needs a whole stream establishes that by count against the head, never by a page
// that came back short.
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
