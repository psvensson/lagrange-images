# ADR 0116: A write to an Image commits at the frontier its checks read

Status: proposed
Proven by: not yet. The red evidence is `test/image-check-then-commit-interleavings.test.js`,
`test/image-lost-update-interleavings.test.js` and
`test/smalltalk-class-redefinition-lost-update.test.js`, at commit `1aeab9b` and later on branch
`investigation/ft9p-inkr-check-then-commit-20261221`, based on main `95e5e04`.

This is an investigation and a proposal, returned for independent review before any repair. It
changes no code.

## Finding

There are two Beads, both found by reviews of PR #406 and both older than ADR 0105.

- **`lagrange-images-ft9p`.** A write checks other records of its Image (that they are live, of the
  right kind, not the root), and garbage collection decides what is unreachable. Both happen
  before the backend transaction. If another writer commits in between, both callers are told ok,
  and the Image root or a live record names a swept record.
- **`lagrange-images-inkr`.** A caller reads a record, builds a whole new record from that read,
  and writes it without stating the version it read. A change committed in between is replaced,
  and both callers are told ok.

## Evidence on current main

Every case below is one deterministic interleaving. `test/support/held-transaction-backend.js`
holds one writer at the start of its first transaction, after its checks, runs the other writer
to completion, and then lets the first one continue. Both commit orders are run. Each case runs on
the mock and on the Lagrange adapter over SQLite. Neither backend runs two transactions at once,
so these tests show the order of commits, not Core's handling of overlap. Overlap on Core is the
real lane's job (see Completion proof).

Every case first checks that the records and the history agree. Replaying the Image history must
reproduce every stored record (kind, version and content), the Image root and its version, and
the stream head must equal the event count. A self-test proves the checker can fail. A record
written without its event, an event without its record, and a reference to a swept record are
each reported. **This consistency held in every case, red or green:** every committed write
appended exactly its event. The defects are in what gets committed, not in the history.

**ft9p.** 75 tests: 44 red, 31 green.

- **38 red: both callers told ok, and a reference names a swept record.** Per backend:
  - eight writers against a collection committed between its plan and its sweep: `setRoot`, a
    stated-version `putObject` of the root naming `b`, a new object naming `b`, a new object of
    Shape `s2`, `createRecords` naming `b`, `createRecords` of Shape `s2`, `putBlock` of code `c`,
    and `putLexicalEnvironment` with parent `e1`;
  - the five writers whose reference is checked, each against `sweepRecords` and against a
    collection committed between its checks and its commit;
  - `sweepRecords([a, b])` against a `setRoot` to `b` committed between its root check and its
    commit.
- **6 red: a slot reference is never checked (D1 below).** A sweep, and then a write naming the
  swept record in a slot, succeeds even in sequence.
- **31 green.** The checker self-test, the controls in sequence, and the narrowing control in
  both orders (Decision 4).

**inkr.** 18 tests: 13 red, 5 green. One commit order is red in each pair. The reverse order is
refused today, because the other writer does state its version.

| Writer that replaces the first writer's change | Site | Red |
|---|---|---|
| `migrateImageObjectsToShape`, over a stated-version write of the object | `src/object/migration.js:312`; the plan drops `_version` | 2 |
| `collectUnreachableImageRecords`, over a write that made the record a root (`metadata.project: 'working-state'`, `src/graph/reachability.js:127-136`) | the sweep reads the version inside its own transaction | 2 |
| `addProjectMember` of the same key, for either target | `src/project/working-state.js:267`. The loser is refused at its second transaction, the Project link, after its first transaction, an unconditional member put, already replaced the winner's member | 4 |
| `updateProjectWorkItem`, in both orders | `src/project/conventions.js:460`/`:464`. The fields come from one read and the version from a second, so a change between the two is replaced. **Not listed in the Bead.** | 4 |
| `evolveSmalltalkClassShape`, over a `declareClassVariables` | `src/language/smalltalk-class-builder.js:1711` | 1 |

Run on the workstation with `nice -n 10 node --test --test-concurrency=1 <file>`, one file at a
time, starting below 70 °C. Totals: ft9p EXIT=1, 75/31/44; inkr EXIT=1, 16/4/12; class
redefinition EXIT=1, 2/1/1.

## What the code does today

**Transaction boundaries.**

- Each single-record put (`putObject`, `putBlock`, `putCodeArtifact`, `putLexicalEnvironment`,
  `putShape`) validates outside any transaction. It then runs one transaction holding the put and
  an unconditional append to `history(imageId)` (`putWithHistory`, `src/image/graph-image-service.js:65-111`).
