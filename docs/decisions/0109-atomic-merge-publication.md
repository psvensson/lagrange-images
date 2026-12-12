# ADR 0109: A branch merge is one conditional publication

Status: implemented
Proven by: test/record-publication.test.js, test/branch-merge-atomicity.test.js, test/branch-history-authority.test.js, test/put-validation-authority.test.js, test/lagrange-backend-real.test.js

"Implemented" covers exactly what "What this establishes" lists. The last cited test is the real
Lagrange lane: it is skipped everywhere but in CI's `lagrange-backend-integration` job, so the
claim about overlapping transactions on real Core holds for a head only once that job has run
green on it (scenario: `fixtures/record-publication-overlap-scenario.js`).

ADR 0105 is the number of a proposed, inactive decision. Nothing here relies on it.

## Finding

Bead `lagrange-images-7pe2`. ADR 0107 left the apply of a branch merge as a sequence of separate
storage operations: each merged record in its own transaction, then the removals in one, then
the advance of the target branch in another, after one check that the target Image had not moved.

Witnessed on the mock backend before this decision (`test/branch-merge-atomicity.test.js`):

- **Interruption.** The fixture merge made four mutating calls. A failure at six of the eight
  interruption points left the target Image neither untouched nor merged.
- **Another writer.** Four kinds of writer at each of the four calls, sixteen cases: an unrelated
  put, a change to a record the merge writes and an advance of another branch were merged over,
  the second as a lost update; a removal of a record the merge removes failed the merge after
  its record writes had landed.
- **By reading.** `putObject` was called with no expected version. Shapes, CodeArtifacts and
  Blocks are insert-only, so a plan changing one failed after earlier records were written. A
  record already removed in the target failed the sweep after the record writes. The records were
  written onto whatever the Image held, and the branch was advanced to whatever frontier the
  Image had afterwards. The pure fast-forward path could not be reached through the branch
  operations: a branch head record is always written after the frontier it records.

## Decision

Owner decision, 2026-12-11, recorded on the Bead: one mixed insert/update/remove publication at
an expected frontier, through the existing `GraphImageService` transaction and guarded-publication
owners. No second merge implementation and no second persistence mechanism. Core is unchanged
and application-independent; the Core pin is unchanged.

### 1. One publication owner: `GraphImageService.publishRecordChangesAtFrontier`

`publishRecordChangesAtFrontier(imageId, changes, expectedFrontier)` takes a non-empty ordered
list of changes, each exactly one of

- `{insert: spec}`: no live record is at `spec.id` (an id is minted when the spec has none);
- `{update: spec, expectedVersion: N}`: the live record at `spec.id` has version `N`;
- `{remove: id, expectedVersion: N}`: the live record at `id` has version `N` (optional `reason`,
  default `unreachable`, as `sweepRecords`);

where `spec` is a `createRecords` record spec. It commits every change and its ordinary history
event in ONE backend transaction, the i-th event with `appendAtRevision` at `expectedFrontier + i`
(ADR 0032), each put at the expected stored version, or it commits nothing. It answers
`{frontier, records}`: the frontier after the publication and the stored entry of each change.

It is built from the owners the creation batches already use, generalised, not copied:

- structural preparation of a spec (`admitBatchCandidate`, shared with `createRecords`);
- the batch-local overlay (`batchOverlay`): a reference to a record the publication writes
  resolves to the candidate, one to a record it removes resolves to nothing;
- relational validation by the single-record owner (`validateCandidateRecord`);
- the per-kind put event (`putEventForRecord`) and the sweep tombstone and event, now one
  definition shared with `sweepRecords`; there is no new history event, so replay is unchanged;
- the one commit owner. `commitCandidateRecords` took one expected version for a whole batch of
  puts. It is now a use of `commitRecordChanges`, which takes the entry, the expected version and
  the event per change. `putObjects`, `createRecords` and `createRecordsAtFrontier` commit through
  it exactly as before.

