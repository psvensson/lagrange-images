# ADR 0105: Lagrange adapter transaction retry contract

Status: proposed — design only and inactive. Nothing implements it. The adapter keeps no retry until every activation condition below holds.

## Context

Beads `lagrange-images-ss0n` (this decision), `lagrange-images-c3tz` (the Core defects),
`lagrange-images-j87h` (the topology interleavings and who tests them), `lagrange-images-f5kd`
(earlier cutover refusals).

The owner's instruction (2026-12-11), verbatim: "Design the future Images adapter
transaction-retry contract, but do not activate it until Core supplies a verified retry-safe
transaction outcome." and "Do not introduce retries for INTERNAL_ERROR,
DISTRIBUTED_PARTICIPANT_FAILURE or deferred:true alone."

The owner's architectural rule of the same day, sent to Core and shared with Images: "Users
should express intent and policies, not orchestrate Lagrange's internal state machines."
Images "should test ordinary application behaviour and documented outcomes, not manipulate or
depend on the internal topology", and "should remain unaware of whether a particular operation
triggered a partition split, a leadership transfer or some future storage-management
mechanism". Testing has three layers: Core deterministic tests control the interleavings
through Core's internal owner seams; Core-Images interaction tests run the actual application
workload against a test-controlled Core environment whose privileged access is not reachable
through the production API; Images public-contract tests exercise normal operations and
externally visible outcomes. This contract is written to that rule: the adapter acts on an
outcome Core declares and never on what caused it.

### What the adapter does today

Images reaches Core only through the public embedded path `createEmbeddedLagrange -> start ->
openApplicationDatabase -> query / transaction` (`src/backend/lagrange-backend.js:250-272`).
`LagrangeBackend.transaction(work)` (`src/backend/lagrange-backend.js:312-342`) calls
`database.transaction` once. It does not retry.

- Each call builds a fresh scoped view whose handles expire when the callback settles
  (`:183-211`, `:318-327`; proven by `test/lagrange-backend.test.js:88-105`).
- It records its own `StreamRevisionConflictError` if the callback throws one (`:323`). It
  returns that exact instance only from the known completed-rollback envelope: `QUERY_FAILED`,
  `operation: 'query'`, `deferred === false`, `rollbackError === null`, and `cause` the same
  object (`:334-339`; ADR 0032 amendment; `test/guarded-publication.test.js:108-157`).
- Every other rejection propagates unchanged (`:340`).
- Ordinary `put` and `append` run through `transaction` (`:292-302`). `get`, `scan`,
  `readStream` and `streamHead` are direct reads with no transaction (`:288-310`). Startup DDL
  is not a transaction (`:258`).