- `setRoot` checks its object, then runs one transaction on the Image record at the Image
  record's version, appending `image.root-set` (`:1050-1063`).
- `createRecords` and `putObjects` validate the batch through an overlay outside the transaction,
  then commit it in one transaction (`commitCandidateRecords` → `commitRecordChanges`).
- `sweepRecords` reads the Image and refuses the root outside the transaction. Inside, it reads
  each record, refuses one that is not live, tombstones it at the version it just read, and appends
  unconditionally (`:828-870`).
- `collectUnreachableImageRecords` plans and then calls `sweepRecords`. The plan reads, in this
  order, the Image (root), the frontier, then the records (`src/graph/reachability.js:634-636`).
  The plan's frontier is only reported (`beforeFrontier`), never compared.

**Which references are checked.** `validateCandidateRecord` (`:295-335`) resolves:

- an Object's Shape (kind, slot layout);
- a code artifact's dependencies;
- a lexical environment's parent, and the kind and layout of the record it replaces;
- a Block's code and environment.

`setRoot` checks that its object exists. `sweepRecords` checks that its ids are not the root. All
of these checks run before the transaction, and none is repeated inside it.

**Never checked:** slot and indexed references, an Object's `behavior`, a code artifact's `content`
and `derivedFrom`, and environment bindings. A swept record reads as "not found" (`remote-resolution.js:73-75`),
so this matters only at the positions that are checked.

**What can invalidate a check.** Shapes, code artifacts and Blocks are insert-only: their writes
state version 0. So once one of these checks has passed, the record can stop being live only by a
removal: `sweepRecords`, garbage collection, `deleteBranch` (which sweeps), or a publication's
`remove`. A root check is invalidated by `setRoot`. Under peer topology, relocation also moves
records. Nothing else invalidates a check.

**Every local record or root write appends to the Image's history.** This covers `putWithHistory`,
`commitRecordChanges` and `sweepRecords`, and `createImage`/`setRoot` for the Image record. So
an unchanged history frontier means that no record and no root of the Image changed. The
exceptions:

- peer residency: `writeRecordAt` appends on the residency backend (`remote-resolution.js:90-115`);
- relocation: two transactions on two backends, and no history event for a third node's forwarding
  marker (`placement.js:1235-1287`);
- `snapshot`, which changes no record.

**The frontier mechanisms that already exist.** All of them go through one owner,
`commitRecordChanges(..., {expectedFrontier})`, which appends the i-th event with
`appendAtRevision(history, expectedFrontier + i)`.

- `createRecordsAtFrontier` (ADR 0067/0071; declared under ADR 0105 through `closedAtFrontier`).
- `publishRecordChangesAtFrontier` (ADR 0109). It is not declared. It already does almost
  everything garbage collection needs:
  - it removes records only when they are live and at the version the caller states;
  - it refuses to remove the root, and refuses peer topology;
  - it compares the stream head before committing;
  - it classifies a failed commit as not committed or as outcome unknown.
- Their callers: branch merge (`branches.js:639-851`), file projection (`file-projection.js:1301`,
  `:1552`) and managed installation and upgrade (`managed-installation.js:231`, `:629`). Each
  reads the frontier first, plans, and commits at it. None of them retries.

The real lane proves that Core serializes these mechanisms. `test/lagrange-backend-real.test.js:16`
shows "exactly one of two overlapping publications (colliding and disjoint)". The disjoint case is
the one that matters here: two publications that write different records at the same frontier
still cannot both commit.

**What can lose an update.** The sites are listed in the table above. The census of every
production call to the six writers found no other read-modify-write site that writes without a
stated version. Among the sites that do state one, only `updateProjectWorkItem` takes it from a
different read than its fields. The roughly 110 `ensure-records` callers were classed together:
each inserts at version 0. Two latent cases remain:

- a `putObject` without a stated version is an unconditional write. It is a public contract
  (`server.js:77`) and it resurrects a swept id;
- `putLexicalEnvironment` without a stated version states the version the service itself read
  (`:1015`), not one the caller read. No current caller relies on this.

## Why the frontier, and not a check inside the transaction

A check is a read, and what it protects is a write somewhere else. Moving the read inside the
transaction helps only if the backend aborts a transaction whose reads another commit overwrote.
That property is not established for Core. `docs/ownership.md` lists "isolation between
overlapping transactions beyond the real Lagrange lane's scenarios" as not established, and ADR
0105 (alternative 3) records that a read on Core can return what another writer committed after
the transaction began. The one conflict Core is proven to detect is two writes to the same
row. The conditional append turns every check made after reading the frontier into such a
conflict: each writer of the Image writes the stream head.

