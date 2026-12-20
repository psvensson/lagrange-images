# Lagrange integration

## Current state

`lagrange-images` consumes Lagrange as a library rather than starting another daemon or importing private source paths. The backend loader probes the side-effect-free public `lagrange-server` package and constructs `LagrangeBackend` over `createEmbeddedLagrange()` and `openApplicationDatabase()`.

The image-side persistence and transaction semantics are explicit and covered by one reusable conformance suite running against both the mock and the SQL adapter. The mock remains the `auto` fallback when the package is absent.

## Handshake

The backend contract is intentionally small:

```text
lifecycle
  start / stop

ordinary operations
  get / put / scan
  append / readStream / streamHead

atomic work
  transaction(callback)
    -> get / put / scan
    -> append / readStream / streamHead
```

A transaction callback commits all scoped operations or none of them. Scoped reads see staged writes, optimistic version conflicts abort the transaction, and the scoped object expires when the callback settles.

This is an image-side abstraction, not a request for Lagrange to reproduce collections and streams as its database API. A Lagrange adapter may implement the contract over an embedded SQL/session transaction.

On real Core (`lagrange-server >=0.4.4`, pinned at `dee0bcb7`), a transaction whose callback rejects does not reject with the callback's error: Core wraps the rejection in a Core-branded, frozen `ApplicationDatabaseError` carrying authoritative `provenance`, `transactionOutcome`, `transactionSettlement`, and `storageRetrySafe` metadata. `createBackend({mode: 'lagrange'})` wires Core's public `ApplicationDatabaseError` and `recoverApplicationCallbackError` exports into `LagrangeBackend` and refuses older `lagrange-server` builds that lack them (zero legacy fallback).

The Lagrange adapter recovers the exact backend-contract conflict (`VersionConflictError`, `StreamRevisionConflictError`) its callback rejected with ONLY through Core's public `recoverApplicationCallbackError`, which requires authentic Core branding and completed rollback (`transactionOutcome === 'not_committed'`, `transactionSettlement === 'rolled_back'`, `rollbackError === null`). It never unwraps a callback conflict when `transactionSettlement === 'abort_decided_cleanup_pending'`, on unresolved rollback or ambiguous commit outcomes, on forged/copied/prototype-manipulated/proxied/caller-constructed errors, or on unrelated callback errors (ADR 0032 amendments).

The adapter runs a whole transaction callback again, in a new transaction, when Core's final rejection says that storage did not commit and that a retry is storage-safe, unless Core traces the failure to the callback or to a statement it refused to admit, or could not type it (`INTERNAL_ERROR`, `QUERY_FAILED`). At most three attempts start, within 10 s. A callback that reads stored state through its transaction, or puts without a stated version, is never run again, because a re-run could replace what another writer committed. The decision is Core's declared outcome, consumed through `nonCommitSettlement`; the adapter does not classify causes. A conflict, an unknown outcome and a BEGIN that never started are never run again, and the caller receives Core's rejection unchanged (ADR 0105). `transactionRetryStats()` reports what was run again.

For non-conflict publication failures, `LagrangeBackend.nonCommitSettlement(error)` / `confirmsNoCommit(error)` bind classification strictly to authentic Core-branded errors actually rejected by `this.transaction()` (excluding cross-backend errors, autocommit `query()` errors outside `transaction()`, extracted `rollbackError`, and errors thrown verbatim by a callback on a non-wrapping runtime), authenticated via `ApplicationDatabaseError` + `recoverApplicationCallbackError`, and classify only `transactionOutcome === 'not_committed'` with `storageRetrySafe === true`: `'rolled_back'` (with `rollbackError === null`) maps to `'rolled-back'`, `'abort_decided_cleanup_pending'` maps to `'cleanup-pending'`, and every other state (`not_started`, `unresolved`, `committed`, `ambiguous_outcome`, or unassociated/non-authentic errors) returns `null` / `false` so `GraphImageService` reports `RecordPublicationOutcomeUnknownError` (ADR 0109 amendment).

## Durable schema

The adapter owns five tables rather than copying the mock's in-memory maps literally:

```text
lagrange_images_images
  id / record_key / version / payload

lagrange_images_records
  id / record_key / version / payload

lagrange_images_snapshots
  id / record_key / version / payload

lagrange_images_stream_heads
  id / revision

lagrange_images_events
  id / stream_id / revision / payload
```

Every table has an `id` primary key for Lagrange routing. Identities use tagged composite keys whose variable parts are UTF-8 hex. Delimiters therefore cannot collide with image/object IDs, and collection scans become bounded primary-key ranges rather than unqualified table scans.

The schema does not reintroduce `class_id` or generic source columns as substrate semantics. Language class/type/code objects remain graph data above this layer. Composite record IDs retain both image locality and object-level distribution; measured split/index policy remains later work.

## Values and refs

The first durable codec stores the normalized graph record as JSON payload text. Canonical bytes are already base64 Values, integers are decimal Values, and refs remain explicit tagged records, so this preserves observable semantics. Later typed projections may accelerate measured queries without changing the graph contract. Backend row versions are not object identity.

## Transactions

Image creation and every versioned graph mutation commit the materialized record and its history event through one `backend.transaction()`. The event is constructed after `put()`, inside the same transaction, so it records the actual assigned version.

