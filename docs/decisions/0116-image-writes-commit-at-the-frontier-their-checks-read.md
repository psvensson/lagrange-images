# ADR 0116: A write to an Image commits at the frontier its checks read

Status: proposed (revised after the independent reviews of 856da75, e5d2e11 and ff90582)

Nothing here is proven yet. The evidence is the red tests listed under Evidence, first written on
branch `investigation/ft9p-inkr-check-then-commit-20261221` (based on main `95e5e04`), the
candidate of step S1 (see "Results of step S1") and step I4 on branch
`fix/project-work-item-update-one-read-20261221`.

This is an investigation and a proposal, and every step stays open for review. The proposal
itself changes no source code; the candidate of step S1 does, on its own branch.

Cross-reference (2026-12-27): proposed [ADR 0119](0119-a-write-decides-under-the-history-head-and-the-collector-from-one-read-transaction.md)
proposes a change to step S1's collector: the plan is read in one transaction, and a dry run or
a plan that removes nothing is no longer refused when the head moves after that read (cases C6
and C7 below). The text of this ADR is kept as it was written.

## Review history

**The review of `856da75`** (Codex, 2026-12-21, on beads `lagrange-images-ft9p`,
`lagrange-images-inkr` and `lagrange-images-cp48`):

- accepted the stale-plan finding and the direction of the local conditional append;
- held the ADR as written;
- found five problems.

The revision `e5d2e11` answered them:

- it withdrew Decision 4, which R3 falsifies;
- it added counterexamples for removals (R), kind changes (K) and partial writes (M);
- it bounded the claim about read consistency;
- it stated the evidence limitations.

**The review of `e5d2e11`** (Codex, 2026-12-21, same beads):

- accepted the counterexamples as diagnostic evidence;
- kept the ADR proposed;
- asked for five changes.

**This revision makes those five changes:**

- **S1's conflict classification is resolved (Decision 3).** The publication owns it. Its
  state-dependent root check moves behind the frontier comparison, and every conflict keeps the
  identity the backend gave it.
- **The counterexamples state exact outcomes:**
  - every caller's outcome;
  - the exact refusal;
  - for a refused caller, the Image's raw state unchanged;
  - the number of transactions run.

  A control now checks that its effect happened. Every pause sits where a repair cannot remove
  it.
- **R and K are design work, not settled rules.**
  - K covers live records only. D2, a blind write over a tombstone or a relocated marker, is a
    separate question again.
  - The commit owner is no longer said to own the single-record paths. It does not, today.
- **The atomic unit of class evolution is the whole evolution.** The class and metaclass alone
  are not enough.
- **The evidence limitations now cover the previous runs and the gate.**

**The review of `ff90582`** (Codex, 2026-12-21, on bead `lagrange-images-ft9p`):
- accepted the ordering of P1–P5, and the narrow direction of S1 for local collection, for
  planning;
- kept the ADR proposed and authorized no implementation;
- asked for eight changes.

This revision makes them:

| Asked for | Where it is answered |
|---|---|
| Scope the exact outcomes to the orderings tested | Decision 3 and the test header |
| A stale refusal names the head the winner left, not F+1, shown with a disjoint winner of two events | Decision 3 and the P4/P5 and C1 cases |
| Keep ADR 0109's outcomes on true overlap | Decision 3 |
| C2 is a red case, not a control | Decision 3 |
| Define dry-run and empty plans when the head moves | Decision 3 and C6, C7 |
| Keep public V1 stable, and report the committed frontier apart from the observation | Decision 3 and C5 |
| One real run cannot establish that every scan is complete | Decision 3 |
| The R message must not disclose a surviving referrer | Decision 4 and R1–R3 |
| M3 and M4 check one transaction, run once | M3 and M4 |

The tests changed by this revision have not been run. Heavy lab runs of this repository are
suspended until the lab's thermal stop is verified (`lagrange-images-idhw`). The results under
"Results of this revision" are those of `d984ce1`, before these changes.