Garbage collection needs this more than any writer. Its plan depends on the **absence** of any
reference anywhere in the Image. No per-record version can state an absence. Only an Image-wide
token can.

## Decision (proposed)

1. **The Image history frontier is the one concurrency token for the records and root of one
   Image.** Its owner is GraphImageService's commit owner, `commitRecordChanges`, through
   `expectedFrontier`. No second token, lock, epoch stream or intent record is introduced.

2. **A check made on other records of the Image holds at commit only if the commit is conditional
   on a frontier read before the check.** The checks stay where they are: the validator
   (`validateCandidateRecord`), the root refusals and the garbage-collection plan. The frontier
   does not move or duplicate them. It makes each one hold at commit.
   - For its own checks, the service reads the frontier itself, before the first check.
   - A caller whose decision rests on its own reads passes the frontier it read before them.
     Garbage collection is such a caller, and so are the existing frontier callers.

3. **Garbage collection owns its plan. The publication owner owns the removal.** The plan reads the
   frontier **first**, then the root, then the records, and carries the version of every record it
   chose. `collectUnreachableImageRecords` owns the arrow from plan to removal: the sequencing and
   the refusal it reports. It removes through `publishRecordChangesAtFrontier`, at the plan's
   frontier and stated versions. `sweepRecords` becomes a removal-only publication at a frontier it
   reads before its root check, so the Image has one removal path instead of two.

4. **Narrowing: only writes that add a checked reference need the frontier.** A write adds a
   checked reference when it names, at a checked position, something that the record it replaces
   (at its stated version) did not name there. That includes:
   - every insert;
   - `setRoot`;
   - a change of Shape;
   - a new parent, code or dependency.

   An update at its stated version that keeps the references it checked does not need it. Those
   references can be swept only together with the record itself, and that changes the version
   the update states (control test, green in both orders). The rule reuses the existing owner of
   "added references", `addedReferencesOfRecord` (`src/graph/references.js:89`), restricted to the
   positions that are checked.

5. **A whole-record write built from a read states the version of that read.** This rule belongs
   to each caller. GraphImageService owns only the conditional put.
   - The migration plan carries `_version`.
   - `addProjectMember` inserts a new member at version 0.
   - The class redefinition writes the class and the metaclass at the versions `readBehavior`
     returned.
   - `updateProjectWorkItem` takes its fields and its version from one read.

6. **ADR 0105 does not change.** The repair declares nothing new, retries nothing and adds no
   fallback.
   - Writes conditioned on the frontier pass `expectedFrontier` without `closedAtFrontier`, so
     `preconditionsStated` stays false (`commitRecordChanges` defaults `closedAtFrontier` to
     `null`, `:159`). The census in `test/backend-transaction-reexecution.test.js` does not move.
   - A refusal reaches the caller as `StreamRevisionConflictError` or `VersionConflictError`.
   - An operation that cannot be conditioned refuses. It never writes unconditioned instead.

7. **Scope: one Image, local topology.**
   - References into another Image are not covered: another Image's frontier would be needed,
     and garbage collection sees only the referrers in this Image.
   - Peer residency and relocation are not covered.

   After steps S1 and S2, every removal (garbage collection, `sweepRecords`, `deleteBranch`, a
   publication) refuses peer topology. So no sweep can race a write under peers, and the
   single-record writes keep their existing residency branch unchanged.

## Repair sequence

Each step can be delivered and proven on its own, and each has red tests that it must turn green.

| Step | Change | Owner (arrow) | Red tests that must turn green |
|---|---|---|---|
| S1 | The garbage-collection plan reads the frontier first and carries versions. The removal is published at the plan's frontier. | GC owner (`collectUnreachableImageRecords` → publication) | 16 ft9p "collect…between its plan and its sweep"; 2 inkr collection |
| S2 | `sweepRecords` becomes a removal-only publication at a frontier it reads before its root check. | GraphImageService | 2 ft9p `sweepRecords` vs `setRoot`; 10 writer vs `sweepRecords` cases stay red until S3–S5 |
| S3 | `setRoot` commits at a frontier read before its object check (the commit owner accepts a change that names the Image record; `putWithHistory` becomes a use of it). | GraphImageService | 4 ft9p `setRoot` writer cases |
| S4 | Single-record writes that add a checked reference commit at a frontier read before validation. This covers the local branch of `putObject`, `putBlock`, `putLexicalEnvironment` and `putCodeArtifact`. | GraphImageService | 12 ft9p writer cases (Shape, code, parent) |
| S5 | Unguarded batches (`createRecords`, `putObjects`) commit at a frontier read before validation. | GraphImageService | 4 ft9p `createRecords` of Shape `s2` cases |
| I1–I4 | Each caller states the version it read: migration, `addProjectMember`, class redefinition (class and metaclass), `updateProjectWorkItem`. | Each subsystem owner | 11 inkr cases |