Order of the operation: validate the change list; refuse an Image with peer topology; read what
is stored at every touched id (on the home backend, tombstones included) and refuse what cannot
be published; validate every candidate over the overlay; compare the frontier; then the one
transaction.

**Refusals, with nothing written.**

| Condition | Raised |
| --- | --- |
| Image with peer topology | `TypeError` (`record publication requires a local Image with no peer topology`) |
| Malformed change list, unknown kind, unknown field, `_version` in a spec, two changes on one id | `TypeError` |
| Removal of the Image root; removal or update of a record that is not live; update that changes the kind; update of a Shape, CodeArtifact or Block (never replaced, as in their single-record puts); insert of anything but an Object at a swept id; a relocated record | `TypeError` |
| Relational validation (a missing Shape, an Object not matching its Shape, and so on) | the single-record owner's `TypeError` |
| A stored version other than the expected one, an insert where a live record is | `VersionConflictError`, before the transaction or from the conditional put inside it |
| A frontier other than the expected one | `StreamRevisionConflictError`, before the transaction or from the conditional append inside it |
| A backend without `appendAtRevision` | `BackendContractError`, before any write is issued |

A refusal found while reading is raised only after the frontier was compared: read after those
reads, an unmoved frontier means they saw the state the caller observed, and a moved one makes
the publication stale whatever they saw. So a writer that got in first is always reported as a
conflict, never as "record not found".

**Unknown outcome.** Once the first put of the transaction has been issued, a failure that is not
one of the backend's two contract conflicts raises `RecordPublicationOutcomeUnknownError` with
the failure as `cause`. It means the publication may or may not have been committed. It is not a
refusal, and no caller may treat it as "nothing was written". A contract conflict is a refusal
because the backend contract says a conflict aborts the transaction (ADR 0032); the Lagrange
adapter returns its own conflict only from Core's completed-rollback envelope and leaves every
other failure, a rollback failure included, in that envelope. The service does not look inside
it. This is deliberately coarse: a failure in the middle of the transaction on the mock or the
SQLite stand-in is also reported as unknown, although those backends did roll back.

A contract conflict is matched by name, as everywhere (`docs/domain-agent-rules.md`).

There is no automatic retry and no reading back to settle an unknown outcome inside the service.

**An insert at a swept id.** `putObject` writes over a tombstone today; the other single-record
puts refuse. The publication keeps exactly that: only an Object may be inserted where a record
was swept. Whether that should change is not decided here.

### 2. The merge prepares one change list and publishes once

`applyImageMerge` (`src/graph/merge.js`) stays the only apply. It no longer writes. It reads the
target record of every planned write and removal, and builds one list:

- a planned record the target already holds in its merged state: nothing;
- a planned record with a live target record: an update at the version read;
- a planned record with none: an insert;
- a listed removal of a live record: a removal at the version read; an already removed record:
  nothing;
- last, the caller's final change.

It then makes one `publishRecordChangesAtFrontier` call at the expected frontier. Called without
one (the trusted direct use), it reads the frontier itself before the first record.

`mergeBranches` passes the frontier it observed before planning (`observedHead`), the plan's
removals, and as final change the target branch head: updated from the version read for the plan,
recording `observedHead` plus the number of record changes, which is the frontier the Image has
once they are published. Records, removals, history and branch advance are one publication.

The `beforeApply` contract of ADR 0107 is unchanged: the callback receives `writeIds`,
`removeIds` and `foreignReads` before the publication. The ids the publication names are a subset
of what was announced, plus the target branch head, which the authorized seam demands first.
The check of the Image head just before the apply stays, so a target that moved during planning
or authorization is refused before the Image service is asked to write anything. The trusted and
the authorized merge remain one implementation.

There is no separate fast-forward path. A merge that changes no record is the same publication
with the branch advance alone. The unreachable pure fast-forward branch is removed, so no apply
path exists that is not conditional on the observed frontier.

