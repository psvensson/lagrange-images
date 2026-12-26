# ADR 0118: A commit to an Image is refused only by a change to what it read

Status: proposed (fourth draft, after two adversarial reviews and the measurement of step C0; not accepted)

This is a proposal. It changes no source code. It keeps the first decision of proposed ADR 0116
(the Image history frontier is the one concurrency token of an Image) and replaces its second
(a commit must find the head exactly where the frontier was read). It also needs amendments to
ADR 0105, to ADR 0109 and to one mandatory rule, listed under "What this changes". Beads
`lagrange-images-m0xr`, `lagrange-images-ft9p`, `lagrange-images-inkr`. Number 0117 was a draft
that was set aside and never merged.

Scope: one Image on one backend. An Image on one Lagrange, replicated over any number of nodes, is
one backend. References into other Images and peer topology are not covered, as in ADR 0116.

## Review history

- **Draft 1, reviewed adversarially (local reviewer, read-only, nothing run).** Three blocking
  findings, all confirmed against the code and the ADRs, and answered here:
  - On real Core an overlap of two commits is decided by Core's own error, not by the frontier
    condition, so the draft's loop would not see it (ADR 0109, "What those observations do not
    show"). See "Two different races" and step C0.
  - The draft's dependencies for a put covered only the references the service checks. A put
    that names a record in a slot, with a collection removing that record in between, would have
    committed. ADR 0116's comparison refuses it. See Decision 2, mode `write`.
  - The draft said ADR 0105 was "not changed in principle". It is changed. See "What this
    changes".
  - Also taken: the reviewer's simpler form (three modes, no vocabulary in the hands of callers),
    own ids decided by the stated version, plans keep the second head read, an unknown outcome is
    never settled by reading the history.
- **Draft 2, reviewed by the same reviewer.** Nothing blocking for a proposal whose first step is
  a measurement. Three serious findings, answered here:
  - Mode `write` is sound only for an operation whose decision rests on nothing but the records
    it names and writes. Draft 2 read as if every put could use it. A class evolution that read
    the instances of a Shape would have committed past a new instance. See Decision 2.
  - "A put with no stated version stays last-writer-wins" was false as specified: the version
    the commit owner read would go stale and refuse the put. See Decision 2.
  - The proposal's own measurement speaks against its value for single writes: no service write
    call of the Life diagnostic had another commit inside it. See "What is not shown" and C0.
  - The reviewer verified that a live Shape is never rewritten by any service path, so mode
    `write` needs no rule for it.
- **Draft 4, after step C0 was measured (2026-12-25 and 2026-12-26).** See "What step C0
  measured". The owner agreed in principle, on 2026-12-26, to two consequences, and they are
  written here as proposed decisions, not accepted ones: the finer rule is kept for single writes
  (Decision 2 stands, the fallback is not taken), and Decision 5 is candidate (b2). The owner
  also set an order: before a broader retry is built, establish whether Images itself creates
  the contention that Core could handle. A first comparison is reported in the same section.

## Finding

ADR 0116 makes a decision hold at commit by one comparison: the history head must still be the
frontier the decision started from. That is sound, and coarser than what it protects.

- **Unrelated writes refuse each other.** A prototype of ADR 0116's step S4 on main `5aa54f0`
  (single-record writes commit at the frontier, read as late as possible, no retry) turned two
  existing tests into `StreamRevisionConflictError`, out of 23 write-heavy test files, on the
  mock:
  - three unrelated Smalltalk evaluations at once on one Image (`test/integer-protocol.test.js`);
  - three concurrent first creates of Projects that share ids (`test/shape-admission.test.js`).
- **A collection is refused by any write**, also one that touches nothing it decided from
  (ADR 0116, cases C6 and C7, and its "Costs").

## Two different races

They have different owners today, and the first draft treated them as one.

1. **The decision window.** Another writer commits after an operation read the frontier and
   before the operation's transaction begins. The operation's transaction then finds the head
   moved. This is the race ADR 0116 is about, and the one this proposal changes.