S1 comes first. It has the widest exposure: it closes the collection race for every reference
position, the unchecked ones included, and the collection lost update. S2 to S5 follow in order.
I1 to I4 do not depend on S1–S5 or on each other.

After S5, the 6 D1 cases stay red until D1 is decided. They are not a race.

## Decisions this proposal does not take

- **D1: should a write check its unchecked reference positions?** Slot, indexed, behavior,
  content and `derivedFrom` references are not checked. Readers classify a dangling edge as
  corruption (domain rules; ADRs 0046, 0076, 0089). Some writes must be able to name a record not
  yet created, the class and metaclass cycle for example, so the check could only be "not swept",
  never "exists". The Bead's measured case "putObject(root -> b) with a stated version" is D1
  combined with a sweep: it is not a race of a check.
- **D2: may a write without a stated version replace a tombstone or a relocated marker?** Today it
  resurrects a swept id. Under peers it can leave an object live on two nodes (the inkr Bead).
  The write is a public HTTP contract.
- **D3: removals refuse peer topology** (a consequence of S1/S2). No source caller and no test runs
  garbage collection or a sweep under peers today.

## Consequences and costs

- **Writes to one Image that add a checked reference serialize from check to commit**, not only
  over their transaction. On Core, overlapping appends to one history already conflict, so the
  window grows by the validation reads. On the mock and SQLite, writers interleaved between
  validation and commit, which both succeed today, will be refused. Nothing retries.
  `ensure-records` adopts a winner only on `VersionConflictError`, so a concurrent unrelated insert
  will now fail an ensure that succeeds today. This must be measured before S4 and S5.
- **Garbage collection running alongside a multi-step build** (create a Shape, then an object,
  then link it) makes the build fail instead of leaving a dangling reference. A new Shape is
  unreachable until something names it.
- **A refused collection reports its refusal and sweeps nothing.** Whether to plan again belongs
  to its caller.

## Residual assumption

Reads made after reading frontier F must reflect at least everything committed up to F, with no
stale or fractured read across Core partitions. Every existing frontier mechanism already relies on
this: merge, file projection, managed installation and publication. It is not established beyond
the real-lane scenarios. If it fails, a check can pass on stale state at an unchanged frontier,
and this proposal does not detect that.

## Falsification

The proposal is wrong if any of these happens:

- After S1, any collection-held interleaving still leaves a dangling reference. That would mean
  the plan's read order or the frontier's coverage is wrong.
- A local record or root write is found that does not move the frontier. Then the token is
  incomplete. The census found none outside peer residency and relocation.
- On the real lane, two overlapping commits at one frontier both commit.
- The narrowing control (an update that keeps its checked references) goes red.
- After S4 or S5, the refusal rate on the real lane or in one Life run rises materially. Then the
  cost is too high for the narrowing as proposed, and the decision must be revisited before
  continuing.

## Alternatives considered

1. **Check again inside the transaction.** Rejected: this rests on read validation, which is not
   established for Core (above). It also cannot express "no new reference anywhere" for
   garbage collection.
2. **State the version of every checked record.** Rejected for the same reason. Turning each
   checked record into a write conflict ("touching" it) would make every Shape a hot row and would
   change versions that other writers state.
3. **A separate sweep epoch or lock.** Rejected. To conflict on Core, writers would have to write
   it, which serializes them just as the frontier does, and it would be a second token with a
   second owner.
4. **Run garbage collection only on a quiet Image.** Rejected: nothing enforces it, and embedders
   call `collectUnreachableImageRecords` and `sweepRecords` directly (`runtime.js:274`, `:293`).
5. **Retry on a newer frontier, or declare these writes under ADR 0105.** Prohibited by the task
   and by ADR 0105.
6. **Condition every write on the frontier.** Rejected in favor of the narrowing: it adds refusals
   for updates that cannot dangle.

## Completion proof (per step)

- The step's red tests turn green, the others in the three files keep their state, and history
  consistency still holds in every case.
- Mutation: with the frontier dropped from the step's commit, its tests go red again.
- The ordinary suite on the lab workers (`npm run test:lab`), not on the workstation.
- S1 and S4: the real Lagrange lane, adding a collection that overlaps a writer on Core.
- Exact-head CI on the step's PR. Independent review before merge.
