# ADR 0116: A write to an Image commits at the frontier its checks read

Status: proposed (revised after the independent review of 856da75)
Proven by: not yet. The evidence is the red tests listed under Evidence, on branch
`investigation/ft9p-inkr-check-then-commit-20261221` (based on main `95e5e04`), and step I4 on
branch `fix/project-work-item-update-one-read-20261221`.

This is an investigation and a proposal. It changes no code, and every step stays open for review.

## Review history

The independent review of commit `856da75` (Codex, 2026-12-21, recorded on beads
`lagrange-images-ft9p`, `lagrange-images-inkr` and `lagrange-images-cp48`):

- accepted the stale-plan finding and the direction of the local conditional append;
- held the ADR as written;
- found five problems.

**This revision addresses them:**

- **Decision 4 is withdrawn.** It claimed that an update at its stated version, which keeps the
  references it checked, needs no frontier, because those references could only be swept together
  with the record itself. R3 falsifies this.
- **Removing a still-referenced record, replacing a record with one of another kind, and partial
  multi-record writes** are now questions decided before S2–S5 and I1–I3. Each has red
  counterexamples.
- **The read-consistency claim is bounded.** The collector's read order is tested.
- **The evidence limitations are stated**, including a reconciliation of the temperatures.

Step I4 was implemented separately, as directed.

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
- **How the cases pause.** Each case pauses one operation at one point and commits another writer
  in between. The pause is either at its first transaction (`test/support/held-transaction-backend.js`)
  or at one of its reads, through a view of the service (a Proxy that is otherwise the service).
  A pause at a transaction cannot test read order. That is why the read-order cases (O) pause at
  the read.
- **What "the loser changed nothing" means.** Agreement between records and history does not show
  that a refused writer wrote nothing. Where a case requires a refusal, it compares the Image's raw
  state: every record with its version, the Image record, every event and the head. The snapshot
  is taken after the winner commits and compared after the refusal.
- **Retries.** "No retry" counts both the `transaction()` calls and the runs of the work given to
  them.
- **The checker.** It checks liveness, and also the kind that each checked position requires: a
  Shape at an Object's `shape`, and so on. A self-test shows it detects a seeded violation.
- **Temperature.** All runs since 08:30 UTC went through a gate that refuses to start at 70 °C or
  above and stops a run at 78 °C. The runs before that are reconciled in
  `~/.cache/lagrange-images/research/ft9p-inkr-review-20261221/THERMAL-RECONCILIATION.md`. In
  particular:
  - the counts in the message of commit `1aeab9b` come from a run started at 84 °C, whose output
    was overwritten;
  - the retained class-redefinition output of `856da75` was started at 74 °C;
  - two retained outputs have no reading at their start.

  This revision's evidence comes from the gated runs. The original receipts are unchanged.

**Results on main `95e5e04`** (gated runs, receipts `20261221T0830*`/`0831*` in the directory above):

| File | Tests | Red | What is red |
|---|---|---|---|
| `test/image-check-then-commit-interleavings.test.js` | 75 | 44 | 38: a reference names a swept record and both callers were told ok (8 writers vs a collection after its plan; 5 checked writers vs `sweepRecords` and vs a collection; `sweepRecords` vs `setRoot`). 6: D1, a slot reference to a swept record is written in sequence |
| `test/image-lost-update-interleavings.test.js` | 12 | 8 | migration over a stated-version write; collection over a write that made the record a root; `addProjectMember` of one key, both orders |
| `test/smalltalk-class-redefinition-lost-update.test.js` | 4 | 2 | `evolveSmalltalkClassShape` over a class-variable declaration, on both backends. The reverse order is refused, with history consistent |
| `test/image-removal-and-kind-counterexamples.test.js` | 32 | 26 | R1–R3, K, P and O (below); the R4 and K controls are green |
| `test/image-partial-publication-counterexamples.test.js` | 8 | 8 | M1–M4 (below) |

Records and history agreed in every case where the check was reached.

**I4.** On its own branch, `test/project-work-item-update-interleavings.test.js` pauses the update
right after its first read:

- before the repair: 4 of 6 red, both orders, both backends;
- after the repair: 6 of 6 green;
- with the split read deliberately restored (`mutation/restore-split-read.patch`): 4 of 6 red.

It requires:

- the exact `VersionConflictError`: collection, key, the version read and the winner's version;
- that the winner's change survives;
- that the loser leaves no record, version, event or head change;
- one transaction call and one run of its work.

## What the code does today

**Transactions and checks.** This section is unchanged from `856da75`, with one correction, at
the end of this section.

- Single-record puts validate outside the transaction, then run one transaction holding the put
  and an unconditional append.