Step I4 is reviewed on its own (PR #429).

## Finding

There are two Beads, both older than ADR 0105.

- **`lagrange-images-ft9p`.** A write checks other records of its Image, and the collector
  decides what is unreachable. Both happen before the backend transaction. If another writer
  commits in between, both callers are told ok, and a record or the root names a swept record.
- **`lagrange-images-inkr`.** A write built from an earlier read does not state that read's
  version. A change committed in between is replaced.

## Evidence

**What the evidence can and cannot show.**

- **No overlap.** The two backends (the mock, and the Lagrange adapter over SQLite) never run two
  transactions at once. The tests show the order of commits, never Core's handling of overlap.
  The real lane was not run.
- **Where the cases pause.** Each case pauses one operation and commits another writer in
  between. A pause is at one of three points:
  - its first transaction (`test/support/held-transaction-backend.js`);
  - right after one of its own decision reads, through a view of the service (a Proxy that is
    otherwise the service);
  - the entry of each transaction it runs, where a reader looks.

  None of these pauses is at one of the operation's writes. A repair that removes the write
  would remove that pause too, and the case would prove nothing. A pause at a transaction cannot
  test read order, so the read-order cases (O) pause at the read.
- **What a case requires.**
  - **Every caller's outcome.**
  - **The exact refusal:** the error's name and message, or the conflict's identity
    (collection, key and versions, or stream and revisions).
  - **The raw state is unchanged after a refusal.** The raw state is every record with its
    version, the Image record, every event and the head. Agreement between records and history
    does not show that a refused writer wrote nothing.
  - **The number of transactions.** "No retry" counts both the `transaction()` calls and the
    runs of the work given to them.
- **The checker.**
  - It checks liveness.
  - It also checks the kind that each checked position requires: a Shape at an Object's
    `shape`, and so on.
  - A self-test seeds a swept target and a wrong kind directly in the backend. It therefore
    stays valid once removals are checked.
- **The previous runs.**
  - The counts in `e5d2e11` come from runs of `856da75` with six uncommitted files. That commit
    itself was never run.
  - The workstation gate that admitted those runs is not the project's thermal owner. Its
    in-loop maximum left out the reading at the end: run `083102` ended at 71 °C while it
    recorded 65 °C. It also skipped missing readings.
  - The earlier 84 °C start and the other temperature questions are reconciled in
    `~/.cache/lagrange-images/research/ft9p-inkr-review-20261221/THERMAL-RECONCILIATION.md`.
    The original receipts are unchanged.
- **Where this revision's tests run.** On approved lab workers, through `scripts/lab-suite.mjs`.
  The run holds the worker's machine lock, and Lagrange's thermal owner
  (`scripts/checks/wait-for-thermal-headroom.js`) admits it. Nothing runs on the workstation.
  Heavy runs are suspended until the in-run thermal stop is verified (`lagrange-images-idhw`).

**Results on main `95e5e04`:** see the table under "Results of this revision" at the end. It names
the commit and the receipts.

**I4.** On its own branch, `test/project-work-item-update-interleavings.test.js` pauses the update
right after its first read. It requires:

- the exact `VersionConflictError`: collection, key, the version read and the winner's version;
- that the winner's change survives;
- that the loser leaves no record, version, event or head change;
- one transaction call and one run of its work.

Results:

| Run | Result |
|---|---|
| Before the repair | 4 of 6 red, both orders, both backends |
| After the repair | 6 of 6 green |
| With the split read deliberately restored | 4 of 6 red |

## What the code does today

**Transactions and checks.** Unchanged from `856da75`, with one correction at the end of this
section.

- Single-record puts validate outside the transaction. They commit through `putWithHistory` in
  one transaction holding the put and an unconditional append. Under peer topology they commit
  through `writeRecordWithResidency`. They do not use the commit owner, `commitRecordChanges`.
- `setRoot` checks its object, then writes the Image record at its version.
- Batches validate through an overlay, then commit in one transaction through
  `commitRecordChanges`.
- `sweepRecords` refuses the root before its transaction. Inside the transaction, it reads each
  record and tombstones it at the version it just read.
- The collector plans, then calls `sweepRecords`. The plan reads the root, then the frontier,
  then the records. The plan's frontier is never compared.

`validateCandidateRecord` resolves an Object's Shape, a code artifact's dependencies, an
environment's parent, and a Block's code and environment. It resolves nothing else (D1).

The correction: `856da75` said that only a removal can invalidate a check. **A write can also
replace a live record with one of another kind** (K).

**Removals do not check what survives them (R).**

- `sweepRecords([s2])` succeeds while a live, reachable `u` has Shape `s2` (R1).
- So does `publishRecordChangesAtFrontier` removing `s2` at its version and the current frontier
  (R2). Its staging checks only the records the publication names
  (`graph-image-service.js:600-665`).
- R3 is an update of `u` at its stated version that keeps Shape `s2`, with `sweepRecords([s2])`
  committed between its checks and its commit. Both are told ok. `u`'s version does not change,
  so the update's own version does not cover its Shape.
- Only the collector removes only what nothing references, because its plan computed that. The
  other removal paths are `sweepRecords`, `deleteBranch`, and a publication's `remove` (also used
  by a merge's removals).
- R4 controls are green: one publication removes `s2` and moves `u` to `s3`; another removes `u`
  and `s2` and drops the root's edge. Each checks that the removals and the retarget happened.

**A write can replace a live record with another kind (K).**

- Three writes put an Object at the id of the live Shape `s2`:
  - `putObject` without a stated version;
  - `putObject` at the Shape's version;
  - `putObjects` at the Shape's version.
- All three are told ok. `u`'s Shape position then names an Object.
- Only the mixed publication refuses a kind change (`:632`; control green). `putObject` and
  `putObjects` validate with `existing: null`.

K is about live records only. **D2 is a different case:** a write without a stated version over a
tombstone or a relocated marker. That write brings a swept id back to life. Under peer topology it
can leave an object live on two nodes. It is a public HTTP contract.

**Several operations write their records in several transactions (M).** This breaks
`docs/domain-agent-rules.md:474`: "a change that spans several records commits as one conditional
publication or not at all".

- **M1.** `addProjectMember` of key `k1`, paused after it read the Project, while `k2` is added in
  full. The k1 call is refused at the Project link, after its member record was already written.
  Different keys never collide on the member id, so inserting the member at version 0 would not
  prevent this.
- **M2.** A member record that is stored but not linked, seeded directly. Adding its key answers
  ok and never links it: the existing-member path returns without linking.
- **M3.** `migrateImageObjectsToShape` writes one object per transaction. A reader at its second
  transaction sees `o1` on the new Shape and `o2` on the old one. A change to `o2`, committed after
  the migration listed the objects, is replaced.
- **M4.** `evolveSmalltalkClassShape` writes, each in its own transaction:
  - the class, then the metaclass;
  - the subclass registries;
  - the instances;
  - each subclass, by recursion.

  A reader at its later transactions sees part of the evolution. A change to the metaclass,
  committed after the evolution read the class, is replaced.

In M1, M3 and M4, giving each record its version would turn the lost update into a refusal, but
the earlier writes would still be committed. So I1–I3 are not one-line fixes.

**How a publication classifies a refusal today (P).** `publishRecordChangesAtFrontier` (ADR 0109)
works in four phases:

1. **Phase 1** (`:550-596`) validates the form of each change. It also refuses a removal of the
   root, from the Image record it read first (`:574`).
2. **Phases 2 and 3** (`:597-671`) read each touched record and validate over the overlay. A
   refusal found there is held.
3. **The frontier is compared** (`:672`). Then any held refusal is thrown (`:678`).
4. **One transaction** (`commitRecordChanges`, `:159-181`). For each change it issues the put,
   then the conditional append at `expectedFrontier + i` (`:171-173`). Two consequences:
   - a change committed after the comparison to the **first** record meets the first put, as a
     `VersionConflictError`;
   - **any other** change meets the first conditional append, as a `StreamRevisionConflictError`.

   Both are contract conflicts, and the publication rethrows them unchanged (`:694`). Any other
   failure after the first put was issued becomes `RecordPublicationNotCommittedError` or
   `RecordPublicationOutcomeUnknownError`.

So a stale collection plan, whose root has since moved to one of its victims, is refused as
`TypeError: cannot sweep image rootObjectId`. It is not refused as stale (P1).

Phase 1 also checks the root inside the same loop that checks each change's form. Take a removal
of `a` listed twice, at a frontier that went stale when the root moved to `a`. The first change's
root refusal comes before the second change's duplicate refusal (P3). So "syntax first" does not
hold today either.

The controls are green today:

- P2: a fresh removal of the root gives a `TypeError`;
- the P3 control: a duplicate removal of a record that is not the root, at a stale frontier, is
  refused for its form;
- P4 and P5: the two conflicts after the comparison.

**The collector's read order (O).** Each case pauses after one of the plan's reads (`getImage`,
`frontier`, `listRecords`), while either the root moves or an edge from the root is added.

- **Unsafe today:** only an edge added after `listRecords()`, because no later read sees it (2
  red, one per backend, on the dangling check).
- **A moved root** is caught only by `sweepRecords`' root check, as a `TypeError`.
- **An edge that a later read sees** is collected around, which is safe.

S1 must refuse all six as stale, at the frontier read before the change, with no transaction. That
is the specification S1 must meet, not a defect today.

**The collector at its transaction (C1).** Today `sweepRecords` reads each victim inside its own
transaction. So it tombstones a changed `a` at its new version, and the root it checked earlier
may have moved to `a`.

**The commit owner writes only records.** `commitRecordChanges` writes to `records(imageId)`.
`setRoot` writes `IMAGE_COLLECTION` and appends `image.root-set`. S3 must keep both.

## Why the frontier, and why it is not enough

A check is a read, and the write it protects happens elsewhere. Core is proven to detect only
two writes to one row, and the conditional append makes each writer of an Image write its stream
head. Read validation on Core is not established. So a check moved inside the transaction would
rest on an unproven property, and no per-record version can state "no reference anywhere"
(unchanged from `856da75`).

But a frontier only orders operations. It serializes an unsafe removal just as well as a safe one
(R1, R2, K). The frontier makes a check hold at commit only after three contracts exist:

- the check exists;
- removals keep their survivors valid;
- writes do not change the kind of a live record.

## Decision (proposed)

1. **The Image history frontier is the one concurrency token for one Image's records and root.**
   Its owner is the commit owner, `commitRecordChanges` with `expectedFrontier`. No lock, epoch
   stream or second token is introduced.
2. **A decision that rests on reads of the Image holds at commit only if the commit is
   conditional on a frontier read before every one of those reads.** The service reads it before
   its own checks. A caller whose decision rests on its own reads passes the frontier it read
   first.
3. **S1: the collector owns its plan and the arrow from plan to removal. GraphImageService owns
   the conditional mutation and how its refusals are classified.**

   **The collector:**
   - reads the frontier F before every decision read: the root, the records, the branch heads
     and the history for pinned frontiers;
   - carries each victim's version from that view;
   - publishes its removals, in plan order, through `publishRecordChangesAtFrontier` at F;
   - reads the head again after its last decision read. If the head moved, the plan is refused
     as stale, with no transaction. This holds for a dry run and for a plan with nothing to
     remove too, so no report labelled F is built from a mixture of states (C6, C7);
   - keeps the public V1 plan and receipt stable. `afterFrontier` keeps its V1 meaning, an
     observation read after the collection. The frontier the publication returned is reported
     on its own, apart from that observation. The proposed field is `committedFrontier`, `null`
     when nothing was committed (C5);
   - neither catches, converts nor retries any error.

   **The publication:**
   - validates the form of every change before any check that reads state. A malformed change
     is refused for its form, whatever the frontier and whatever the root (P3);
   - moves the root check, which depends on the Image record, into phases 2 and 3. There it is
     held like every other state-dependent refusal until the frontier is compared.

   A comparison made only in the collector is rejected. Its result does not cover a direct
   publication (P1). A root can still move between the collector's comparison and the
   publication's check.

   **The classification**, for each moment at which the competing change committed:

   | When the change committed | What the caller gets | Transactions |
   |---|---|---|
   | None; the publication removes the current root | `TypeError: cannot sweep image rootObjectId` (P2) | 0 |
   | Before the comparison (during planning, or between plan and publication) | `StreamRevisionConflictError` {history, F, the head} (P1, O, C2, C6, C7) | 0 |
   | After the comparison, to the first victim | `VersionConflictError` {records, first victim, planned version, its new version} from the first put (P4, C1) | 1 call, 1 run |
   | After the comparison, anything else | `StreamRevisionConflictError` {history, F, the head the winner left} from the first conditional append (P5, C1) | 1 call, 1 run |
   | A failure that is not a conflict, after the first put was issued | `RecordPublicationNotCommittedError` or `RecordPublicationOutcomeUnknownError`, as ADR 0109 defines | 1 call, 1 run |

   Every refused case leaves the raw state as the competing change left it.

   **The head a stale refusal names is the one the winner left:** F plus the winner's event count.
   A winner that writes two events leaves F+2. The cases assert the actual head, and one disjoint
   winner writes two events.

   **This table holds for the orderings tested:** one writer at a time, on the mock and SQLite,
   with the competing change committed whole at the moment named. On a true overlap on Core, the
   publication's transaction can end in ADR 0109's other outcomes. Those are
   `RecordPublicationNotCommittedError` with its settlement, or
   `RecordPublicationOutcomeUnknownError`, and S1 keeps them as they are.

   **Controls, in sequence and green today:**
   - a plan with nothing to remove runs no transaction (C3);
   - a dry run runs no transaction and reports the plan (C4).

   C2 is not a control. A branch created during planning is a red case: the collection is told
   ok today.

   **Read completeness and write overlap are separate questions.**
   - **Read completeness:** an unchanged frontier says no commit happened after F. It does not
     say that the plan's reads saw every commit up to F (see "Read consistency").
   - **Write overlap:** two publications at one frontier, overlapping on Core, must not both
     commit. The real lane covers that today, for the scenario it runs.

   A green real scenario proves only the scope it tests. No number of real runs establishes that
   every scan is complete. That stays a property of the backend, to be established on its own.
4. **The removal contract (R) comes before any further removal step.** Proposed rule: a removal
   commits only if no live record of the Image that survives it, in the publication's final
   overlay, names what it removes.

   The proposed refusal is `TypeError: cannot sweep a referenced record: <image>/<id>`, made
   before any transaction. In a publication it is a staging refusal, held until the frontier is
   compared. R1–R3 require it, word for word, and the message is part of R's review. Under R, the
   update in R3 must succeed and the removal must be refused.

   **The message does not name the surviving referrer.** Its identity is the Image's content, and
   the caller may not be authorized to learn it. Whether an authorized caller can learn which
   record refers is part of R's review.

   Three ways to establish the rule, none adopted:
   - **(a)** Only the collector, whose plan proved it, removes. `sweepRecords`, `deleteBranch`
     and publication removals would have to prove it for themselves or be refused.
   - **(b)** A reverse-reference index owned by reachability (`findIncomingReferences` exists for
     the plan).
   - **(c)** The caller names every referrer in the same publication. That needs the referrers,
     so it needs a scan.

   No Image scan is added unless the capability that authorizes it is in place (rules at
   `docs/domain-agent-rules.md:468-474`). Each option must say how it learns the referrers.
5. **The kind contract (K).** A write never changes the kind of a live record, even at a matching
   version. The refusal is the one the mixed publication gives today, `TypeError: record already
   exists with another kind: <image>/<id>`, and the Image is left unchanged.

   The rule needs one owner, and none is chosen. **The commit owner cannot hold it today,**
   because single-record writes do not pass through it. Two candidates:
   - the candidate validation (`validateCandidateRecord`), if every writer passes it the stored
     record as `existing`;
   - the commit owner, once S4 routes single-record writes through it.

   K does not decide D2, which stays open separately. ADR 0109 and
   `test/record-publication.test.js:295-330` define an explicit, guarded reintroduction of an
   Object over a tombstone, and that stays as they define it. HTTP and residency compatibility
   are reviewed first.
6. **Atomic units (M).** Each multi-record operation names its unit and commits it as one
   conditional publication, or not at all. Every record the operation writes belongs to the unit,
   including a Shape it creates before its objects. A refusal must leave the raw state unchanged,
   and that state includes such Shapes. Candidate units:
   - **`addProjectMember`:** the member and the Project link. An existing but unlinked member is
     linked (M2).
   - **Migration:** every object it migrates.
   - **Class evolution: the whole evolution, not the class and metaclass alone.** That is:
     - the class and the metaclass;
     - the new instance Shapes;
     - the subclass registries;
     - the migrated instances;
     - each subclass's evolution, recursively.

     A reader must see none of it or all of it. Its size grows with the instances and subclasses,
     and that cost is measured before I3.

   I1–I3 wait for this. I4 needed none of it: it is a single-record write and was delivered
   alone.
7. **ADR 0105 does not change.** Nothing is newly declared, nothing retries, and there is no
   fallback. Conditioned writes pass `expectedFrontier` without `closedAtFrontier`, so
   `preconditionsStated` stays false.
8. **Scope: one Image, local topology.**
   - Removals refuse peer topology and locators they do not support, before any effect.
   - `deleteBranch` defines its check before it calls the removal.
   - References into other Images, peer residency and relocation are not covered.

## Read consistency (bounded)

The frontier detects writes that committed after it was read. It cannot detect a read that was
stale or incomplete at an unchanged frontier. For example, a stale view of a surviving record can
hide its edge to a victim whose version is still current, and the removal then commits.

On the mock and on SQLite over one connection, a read made after the frontier sees at least that
frontier. On Core this is not established, so **the claim is limited to backends where it holds.**
The pinned real lane must prove it as its own question, separately from overlapping appends.

Every existing frontier mechanism already relies on the same assumption: merge, file projection,
managed installation and publication.

## Repair sequence

| Step | State | Depends on | Proof |
|---|---|---|---|
| I4 `updateProjectWorkItem` from one observation | implemented; draft PR #429 at `37ef15d`; ordinary lane green on a lab worker; review pending | nothing | red 4/6 before, 6/6 after, red 4/6 with the defect restored, both orders and backends; ordinary suite on a lab worker; exact-head CI |
| S1 the collector publishes at its plan's frontier | implemented as a candidate, not reviewed (see "Results of step S1"); classification resolved (Decision 3) | the publication's root check moved behind the comparison | P1, P3, O and C1, C2, C5, C6, C7 green; P2, the P3 control, P4/P5 (four), C3, C4 and R4 stay green; the ft9p collector cases and the inkr collection case; exact refusal, no loser delta, transactions as tabled; mutation; real lane |
| R removal contract | to decide | Decision 4 | R1–R3 green; R4 stays green |
| K kind contract | to decide | Decision 5 | K green; K control and ADR 0109's reintroduction stay green |
| S2 `sweepRecords` at its own frontier | after R | R | `sweepRecords` against `setRoot`; R3 |
| S3 `setRoot` at a frontier | after S2 | keep `IMAGE_COLLECTION` and `image.root-set` | the `setRoot` writer cases |
| S4, S5 single and batch writes at a frontier | after R and K; cost measured first | R, K | writer cases |
| I1–I3 migration, `addProjectMember`, class evolution | after their atomic units are decided | Decision 6 | M1–M4, including one transaction run once for M3 and M4, and the inkr cases other than the collection |

S1 covers only a stale collector. When the collector commits first, the writer-side cases stay
open until S3–S5.

## Decisions still open

- **D1** (`lagrange-images-cp48`). Should a write refuse to name a swept record at the positions
  it does not check? The review recommends (b): refuse newly added ordinary local references to
  swept targets, keeping fresh forward references and cycles within one publication.
- **D2.** A write without a stated version over a tombstone or a relocated marker. This is
  separate from K.
- **K** (Decision 5): its owner.
- **R** (Decision 4): its owner, and how it learns referrers without an unauthorized scan.
- **The atomic units** (Decision 6), and the cost of class evolution as one unit.
- **D3.** Removals on an Image with peer topology (Decision 8). Settled by the owner on
  2026-12-25: a removal through the publication refuses peer topology before any effect, and
  there is no fallback to `sweepRecords`. A design for collecting such an Image was drafted the
  same day and set aside (bead `lagrange-images-q5m4`). Peer topology here means backends that
  share no transaction, in effect two separate Lagrange clusters, and the owner asked that no
  research or implementation go into bridging those for now. An Image on one Lagrange, however
  many nodes replicate it, is one backend and is not peer topology.
- **The committed frontier in the receipt** (Decision 3). Decided by the owner on 2026-12-25: the
  field is `committedFrontier`, added to the V1 receipt and part of V1 from step S1 on.

## Costs

- **Serialization.** Writes to one Image that are conditioned on the frontier serialize from
  their first decision read to their commit.
- **More refusals.** With no retries, callers are refused more often. Any commit to the Image
  during an operation's reads makes it stale (M1, M3, M4), even one that touches none of its
  records.
- **`ensure-records`.** It adopts a winner only on `VersionConflictError`, so a concurrent
  unrelated insert would fail an ensure. This must be measured before S4 and S5.
- **Collection during a build.** A collection that runs alongside a multi-step build makes the
  build fail, instead of leaving a dangling reference.

## Falsification

- **Already falsified:** the narrowing of `856da75` (R3).
- **After S1:**
  - a stale-collector case still dangles, or is refused as anything other than stale;
  - a change after the comparison is reported as anything other than the conflict the backend
    raised;
  - a refusal before the comparison runs a transaction;
  - a refused collection leaves any raw-state change.
- **On any local write:** it does not move the frontier.
- **On the real lane:**
  - two overlapping commits at one frontier both commit;
  - a read after the frontier misses a commit up to it.
- **After S4 or S5:** the refusal rate on the real lane rises materially.

## Alternatives considered

1. **Check again inside the transaction.** Rejected: it rests on read validation, which is not
   established for Core.
2. **State the version of every checked record.** Rejected: the same reason, and it would turn
   Shapes into hot rows.
3. **A sweep epoch or lock.** Rejected: it serializes writers as the frontier does, and adds a
   second token.
4. **Collect only on a quiet Image.** Rejected: nothing enforces it.
5. **Retry, or declare these writes under ADR 0105.** Prohibited.
6. **Condition only writes that add a checked reference** (`856da75` Decision 4). Withdrawn,
   because R3 falsifies it.
7. **One-line version fixes for I1–I3.** Rejected by M1–M4: a refusal after earlier commits is
   still a partial write.
8. **Compare the plan's frontier only in the collector.** Rejected (Decision 3). The comparison
   would not cover a direct publication (P1), and the root can still move between it and the
   publication's root check.
9. **Convert every refusal of a stale plan to `StreamRevisionConflictError`.** Rejected. It would
   hide a `VersionConflictError` raised after the comparison, and the non-commit and unknown
   outcomes of ADR 0109.

## Completion proof (per step)

- The step's red tests turn green, and the others keep their state.
- A refused writer leaves no raw-state change.
- The transactions are as specified: none for a refusal before the comparison, and one call with
  one run for an attempted commit.
- Mutation: with the step's guard removed, its tests go red.
- The ordinary suite on approved lab workers, through `scripts/lab-suite.mjs`.
- The real lane for S1 and S4.
- Exact-head CI and an independent review before merge.

## Results of this revision

These are the results of `d984ce1`. Since then:
- the R refusal no longer names the survivor;
- the stale cases assert the actual head;
- a disjoint two-event winner was added;
- C5 reports the committed frontier on its own;
- C6 and C7 were added;
- M3 and M4 count their transactions.

None of these changes has been run yet (see the review history).

**The run.** The tests are those of commit `d984ce1`, clean, over main `95e5e04`'s code. They ran
on lab worker adams-gamla twice:
- through `scripts/lab-suite.mjs`: 161 tests, 104 red;
- once more with TAP in the same shipped checkout, for the test names.

Before the TAP run, every file's hash was checked against the commit. Lagrange's thermal owner
admitted the host at 33 °C, and it ended at 52 °C. The evidence is in
`~/.cache/lagrange-images/research/ft9p-inkr-review-20261221/lab/`:
`lab-suite-inv-d984ce1.receipt.json`, `inv-d984ce1.tap`, and the thermal records under
`adams-gamla/`.

| File | Tests | Red | Green |
|---|---|---|---|
| `test/image-check-then-commit-interleavings.test.js` | 75 | 44 | the checker's self-test, and 30 controls |
| `test/image-lost-update-interleavings.test.js` | 12 | 8 | 4 controls |
| `test/smalltalk-class-redefinition-lost-update.test.js` | 4 | 2 | the reverse order, on both backends |
| `test/image-removal-and-kind-counterexamples.test.js` | 58 | 38 | 20 controls: R4 (two), the K control, P2, the P3 control, P4/P5 (three), C3 and C4, on each backend |
| `test/image-partial-publication-counterexamples.test.js` | 12 | 12 | none |

**What the 38 reds in the removal file are**, on each backend:

| Cases | Count | Why they are red |
|---|---|---|
| R1–R3 | 3 | told ok, and `u -> s2 (swept)` |
| K | 3 | told ok, and `u -> s2 (object, expected shape)` |
| P1 | 1 | a `TypeError` for the root, where staleness belongs |
| P3 | 1 | the root refusal comes before the duplicate refusal |
| O | 6 | the root `TypeError`; told ok over a change; or `r0 -> a (swept)` |
| C1 | 3 | told ok over a change to `a`; `root -> a (swept)`; `r0 -> a (swept)` |
| C2 | 1 | told ok while a new branch pinned `a` |
| C5 | 1 | the receipt reads 11, but the collection committed at 10 |

Each case is red for the reason its name states, and no fixture failed. The partial-publication
reds are:

| Case | Why it is red |
|---|---|
| M1 | refused, but member `k1` was already stored |
| M2 | adding `k1` again answers ok, and `k1` stays unlinked |
| M3 | a reader at the migration's second of two transactions saw `o1` on `to` and `o2` on `from`; a change to `o2` was overwritten |
| M4 | a reader at the third of seven transactions saw part of the evolution; seven more events followed a stale read |

**The run before it.** The run of `caccce7` gave 159 tests, 106 red. It found:
- two test defects, since fixed in `d984ce1`. A raw stored integer was compared with a bigint,
  which turned one R4 control red; R3 had the same mistake hidden behind its earlier failure;
- one finding, P3.

Its receipts are kept beside the others.

## Results of step S1 (candidate, 2026-12-25)

These results are of a candidate on branch `fix/collector-publishes-at-plan-frontier-20261225`,
over main `5aa54f0`. It is not reviewed, and the ADR stays proposed.

**The baseline first.** The revision above, whose tests had never been run, ran unchanged over
main `95e5e04`'s code: 169 tests, 110 red, 59 green. Every red is an assertion at the reason its
name states, no fixture failed, and the two backends agree case for case. Against `d984ce1` that is
eight more tests (C6 and C7, one more P4/P5 control and one more C1 case, on each backend) and six
more reds (C6, C7 and the new C1 case).

**The change.**
- The publication judges only the form of its changes in phase 1. Its root check is held with the
  other state-dependent refusals until the frontier has been compared.
- The collector reads the frontier before the root, the records and the pinned history, and again
  after the last of them. A plan whose head moved is refused as stale, also a dry run and a plan
  with nothing to remove. `planImageGarbageCollection` shares that planner, so it refuses such a
  plan too.
- The collector removes through `publishRecordChangesAtFrontier` at the plan's frontier, each
  record at the version the plan read, in plan order. The receipt carries `committedFrontier`.

**The counterexamples with the change**, the full set at commit `49225b8`: 169 tests, 60 red,
109 green.
- Green now: P1, P3, the twelve O cases, C1 (eight), C2, C5, C6 and C7, on both backends; the
  sixteen ft9p cases in which the collector commits second; and the inkr collection case.
- Still green: every control, including P2, the P3 control, P4/P5, C3, C4, R4 and the K control.
  C3 and C4 now also require `committedFrontier` to be `null`.
- Still red, for later steps: the ft9p cases in which a writer commits after the collector
  (S3 to S5), D1, R1 to R3, K, M1 to M4 and the other inkr cases.
- Nothing that was green went red.

**What the S1 pull request carries** (owner decision, 2026-12-25). Only the cases that hold with
S1: the 109 green ones. The 60 red cases of later steps are not marked as expected failures.
They stay with the full set at commit `49225b8` (local branch
`adr0116-all-counterexamples-at-s1-20261225`), and each lands with the step that makes it green.
So `test/image-partial-publication-counterexamples.test.js` is not in the pull request, and the
other four files there hold fewer cases than this document lists.

**One test defect, fixed.** The inkr collection case compared a raw stored integer, which is
text, with a bigint. The defect was hidden behind the case's earlier failure (`undefined`, the
record swept), as R3's was. The file now compares as text, in the migration case too.