2. **The overlap of two transactions.** Two transactions that both append to one Image's history
   are open at once. On real Core the loser is refused by Core itself, with a participant failure
   at its own statement or `WRITE_CONFLICT` at commit, and the adapter tells that it was not
   committed (ADR 0109; `fixtures/real-lagrange-backend-scenarios.js`, `proveOverlapIsNotRunAgain`).
   Nothing runs it again: ADR 0105 proves that as a requirement.
   - So on Core today, two unrelated writes to one Image whose transactions overlap already
     leave one caller with Core's error. That is so with or without ADR 0116.
   - The mock and the SQLite-backed adapter never overlap two transactions, so no test backend
     shows this race.

Making unrelated writes succeed on a cluster needs both: a finer comparison for race 1, and an
answer to who tries again after race 2.

## What the substrate already gives

Read from the code on `32b35f7`, for one backend.

1. **Every write to an Image's records or root appends one event to the Image's history**, in the
   transaction that writes it. The event types are `shape.put`, `object.put`,
   `code-artifact.put`, `lexical-environment.put` and `block.put` (each carries the stored record
   whole), `record.swept` (names the removed id), `image.root-set` (names the new root) and
   `image.created`. Peer topology adds two relocation events and one write with no event
   (`src/graph/placement.js`); it is out of scope.
2. **Events are immutable and numbered without gaps.** `readStream(stream, {afterRevision})`
   answers the events after a revision, each with its revision.
3. **`appendAtRevision(stream, expectedRevision, event)` appends only at the stated head.** On the
   Lagrange adapter it reads the head row in the transaction and updates it conditionally; the
   event row's key is the stream and the revision, a second guard.
4. **Three functions in the service pair a put with its event**: `putWithHistory` (single
   records, the Image row), `commitRecordChanges` (batches and the publication) and the
   transaction of `sweepRecords`. All are in `src/image/graph-image-service.js`.
5. **One owner answers which records a record names**: `referencesOfRecord`
   (`src/graph/references.js`). The collector's index uses the same owner.

So the history between the frontier an operation read and the head at its commit lists everything
that changed in between. ADR 0116 compares its length with zero. It can be read instead.

## Decision (proposed)

1. **The rule.** An operation reads the frontier F before every read its decision rests on. It
   commits at the head its commit finds, if no event after F and up to that head conflicts with
   the operation's mode. Otherwise it is refused with `StreamRevisionConflictError`, stating F as
   expected and the head found as actual.
2. **Three modes, and the commit owner derives the dependencies.** No caller states a
   dependency or passes a function.

   | Mode | Used by | An event after F conflicts when |
   |---|---|---|
   | `write` | a put of one record, a root change, an insert-only batch, an ensure | it removes a record that a candidate of the change set names, or the new root. Ids created in the same change set are left out. |
   | `collection` | the collector's removal | it puts or removes a victim; it puts a record that names a victim; it sets the root; it puts a branch head |
   | `everything` | every other guarded operation | always: ADR 0116's comparison |

   - **A candidate's own id is not judged from the history.** Its put at the stated version
     decides, with `VersionConflictError` as today. The ensure owner, the minted-id retry of
     ADR 0067 and the other callers that adopt a winner on that error keep working.
   - **A put with no stated version stays last-writer-wins, within the bound.** The commit
     owner reads the stored record for the kind rule and states the version it read. A version it
     read itself is read again on each attempt; a version the caller stated never is. Under
     contention such a put can now be refused when the bound is spent. That is a change of
     contract for its callers (for example `src/object/migration.js`), to be audited in C2.
   - **`write` is only for an operation whose decision rests on three kinds of read**: that the
     records its candidates name are live; the content of records that never change (Shapes,
     code artifacts, blocks); and its own ids, at stated versions. It does not cover the content
     of a mutable record the operation read and does not write, a scan, or an absence.
     - So an operation that decides from more than its candidates uses `everything`: a class
       evolution, an upgrade, a merge, an import, the publication, and every call in which the
       caller passes F. Each may be moved to a finer mode only by its own reviewed step.
   - `write` relies on two facts: a record's kind never changes (the kind rule, step C2), and a
     live Shape is never rewritten (`putShape` and `createRecords` insert at version 0, and the
     publication refuses to update a Shape; verified in review).
   - **A collection with `includeDerivedArtifacts` uses `everything`.** Reachability then also
     runs from a source to what is derived from it, which no forward reference shows.
   - **A plan, a dry run and a collection with nothing to remove keep ADR 0116's second head
     read.** They report a reading of one frontier.
   - An event type the commit owner does not know conflicts in every mode.