- `setRoot` checks its object, then writes the Image record at its version.
- Batches validate through an overlay, then commit in one transaction.
- `sweepRecords` refuses the root before its transaction. Inside it, it tombstones each record at
  the version it just read.
- The collector plans, then calls `sweepRecords`. The plan reads the root, then the frontier, then
  the records. The plan's frontier is never compared.

`validateCandidateRecord` resolves an Object's Shape, a code artifact's dependencies, an
environment's parent, and a Block's code and environment. It resolves nothing else (D1).

The correction: `856da75` said a check can be invalidated only by a removal. **A write can also
replace a live record with one of another kind** (K).

**Removals do not check what survives them (R).**

- `sweepRecords([s2])` succeeds while a live, reachable `u` has Shape `s2` (R1). So does
  `publishRecordChangesAtFrontier` removing `s2` at its version and the current frontier (R2):
  its staging checks only the records the publication names (`graph-image-service.js:600-665`).
- R3 is an update of `u` at its stated version that keeps Shape `s2`, with `sweepRecords([s2])`
  committed between its checks and its commit. Both are told ok. `u`'s version does not change,
  so the update's own version does not cover its Shape.
- Only the collector removes what nothing references, because its plan computed that. The other
  removal paths are `sweepRecords`, `deleteBranch`, and a publication's `remove` (also used by a
  merge's removals).
- Controls, green: a single publication that removes `s2` and moves `u` to `s3`; and one that
  removes `u` and `s2` and drops the root's edge (R4).

**A write can replace a live record with another kind (K).** `putObject` without a stated version,
`putObject` at the Shape's version, and `putObjects` at the Shape's version each write an Object
at the id of the live Shape `s2`. All are told ok. `u`'s Shape position then names an Object.
Only the mixed publication refuses a kind change (`:632`; control green). `putObject` and
`putObjects` validate with `existing: null`.

**Several operations write their records in several transactions (M).** This breaks
`docs/domain-agent-rules.md:474`: "a change that spans several records commits as one conditional
publication or not at all".

- **M1.** `addProjectMember` of key `k1`, paused after it read the Project, while `k2` is added in
  full. The k1 call is refused at the Project link, after its member record was already written.
  Different keys never collide on the member id, so inserting the member at version 0 would not
  prevent this.
- **M2.** Adding `k1` again then answers ok and never links it: the existing-member path returns
  without linking.
- **M3.** `migrateImageObjectsToShape`. Between its writes, a reader sees `o1` on the new Shape and
  `o2` on the old one, and a stated-version change to `o2` is replaced.
- **M4.** `evolveSmalltalkClassShape`. Between its class and metaclass writes, a reader sees the
  class naming its new instance Shape while the instance is still on the old one, and a
  stated-version change to the metaclass is replaced. The operation then writes the subclass
  registries, migrates the instances, and recurses into subclasses.

In M1, M3 and M4, giving each record its version would turn the lost update into a refusal, but
the earlier writes would still be committed. So I1–I3 are not one-line fixes.

**The publication's refusal of a stale plan (P).** A collection plan is made, then `setRoot`
moves the root to `a`, which the plan found unreachable. Publishing the plan at its frontier,
with the versions read alongside it, gives `TypeError: cannot sweep image rootObjectId`, not
`StreamRevisionConflictError`. The root check (`:574`) runs before the frontier comparison
(`:672`).

**The collector's read order (O).** Each case pauses after one of the plan's reads (`getImage`,
`frontier`, `listRecords`) while either the root moves or an edge from the root is added.

- **Unsafe today:** only an edge added after `listRecords()`, because no later read sees it (2
  red, one per backend, on the dangling check).
- **A moved root** is caught only by `sweepRecords`' root check, as a `TypeError`.
- **An edge seen by a later read** is collected around, which is safe.

S1 must refuse all of these as stale. That is the specification it must meet, not a defect today.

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
- writes do not change kinds.

## Decision (proposed)

1. **The Image history frontier is the one concurrency token for one Image's records and root.**
   Its owner is the commit owner, `commitRecordChanges` with `expectedFrontier`. No lock, epoch
   stream or second token is introduced.
2. **A decision that rests on reads of the Image holds at commit only if the commit is
   conditional on a frontier read before every one of those reads.** The service reads it before
   its own checks. A caller whose decision rests on its own reads passes the frontier it read
   first.
3. **The collector owns its plan, and the arrow from plan to removal.** GraphImageService owns
   the conditional mutation. For S1, the plan:
   - reads the frontier before every decision read;
   - carries each victim's version from that view;
   - keeps the V1 plan and receipt meanings, and reports as committed the frontier the publication
     returns.

   A stale plan must be refused as stale (`StreamRevisionConflictError`), before any root or
   liveness classification (P). Either the plan's frontier is compared before the publication's
   own refusals, or the collector compares it first. Which owner does this is part of S1's review.