The mock implements rollback and transaction-local visibility with isolated in-memory drafts. That proves the backend API contract but not process-crash durability.

`test/support/backend-conformance.js` is the reusable acceptance suite. It runs against both backends for ordinary operations, atomic commit, callback rollback and version-conflict rollback. Adapter-specific tests cover key encoding, range scans, graph/history round trips and scoped-handle expiry.

The PR-only integration lane links a pinned source checkout of the public Lagrange
package and forms three Core processes on its one runner
(`fixtures/real-lagrange-core-peer.js`). A seed and a joiner peer are observed ready
through Core's own two-node formation facts; the application process then joins last
and starts one embedded backend through the unchanged adapter, whose first DDL runs at
once. Its transaction and kernel
scenarios run sequentially against that warm session. This is source-checkout
integration on one physical host, not a three-host, installed-package or
distributed-recovery proof. The transaction scenario proves one atomic
state/history round trip; the kernel scenario installs
the metaclass and class phases (22 records each), verify all 52 kernel records and their history, and
prove that reinstalling writes nothing. It then creates and rediscovers a fresh named class
through two dictionary/Behavior pairs, checking ordered history and write-free replay in the
same public backend session. The transaction records are checked again after the kernel
scenario. Isolation comes from distinct collection/stream and image identities, not
the application namespace (which is session identity only). Installed image contents
are never reused as fixture setup.

The fixture reports setup, each scenario and cleanup separately. The transaction and
kernel allowances remain 160 and 340 seconds. Setup has a 160-second bound and cleanup
20 seconds, all within one 500-second child envelope (the sum of the former child
limits). That shared ceiling can preempt a phase before its individual allowance;
resource exhaustion is inconclusive, never a functional pass. The parent requires a
complete ordered report and successful cleanup. Cold `transaction` and `kernel`
CLI modes use the same assertions for fresh-start/first-write reproduction; see the
runbook. This fixture change supplies no cold-start performance or admission-fix claim.
A separate file-backed compatibility-runtime test proves the
adapter mapping across restart. Real Lagrange process restart and multi-node
failure/recovery remain separate proofs.

Snapshots currently write one snapshot record and do not append an event. Logical revision-frontier semantics remain later work.

## Compute moves inward later

Start with boring durable storage. After access patterns are measured, move locality-sensitive work into placed WASM where it helps: graph traversals, project/index queries, history reductions, compiler passes over many code objects, and distributed activations that genuinely belong near data.

That is where `ctx.call()` and Lagrange placement become useful; not every object send should become distributed execution.

## Shared execution capabilities and application delivery (target)

Images is the owner of image graph semantics, local message resolution,
Blocks, language dispatch, activation and graph/Project materialization.
It is **not** a third Lagrange cluster execution provider or a second
service-deployment controller. Images must continue to use public Lagrange
facilities for physical partition routing, replication, Cell placement and
cross-node invocation. ADR 0092's Images-owned object locator and generic
placement intent are **semantic object-residency concerns**, not authority to
choose Lagrange Raft replicas or schedule Cells.

A future Images application can publish an immutable selected Project
release and have a Lagrange deployment consume that material. The existing
`installManagedProjectRelease()` persists imported graph and managed target
mapping **inside an Image**; it neither declares nor activates Lagrange
Bindings, and is not a competing cluster installer. Installed applications
that depend on Images semantics still need a compatible Images execution
engine; installing one must not imply embedding a complete independent VM
or daemon in every application's package. Engine provisioning/reuse,
deployment upgrade and rollback require separate Lagrange-owned contracts
and are **not implemented by this paragraph**.

The convergence target is one Lagrange host-capability contract:
WASM Components use the canonical host imports, and native OCI language
SDKs project those **same** supported capabilities 1:1 for the same admitted
Binding/world. Images can consume those facilities, while preserving its
own higher-level local message/Block semantics. Native OCI execution remains
a first-class customer-adoption path for existing languages and native
libraries, not a fallback after an obligatory WASM port. An Images method
send is not automatically a distributed invocation, and Images must not
introduce an alternate broker, fanout coordinator, authorization source or
retry classifier.

See Lagrange's
[Native OCI Call Cells](https://github.com/psvensson/lagrange/blob/main/architecture/native-oci-call-cells.md)
for the planned native SDK parity and the existing
[distributed public seam](https://github.com/psvensson/lagrange/blob/main/architecture/images-distributed-public-seam.md).
Neither document changes this repository's current backend guarantees or
ADR 0092's pending distribution proofs.

## No private imports

Never import `lagrange-server/src/...`. If integration requires a private class, expose the missing public seam deliberately.

## Integration checklist

1. [x] Use the public embedded runtime and application database session.
2. [x] Map Values, shapes, objects, artifacts and refs to a durable schema.
3. [x] Make state write + history append atomic.
4. [x] Add a reusable backend conformance suite and run it against the mock.
5. [x] Run the same conformance suite against the Lagrange adapter.
6. [x] Add file-backed mapping restart coverage.
7. [ ] Add a real Lagrange process-restart durability test.
8. [ ] Add multi-node failure/recovery durability tests.
9. [ ] Define logical snapshot/revision frontiers.
10. [ ] Only then move selected runtime work into distributed WASM.