`mergeBranches` translates the two contract conflicts into `BranchConflictError`, without cause
and without the backend's versions. `RecordPublicationOutcomeUnknownError` passes through
unchanged.

### 3. Working-record divergence is refused; branch bookkeeping is not divergence

One Image has one working state: its records at its head. A branch is a recorded frontier of
that history. A plan is made from the target branch frontier and the source branch frontier, and
applied to the working state, so the two may differ.

**Branch bookkeeping** is exactly the records the branch machinery writes and the plan already
leaves out (`isBranchHeadRecord` and the branch head Shape, the `filterNonBranch` rule in
`src/graph/branches.js`): branch head objects, by id prefix `lagrange-branch/head/` or by the
Shape `lagrange-branch/head-shape/v1`, and that Shape record. Creating, advancing and deleting a
branch write only these. They are left out of every side of the comparison, so their movement
alone is never divergence. Every other record is a working record, Project records included.

**A working record diverges** (`mergePlanWorkingDivergence`, `src/graph/merge.js`) when its
content at the observed head differs from its content at the target branch frontier, unless the
plan decides that record (writes or removes it) and the head holds either what the plan leaves
there or what the source branch frontier holds there. Content is compared as the plan compares
it (`normalizeRecordForDiff`: no version, no timestamps); a record present on one side only is
different.

- Not changed since the target branch frontier: never divergent.
- Already in its merged state: not divergent, and nothing is written for it. This is what makes a
  merge after an unknown outcome converge.
- Decided by the plan and holding the source branch's content: not divergent. That content is an
  input of this merge, and the plan's answer replaces it. Inside one Image this is the ordinary
  case, because the working records are the later branch's records.
- Anything else is a change on neither branch, or one the plan does not decide (an unresolved
  conflict applied with `allowConflicts`). The merge is refused with `BranchDivergenceError`
  naming the record ids, before `beforeApply` and before any write. It is not a
  `BranchConflictError`: merging again gives the same answer until the change is committed to
  the branch (advance it), resolved or undone.

The comparison is by state, from the replay at the observed head, so a change that was made and
undone is not divergence. `apply: false` returns the plan as before.

Distinct from this: any history event after `observedHead`, bookkeeping included, moves the
frontier and refuses the publication as a conflict. A merge planned again then sees it.

### 4. Images with peer topology are refused

No transaction spans two backends, and a write to a record resident on a peer does not move the
home frontier. The publication refuses an Image service with peer topology before reading
anything, with the rule guarded creation already has. `mergeBranches` with `apply: false` and
`diffBranches` are unaffected. A merge that applied on such an Image before is now refused.

## How this relates to earlier decisions

- **ADR 0074 (§H) and ADR 0067** asked for one atomic creation owner and got an insert-only one.
  The service described `createRecords` as "not arbitrary heterogeneous mutation, a general
  multi-record transaction API, deletion". Those statements stay true of `createRecords` and
  `putObjects`, whose contracts are unchanged. Updates and removals in one transaction now exist
  as a separate, explicitly named operation, added for a named need. It is still not a general
  transaction API: callers cannot reach the backend transaction, cannot interleave reads and
  writes, and cannot span Images.
- **ADR 0071 (amendment) and ADR 0032 (amendment)** introduced guarded creation and
  `appendAtRevision` and limited their use to an image-local insert-only batch. This decision is
  the second consumer of `appendAtRevision`. `createRecordsAtFrontier` is unchanged and still
  refuses direct cross-Image edges. The publication does not inherit that refusal: a merge may
  write a record naming its Shape in a third Image (ADR 0107 amendment), as the single-record
  puts may. As there, any intervening history event refuses; unrelated writes are not
  distinguished, and nothing retries.
- **ADR 0107** "Not decided here: apply atomicity" and "Images with records on peers" are decided
  by this ADR, as recorded in its amendment.
- The older ADR texts are not edited.

## What this establishes, and what it does not