**Mutations.** Each was applied to the candidate alone, and the candidate was restored after it.

| Mutation | Cases that go red | Other changes |
|---|---|---|
| The root check judged in phase 1 again | P1 and P3, on both backends | none |
| The plan does not read the head again | C6 and C7, on both backends | none |
| The frontier read after the Image | the two O cases after `getImage()`, on both backends | none |
| The collector removes through `sweepRecords` | C1 (eight), the sixteen ft9p collector cases, the inkr collection case (two) | none |

**Existing tests that reach the changed code:** 323 tests in twelve files, all green
(`record-publication`, `graph-reachability-gc`, `branches-working-frontier`,
`branch-history-authority`, `branch-merge-atomicity`, `file-projection-import-authority`,
`lagrange-backend-transaction-retry`, `backend-transaction-reexecution`,
`managed-upgrade-authority`, `managed-upgrade-edge-authority`, `portable-runtime-collaborative`,
`synchronous-require-contract`).

**Where it ran.** Lab worker adams-gamla, as one-off commands through Harnessd's native work
client. Its Lab worker held the machine lock and the thermal policy, and each job ran on one core.
Each job fetched the exact base commit from the public repository, applied the branch as a patch
and checked the resulting tree before running anything. Nothing ran on the workstation. The
evidence is in `~/.cache/lagrange-images/research/adr0116-baseline-1e518fd-20261225/` and
`~/.cache/lagrange-images/research/adr0116-s1-20261225/`.