4. **The removal contract (R) comes before any further removal step.** Proposed rule: a removal
   commits only if no live record of the Image that survives it, in the publication's final
   overlay, names what it removes. Three ways to establish that, none adopted yet:
   - **(a)** Only the collector, whose plan proved it, removes. `sweepRecords`, `deleteBranch` and
     publication removals would have to prove it for themselves or be refused.
   - **(b)** A reverse-reference index owned by reachability (`findIncomingReferences` exists for
     the plan).
   - **(c)** The caller names every referrer in the same publication. That needs the referrers,
     so it needs a scan.

   In every case, no Image scan is added silently. A scan needs the capability that authorizes
   it (rules at `docs/domain-agent-rules.md:468-474`).
5. **The kind contract (K; D2 in `856da75`).** A write never changes the kind of a live record,
   even at a matching version. The rule should have one owner. Its candidate is the commit owner,
   so that single-record puts, batches and publications use the one guard that `:632` is today.
   An explicit, guarded reintroduction of an Object over a tombstone stays as ADR 0109 and
   `test/record-publication.test.js:295-330` define it. HTTP and residency compatibility are
   reviewed first.
6. **Atomic units (M).** Each multi-record operation names its unit and commits it as one
   conditional publication, or not at all. Candidate units:
   - `addProjectMember`: the member and the Project link;
   - migration: every object it migrates;
   - class evolution: at least the class and the metaclass. Whether the registries, the instance
     migration and the subclasses belong to the same unit has to be decided.

   I1–I3 wait for this. I4 needed none of it: it is a single-record write and was delivered alone.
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
hide its edge to a victim whose version is still current, and the removal then commits. On the
mock and on SQLite over one connection, a read made after the frontier sees at least that
frontier. On Core this is not established, so **the claim is limited to backends where it holds.**
The pinned real lane must prove it, as its own question, separately from simultaneous appends.
Every existing frontier mechanism already relies on the same assumption: merge, file projection,
managed installation and publication.

## Repair sequence

| Step | State | Depends on | Proof |
|---|---|---|---|
| I4 `updateProjectWorkItem` from one observation | implemented on its own branch, awaiting review | nothing | red 4/6 before, 6/6 after, red 4/6 with the defect restored, both orders and backends |
| S1 the collector publishes at its plan's frontier | proposed, narrow | Decision 3; P's classification | ft9p collector cases; O and P; inkr collection; controls for root, edge, branch pin, no-op and dry run; exact refusal; no loser delta; no retry |
| R removal contract | to decide | Decision 4 | R1–R3 green; R4 stays green |
| K kind contract | to decide | Decision 5 | K green; K control and ADR 0109 reintroduction stay green |
| S2 `sweepRecords` at its own frontier | after R | R | `sweepRecords` vs `setRoot`; R3 |
| S3 `setRoot` at a frontier | after S2 | keep `IMAGE_COLLECTION` and `image.root-set` | `setRoot` writer cases |
| S4, S5 single and batch writes at a frontier | after R and K; cost measured first | R, K | writer cases |
| I1–I3 migration, `addProjectMember`, class evolution | after their atomic units are decided | Decision 6 | M1–M4 and the inkr cases |

S1 covers only a stale collector. When the collector commits first, the writer-side cases stay
open until S3–S5.

## Decisions still open

- **D1** (`lagrange-images-cp48`). Should a write refuse to name a swept record at the positions
  it does not check? The review recommends (b): refuse newly added ordinary local references to
  swept targets, keeping fresh forward references and cycles within one publication.
- **D2/K** (Decision 5).
- **R** (Decision 4).
- **The atomic units** (Decision 6).
- **D3.** Removals refuse peer topology (Decision 8).

## Costs

Writes to one Image that are conditioned on the frontier serialize from their first decision
read to their commit. With no retries, callers are refused more often. `ensure-records` adopts a
winner only on `VersionConflictError`, so a concurrent unrelated insert would fail an ensure. This
must be measured before S4 and S5. A collection running alongside a multi-step build makes the
build fail, instead of leaving a dangling reference.

## Falsification

- **Already falsified:** the narrowing of `856da75` (R3).
- After S1, a stale-collector case still dangles, or is refused as anything other than stale.
- A local write that does not move the frontier.
- On the real lane: two overlapping commits at one frontier both commit, or a read after the
  frontier misses a commit up to it.
- After S4 or S5, the refusal rate on the real lane rises materially.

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

## Completion proof (per step)

- The step's red tests turn green, and the others keep their state.
- The refused writer leaves no raw-state change.
- One transaction call and one run of its work.
- Mutation: with the step's guard removed, its tests go red.
- The ordinary suite on the lab workers.
- The real lane for S1 and S4.
- Exact-head CI and an independent review before merge.
