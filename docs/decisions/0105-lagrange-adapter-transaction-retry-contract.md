# ADR 0105: Lagrange adapter transaction retry contract

Status: implemented
Proven by: test/lagrange-backend-transaction-retry.test.js, test/backend-transaction-reexecution.test.js, test/lagrange-backend.test.js, test/lagrange-backend-real.test.js

## Context

Beads `lagrange-images-ss0n` (this decision), `lagrange-images-c3tz` (Life over modern Core),
`lagrange-images-j87h` (the topology interleavings and who tests them).

Core aborts an open transaction when the leader of one of its partitions moves, when a partition
splits under it, or when another writer got there first. `LagrangeBackend.transaction()` called
Core once, so each such abort reached the application as a failure, although nothing was wrong with
the request. Of 14 lab runs of the Life witness on Core v0.4.4 without a retry (2026-12-19 and
2026-12-20), nine failed on an abort that Core declared safe to retry. Six were `TRANSACTION_CONFLICT`
in the batch that publishes a Project release. Three were `DISTRIBUTED_PARTICIPANT_FAILURE` in an
ordinary write while the target Image was made. This decision covers the six, not the three.

On 2026-12-11 the owner asked for this contract to be designed but not activated "until Core
supplies a verified retry-safe transaction outcome", with no retry for `INTERNAL_ERROR`,
`DISTRIBUTED_PARTICIPANT_FAILURE` or `deferred: true` alone. On 2026-12-20, with Core v0.4.4
pinned, the owner decided to build it, acting only when Core's final error says a retry is safe.

### What Core v0.4.4 declares

Core `dee0bcb7` (`architecture/application-database-sessions.md`, `docs/execution-semantics.md`):

- Every rejection carries `transactionOutcome`, `transactionSettlement` and `storageRetrySafe`.
  `storageRetrySafe` is `true` "only when the canonical transaction owner positively proves storage
  non-commitment". An uncertain COMMIT and an unresolved rollback are always `false`.
- For a durable abort whose cleanup is pending it is `true` only when, among other things, no
  participant can still commit and "beginning a fresh transaction cannot violate storage
  correctness".
- It "never implies callback replay safety for external side effects, and Core never auto-replays
  user callbacks" (`docs/current-capabilities-and-limitations.md`). That part is Images' to
  establish (sections 1 to 3).

Core's own tests at that revision (`test/query/application-database-transaction-outcome-contract.test.js`,
`test/query/distributed-transaction-outcome-settlement-and-liveness.test.js`) cover a leader change
before PREPARE, a leader change after it, a split cutover, and the COMMIT and rollback outcomes
that must stay unknown. They were read here, not rerun.

Four facts shape the rule:

- The flag says a retry is **safe**, not that it would **help**. It is also `true` after a plain
  SQL error, and after the callback failed by itself.
- The statement error the callback sees, and the transaction's final rejection, are different
  objects. Only the final one carries the settled outcome.
- `deferred` was `false` in the observed aborts. It does not identify them.
- The code does not say what happened. At COMMIT, Core classifies a lost transaction session and a
  real conflict alike, as `TRANSACTION_CONFLICT` (`classifyRolledBackCommitFailure`), and its public
  projection then turns both into `WRITE_CONFLICT` (`projectTransactionParticipantFailure`). A
  session found lost at a statement stays `TRANSACTION_CONFLICT`. Checked by running both functions.

## Decision

### 1. One owner, and nothing is run again by default

The Lagrange backend adapter, the interaction owner of `Backend contract -> Lagrange application
session` (`docs/ownership.md`), owns the retry: when, how often, how long to wait, what is
surfaced. No caller, fixture or witness runs a failed Core transaction again.

Core's declaration covers storage. It does not cover what the caller checked before the call, and a
re-run does not check that again. `setRoot` checks that an object exists and then writes the Image
record; garbage collection of that object changes nothing `setRoot` states. Run again after such an
overlap, `setRoot` succeeded and left the root pointing at a swept record.

So a transaction is run again only when its caller declares it:

    backend.transaction(work, {preconditionsStated: true})