**What this does not establish.**
- The whole ordinary suite, the real lane and exact-head CI have not run on the candidate.
- No test separates a removal at the plan's version from one at a version read later: under the
  orderings tested, any change to a victim also moves the frontier.
- A collection that has something to remove now refuses an Image with peer topology, as the
  publication does. Collecting such an Image is not pursued for now (D3).
- Core's handling of overlap, and read completeness on Core, are as bounded above.

### After the merge with main (2026-12-29)

The results above are of the candidate over `5aa54f0`. The branch has since merged main `231b673`
(#444 and #445: a pinned frontier is walked from the root the Image named then, and an incomplete
history is refused). At that merge, `35b0bc4`, all six exact-head CI checks passed, the ordinary
suite and the real lane among them.

**A gap in the falsifiers, closed.** No case told the plan's frontier from one read again after
planning: every O, C2, C6 and C7 case paused before the plan's last head read, and every C1 case
after the collector had asked for its publication. A collector that reads the frontier again and
publishes there sweeps a record that a writer in between made reachable, which is the defect S1
repairs. Two O cases on each backend now commit the change after the plan's LAST read.

| Mutation | Cases that go red | Other changes |
|---|---|---|
| The collector publishes at a frontier read again after planning | the two O cases after the plan's last read, on both backends | none (145 of 149 green, none cancelled; 149 of 149 without the mutation) |

**Still not established.** The real lane covers overlapping publications; it does not run the
collector, so S1's own proof on the real lane is still owed.
