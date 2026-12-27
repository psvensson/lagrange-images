# ADR 0119: A write to an Image decides under its history head, and the collector decides from one read transaction

Status: proposed (consumer design with a candidate and its tests; adoption is on hold)

Nothing here is adopted. This is the Images side of a design whose correctness on Lagrange Core
rests on guarantees that Core's owner has not yet stated for the embedded `ApplicationDatabase`
Images uses. The candidate lives on the branch of this ADR, stacked on the collector of PR #438.
It is not to merge until Core supplies a supported contract and evidence for the exact Core
revision Images will consume, and until the Images outcomes are then verified on that revision.

PR #442 stays a diagnostic and never merges. ADR 0118 (PR #441) stays proposed. No contention run
is to be started to establish what a read sees: that is a property of Core, to be stated by Core.

Reviewed inputs: Images main `5aa54f0`, PR #438 at `32b35f7`, the diagnostic source of PR #442 at
`2a5c4dd`, and Core's Stage 1 read-barrier worktree at `2c45421`, which records the review of
`7ac8de5`. Beads: `lagrange-images-78l3` (this work), `lagrange-images-h457`,
`lagrange-images-wy0d` (the question to Core), `lagrange-images-ft9p`, `lagrange-images-cp48`.

## Scope

One Image on one Images backend with a fixed topology. Core may distribute or split the tables
behind that backend. Everything below is claimed for that case only.

Not covered, and each needs its own coverage before anything is claimed for it:

- References into another Image. A dependency in another Image is still read, but that Image's
  head is not this one's.
- Peer topology: a write to a record on another backend (`src/graph/remote-resolution.js`) and
  relocation (`src/graph/placement.js`). Those keep today's order.
- The repair of a forwarding marker on a third node after a relocation
  (`src/graph/placement.js`, the loop that follows the source tombstone). It stores a record with
  no history event, so it moves no head and nothing decided under a head sees it.
- A change made directly on the backend, outside the Image service.
- Whether a write must refuse naming a swept record at a position it does not check (slots,
  indexed, behavior, content, derivedFrom, bindings). That is bead `lagrange-images-cp48` and is
  not decided here. A forward reference stays legal.

## What is wrong today

1. A single-record write decides on other records before its transaction. `putObject` checks its
   Shape, `putBlock` its code and environment, `putLexicalEnvironment` its parent and the layout
   of what it replaces, `putCodeArtifact` its dependencies, `setRoot` its object. A sweep or a
   collection that commits between that check and the write's transaction leaves a live record,
   or the root, naming a swept record. PR #442 reproduced five such states on real Core (bead
   h457, comment `HEAD_FIRST_INVESTIGATION_RESULT`).
2. The append reads the stream head and then updates it on condition. Two writers of one Image
   therefore refuse each other where one could wait: three nodes writing one Image landed 24 to
   92 of 180 writes under that order (same comment).
3. The collector of PR #438 reads the frontier, the Image, the records and the pinned history as
   separate reads, outside any transaction, and reads the frontier again at the end. An unmoved
   frontier says that no commit advanced the head in between. It does not say that two reads of
   the records table saw one state of that table. Core's own quest
   `cross-partition-volatile-read-visibility-tear` describes the tear; proposed ADR 0116 already
   says the assumption is not established on Core ("Read consistency (bounded)").

## Decision (proposed)

### 1. One backend operation takes the head first

The backend contract gains one optional transaction operation, `appendAfter(stream, produce)`:
take the stream's next revision, run `produce` in the same transaction, store the event `produce`
answers at the revision taken.

- The head is advanced by the operation's first statement, with no read of it before. A second
  transaction that advances the same head has then either committed before that statement was
  evaluated, or is behind this transaction.
- The revision is never handed out. A transaction in which a revision was taken and its event was
  not stored cannot commit, whatever its callback makes of the failure. So no revision exists
  without its event.
- It states no revision and takes one from stored state. It is therefore never run again
  (decision 6).

Owner: the backend contract and the Lagrange adapter. The backend still knows nothing of Images.

### 2. A single-record write decides under the head

`GraphImageService` owns the dependency checks; the backend owns the atomic history operation.
Every write that stores one record with its event runs, in one transaction, in this order:

