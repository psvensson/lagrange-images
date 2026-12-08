# 0032 — Atomic backend transactions for state and history

Status: implemented.
Proven by: test/lagrange-backend.test.js

## Context

Image mutations materialize current state and append a history event. The original backend boundary exposed `put` and `append` independently, so a failure between them could leave state without history or history without the corresponding state.

A static operation batch is insufficient because history events include the version assigned by the state write. Precomputing that version outside the commit would weaken optimistic concurrency.

## Decision

Every backend implements:

```js
backend.transaction(async (transaction) => {
  const stored = await transaction.put(
    collection,
    key,
    value,
    {expectedVersion},
  );
  await transaction.append(stream, eventFor(stored));
  return stored;
});
```

The transaction-scoped object exposes only the existing data primitives:

```text
get / put / scan / append / readStream
```

All callback operations commit together or none commit. Reads through the transaction observe its staged writes. A failed optimistic version check aborts earlier operations in the same transaction. The scoped object is valid only until the callback settles.

Image creation, shape/object/artifact/environment/Block writes and root changes use this path for their state-plus-history pair. Snapshots currently perform one state write and therefore do not require a transaction merely for uniformity.

The mock backend implements the same observable contract using isolated draft maps and one write gate shared by direct writes and transactions. This proves API semantics and rollback, not process-crash durability.

A parameterized backend conformance suite verifies ordinary versioned operations, atomic commit, callback-failure rollback and conflict rollback. The mock runs it now; a Lagrange adapter must run the same suite before being accepted.

## Consequences

- A successful image mutation cannot expose current state without its corresponding history event.
- History can safely include the actual stored record version.
- The Lagrange adapter has a precise transaction requirement without importing Lagrange internals.
- Toolchain multi-output persistence is unchanged; it remains a separate contract if a real toolchain requires whole-result transactional installation.
- Restart, crash and multi-node durability still require a real Lagrange backend proof.


## Amendment — explicit conditional stream append for guarded publication

A local native application can only be admitted against a compatible target
observation if the history revision is a precondition on publication itself.
Reading the revision, even inside a transaction, and then performing an ordinary
append that silently chooses a newer revision is insufficient.

The transaction seam gains the explicitly optional
`appendAtRevision(stream, expectedRevision, event)` capability. It appends the
same event as ordinary `append`, only at the given previous stream revision
(including zero for absence). The expected revision must be a non-negative safe
integer with room for its successor. Mock uses its existing draft/write gate;
the SQL adapter uses the existing stream-head conditional update and insert
path, not another storage or locking mechanism. A mismatch raises
`StreamRevisionConflictError`; storage conflicts/rollback failures propagate
rather than inventing a current revision. Never automatically retry with a
newer expectation. Earlier record writes/events in that transaction must
abort with the failed append. Legacy append behavior and the required base
adapter contract remain unchanged; callers requiring the capability refuse an
adapter that lacks it before writing.

The graph owner consumes this capability only for an explicitly guarded
image-local creation batch (ADR 0071 amendment). Mock and SQLite-backed
adapter proofs are distinct from the existing real public Lagrange transaction
lane. See `test/guarded-publication.test.js` and the shared
`fixtures/guarded-publication-scenario.js` composed into the unchanged real
transaction fixture. The latter must pass within its existing budgets;
no distributed admission claim follows from adapter tests.

The real Core proof at PR #382 head `661a9d90`, run `48121493964`, reached
conditional publication, observed expected revision 3 vs actual 4, and returned
the exact stream conflict as the cause of the public
`ApplicationDatabaseError` (`QUERY_FAILED`, `operation: query`,
`deferred: false`, `rollbackError: null`). The strict direct-error assertion
failed before checking persisted state. The SQL adapter preserves only its
exact callback conflict instance from that known completed-rollback envelope;
it does not reclassify rollback failures, unknown outcomes, or unrelated
errors. Keep the original refusal/zero-partial-state witness unchanged.