The declaration says that everything `work` depends on is immutable, or is compared in every run
with what the caller observed **originally**. The caller states a fact about its work. It does not
choose whether, when or how often to retry. A backend that never runs anything again ignores it.

### 2. The adapter holds the callback to the declaration

A declared callback loses the permission, for this call, when it:

- reads through its transaction (`get`, `scan`, `readStream`, `streamHead`);
- puts without an expected version, or appends without an expected revision;
- meets a version or revision conflict, even one it swallows.

A re-run that does one of these, or that compared no stream revision at all, commits nothing,
whatever its callback makes of the refusal. An expectation is never refreshed.

### 3. One operation declares it

`GraphImageService.createRecordsAtFrontier`, the guarded creation batch. Every history event of an
Image moves its frontier, so appending at the approved frontier compares everything in that Image.
What the frontier does not cover, this operation refuses: direct edges in the batch into other
Images, and an Image with peer topology, which it checks again at the start of every run. Its other
inputs (records, ids, times, the approval) are fixed before the call.

It declares on behalf of its caller, so a caller must not rest on a check of anything else that can
change, such as a record in another Image. Its one caller in `src/` does not. All nine aborts in the lab runs of Life with a
retry were this one call, made by `installManagedProjectReleaseAtFrontier`.

These stay as they were, with no re-run:

| Operation | What a re-run would not check again |
|---|---|
| `publishRecordChangesAtFrontier` (merge, upgrade, file import) | References into other Images, and the file import's reads of them |
| `setRoot`, `putObject`, `putBlock`, `putLexicalEnvironment`, `createRecords` and the other unguarded writes | The records they checked or refer to |
| `sweepRecords`, and any put without a stated version | The record itself |
| Relocation and its repair | The state of the other node |

To add one, show that everything it depends on is immutable or compared in every run, and run it
twice in `test/backend-transaction-reexecution.test.js`. That test lists every line in `src/` that
names the declaration, what carries it, or the operation that makes it, and fails on a new one.

A declaring callback must also be safe to run again: it writes only through its scoped transaction,
changes nothing outside its run, and builds its result from fresh locals.

### 4. Which aborts

A declared transaction is run again when all of these hold:

- the rejection is authentic and is the one this backend's own `transaction()` received, storage
  did not commit, and Core says a retry is storage-safe. This is exactly `nonCommitSettlement`
  (ADR 0109 amendment), so there is one reading of Core's envelope, not two;
- Core does not trace the failure to what it was asked (`provenance` is neither
  `application_callback` nor `transaction_admission`);
- the code is not `INTERNAL_ERROR` or `QUERY_FAILED`, which Core uses for a failure it could not
  type, and not `WRITE_CONFLICT`. Another writer got there first: what the call stated is stale or
  about to be, so the caller receives that error at once.

A plain SQL error (`TABLE_NOT_FOUND`, `SYNTAX_ERROR`) meets these conditions too. Running it again
does no harm and no good: it fails the same way, up to 3.5 s later.

`DISTRIBUTED_PARTICIPANT_FAILURE` is run again only in a declared transaction and with the
declaration of Core, never for its code. `deferred` is not read. A transaction Core never started (`not_started`) is not run again.
No code is taken as proof of a cause: should a conflict arrive as `TRANSACTION_CONFLICT`, the re-run
meets the moved frontier.

The unit is the whole callback in a new transaction. A single statement is never sent again: Core
dooms the transaction at its first failed statement.

### 5. Bounds

Constants in the adapter. No option, environment variable or caller changes them.

- Three attempts at most.
- The first re-run waits 250 to 500 ms and the second 1.5 to 3 s, at random. Core elects a new
  leader after 1 to 3 s by default, so shorter waits could spend every attempt inside one election.
  A longer `retryAfterMs` from Core is honoured.
- A re-run starts only within 10 s of the start of the first attempt. This is checked before the
  wait and again after it, because a blocked event loop ends a wait late.

No transaction is open during a wait. No deadline, phase budget or watchdog is extended. Stopping
the backend ends every wait at once, and no attempt starts on a backend that has begun to stop.