1. take the Image's history head (`appendAfter`);
2. where a check needs it, read what is stored at the record's own id, before the put replaces it
   (an environment's layout check);
3. put the record at the version **the caller expected**: the version the caller stated, or for
   an environment the version the write read before its transaction. Never a version read under
   the head. A write that lost its version is refused for its version first, as it is today;
4. make the checks the write made before its transaction again, on what the transaction reads;
5. answer the event, built from the stored record.

The checks before the transaction stay. A request they refuse opens no transaction.

A refusal in step 4 rolls the whole transaction back: no record, no event, no revision.

Only required dependencies are read again: an Object's Shape, a code artifact's dependencies, an
environment's parent and layout, a Block's code and environment, and `setRoot`'s object.

### 3. A failed read is never "not found"

Under the head, a read that fails is the failure of the write, with its own identity. It is never
turned into the verdict that a record is absent: that would refuse a valid write, and in a check
for absence it would admit an invalid one. Two rules follow.

- The service tells a refusal from a failure by where it arose: a refusal is what a check throws;
  what a read throws is a failure, also when it passes through a check.
- The adapter refuses an answer that carries no rows at all (`BackendContractError`). Today
  `rows(result)` reads such an answer as "no row".

A refusal is thrown inside the transaction, and Core's session wraps what a callback throws (PR
#442 saw `QUERY_FAILED`). The service answers its own refusal only where nothing was committed
for certain: the backend rejected with the refusal itself, or it confirms a completed rollback
(`nonCommitSettlement`, ADR 0109). With a pending cleanup or an unknown outcome the backend's
rejection stands, with what it says of the outcome.

### 4. The common-head condition

A decision under the head covers a concurrent change only if that change advances the same head
in the transaction that makes it. So:

- Every mutation of the Image advances `history(image)` in its own transaction, once for each
  record it stores: creation, root change, ordinary writes, batches, a publication at a frontier
  and the direct sweep.
- A writer that relies on a decision about other records makes the decisive check under the head,
  or has a conditional protocol of its own. Advancing the head later repairs nothing: a decision
  made in between was made without it.

In the candidate:

| Operation | How its decision is covered |
|---|---|
| `createImage`, `putShape` | under the head; no dependency |
| `putObject`, `putCodeArtifact`, `putLexicalEnvironment`, `putBlock`, `setRoot` | under the head (decision 2) |
| `putObjects`, `createRecords` | under the head: every put, then the batch's relational validation again over the same overlay, then the events |
| `sweepRecords` | under the head: the root is read again there, and each record where it is replaced |
| `createRecordsAtFrontier`, `publishRecordChangesAtFrontier` | their own protocol: the frontier they state (ADR 0109, ADR 0105), unchanged |
| the collector | one capture (decision 5), then a publication at the capture's frontier |

`sweepRecords` remains a trusted direct sweep: it checks the root and that each record is live,
not that nothing still names what it sweeps. That is ADR 0116's removal contract (R), not this
ADR.

### 5. The collector decides from one capture

The reachability owner owns what must be captured and what follows from it. `GraphImageService`
owns the arrow from Image semantics to the backend transaction, so it runs the capture
(`captureImageState`). The capture reads, in ONE backend transaction and through that
transaction's own methods only:

1. the history head F;
2. the Image record, with its root;
3. every stored entry of the record collection, tombstones included, page by page. The branch
   heads are among them;
4. the whole history, when a frontier is pinned by the caller or by a branch head among the
   captured entries;
5. F again, last.

It calls nothing of the Image service from inside the transaction: such a read would leave the
transaction. The pinned-frontier reconstruction, which today reads the frontier and the history
again for each frontier (`reconstructImageRecordsAtFrontier`), is computed from the captured
history instead.

The plan is computed from what the capture answered, after the transaction completed. The
collector then publishes as PR #438 does: one conditional publication at F, each victim at the
version the capture read. A writer that commits between the capture and the publication refuses
the whole collection.

What the two guards are for:

- F read first and again last, and the publication at F, handle a concurrent change to the graph.
- The explicit transaction is for a split between two reads of one table. The second read of F is
  a read of the history table: by itself it cannot show that the records table was read at one
  epoch.

The capture discards everything, and the collector removes nothing, when: a page is not answered
as asked, repeats an entry or exceeds what was asked for; the Image holds more records than the
bound; the history is not exactly the revisions 1 to F; a record lives on another node; any read
fails, times out or is refused for a split; the transaction does not complete; or F changed. A
truncated graph is never planned from.

Paging:

- Start with one bounded complete scan. The bound is a number of records, provisional until Core
  states what a complete read may cost.
- If pages are needed they stay in the same transaction. Paging does not enlarge the time the
  transaction has.
- A page continues from the last stored position the page read (the SQL id of its last row), not
  from the last logical key after sorting and not from the last entry the caller keeps. A page
  that holds only tombstones does not end the capture.

A dry run and a plan that removes nothing run the one read transaction and nothing else: zero
mutations, no publication.

The capture refuses peer topology, as every operation at a frontier does.

### 6. Retries: ADR 0105 is unchanged

- `LagrangeBackend` alone decides whether a callback is run again. `createRecordsAtFrontier` is
  the one operation that qualifies.
- A write under the head is never run again. The adapter ends the permission at any read, and
  `appendAfter` ends it too: it takes its revision from stored state.
- A storage outcome that says "retry is safe" establishes only that nothing was committed. It
  does not establish that running the write again means the same thing.
- No retry loop in the service, no retry of a single statement, no silent re-plan, no refreshed
  version, and no new permission for ordinary writes.
- Typed failures and the final settlement are preserved: an unknown outcome stays unknown and a
  pending cleanup stays pending.
- A read-only capture could later be proposed for re-running, separately, if its complete
  replay, the stability of its inputs and a bound on its cost are shown. Not here.

## What is asked of Core

Images cannot establish these. They are asked on bead `lagrange-images-wy0d`:

1. **The final rejection after a staged head update.** A transaction has staged its update of the
   head row (and waited behind another writer of it). It then reads rows in another partition
   that the transaction it waited for also wrote. Is it guaranteed either to see that
   transaction's effect or to be rejected, at the statement or finally at COMMIT? Core's RB-13
   shows a transaction succeeding after a delayed DELETE on the path Images uses; the rejection
   when the barrier's bound expires inside an explicit transaction with staged writes is the
   missing case.
2. **The bound for a complete multi-page read.** Within one explicit transaction: how many rows
   and bytes, and how long, may a sequence of range reads over one table take; what happens at a
   split between two of them and at a split during one range query; and does every page see the
   same state of that table?
3. **Authority during quorum loss.** For the read mode the embedded `ApplicationDatabase`
   actually uses, which replica may answer a read inside a transaction while its leader has lost
   quorum (Core's deposed-leader window), and is that read then rejected or answered?

Core's RB-18 inspects the error of an autocommit read. Images reads inside explicit transactions,
so the corresponding error for those is part of question 1.

When Core has answered and named the revision, Images verifies on that pin, independently, the
outcomes of: a tombstone, a root change, a record write, the event and the collector.

## Costs

- Every write to one Image now waits behind the one before it instead of being refused. A writer
  whose node dies while it holds the head blocks the Image as a holder does today (about 60 s in
  PR #442's kill runs, the same under today's order).
- A write issues its dependency reads twice: before the transaction and under the head.
- The collector holds one transaction for the whole capture. Inside a transaction the adapter does
  not let the event loop turn (ADR 0115), so a long capture answered by this node's own replica
  holds back Core's timers. This is one more reason for a bound.
- The capture reads the whole history when any frontier is pinned.

## Falsification

The design is wrong, and must be withdrawn or changed, if Core answers that:

- a transaction that staged the head update can commit after reading, in another partition, a
  row as it was before the commit it waited for, with no rejection; or
- pages of one table within one transaction may see different states with no refusal; or
- a complete read has no bound that Images can stay within.

The candidate is wrong if any of the tests under "Tests" stays green with the mutant it names.

## Alternatives considered

- **State a frontier on every ordinary write.** It gives up the gain: writers refuse each other
  again (PR #442, runs 6 and 7).
- **Advance the head in one statement and check nothing under it.** It lets a writer wait and
  then commit over a removal: three broken states in PR #442's staged scenarios.
- **Read with write intent** (an update that changes nothing, so the row's partition is a write
  participant). Core's quest forbids making applications use no-op writes for visibility.
- **A retry in the service or the witness.** ADR 0105, alternatives 2, 6 and 8.
- **Keep the collector's separate reads and compare F.** F does not cover a tear inside the
  records table.

## Tests

Each test names the candidate it tells apart from this one. All run on the mock and on the
Lagrange adapter over SQLite. Neither runs two transactions at once: they show the order inside a
transaction, the order of commits, and what the consumer does with each answer of its backend.
They do not show Core's waiting or what Core's reads see.

- `test/image-commit-under-head.test.js`: the order of operations of every write (head first,
  occupant before replacement, put before the checks, event last); the event from the stored
  record; the caller's expected version, never a refreshed one; version conflict before any
  check; the earlier checks opening no transaction; a forward reference; eight writers held
  after their checks against three removers; the direct sweep against `setRoot`; six failed
  reads; a swallowed failure after the head was taken; the refusal across a wrapping backend;
  an answer without rows; and the statements the adapter issues (the head's update first, with no
  read of it before, the event last).
- `test/support/backend-conformance.js` (added cases, run for the mock and the adapter):
  `appendAfter` stores the event of its work at the next revision; a revision taken without its
  event commits nothing; `scanPage` answers each stored entry once from its own cursor.
- `test/image-common-head.test.js`: every mutation advances the head in the transaction that
  stores each record; every place in `src/` that issues a backend write, with the forwarding
  marker repair named as storing a record with no event.
- `test/image-collection-capture.test.js`: one transaction through its own methods and no read
  after it; pages of any size in storage order; a page of tombstones only; a late page holding
  the only edge to a record, and a capture cut short; a branch head on a later page; thirteen
  ways for a capture to be incomplete, each removing nothing; the dry run and the empty plan; a
  writer between capture and publication; peer topology.
- `test/lagrange-backend-transaction-retry.test.js` (added cases): a write under the head is not
  run again after an abort Core calls retry-safe; taking the head ends a declared permission; a
  refusal crosses Core's wrapping only with a completed rollback.
- `test/backend-transaction-reexecution.test.js`: the declaration list is unchanged in substance;
  nothing new declares.
- Reconciled with the capture, on this branch: the collector cases of
  `test/image-removal-and-kind-counterexamples.test.js` (O, C1 to C4, C6, C7) and of
  `test/image-check-then-commit-interleavings.test.js`. The plan's three separate reads are one
  capture, so a change "after getImage()" or "after listRecords()" has no place left to happen. A
  dry run and an empty plan now run one read transaction, and a head that moves AFTER the capture
  no longer refuses them: their report is of the captured state F alone.

The results of the lab runs, the mutation witnesses and the exact-head CI are recorded on bead
`lagrange-images-78l3`.
