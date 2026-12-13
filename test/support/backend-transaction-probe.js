// Test seams over `backend.transaction`, for proofs about what one backend transaction leaves
// behind (ADR 0109). They replace the method on the backend INSTANCE for the duration of a body,
// the way fixtures/guarded-publication-scenario.js does, so the code under test runs unchanged.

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

const FAILURE_MODES = Object.freeze(['before the call', 'after the call returned']);

// The shape of the public ApplicationDatabaseError Core throws from transaction(callback), for
// emulating its envelopes above an adapter: by default the one for a failure that was rolled
// back (operation 'query', no rollbackError). Emulation only; nothing here is Core.
function coreTransactionFailure(message, fields = {}) {
  return Object.assign(new Error(message), {
    name: 'ApplicationDatabaseError',
    code: 'DISTRIBUTED_PARTICIPANT_FAILURE',
    operation: 'query',
    deferred: false,
    rollbackError: null,
    ...fields,
  });
}

// Replaces `backend.transaction` while `body` runs so that a transaction which rejects (and, on
// the backend under it, was rolled back) rejects with `envelope(original)` instead.
const withRejectionEnvelope = (backend, envelope, body) => withTransaction(
  backend,
  (transact, work) => transact(work).catch((original) => { throw envelope(original); }),
  body,
);

export {
  FAILURE_MODES, coreTransactionFailure, failingAt, instrumented, withMutatingCalls, withRejectionEnvelope, withTransaction,
};