By reading Core `fdfeb23` (`src/query/application-database.js:233-290`, `:546-573`), a
non-Core error the callback throws after BEGIN, if it has no `code` of its own, arrives after a
successful rollback as `ApplicationDatabaseError` `QUERY_FAILED` with the thrown error as
`cause`. That includes the adapter's own `VersionConflictError`
(`src/backend/lagrange-backend.js:68-70`, `:84-91`). The adapter recovers only the stream
conflict. So on real Core a record `VersionConflictError` would reach callers wrapped, although
callers match it by name (for example `src/graph/ensure-records.js:116`). The SQLite stand-in
rethrows it unwrapped (`test/support/sqlite-application-runtime.js:64-70`). This was found by
reading code. A bounded observation on real Core `fdfeb23` then confirmed it (2026-12-11, Bead
`lagrange-images-btel`): a record version conflict and an arbitrary callback error both arrive in
that envelope with the thrown instance as `cause`. It is outside this decision. The version
conflict is repaired separately (PR #407, ADR 0032 amendment); the other callback errors are
recorded as `lagrange-images-zl7n`.

### What Core supplies today

Main pins Core `fdfeb23` (`.github/workflows/test.yml:131`). The newest Core examined is
`19a9f218`. The public application-database error surface is byte-identical at both revisions.
Unless marked otherwise, the facts below come from reading Core source and documents at those
revisions. They were not observed.

- `ApplicationDatabaseError` carries `code`, `message`, `deferred`, `operation`,
  `retryAfterMs`, `context`, `cause` and `rollbackError`. Core freezes it
  (`src/query/application-database-error.js:12-29`). It carries no transaction id.
- `code` is either one of the facade's own codes or an engine code passed through
  (`src/query/application-database.js:174-203`). `INTERNAL_ERROR`, `STALE_PARTITION_EPOCH`,
  `PARTITION_EPOCH_EVIDENCE_DEFERRED` and `TOPOLOGY_TRANSITION_ACTIVE` are engine codes
  (`src/query/query-constants.js:112-126`). None of them is in the facade's declared code set.
- `deferred` is true when the engine set either `deferRetry` or `deferred` (`:197-199`). So the
  flag says "try later". It does not say "nothing was committed".
- A COMMIT failure becomes `TRANSACTION_OUTCOME_UNKNOWN` unless the engine typed it as before
  its commit point (`:119-130`, `:179-182`). Core's own documentation says of this outcome:
  "Neither proves rollback or permits a blind retry"
  (`docs/current-capabilities-and-limitations.md:198`).
- Core documents that a failed, deferred or uncertain COMMIT is propagated without a rollback,
  and that "the coordinator may already be `COMMITTING` when it reports failure"
  (`architecture/application-database-sessions.md:120-125`, `:211-212`).
- An explicit transaction has a default 60-second budget from BEGIN
  (`docs/current-capabilities-and-limitations.md:198`).

So neither revision has a public, typed field or a documented code set that says "this
transaction did not commit, nothing it staged remains, and running it again is the intended
response".

### What has been observed (Core-owned shapes, all during real topology changes)

1. **Split cutover under a SELECT.** On `fdfeb23`, statement 1 of an explicit transaction was
   issued before a split cutover and failed after it with `INTERNAL_ERROR` "Partition service
   not found", `deferred: false`, `retryAfterMs: null`. The transaction rejected with the same
   object. This happened in all 3 observed splits (c3tz). Core `07de98b` added an epoch-fenced
   SELECT replan. By Core agents' reading, later statements may now get
   `STALE_PARTITION_EPOCH`, `TOPOLOGY_TRANSITION_ACTIVE` or `PARTITION_EPOCH_EVIDENCE_DEFERRED`
   with `deferRetry`.
2. **PREPARE or COMMIT after the split source dissolved.** On `07de98b` (one observation), every
   statement succeeded, then COMMIT failed with `DISTRIBUTED_PARTICIPANT_FAILURE`,
   `operation: 'commit'`, `deferred: false`.
3. **Leader moved while the transaction was open.** On `07de98b` and `19a9f218` this happened
   in 5 of 12 lab witness runs. Statement 2 was refused for 30 s and then failed with
   `DISTRIBUTED_PARTICIPANT_FAILURE`, `operation: 'query'`, `deferred: false`. Core's
   participant record says
   "outcome UNKNOWN". Core agents' reading: the transaction cannot have committed, and this
   should become a prompt, typed, retryable abort.
4. **Not observed.** By code reading of `19a9f218`, a refused BEGIN or first write during a
   split may surface as `INTERNAL_ERROR` with `deferred: true`.

Core agents' reading of the intended contract (not delivered, not verified): a prompt, typed,
retryable abort in the `STALE_PARTITION_EPOCH` / `TOPOLOGY_TRANSITION_ACTIVE` class, with
`deferRetry: true` (pgwire `40001` / `55P03`). The application then runs the whole transaction
again. Until that exists, any Images retry would rest on Images' own guess about Core failures.
ADR 0100 forbids that ("No second router, scheduler, retry classifier or transport"), and so
does `docs/lagrange-integration.md:135-137`.

## Decision (proposed, inactive)

### 1. One owner

The retry policy belongs to the interaction owner of `Backend contract -> Lagrange application
session`, the **Lagrange backend adapter** (`docs/ownership.md:27`, `:80`; AGENTS.md says the
interaction owner owns retry policy). The policy covers when to run the callback again, how
often, how long to wait, what is surfaced and what is recorded.

No caller, fixture or witness re-runs a Core transaction failure:

- not `GraphImageService` (`docs/ownership.md:79`);
- not the ensure owner, placement, remote resolution, Project or managed-installation owners,
  or language owners;
- not the real Lagrange fixtures, which own "no production readiness, transaction, retry or
  core performance policy" (`docs/ownership.md:133`);
- not the profiler or the witnesses.

Two endpoints retrying the same interaction is ownership drift (`docs/ownership.md:159`). Core
decides whether an outcome is retry-safe. The adapter decides only whether to act on Core's
declaration.

The backend contract (`docs/ownership.md:26`) keeps its own job: the transaction contract that
callers code against. Decision 5 adds one caller obligation to it. It does not add a second
retry policy.

### 2. The unit of retry is the whole callback

The adapter runs `work` again from the start, in a new `database.transaction`. It never re-sends
a single statement and never resumes a partly run callback.

Core dooms the transaction at the first statement failure
(`architecture/application-database-sessions.md:120-121`). After a leader move the staged
session no longer exists. A statement sent again would run against a different snapshot, and
the transaction would not be serializable.

### 3. The only trigger: Core's verified retry-safe outcome

A failed attempt may be run again only when Core has declared, through its public surface, that
this outcome is retry-safe. Retry-safe means all three of the following:

- the transaction did not commit;
- no participant kept anything it staged;
- running the whole transaction again is the intended response.

Images requires three kinds of evidence, all tied to one exact Core main revision R:

- **(a) Core's public declaration at R.** Core's application-database contract
  (`architecture/application-database-sessions.md` or its successor) names each
  `(code, operation)` pair, and any field values that must come with it (for example
  `deferred: true`, or a dedicated outcome field). For each pair Core guarantees the three
  conditions above. A dedicated field that Core sets only under that guarantee is preferred
  over a list of codes. Images asks for it; Core decides its form.
- **(b) Core-owned evidence at R, produced under Core's own workflow.** Tests show that each
  declared pair is produced for the topology shapes above: a leader move before PREPARE, and a
  split before or during PREPARE. Tests also show the pair is never produced once the commit
  point may have been reached. Core's change gate is green on R.
- **(c) Images evidence at R.** R is pinned on Images main through the ordinary pin advance,
  with the required lane green on the exact head (as in #399 and #403). The Core-Images
  interaction tests (the Images workload run in Core's test-controlled environment, tracked in
  `lagrange-images-j87h`) show the declared outcome reaching the unchanged adapter for each
  shape. Images' own tests assert only the declared outcome and the application-visible state;
  they do not trigger, wait for or inspect a split, a leader change or any other internal
  transition.

The adapter holds a **closed, frozen allowlist**. Each entry records:

- `code`;
- the admitted `operation` values;
- any field values that must also be present;
- `coreRevision` (R);
- the Core contract text at R;
- the Core tests and gate run at R;
- the Core-Images interaction test and its receipt at R.

Rules for the allowlist:

- It may only narrow what Core declared. Images never adds an entry from its own observation,
  inference or message text.
- The adapter cannot see the Core source revision at runtime: `package.json` says `0.4.4` at
  `9cbbf08`, `fdfeb23` and `19a9f218` alike. So the allowlist and the pin move together. A
  Core pin advance either re-establishes (b) and (c) for every entry at the new revision, or
  removes that entry in the same PR. A structural test checks that each entry's
  `coreRevision` equals the pin.
- If Core later publishes a contract or capability identifier for the outcome, `start()`
  requires it before any re-run is possible.

The runtime check on a failed attempt `n`:

```text
admissible(rejection, n) :=
      rejection is exactly the value database.transaction rejected with
  and rejection.name === 'ApplicationDatabaseError'
  and some allowlist entry e has e.code === rejection.code
      and e.operations contains rejection.operation
  and every field value e requires holds on rejection
  and rejection.rollbackError === null        (unless e is declared by Core to cover it)
  and the callback threw nothing, or threw exactly `rejection` (same object)
  and n < MAX_TRANSACTION_ATTEMPTS
  and elapsed-since-first-attempt + wait <= RETRY_WINDOW_MS
```

The identity check on the callback matters. Core returns a statement failure that the callback
passed through as the same object when rollback succeeds (c3tz records this). It keeps the
first statement failure even if the callback catches it and throws something else
(`architecture/application-database-sessions.md:120-121`). So the identity check excludes every
error that the callback, or an Images owner, produced itself.

### 4. Never re-run on

- `INTERNAL_ERROR`, with any `deferred` value or `operation`;
- `DISTRIBUTED_PARTICIPANT_FAILURE`, with any `deferred` value or `operation`;
- `deferred: true` alone, or together with any code that is not allowlisted for that
  `operation`;
- message text, such as "Partition service not found". Two Core constants share that text
  (c3tz);
- an unknown outcome: `TRANSACTION_OUTCOME_UNKNOWN`, or any other outcome Core reports as
  unknown;
- a COMMIT failure whose outcome Core does not declare. This means `operation: 'commit'` is
  admissible only through an entry whose Core declaration covers COMMIT explicitly. The absence
  of `TRANSACTION_OUTCOME_UNKNOWN` is not a declaration;
- any rejection with a non-null `rollbackError`, unless Core's declaration covers it;
- any error the callback produced: `VersionConflictError`, `StreamRevisionConflictError`,
  validation errors, or a Core error wrapping one of them;
- a lookalike: a different `name`, or an object that is not what `database.transaction`
  rejected with;
- any failure outside `transaction()`: direct reads, startup DDL, `stop`.

### 5. The callback must be safe to run again

This becomes a caller obligation of the backend transaction contract for every backend. Callers
cannot know which backend they get. A backend may run a callback again only after its storage
owner declared that the earlier attempt left nothing behind. At most one attempt commits, and
its result is the one returned. The mock never runs a callback twice.

A callback that is safe to run again:

1. produces durable effects only through its scoped transaction (already a domain rule:
   `docs/domain-agent-rules.md:46`);
2. changes nothing outside its own run. Counters, caches, locator invalidation, idempotency
   receipts, I/O, sends, language code, host effects, authority demands and foreign-runtime
   calls belong before the transaction call or after it returns;
3. takes every outside input (clock values, minted ids, expected versions, expected frontiers)
   from values captured before the call, and never advances or refreshes them. Running it again
   re-asserts the same observation, and storage re-checks it as a CAS precondition;
4. builds its result from fresh locals of its own run.

All current call sites satisfy this. Checked by reading:

| call site | callback | verdict |
| --- | --- | --- |
| `src/image/graph-image-service.js:69` (`putWithHistory`) | put + `event(stored)`; every `event` builder is pure (`:91`, `:101`, `:387`, `:681`); `at` captured before (`:375`, `:674`) | safe to run again |
| `src/image/graph-image-service.js:140` (`commitCandidateRecords`) | local `results`; guarded append at captured `expectedFrontier + results.length` (`:152`) | safe to run again; re-asserts the approved frontier |
| `src/image/graph-image-service.js:481` (`sweepRecords`) | reads and writes inside; local `receipts`; `at` captured at `:480`; locator invalidation after commit (`:515-517`) | safe to run again |
| `src/graph/remote-resolution.js:109` | put + append; counters run before the call (`:100-108`) | safe to run again; counters count requests, not attempts |
| `src/graph/placement.js:1095`, `:1235`, `:1257`, `:1278` | tombstones, candidates and `at` captured before; expected versions come from earlier reads; invalidation and receipts come after (`:1290-1292`, `:1304`) | each one is safe to run again. The sequence of several transactions remains the placement owner's |
| `src/backend/lagrange-backend.js:293`, `:301` | a single put or append | safe to run again |

No callback runs language code, a send or a host effect. Image-level user code runs between a
read and a separate CAS write, never inside a backend callback
(`docs/domain-agent-rules.md:330`).

The adapter's own per-call state is reset for each attempt: `callbackConflict` (`:315`) moves
inside the attempt. The scoped view and its `active` flag already belong to each attempt
(`:318-327`), so a handle that escaped a failed attempt cannot write into a later one.

Safety for unknown outcomes stays with the existing idempotent replay design:
ensure-exact-or-create, ADR 0076 lost-ack idempotency, and the commit-then-throw sweeps in
`test/support/recovery-harness.js`. Those apply when someone issues the operation again. The
adapter never turns an unknown outcome into an automatic re-run.

### 6. Bounds

These are proposed constants in the adapter. No option, environment variable or caller can
change them.

- **`MAX_TRANSACTION_ATTEMPTS = 3`**: the first attempt plus at most two re-runs. One topology
  event should cause one abort. A second abort covers an event that follows closely, such as a
  split followed by a leader placement cure. A third abort in a row is a persistent condition,
  and reporting it is Core's job, not Images' to absorb.
- **Wait before re-run k**: the larger of `retryAfterMs` (when Core supplies it) and a fully
  jittered backoff, uniformly drawn from `[0, min(2000, 100 * 2^k)]` ms. No transaction is held
  open while waiting.
- **`RETRY_WINDOW_MS = 10_000`**: a re-run starts only if the time since the first attempt
  began, plus the wait, is at most 10 s. A `retryAfterMs` that does not fit means no re-run.
  - The observed transitions fit inside it: about 3.8 s from split cutover to source
    dissolution on `07de98b`, and 1.5-3 s from a new leader's election to the old leader
    discarding its staged session (c3tz).
  - It is one sixth of Core's 60 s budget for one transaction.
  - The worst case for one adapter call is therefore about 10 s plus the last attempt's own
    Core budget, about 70 s. That is inside the smallest existing phase budget of 160 s
    (`fixtures/real-lagrange-suite.js:5-14`).

No acceptance deadline, phase budget or watchdog is extended (`docs/runbook.md:82-83`). If
re-runs push a phase past its budget, the phase fails.

### 7. An Images-level conflict is not a Core retry

`VersionConflictError` and `StreamRevisionConflictError` are refusals of the caller's own
observation. They are not transient Core aborts:

- Running the callback again with the same expectation fails again.
- Running it with a refreshed expectation would silently replace an approved observation. ADR
  0032's amendment forbids that: "Never automatically retry with a newer expectation."

So:

- The exact-envelope recovery of the adapter's own stream conflict (`:334-339`) stays as it is,
  is checked first, and is never a trigger.
- The owners of those conflicts keep deciding what a conflict means: ensure convergence,
  version tokens, guarded creation, class builder and Dictionary.
- Guarded publication stays sound. A re-run of `commitCandidateRecords` re-asserts the approved
  frontier. If another writer moved the frontier while the adapter waited, the re-run refuses
  with `StreamRevisionConflictError`, unwrapped as today. It never refreshes the approval (ADR
  0071 amendment).

### 8. What is surfaced and recorded

- **Success on attempt n**: the result of the callback run that committed.
- **Failure with no re-run**: exactly what the adapter throws today. This covers every
  rejection that is not admissible.
- **Failure after at least one re-run**:
  - If the final failure comes from Images (a recovered stream conflict, or an error the
    callback threw), it is surfaced as today. Conflict semantics stay with their owners.
  - Otherwise the adapter throws its own error (provisional name `TransactionAttemptsError`)
    with:
    - `attempts`, the total number of attempts including the first;
    - `reason`: `attempts-exhausted`, `window-exhausted` or `not-admissible`;
    - `cause`, the final attempt's Core error, unchanged (the same frozen object; never
      re-coded, never given a new message, never turned into success).

  Core freezes its error, so it cannot carry an attempt count. Re-throwing Core's error
  unchanged would hide the fact that re-runs happened.
- **Observation**: the adapter keeps read-only counters, in the style of
  `RemoteRecordResolver.stats()` (`src/graph/remote-resolution.js:24`):
  - calls that made a re-run;
  - re-runs;
  - successes after a re-run;
  - exhaustion, by code and by reason.

  It also keeps one record per admissible abort, holding:
  - attempt number;
  - Core `code`, `operation`, `deferred` and `retryAfterMs`;
  - whether `rollbackError` is present;
  - the wait chosen and the elapsed time;
  - the allowlist entry with its `coreRevision`;
  - Core's transaction id, when Core supplies one;
  - the outcome.

  The first attempt's error is kept in that record. Witness reports copy these records and never
  act on them. They are evidence, not a task tracker.

### 9. Scope

The policy covers `LagrangeBackend.transaction()` and the `put` and `append` methods that go
through it. It does not cover:

- direct reads or startup DDL. They stay without retry, and a read retry would need its own
  decision;
- the mock;
- backends that an embedder supplies through `lagrangeFactory`
  (`src/backend/create-backend.js:40-47`);
- the placement owner's dispatch retry. That retry is opt-in and repeats a dispatched send on
  any error (`src/graph/placement.js:431-452`; only a test opts in). It is not a Core
  transaction retry and must not become one.

## Activation gate

Until all of the following hold, `src/backend/lagrange-backend.js:312-342` stays exactly as it
is. There is no allowlist constant, no switch that is off, and no dormant code path.

1. Core main supplies the declaration in decision 3(a) at an exact revision R. It covers at
   least the leader move and the split before PREPARE, at the statement phase. Whether the
   COMMIT-phase shape 2 must also be covered before activation is an open owner decision.
2. The Core-owned evidence in decision 3(b) exists at R, including the negative tests for
   COMMIT and unknown outcomes. Core's change gate is green on R.
3. Images main pins R through the ordinary pin-only advance, with all required checks green on
   the exact head.
4. The four interleavings of `lagrange-images-j87h.1`-`.4` are covered at R by Core's
   deterministic tests and by the Core-Images interaction tests, which run the Images workload
   in Core's test-controlled environment. Each shows the declared outcome for its shape.
   Images triggers none of them.
5. The stand-in proofs below are written. Each falsifier is shown to go red under its mutation.
6. The owner explicitly approves activation, the bounds in decision 6 and the surfacing in
   decision 8.

The mechanism and its first allowlist entry land together, in one PR, under this gate.
Activation is a reviewed code change and never a configuration change.

On activation, the same PR:

- updates the adapter rows in `docs/ownership.md`;
- updates the Transactions section of `docs/lagrange-integration.md`, and reconciles `:135-137`
  so that a re-run on Core's declared outcome is described as Core's classification consumed,
  not an Images classifier;
- adds a Backend transactions rule to `docs/domain-agent-rules.md` for decision 5;
- advances this ADR's status.

The existing text of ADR 0032 is not edited.

## Proof plan (at activation)

- **`test/lagrange-backend-transaction-retry.test.js`**. These tests use the pattern of
  `test/guarded-publication.test.js:108-157`: a SQLite runtime whose `transaction` throws
  synthetic `ApplicationDatabaseError` envelopes. An injected clock and sleeper make waits
  observable.
  - An allowlisted envelope leads to a re-run with exactly one commit. State and history are
    written exactly once, and the result comes from the attempt that committed.
  - For every case in decision 4, the callback runs exactly once and the identical error object
    is surfaced. The cases include: `INTERNAL_ERROR` with `deferred` both true and false;
    `DISTRIBUTED_PARTICIPANT_FAILURE` at `query` and at `commit`; `deferred: true` with
    `QUERY_FAILED`; `TRANSACTION_OUTCOME_UNKNOWN`; an allowlisted code at `commit` that the
    entry does not cover; an allowlisted code with `rollbackError`; the allowlisted message text
    on another code; a lookalike name; a wrapped callback conflict; and a callback that threw
    something other than the rejection.
  - `MAX_TRANSACTION_ATTEMPTS` holds, and exhaustion surfaces `TransactionAttemptsError` with
    `attempts` set and `cause` identical to the final Core error.
  - The wait is at least `retryAfterMs`. A `retryAfterMs` larger than the window means no re-run.
  - A handle that escaped attempt 1 cannot write in attempt 2.
  - A re-run that meets a moved frontier surfaces an unwrapped `StreamRevisionConflictError`.
  - Each allowlist entry's `coreRevision` equals the pin in `.github/workflows/test.yml`.
- **`test/backend-transaction-reexecution.test.js`**.
  - It inventories every `.transaction(` call site in `src/`. A new site fails the test until
    someone reviews it against decision 5.
  - A test-only double-run wrapper over `MockBackend` runs each callback once against a draft it
    then discards, and runs it again for real. Committed state and history must equal those of a
    single run. It covers `createImage`, `putObject`, `setRoot`, `createRecords`,
    `createRecordsAtFrontier`, `sweepRecords`, a remote write and a relocation.
- **`test/support/backend-conformance.js`** gains one case for both backends: a callback that
  fails is invoked exactly once.
- **Existing proofs stay unchanged and green**: `test/guarded-publication.test.js`,
  `test/lagrange-backend.test.js` and the conformance suite.
- **Real Core**:
  - the Core-Images interaction tests for the j87h interleavings, hosted where Core and
    Images agree (open; `lagrange-images-j87h`). After activation each shows one committed
    outcome, at least two recorded attempts, and state and history exactly once;
  - the required lane `test/lagrange-backend-real.test.js` on the exact PR head;
  - repeated runs of the Life application witness `test/lagrange-application-real.test.js`,
    with its budgets and assertions unchanged. That witness exists today only on
    `agent/life-modern-core-witness-20261210` (draft PR #401).

Falsification. Apply each mutation alone; it must turn the named proof red.

| mutation | proof that must fail |
| --- | --- |
| retry on any `deferred: true` (allowlist check removed) | `deferred: true` with `QUERY_FAILED`; `INTERNAL_ERROR` with `deferred: true` |
| allowlist keyed on code only, ignoring `operation` | allowlisted code at an uncovered `commit` |
| `rollbackError` check dropped | allowlisted code with `rollbackError` |
| callback-identity check dropped | wrapped callback conflict; callback threw something else |
| match on message text | message text on another code |
| `retryAfterMs` ignored, or window ignored | wait at least `retryAfterMs`; oversize `retryAfterMs` |
| no attempt cap | exhaustion case |
| one scoped view reused across attempts | escaped handle |
| expected frontier refreshed on re-run | moved-frontier case |
| an impure callback added to `src/` | the double-run wrapper, or the call-site inventory |

## Alternatives considered

1. **Retry the single failed statement.** Rejected: Core dooms the transaction at the first
   statement failure, the staged session may be gone, and a re-sent statement breaks
   serializability (decision 2). Revisit when Core offers a public contract for resuming a
   statement inside an explicit transaction.
2. **Retry on `deferred: true`.** Rejected:
   - the flag merges `deferRetry` and admission deferral;
   - a deferred COMMIT is propagated without rollback;
   - by code reading of `19a9f218`, `INTERNAL_ERROR` may carry `deferred: true`;
   - the owner forbids it.

   Revisit when Core's public contract says `deferred: true` means retry-safe (decision 3) for
   a given code and operation. Even then it enters as allowlist entries, never as a bare flag.
3. **Retry on `INTERNAL_ERROR` or on message text.** Rejected:
   - it is untyped, and by the Core agent's reading Core's own documents call for a typed
     refusal (c3tz);
   - the message is not unique;
   - the retry would make up for a Core defect and hide it from the witnesses;
   - the owner forbids it.

   Revisit never. If Core gives one of these cases a typed code, that code is judged under
   decision 3.
4. **Retry on `DISTRIBUTED_PARTICIPANT_FAILURE`.** Rejected: at COMMIT the coordinator may
   already be committing, the participant record says "outcome UNKNOWN", and the owner forbids
   it. Revisit when Core splits it into typed outcomes, one for "not committed" and one for
   "unknown".
5. **Infer retry safety from the phase** (a failure before COMMIT with `rollbackError: null`).
   Rejected:
   - it is Images classifying Core failures, which ADR 0100 forbids;
   - it is necessary but not sufficient: it says nothing about whether the condition is
     transient, so it would re-run shape 1 against a retired partition;
   - it rests on the facade's pass-through internals.

   Revisit when Core publishes that rule as its own retry-safety declaration. It would then come
   in through decision 3.
6. **Retry in callers, in fixtures or in the witness.** Rejected:
   - two retrying endpoints is ownership drift;
   - callers see Core's envelope only wrapped;
   - a witness that retries proves its own retry, not the product;
   - fixtures own no retry policy.

   Revisit never for this arrow. Semantic convergence in callers, such as the ensure owner
   re-reading after losing a CAS, is not a Core retry and stays.
7. **Disable automatic splitting, or change Core thresholds or leader placement in the
   composition.** Rejected:
   - the owner forbids it;
   - it hides the topology events that Life must survive;
   - the composition owns no Core policy (`docs/ownership.md:134`).

   Revisit never from Images: by the owner's rule a policy "must describe a legitimate desired
   operating condition, not provide a back door into an internal transition", and deliberate
   interleavings belong to Core's test environment. Never as production configuration, and
   never to qualify Life.
8. **Extend deadlines or phase budgets.** Rejected by `docs/runbook.md:82-83`. Decision 6 fits
   inside the existing budgets. Revisit never as a way to absorb retries.
9. **Land the mechanism now, with an empty allowlist or behind a flag.** Rejected: nothing on
   real Core could show it wrong; it invites someone to add an entry without the gate; and a
   switch would let callers or witnesses turn it on. Revisit when the gate holds.
10. **Re-throw Core's error unchanged on exhaustion.** Rejected: the error is frozen and cannot
    carry `attempts`, and re-throwing it hides that re-runs happened. Revisit if Core's error
    gains attempt or transaction identity, or if the owner prefers an unchanged error surface
    plus observation records only.
11. **Bounds that callers can configure.** Rejected: that is a deadline extension by
    configuration. Revisit if a caller has a measured need for a smaller bound, never a larger
    one.

## Consequences

- This ADR changes no behaviour. The adapter, its exports and its errors are unchanged. Main
  stays on Core `fdfeb23`.
- Life over modern Core stays unqualified. `lagrange-images-c3tz` and `lagrange-images-j87h`
  stay open. Each topology shape stays a visible failure, and Images does not compensate for
  Core defects with retries, deadline changes, private imports or new orchestration.
- `docs/ownership.md` is not edited now. The arrow and its owner already exist, and its entries
  change when behaviour changes (as in ADR 0104's implementing commit).
- After activation:
  - a declared abort costs one more run of the callback, with all of its reads and writes;
  - with placement's dispatch retry turned on as well, attempt counts multiply;
  - callers see a new error type only when a re-run happened;
  - reports that read `error.code` read `error.cause.code` in that case.
- The wrapped `VersionConflictError` noted in Context is not addressed here; PR #407 repairs it.

## Open decisions for the owner

- The proposed values: 3 attempts, the backoff, and the 10 s window.
- The wrapper error on exhaustion versus Core's error unchanged (decision 8, alternative 10).
- Whether to ask Core for a dedicated outcome field rather than a code list, and for a
  capability identifier that `start()` can require (decision 3).
- Whether the commit-phase case (shape 2) must be covered before activation, or whether
  activation may start with statement-phase entries only.
