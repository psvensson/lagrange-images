# ADR 0105: Lagrange adapter transaction retry contract

Status: implemented
Proven by: test/lagrange-backend-transaction-retry.test.js, test/backend-transaction-reexecution.test.js, test/lagrange-backend.test.js, test/lagrange-backend-real.test.js

## Context

Beads `lagrange-images-ss0n` (this decision), `lagrange-images-c3tz` (Life over modern Core),
`lagrange-images-j87h` (the topology interleavings and who tests them).

Core aborts an open transaction when the leader of one of its partitions moves, when a partition
splits under it, or when another writer got there first. `LagrangeBackend.transaction()` called
Core once, so each such abort reached the application as a failure, although nothing was wrong with
the request. In six lab runs of the Life witness on Core v0.4.4 (2026-12-19), five failed this way.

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
  establish (decisions 3 and 4).

Core's own tests at that revision (`test/query/application-database-transaction-outcome-contract.test.js`,
`test/query/distributed-transaction-outcome-settlement-and-liveness.test.js`) cover a leader change
before PREPARE, a leader change after it, a split cutover, and the COMMIT and rollback outcomes
that must stay unknown. They were read here, not rerun.

Three facts shape the rule:

- The flag says a retry is **safe**, not that it would **help**. It is also `true` after a plain
  SQL error, and after the callback failed by itself.
- The statement error the callback sees, and the transaction's final rejection, are different
  objects. Only the final one carries the settled outcome.
- `deferred` was `false` in all five observed aborts. It does not identify them.

## Decision

### 1. One owner

The Lagrange backend adapter, the interaction owner of `Backend contract -> Lagrange application
session` (`docs/ownership.md`), owns the retry: when, how often, how long to wait, what is
surfaced. No caller, fixture or witness runs a failed Core transaction again. The adapter acts on
the outcome Core declares and never on what caused it: not a split, a leader change or message text.

### 2. The trigger

A failed attempt is run again when all of these hold:

- the rejection is authentic and is the one this backend's own `transaction()` received, storage
  did not commit, and Core says a retry is storage-safe. This is exactly `nonCommitSettlement`
  (ADR 0109 amendment), so there is one reading of Core's envelope, not two;
- Core does not trace the failure to what it was asked (`provenance` is neither
  `application_callback` nor `transaction_admission`). The first includes the backend contract's
  own conflicts: they refuse the caller's observation, and running again would only repeat or,
  with a refreshed expectation, falsify it (ADR 0032). The second is a statement Core refused to
  admit, such as a payload over its size limit;
- the callback did nothing that makes it unrepeatable (section 3);
- Core could type the failure: the code is neither `INTERNAL_ERROR` nor `QUERY_FAILED`. An untyped
  fault stays visible even after a clean rollback.

`DISTRIBUTED_PARTICIPANT_FAILURE` is run again only with the declaration, never for its code, and
`deferred` is not read at all. A transaction Core never started (`not_started`) is not run again.

Some plain SQL errors that running again cannot cure, such as a missing table, satisfy all of this
and are run three times before they are reported. That costs a few seconds and no data.

The unit is the whole callback in a new transaction. A single statement is never sent again: Core
dooms the transaction at its first failed statement.

### 3. A callback that learned anything about stored state is not run again

Core refuses a write that lost to another writer. Run again, a write that rests on something the
callback read itself would rest on the winner's version and replace the winner's committed record,
and both callers would be told they succeeded.

So a transaction is run again only while everything its callback did rests on what the caller knew
before the call: puts that state their expected version, and appends, which replace nothing. These
make a callback unrepeatable:

- `get`, `scan`, `readStream` and `streamHead`;
- a put that states no expected version, because it takes the version from the stored record;
- a version or revision conflict, which tells the callback what is stored, even when it is swallowed.

A re-run that does one of them, because the first attempt failed before it got there, is refused. It
commits nothing, whatever its callback makes of the refusal. The call then ends with the conflict,
or with the first attempt's rejection.

What the first attempt read is no protection, and an earlier version of this change relied on it.
On real Core a read can return what another writer committed after the transaction began, and Core
refuses the write that follows. The re-run then finds the same version again and replaces it. The
independent review lost a committed record that way in 9 of 134 ungated garbage-collection sweeps.

In `src/` this leaves out `sweepRecords`, and every `putObject` or other write whose caller states no
version. They fail after an abort, as before this decision. Stating the version makes a write
eligible, and is what its caller should do anyway: without one, a put can replace what was committed
after its caller read the record, with or without a retry (bead `lagrange-images-inkr`).

### 4. A callback must be safe to run again

This is an obligation of the backend transaction contract, for every backend, because a caller does
not know which backend it has. The callback writes only through its scoped transaction; changes
nothing outside its own run; takes clock values, minted ids, expected versions and expected
frontiers from before the call; and builds its result from fresh locals.