3. **One commit primitive, `commitRecordChanges`.** It takes the Image, F, the mode and the
   change set. The Image row of a root change becomes one of its changes.
   1. Read the head H. Read the events after the last validated revision V (first F), outside
      any transaction.
   2. The events must be exactly V+1 up to a revision at or past H. A hole inside them is
      refused: it is "cannot tell", not "nothing happened". A head below V, or events that stop
      short of H, is a read that lags: go to step 1, within the bound.
   3. Refuse if an event conflicts. Otherwise V becomes the last revision read.
   4. In one transaction, with no read: put each change at its version and append its event at
      V, V+1 and so on with `appendAtRevision`.
   5. On a `StreamRevisionConflictError` from the backend, in a mode other than `everything`, go
      to step 1. In mode `everything` it is surfaced as it is, as today. On anything else, stop:
      the error is surfaced unchanged.

   The commit owner relies on the backend contract here: a conflict error means nothing was
   written. On the Lagrange adapter that is the adapter's guarantee, not something the commit
   owner can check.

   An outcome that is not known is never settled by reading the history. After a lost
   acknowledgement the history holds the operation's own events, and reading them would report a
   refusal for a write that committed.
4. **Step 5 is bounded** by a stated count and a stated time, after which the operation is
   refused with `StreamRevisionConflictError` stating F and the head last found. It has one
   cause, a head that moved, and one owner, the
   commit owner. It never repeats what the operation decided: every event that arrived is read
   and judged first.
5. **After Core refuses an overlap (race 2), the adapter tries again, and only a transaction
   that states its preconditions (proposed; candidate (b2) below).** Step C0 measured that
   "nobody" is not tenable as the code stands: with three nodes writing one Image, more than
   half of the writes received Core's `WRITE_CONFLICT`.
   - Commits declare `preconditionsStated`. The adapter, by ADR 0105, runs the callback again at
     the same V after its wait, also after `WRITE_CONFLICT`. If the winner committed, the rerun
     meets the moved head and step 5 takes over. It amends section 4 of ADR 0105.
   - **A confirmed rollback is not, alone, a reason to run anything again.** It shows that the
     first attempt changed nothing. It does not show that what the application decided still
     holds. A transaction is run again only when every fact its effect rests on is stated inside
     it, so that the second run checks them again: the stated version of each record it writes
     and the stated revision it appends at. A write that rests on a check made outside its
     transaction is not run again; it is surfaced.
   - **Not to be built yet.** The owner's order of 2026-12-26: first establish whether the
     adapter's own way of appending creates the contention ("What step C0 measured"). If it
     does, the overlaps this decision answers become rare, and its extent is decided again then.

   The candidates that were considered:
   - **(a) Nobody**, as today. An overlapped writer receives Core's error. Refuted as a default
     by C0.
   - **(b) The adapter**, by ADR 0105, but losers by `WRITE_CONFLICT` are still surfaced. C0
     saw no other kind of loser, so (b) would run nothing again.
   - **(b2)** As proposed above.
   - **(c) The commit owner** goes back to step 1 on a non-commit the adapter confirms.
     Recommended against: it is ADR 0105's rejected alternative 6 (two owners of one arrow), it
     has no wait of its own, and a confirmed non-commit also follows errors that must not be
     tried again.