### 6. What the caller receives

- The result of the attempt that committed. At most one does.
- Otherwise Core's own last rejection, the same object, or the callback's contract conflict. There
  is no new error type, so `confirmsNoCommit` and `nonCommitSettlement` keep answering about the
  error the caller holds, and what they answer is true of the whole call: every earlier attempt was
  already known not to have committed.
- If a later attempt has an unknown outcome, the call's outcome is unknown.
- If a re-run's BEGIN is refused, or the re-run is refused under section 2, the rejection of the
  last attempt that counted is surfaced. If Core cannot confirm the rollback of a re-run refused
  under section 2, the caller receives Core's error for that attempt and what it says of the outcome.

`transactionRetryStats()` reports re-runs, calls a re-run completed, calls abandoned after a
retry-safe abort, and the latest retry-safe aborts. It is evidence: nothing decides from it.

## Evidence

- Real Core, required lane (`fixtures/real-lagrange-backend-scenarios.js`). Not run again: two
  overlapping appends, and a put without a stated version against a writer that commits after or
  before that put is refused. Run again: a guarded creation whose first attempt failed after it had
  written records and history. It leaves each record and each event once, and is refused when the
  frontier moved. **The cause of that failure is injected**, a statement over a table that does not
  exist. The abort, its settlement and the second commit are Core's.
- A real loss of leadership is seen in the Life witness on the lab, not in the required lane
  (`lagrange-images-c3tz`).

## What is not established

- **The split shape, from Images.** No partition split occurred in the lab runs. Core declares the
  outcome and tests it; Images has not seen its adapter meet one.
- **A leader that moves at COMMIT.** Core then says `WRITE_CONFLICT`, which is not run again, so the
  call fails as it did before. All nine aborts seen in Life were at a statement. Revisit if Core
  distinguishes the two at COMMIT.
- **`DISTRIBUTED_PARTICIPANT_FAILURE` in Life** (`lagrange-images-g4e6`) is not covered. All three
  were in an ordinary write, which declares nothing, so it fails as before although Core declares a
  retry safe. The cause is unknown.
- **Authority.** `createRecordsAtFrontier` confers and checks none. Authority that its caller
  checked and that is revoked during the call is not checked again. Without a retry that window is
  one attempt; with it, up to three.
- **That the cause is gone.** Measured on 2026-12-20: when the application's own Core node leads a
  table, a long run of reads awaited one at a time keeps its event loop busy for 2 to 4.8 s. Core's
  timers do not run, and another node takes the leadership over. The retry lets one operation
  survive that. It does not stop it from happening, and every other write still fails in it.

Two older defects were found on the way and are not changed here, with or without a retry: writes
that do not state the version they read (`lagrange-images-inkr`), and writes whose checked
reference is swept before they commit (`lagrange-images-ft9p`).

## Alternatives considered

1. **An allowlist of error codes.** Rejected: the code does not identify the cause (Context).
2. **Run every storage-safe abort again.** Built and rejected by review: a put without a stated
   version replaced the record of the writer it had lost to.
3. **Remember the versions the first attempt read and refuse a re-run that finds others.** Built and
   rejected by review: on Core a read can return what another writer committed after the transaction
   began, so the re-run finds the same version and replaces it.
4. **Run again whatever states its versions and reads nothing.** Built and rejected by review: it
   misses what the caller checked before the call (section 1). Leaving out `WRITE_CONFLICT` alone
   does not cure that, because the checked record can also change during the wait after any other
   abort.
5. **Let every operation at a frontier declare it.** Rejected for `publishRecordChangesAtFrontier`
   while it admits references into other Images. Revisit if it refuses them, or compares them in
   the transaction.
6. **Retry in callers, fixtures or the witness.** Rejected: two owners of one arrow, and a witness
   that retries proves its own retry.
7. **A wrapper error that counts attempts.** Rejected: ADR 0109's settlement answers are bound to
   the error Core rejected with. The counts are in `transactionRetryStats()`.
8. **Disable splitting, pin leaders, extend deadlines, or bounds a caller can set.** Rejected by the
   owner.