`test/backend-transaction-reexecution.test.js` runs each call site in `src/` twice, the first time
into a discarded transaction and with the clock moved on in between, and compares state, history
and answers with a single run. It fails when a new call site appears that it does not run twice.
It cannot see a write that rests on what the callback read; section 3 covers that.

One callback changes something outside its run: the publication owner's `onStage` sets a flag that
says a write was issued. Setting it twice is the same as once, and it stays true of the call.

### 5. Bounds

Constants in the adapter. No option, environment variable or caller changes them.

- Three attempts at most.
- The first re-run waits 250 to 500 ms and the second 1.5 to 3 s, at random. Core elects a new
  leader after 1 to 3 s by default, so shorter waits could spend every attempt inside one election.
  A longer `retryAfterMs` from Core is honoured.
- A re-run starts only within 10 s of the start of the first attempt. This is checked before the
  wait and again after it, because a blocked event loop ends a wait late.

The bounds limit when an attempt starts, not how long it runs. In the real lane Core took about 3 s
to refuse an overlapping write, so a writer that keeps losing can wait 10 s or more for its answer,
where it used to wait 3.

No transaction is open during a wait. No deadline, phase budget or watchdog is extended. Stopping
the backend ends every wait at once, and no attempt starts on a backend that has begun to stop.

### 6. What the caller receives

- The result of the attempt that committed. At most one does.
- Otherwise Core's own last rejection, the same object, or the callback's contract conflict. There
  is no new error type, so `confirmsNoCommit` and `nonCommitSettlement` keep answering about the
  error the caller holds, and what they answer is true of the whole call: every earlier attempt was
  already known not to have committed.
- If a later attempt has an unknown outcome, the call's outcome is unknown.
- If a re-run's BEGIN is refused, its callback never ran, so the rejection of the last attempt that
  ran is surfaced. The BEGIN failure would report an unknown outcome for a call that is known to
  have written nothing.
- If a re-run is refused under section 3 and Core cannot confirm its rollback, the caller receives
  Core's error for that attempt, and what it says of the outcome.

A consequence for writers that overlap: the loser used to be told "not committed, confirmed by the
backend". One that states its versions is now run again and told what it lost to, as a `StreamRevisionConflictError` or
`VersionConflictError`. An `append` that lost now succeeds after the winner's.

`transactionRetryStats()` reports re-runs, calls a re-run completed, calls abandoned after a
retry-safe abort, and the latest aborts with code, provenance, settlement, whether the callback
could be repeated, elapsed time and wait.
It is evidence: nothing decides anything from it.

### 7. Scope

`LagrangeBackend.transaction()`, and `put` and `append`, which go through it. Not direct reads, not
startup DDL, not the mock, not a backend an embedder supplies, and not the placement owner's opt-in
dispatch retry, which repeats a send and is a different thing.

## What is not established

- **The split shape, from Images.** No partition split occurred in the six lab runs. Core declares
  the outcome and tests it; Images has not seen its adapter meet one. The earlier design made that
  a condition of activation.
- **That Life passes.** The retry removes one class of failure. Whether the witness then qualifies
  is for its own runs (`lagrange-images-c3tz`).
- **That the cause is gone.** Measured on 2026-12-20 (eight Life attempts, evidence on
  `lagrange-images-c3tz`): when the application's own Core node leads a table, a long run of reads
  awaited one at a time keeps its event loop busy for 2 to 4.7 s. Core's timers do not run, and
  another node takes the leadership over. No leadership moved without such a stall. The retry lets
  a transaction survive that; it does not stop it from happening.

## Alternatives considered

1. **An allowlist of error codes.** The first design of this ADR, because Core then had no outcome
   field. Rejected now: it would make Images classify Core's failures by cause. Revisit if Core's
   declaration turns out to be made for failures that should stay visible.
2. **Every storage-safe failure, untyped ones included.** Rejected: a fault Core cannot name would
   be absorbed silently. Revisit if Core types them.
3. **Retry in callers, fixtures or the witness.** Rejected: two owners of one arrow, and a witness
   that retries proves its own retry.
4. **A wrapper error that counts attempts.** Rejected: ADR 0109's settlement answers are bound to
   the error Core rejected with. The counts are in `transactionRetryStats()`.
5. **Disable splitting, pin leaders, or extend deadlines.** Rejected by the owner.
6. **Bounds a caller can set.** Rejected: a deadline extension by configuration.
7. **Make every caller state its expected version, and guard nothing here.** Rejected as the only
   protection: one forgotten version would silently lose a committed write. The independent review
   of this change found such callers, and reproduced the loss on real Core.
8. **Remember the versions the first attempt read and refuse a re-run that finds others.** Built,
   and rejected by the review for the reason in section 3. Revisit if Core offers transactions whose
   reads all come from the moment the transaction began.