Established, on the mock backend and on the SQL adapter over the SQLite stand-in:

- A publication, and a merge through it, is all or nothing under a failure injected before or
  after every mutating backend call of its transaction: the raw stored state (every record entry
  with its version, tombstones, every history event, the stream head) is identical to the state
  before.
- A publication is refused when the frontier moved or a stored version differs, both before the
  transaction and at its entry, after every check outside it. The Image then holds exactly the
  other writer's change.
- The history of a publication is exactly one ordinary event per change, in order, at
  `expectedFrontier + 1 …`, each carrying the stored entry.
- A failure after the backend committed is reported as an unknown outcome, the Image is fully
  merged, and a second merge publishes the branch advance and writes no record again.
- The merge refuses working divergence before any effect and does not refuse bookkeeping.
- The merge makes one mutating call on the Image service, in one backend transaction, after
  `beforeApply` returned. Its expected frontier is the frontier read before the plan was made,
  every put in it names an announced write with the plan's content, its removals are the
  announced removals, and the remaining change is the target branch head from the version read
  for the plan. A source branch that moves during `beforeApply` changes nothing in that list; a
  target that moves during it, or a throw from it, means no publication is asked for.
- Every refusal witness has a control in which the same operation, without the refused
  condition, reaches the publication and applies.

Established on the mock only (the SQLite stand-in has one connection): a reader during the
publication's transaction sees the Image as it was; writers started inside it land after it.

To be established by the real Lagrange lane, on the exact head in CI, and not by anything above:
two publications at the same expected frontier in two transactions open at the same time on real
Core (source checkout `fdfeb23`, three Core processes on one host): exactly one is in the Image,
whole; every answer agrees with what is stored; a reader outside both transactions does not see
uncommitted changes. The scenario records which class the loser received. The mock and the test
backends in `test/support/overlapping-test-backends.js` exercise the scenario's own logic only.

Not established:

- **Images with peers.** Refused, not solved.
- **Distributed isolation beyond that one scenario.** Two overlapping transactions from one
  application process, on one host. Not transactions from different nodes, not more than two,
  not under failure, partition or recovery, not an installed package, and not the isolation
  level Core provides in general. Lagrange owns that proof.
- **Core rollback of a transaction that failed in the middle.** On real Core an arbitrary failure
  inside the transaction is reported as an unknown outcome and nothing more is claimed.
- **Batch size.** Nothing bounds the number of changes in one transaction, and no proof measures
  a limit. The real lane's own scenario publishes three changes; its kernel proof
  (`fixtures/real-lagrange-backend-scenarios.js`) commits creation batches of 22 records.
- **Writes that append no history.** A raw backend write, a relocation marker and a write on a
  peer do not move the frontier. A raw write to a record the publication names is caught by its
  expected version; one to any other record is not seen.
- **Other multi-write seams.** Nothing but the branch merge uses the publication. The
  file-projection import apply (`lagrange-images-wnxa`) and the managed upgrade
  (`lagrange-images-awai`; its demands are ADR 0113) were not examined or changed here. Where
  such a seam publishes several records in steps, it is to reuse this owner, not add another.
- **`applyImageMerge` called directly.** It publishes atomically at the frontier it reads, and
  writes over whatever the Image holds: the divergence rule belongs to `mergeBranches`. It does
  not apply the plan's removals unless given them, as before.
- **Root and Image-row changes.** The divergence rule compares records. A changed Image root is
  not a record change; it does move the frontier.
- **Retry.** A caller that receives a conflict or an unknown outcome decides for itself.

## Consequences

- A merge on an Image service with peers is refused.
- A merge over working changes that are on neither branch is refused with
  `BranchDivergenceError`. Before, it overwrote those on records it wrote and took the others
  into the target branch.
- A merge that must replace a Shape, CodeArtifact or Block, or change a record's kind, is refused
  before any write. Before, the first failed after earlier records were written, and the second
  silently replaced the record.