6. **The integrity rules have one owner, the commit owner**, which sees the whole change set:
   - a put never changes the kind of a live record (ADR 0116, K; decided 2026-12-25);
   - a removal is committed in mode `collection`, or in mode `everything` from a caller that
     read the whole Image at F and found nothing naming what it removes. Today that is a branch
     merge (ADR 0116, R; decided 2026-12-25). How such a caller shows it, and how a removal
     without it is refused (case R2), is decided in step C6;
   - `sweepRecords` is retired, and `deleteBranch` marks its branch deleted. The collector then
     reads the mark: a marked head pins nothing and is not a root.
7. **A multi-record operation is one change set, committed once** (ADR 0116, Decision 6), in
   mode `everything` (Decision 2).
8. **A Smalltalk send is not an operation in this sense.** It is protected by the versions of the
   objects it writes, as today. Measured on main with two runtimes stepping their own Life
   models: 23 of 24 sends had a commit of the other runtime inside them, and 0 of 48 service
   write calls did.

## What step C0 measured

Diagnostic evidence from draft pull request #442, which is never merged. Core `f3357df`, three
nodes on one hosted runner, an Images runtime on every node. Nothing was retried anywhere. The
rates are for writers with no think time, one run for each venue, so they are a worst case with
no variance figure.

**Both races exist on a cluster** (30 creates from each node, 90 attempts a phase, containers at
Lagrange's defaults and uncapped processes):

| Phase | Told ok | What the others received |
|---|---|---|
| One node at a time | 90 and 90 | nothing failed |
| Three nodes at once, main as it is | 41 and 40 | `WRITE_CONFLICT`, rolled back, every one |
| The same, each put committed at the head read just before it (ADR 0116's comparison) | 39 and 36 | 26 and 33 `WRITE_CONFLICT`; 25 and 21 `StreamRevisionConflictError` |

- Race 1 is real on three nodes: the exact comparison refused 21 to 25 of 90 writes whose only
  fault was that another node had committed. On the SQLite stand-in it was 0 of 48. So the finer
  rule of Decision 2 is kept for single writes, and the fallback of draft 3 is not taken
  (proposed).
- Race 2 is larger, and it is there on main today: creates of different objects collide.
- Every refusal was a confirmed non-commit. There was no unknown outcome.

**Where the collisions come from** (40 creates from each node, two rounds, 240 attempts a cell
and venue; afterwards every Image was read back):

| Configuration | In flight a node | Told ok |
|---|---|---|
| One Image, the append as it is | 1 | 141 and 108 of 240 |
| One Image, the append as it is | 3 | 56 and 54 of 240 |
| An Image for each node, the append as it is | 1 | 240 and 240 of 240 |
| An Image for each node, the append as it is | 3 | 91 and 101 of 240 |
| One Image, an experimental append that advances the head in one statement and reads the revision afterwards | 1 | 228 and 240 of 240 |
| One Image, the same experimental append | 3 | 240 and 240 of 240 |

- The collision is the Image's stream-head row. Writers of separate Images use the same tables
  and never collided at one write in flight.
- Core waits for the holder of a row and evaluates the waiting statement again, unless the
  waiting transaction has read what the holder changed. The append reads the head row before
  its conditional update, so it cannot be made to wait. The measurement agrees with that
  reading of Core's source; it does not prove the mechanism.
- With the experimental append every history was intact: gapless to the head, one put for each
  write told ok, nothing for a refused write.
- Not diagnosed: 12 conflicts that remained with the experimental append at one write in flight
  (containers only). Not measured: an append at a stated revision written as one statement,
  updates of one record, change sets of several records, the mock and the SQLite stand-in.

The experimental append is not part of this proposal and changes no decision in it. It bears on
how much of Decision 5 is needed, and on the cost named under "Costs and limits".

## What is not shown

- **Where the finer rule matters most**: operations with long decision windows. A collection
  reads the whole Image; under ADR 0116 any write in that time refuses it. C0 measured single
  writes only.
- **That one history for each Image is the right ceiling.** Every commit of an Image advances
  one row, which Core cannot split. Whether each mutation needs one gapless, ordered history is
  a separate investigation; this proposal assumes ADR 0071 as it stands.

## Why it holds

Premises, all for one backend:

- P1. `appendAtRevision(V)` commits only if the head is V.
- P2. A read outside a transaction returns committed data only.
- P3. A decision read is not older than F (ADR 0116, "Read consistency (bounded)": shown on
  the mock and on SQLite, not established on Core, where records, heads and events are separate
  tables and reads outside a transaction share no snapshot, ADR 0115). This proposal neither
  needs more of P3 than ADR 0116 does nor repairs it.
- P4. Every write of the Image's records or root appends an event that describes it.

Take an operation with frontier F that commits at V, and an event e with F < revision(e) ≤ V.
The operation read e: by the gap refusal and P2 it read every event up to V, and by P1 there was
none after V. Its mode judged e and found no conflict. By P4, e is all that happened at that
revision. A decision read that had already seen e's effect is judged the same way, because the
judgement depends on e alone, not on which reads saw it.

| Pair | Who commits second | What refuses it |
|---|---|---|
| A put of an object of Shape `s2`, and a collection that removes `s2` | the put | `write`: the candidate names `s2`, which was removed |
| the same | the collection | `collection`: a put names the victim `s2` |
| A put of the root's object naming `b` in a slot, and a collection that removes `b` | the put | `write`: the candidate names `b`, which was removed |
| the same | the collection | `collection`: a put names the victim `b` |
| `setRoot` to `b`, and a collection that removes `b` | `setRoot` | `write`: the new root was removed |
| the same | the collection | `collection`: the root was set |
| Two puts of unrelated new records | either | nothing: both commit |
| Two ensures of the same id | the second | its put at version 0: `VersionConflictError`, and the ensure owner reads the winner |
| A collection, and a write that names nothing it removes | either | nothing: both commit |

## What this changes

- **ADR 0116.** Kept: Decision 1, Decision 3 as implemented in S1 (the collector uses
  `everything` until step C6), the kind rule and the removal rule as decided, Decisions 6 and 8,
  every counterexample. Replaced: Decision 2's comparison; Decision 7; steps S3 to S5 and I1 to
  I3 as separate repairs. Loosened: C6 and C7, for a collection that has something to remove.
- **ADR 0105, an amendment, under every candidate of Decision 5.** It says that no caller runs
  a failed transaction again, and section 2 that "an expectation is never refreshed". Step 5
  runs a new transaction and states a new revision, after judging every event since the last
  one. Section 3 and the mandatory rule at
  `docs/domain-agent-rules.md:47` name `createRecordsAtFrontier` as the one operation that
  declares, qualified by an audit of its one caller. Under candidates (b) or (c) of Decision 5,
  the puts and batches declare as well, and they have many callers.
  - What a caller checked before the call and did not state stays uncovered, exactly as for a
    Smalltalk send (Decision 8). With a bounded loop that window is longer than one attempt.
    The amendment must say which callers may rest on such checks.
- **ADR 0109, an amendment.** It rejects "automatic retry at a newer frontier" because that is a
  new plan and a new authorization. For mode `everything`, which the publication uses, nothing
  changes: any event refuses. For `write` and `collection`, step 5 commits at a newer frontier
  after judging what arrived. Whether an authorization made for a frontier may be used at a
  later one that was judged unchanged in what it covers is part of the amendment.
- **Step 5 is a second loop.** ADR 0116's alternative 5 and the roadmap rule out a second retry
  policy. This proposal asks for one, with one cause and one owner, and says so.
- **`appendAtRevision` becomes required** for every write of an Image, on every backend. Today
  it is an optional capability.

## Steps

Each is reviewed alone. C1 to C4 are proven on the mock and on the SQLite-backed adapter, with a
mutation for each guard and ADR 0116's counterexamples.

| Step | What | Proof |
|---|---|---|
| C0 (measured, see above) | The real-lane questions, before anything is built. Race 2: two single-record writes to one Image that share nothing, with overlapping transactions on Core, and how often that happens in the Life witness. Race 1: how many single writes ADR 0116's comparison would refuse there (the S4 prototype, diagnostic only) | what each caller receives; both counts |
| C1 | The commit primitive with its three modes, the gap refusal and the bound; the adapter's range read starts at the first wanted event | unrelated commits both succeed; each mode refuses its events and no others; a gap refuses; an unknown outcome is surfaced |
| C2 | Single-record writes, with the kind rule; the audit of puts with no stated version | the writer cases of ft9p, restated without `sweepRecords`; K; the three evaluations at once stay green |
| C3 | `setRoot` | the `setRoot` writer cases |
| C4 | Batches and the ensure owner | the batch writer cases; concurrent first creates |
| C5 | Decision 5 as decided, the amendments, and the Life witness on current Core | the re-execution test; the witness of `lagrange-images-c3tz` |
| C6 | The collector in mode `collection`; the removal rule; merge proves its removals; `deleteBranch` | C1 to C5, O and P of ADR 0116; R1 to R4 restated |
| C7 | Multi-record operations as one change set, in mode `everything` | M1 to M4 and the inkr cases |

## Costs and limits

- **A commit reads the events that arrived since its frontier**, each with a whole record. The
  adapter's range read selects the whole stream and filters by revision today (`readEvents`).
- **A complete range read on Core is not shown.** The gap refusal and the conditional append
  make a missed event a refusal, given P1 and P2. Both are assumptions about Core until the real
  lane proves them.
- **One commit at a time for each Image remains the ceiling**, because an Image has one history
  (ADR 0071). This proposal removes refusals, not that ceiling.
- **A busy Image can exhaust the bound.** With candidate (b) the bounds nest: the loop's count,
  times the adapter's attempts and waits.
- The collector's mode is one more place that must know what makes a record reachable. It is
  fixed, owned with the collector, and proven against the collector's own index.
- References into other Images, peer topology and authority are as in ADR 0116.

## Decisions still open

- **Decision 5** is proposed as (b2), and not built before the question below is answered.
- **Whether an append that states no revision stops reading the head first.** Not part of this
  proposal; it decides how much of Decision 5 is needed.
- **The amendment to ADR 0105**: which callers may rest on checks they do not state.
- **The amendment to ADR 0109**: whether an authorization holds at a later, judged frontier.
- **The bound of step 5.**
- From ADR 0116, unchanged: D1, D2, the atomic units.

## Falsification

The proposal is wrong if, on a backend where P1 to P4 hold:

- two operations are both told ok and a counterexample of ADR 0116 fails;
- an operation is refused although no event its mode names arrived, the bound was not spent
  and no hole was found;
- a commit succeeds when an event between its frontier and its head was not read;
- a write whose outcome was unknown is reported as refused;
- a declared commit run twice has an effect twice.

C0 did not show that it buys nothing for single writes: both races refuse writers on a cluster
("What step C0 measured").

## Alternatives considered

1. **ADR 0116 as written: compare the head, refuse, no retry.** Sound and coarse (Finding).
2. **Compare the head, and on a move run the operation's checks again.** Each operation needs its
   own re-check code, and the refusal a caller sees depends on timing.
3. **Callers state their dependencies from a vocabulary** (draft 1). Rejected after review: an
   omission is a silent hole, and the first table already had one.
4. **State the version of every checked record.** Rejected in ADR 0116: it rests on Core
   validating reads, and makes Shapes hot rows.
5. **A lock or an epoch.** Rejected in ADR 0116: a second token.
6. **A history for each record or partition, to lift the ceiling.** Not needed for correctness.
   Revisit on measured pressure (ADR 0100).