- A merge whose target already removed a record the plan removes now succeeds. Before, it failed
  in the sweep after the record writes.
- Any write to the target Image between the merge's observation and its commit refuses the
  merge, an unrelated one included.
- `RecordPublicationOutcomeUnknownError` and `BranchDivergenceError` are new public error
  classes.

## Falsification

Each guard was removed in turn, by copy and restore, and the two witness files (plus the named
third file where one is given) were run on the lab, 2026-12-12. Every removal went red:

| Guard removed | Witnesses that went red |
| --- | --- |
| Conditional append in the transaction (ordinary `append` instead) | an unrelated write, and another branch advanced, at the entry of the publication's transaction; "a frontier that moved refuses the publication" |
| Expected versions in the transaction | "the target branch head rewritten without history at the entry…"; "a stored version other than the expected one refuses the publication"; the blocking-backend control of the overlap scenario |
| Frontier comparison before the transaction | "a record the merge removes, removed by another writer before any write of the merge"; the second publication after an unknown outcome |
| Holding a read-time refusal until the frontier was compared | the same two |
| Version check before the transaction | "a stored version other than the expected one…" (its "refused before a transaction was begun") |
| Unknown-outcome classification (the failure rethrown as it is) | "a failure at any mutating backend call…" and "a failure after the backend committed…", for the publication and for the merge; the first-committer-wins control |
| Contract conflict as a refusal (reported unknown instead) | every writer-at-transaction-entry witness of both files |
| Peer refusal | the peer-topology witness of both files |
| Relational validation | "a malformed or invalid change refuses the whole publication" |
| Root-removal refusal; insert-only kinds never replaced | the same, each by its own case |
| Divergence check in `mergeBranches` | every working-divergence witness; "another writer at any read of the target frontier" |
| Bookkeeping left out of the comparison | 59 tests: every applying merge of the witness file and of `test/branch-history-authority.test.js` |
| `mergeBranches` passing its observed frontier to the apply | "another writer at any read of the target frontier never lets the merge complete over it" |
| Removals in the publication | "the merge is one publication…" and seven more |
| Conflict translation to `BranchConflictError` | every writer witness, before any write and at transaction entry |
| Head check just before the apply | the six "changes during the head reads / planning / authorization … nothing written" tests of `test/branch-history-authority.test.js` |
| Skipping a record already in its merged state | "a failure after the backend committed … merging again applies nothing twice"; "…already the merged state, is not divergence" |
| Source-content allowance of the divergence rule | six same-Image merges of `test/put-validation-authority.test.js`; "…replaced only where the plan decides it" |
| "Only where the plan decides" in that allowance | "a working record holding the source branch's content is replaced only where the plan decides it" |

One removal stayed green and the code was removed instead: a kind-change check in the publication
duplicated the single-record owner's refusal, which the publication already calls.

## Alternatives rejected

- **A second, atomic merge beside the existing one.** Two implementations of one merge.
- **Stage the merged records, then swap a pointer.** A merge changes live record ids; there is no
  pointer whose swap publishes them. Revisit if an Image gains an indirection between a branch
  and its records.
- **A compensation log that undoes a partial apply.** A second persistence mechanism, and the
  partial state stays visible until it runs.
- **An in-process lock.** It orders writers of one process only.
- **Handing the backend transaction to the graph owner.** The Image service owns record and
  history sequencing over backend transactions (`docs/ownership.md`).
- **Expected versions only, or the frontier only.** Versions alone do not see an unrelated record
  that validation depended on; the frontier alone does not see a write that appends no history.
- **Automatic retry at a newer frontier.** That is a new plan and a new authorization. ADR 0105
  is inactive.
- **Refusing every record changed since the target branch frontier.** It would refuse every merge
  inside one Image whose source branch is ahead, since the working records are then the source's.
  The rule above refuses what is on neither branch.
- **A new backend capability, a Core change or a new history event.** None is needed.
