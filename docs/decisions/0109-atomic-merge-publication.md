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
| Removal of the Image root; removal or update of a record that is not live; update whose kind differs from the stored record's kind, whatever the two kinds are (checked by the publication itself: the single-record validation refuses this only for a lexical-environment candidate); update of a Shape, CodeArtifact or Block (never replaced, as in their single-record puts); insert of anything but an Object at a swept id; a relocated record at a named id | `TypeError` |
| Relational validation (a missing Shape, an Object not matching its Shape, and so on) | the single-record owner's `TypeError` |
| A stored version other than the expected one, an insert where a live record is | `VersionConflictError`, before the transaction or from the conditional put inside it |
| A frontier other than the expected one | `StreamRevisionConflictError`, before the transaction or from the conditional append inside it |
| A backend without `appendAtRevision` | `BackendContractError`, before any write is issued |

A refusal found while reading is raised only after the frontier was compared: read after those
reads, an unmoved frontier means they saw the state the caller observed, and a moved one makes
the publication stale whatever they saw. So a writer that got in first is always reported as a
conflict, never as "record not found".

**After the first write: three answers, kept apart.** Once the first put of the transaction has
been issued, a failure is one of:

1. *A contract conflict* (`VersionConflictError`, `StreamRevisionConflictError`, matched by name
   as everywhere, `docs/domain-agent-rules.md`): a refusal. The backend contract says a conflict
   aborts the transaction (ADR 0032), and the Lagrange adapter returns its own conflict only out
   of Core's completed-rollback envelope.
2. *A confirmed non-commit*, `RecordPublicationNotCommittedError` with the failure as `cause`:
   the backend failed with something else, and the backend itself establishes that its
   transaction committed nothing. The Image holds exactly what it held. It says nothing about why
   the backend failed; it may be another writer or an infrastructure failure.
3. *An unknown outcome*, `RecordPublicationOutcomeUnknownError` with the failure as `cause`:
   everything else. The publication may or may not have been committed. It is not a refusal and
   no caller may treat it as "nothing was written".

The service does not read a backend's failure to tell 2 from 3. It asks the backend, through an
explicit optional capability of the backend contract (`src/backend/backend-contract.js`):
`confirmsNoCommit(error)` answers true only when `error`, as that backend's `transaction()`
rejected with it, establishes that nothing was committed. A backend without the method, and any
other answer, leaves the outcome unknown. So the mock, which has no such method, still reports a
failure in the middle of its transaction as unknown although it did roll back, and so does the
SQL adapter over the SQLite stand-in, which rethrows the callback's error without an envelope.

The Lagrange adapter implements the capability (`LagrangeBackend.confirmsNoCommit`), as the one
reader of Core's public `ApplicationDatabase` envelope. Read at the integration pin (Core
`fdfeb23`, `src/query/application-database.js`,
`src/query/distributed/distributed-transaction-commit-point.js`), `transaction(callback)` rejects,
once BEGIN has succeeded, in exactly these ways:

| Core's rejection | Envelope | Confirms |
| --- | --- | --- |
| A rejected callback or failed statement, then one successful ROLLBACK. COMMIT is never sent. | the failure itself: `ApplicationDatabaseError`, `operation: 'query'`, `rollbackError: null` | yes |
| The same with a failed ROLLBACK | a wrapper with the same code and `rollbackError` set | no |
| A failed COMMIT the engine typed as before its commit point (`commitPointReached: false`, "the engine establishes that nothing was committed") | the plain failure, `operation: 'commit'`, `rollbackError: null` | yes |
| Any other failed COMMIT | code `TRANSACTION_OUTCOME_UNKNOWN` | no |

A failed BEGIN and anything that is not this envelope confirm nothing. `DISTRIBUTED_PARTICIPANT_FAILURE`,
the code the loser of an overlap received in the real lane (see below), is not Core's conflict
signal (Core has `TRANSACTION_CONFLICT` and `WRITE_CONFLICT` for that): it is a general
participant failure, so it is classified as a confirmed non-commit by its envelope and never as a
conflict.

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
and without the backend's versions. `RecordPublicationNotCommittedError` and
`RecordPublicationOutcomeUnknownError` pass through unchanged, each as itself: neither is a
branch conflict.

`authorizedMergeBranches` raises those two without their `cause`: the same class, the same closed
fields (Image, expected frontier, change count), fixed text. A caller restricted to its grants
receives no backend-derived text, as it already receives no backend conflict.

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
content at the observed head differs from its content at the target branch frontier, unless

- (a) the plan decides that record (writes or removes it) and the head already holds what the
  plan leaves there; or
- (b) the source branch is a branch of the target Image itself (the plan's `rightImageId` is its
  `targetImageId`), the plan decides that record, the **source** branch changed it since the
  base, and the head holds what the source branch frontier holds there. "The source changed it"
  is read from the plan: its action for the record is not `added-left`, `modified-left` or
  `removed-left`.

(b) exists because inside one Image the working records are where the source branch's content
was made: the head holding the source's content is the ordinary state of a same-Image merge.
Across Images that is not so. The source's content is in the other Image, and a target working
record that happens to equal it is a working change made in the target, not the source branch's
history. (b) never applies there.

Content is compared as the plan compares it (`normalizeRecordForDiff`: no version, no
timestamps); a record present on one side only is different.

| Working record, compared with the target branch frontier | Answer |
| --- | --- |
| Not changed | not divergent |
| Changed, and already what the plan leaves there | not divergent; nothing is written for it. This makes a merge after an unknown outcome converge. |
| Source branch in the same Image: changed to the source's content, where the source changed the record (`added-right`, `modified-right`, `removed-right`, a merged Object or lexical environment, a resolved conflict) | not divergent: that content is an input of this merge, and the plan's answer replaces it |
| Source in another Image: changed to the source's content, where the plan leaves something else (the source's side of a conflict resolved to the target's side; a deletion the source also made, resolved to keep the record; a record the plan merges by slot) | **divergent.** Before this rule the plan's answer silently replaced the working change, or resurrected the deleted record |
| Changed to the source's content, where only the target branch changed the record (`added-left`, `modified-left`, `removed-left`) | **divergent.** The source's content is then just the base content: this is a working revert, re-creation or deletion of its own, which the plan would undo |
| Changed to anything else, or on a record the plan does not decide (not in the plan, or an unresolved conflict applied with `allowConflicts`) | **divergent** |

A divergent merge is refused with `BranchDivergenceError` naming the record ids, before
`beforeApply` and before any write. It is not a `BranchConflictError`: merging again gives the
same answer until the change is committed to the branch (advance it) or undone. Its message
carries the count and no record content; the ids are in `divergedIds`. It says that the records
differ from the target branch and that the merge would overwrite them or leave them unmerged,
which is true of every case above, and names `baseBranch` / `baseFrontier` as the way to state
the common ancestor where the records are the source branch's own earlier work (next paragraph).

**Same-Image merges this refuses that an ordinary user would expect to apply.** For a source
branch in the target's own Image, `mergeBranches` takes the source's `parentRevision` as the
default base. That revision is the source branch's previous frontier, which can be later than
the target branch. A record changed between the target branch and that base is then read by the
plan as changed by the target only (`modified-left`), and the plan carries the target branch's
OLD content for it. Two ordinary flows hit this:

- work on `x`, then create branch `feature`, work on `y`, advance `feature`, merge into `main`;
- create `feature`, work on `x`, advance `feature`, work on `y`, advance `feature` again, merge.

In both the working `x` holds the newer content, and the plan would write `main`'s old `x` over
it. Before this decision the apply did exactly that. The divergence rule now refuses these
merges (naming `x`) instead of overwriting. The base is a separate defect with its own Bead and
is not changed here; passing `baseBranch` or `baseFrontier` at or before the target avoids it.
With a base at or before the target, a same-Image merge whose source is ahead applies.

*(Non-normative pointer: ADR 0114 decides the default base. Both flows above now apply.)*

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
- **ADR 0032** owns the backend transaction contract. This decision adds one optional backend
  capability to it, `confirmsNoCommit(error)`, beside `appendAtRevision`: explicit, and absent
  means "says nothing". The adapter's existing rule (a contract conflict leaves Core's envelope
  only after a completed rollback) is unchanged. ADR 0032's text is not edited.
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
- A failure the backend confirms as not committed is reported as a confirmed non-commit, at every
  mutating call, with the stored state identical and the same publication then going through;
  the same failure with a failed ROLLBACK, with an unknown commit outcome, without an envelope,
  or on a backend that confirms nothing, stays unknown. Core's envelopes are emulated above the
  adapter for this; the adapter's reading of them is proven on emulated envelopes too
  (`test/lagrange-backend.test.js`).
- Through `authorizedMergeBranches` neither of those two failures carries the backend's failure.
- An update never changes the kind of a stored record, in the publication and through the merge.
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

The real Lagrange lane (CI job `lagrange-backend-integration`, Core source checkout `fdfeb23`,
three Core processes on one host; it runs nowhere else):

- **Observed on head `4c8ca95`**, the first run. Two colliding publications at one frontier, in
  two transactions both begun before either issued an operation and both finished before either
  commit was released: exactly one in the Image, whole; a reader outside both saw the Image as it
  was; the winner was reported committed. The loser was reported with an *unknown outcome*
  (cause `ApplicationDatabaseError`, code `DISTRIBUTED_PARTICIPANT_FAILURE`), and reading showed
  it not committed. So on real Core the loser of an ordinary overlap received neither contract
  conflict, and the publication as it then was could not tell it that nothing was committed.
- **Observed on head `d68e792`**, with the confirmation in place, for the colliding pair and for
  a *disjoint* pair whose publications name no common record. For each pair: the two
  transactions overlapped; both had finished their operations before either commit was
  released; a reader outside both saw the Image as it was; the winner was reported committed;
  the loser was reported `not committed, confirmed by the backend`, its cause an
  `ApplicationDatabaseError` with code `DISTRIBUTED_PARTICIPANT_FAILURE`, `operation: 'query'`
  and `rollbackError: null`. That is the first envelope of the table in decision 1: a failed
  statement followed by a completed ROLLBACK, COMMIT never sent. A committed publication whose
  answer was lost was reported unknown, and reading showed it stored.
- **Asserted on every run.** The loser must be told: a contract conflict or a confirmed
  non-commit, never unknown (`requireConfirmedLoser`). The lane's test refuses a report in which
  a claim would be vacuous (`assertPublicationProofs`): no overlap, nothing held for the outside
  reader, a blocked reader, a commit released before both transactions had run (for either
  pair), an unknown loser, a missing proof.
- **What those observations do not show.** On real Core the loser of the disjoint pair was
  refused by a participant failure during its own statements, before any COMMIT, exactly as the
  colliding loser was. It was not refused by the frontier condition (`appendAtRevision` raising
  `StreamRevisionConflictError`). So the claim "where two publications share no record, the
  conditional append at the frontier alone decides" is shown on the mock and the test backends
  only, not on real Core: there Core's own handling of the overlap answered first, and the lane
  shows that one of the two commits and the other is told that nothing was committed, not which
  mechanism of Images would have decided otherwise. And the second confirming envelope, a COMMIT
  that failed before its commit point (`operation: 'commit'`), was not produced by the lane; its
  classification rests on Core's code at the pin and on emulated envelopes.

The mock and the test backends in `test/support/overlapping-test-backends.js` exercise the
scenario's own logic and that gate only. They say nothing about Core.

Not established:

- **Images with peers.** Refused, not solved. The refusal is keyed on the Image service's
  locator having a peer registered. An Image that holds relocation markers and is opened by a
  service with no peer registered is not recognized as such: the publication refuses a relocated
  record only at an id it names.
- **The frontier-only decision on real Core.** See the real lane above: the disjoint loser was
  refused by Core's participant failure, not by the conditional append. Nothing observed on real
  Core shows a publication refused by the frontier condition alone while it overlaps another.
- **The envelope of a COMMIT that failed before its commit point, on real Core.** Emulated
  evidence only. Likewise the failed-ROLLBACK wrapper and `TRANSACTION_OUTCOME_UNKNOWN`: the lane
  produced neither. If a later run shows the loser of an overlap with the wrapper, or with
  `operation: 'begin'`, it stays unknown, the lane fails on `requireConfirmedLoser`, and the
  classification must not be widened to pass it: that would need Core to state what such an
  envelope establishes.
- **That Core's envelope is honoured by Core.** The adapter relies on Core's own code and typed
  commit point at the pin. Core's capability notes say that conflict, reconstruction and
  public-path recovery qualification is unverified at this pin. Nothing here verifies it.
- **Distributed isolation beyond that one scenario.** Two overlapping transactions from one
  application process, on one host. Not transactions from different nodes, not more than two,
  not under failure, partition or recovery, not an installed package, and not the isolation
  level Core provides in general. Lagrange owns that proof.
- **Core rollback of a transaction that failed in the middle**, beyond what its envelope says.
  No failure is injected inside a transaction on real Core. The lane injects only a lost answer
  after a commit, above the adapter.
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
- **Retry.** A caller that receives a conflict, a confirmed non-commit or an unknown outcome
  decides for itself.
- **The default base of a same-Image merge.** See decision 3: two ordinary flows are refused
  because of it. Not changed here.

## Consequences

- A merge on an Image service with peers is refused.
- A merge over working changes that are on neither branch is refused with
  `BranchDivergenceError`. Before, it overwrote those on records it wrote and took the others
  into the target branch.
- A cross-Image merge over a target working record that equals the source's content, where the
  plan leaves something else, is refused in the same way. Advancing the target branch over that
  record first makes it the branch's own, and the merge then applies.
- A merge that must replace a Shape, CodeArtifact or Block, or change a record's kind, is refused
  before any write. Before, the first failed after earlier records were written, and the second
  silently replaced the record.
- A merge whose target already removed a record the plan removes now succeeds. Before, it failed
  in the sweep after the record writes.
- Any write to the target Image between the merge's observation and its commit refuses the
  merge, an unrelated one included.
- A same-Image merge whose default base is later than the target branch, and that has a record
  changed between the two, is refused with `BranchDivergenceError` (decision 3). Before, it
  silently wrote the target branch's old content over the working record.
- A target branch advanced by another writer while an authorized merge applies now refuses the
  merge with `BranchConflictError` and nothing written. Before, the merge failed with
  `ObjectMutationConflictError` from the final branch advance, after its records had landed.
- `RecordPublicationNotCommittedError`, `RecordPublicationOutcomeUnknownError` and
  `BranchDivergenceError` are new public error classes; `confirmsNoCommit` is a new optional
  backend capability.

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

Second round, after the review of PR #419 (lab, same day), every removal red:

| Guard removed | Witnesses that went red |
| --- | --- |
| "Only where the source changed the record" in that allowance | the three target-only working changes (revert, re-creation, deletion) and the same-Image flow, on both backends |
| Kind check on an update in the publication | "an update never changes the kind of a stored record"; "a merge that would change the kind of a target record is refused with nothing written" |
| `rollbackError === null` in the adapter's confirmation | the adapter's envelope table; the publication's "failed ROLLBACK stays unknown" |
| The `TRANSACTION_OUTCOME_UNKNOWN` exclusion there | the same two |
| The `operation` condition there | the adapter's envelope table (failed BEGIN, operation absent) |
| Asking the backend at all (always unknown) | every confirmed-non-commit witness: publication, merge, authorized seam, both scenario controls, the report gate |
| Requiring the backend to say yes (anything but "no" confirms) | 11 tests: every unknown-outcome witness on the mock, the lost answer, the unconfirming controls |
| Cause removed at the authorized seam | both "reaches the authorized caller without the backend's failure" |
| `requireConfirmedLoser` in the scenario | both "without confirmation leaves an unknown loser" controls |
| The outside-reader condition of the report gate; its "both transactions ran before a commit" condition | "the report gate of the real lane passes complete proofs and refuses every vacuous one" |
| The scenario file in the m6-profile warm fingerprint | "warm binding changes when any suite scenario or support input changes" |

Third round, after the verification of head `d68e792` (lab, same day), every removal red:

| Guard removed | Witnesses that went red |
| --- | --- |
| The same-Image condition of the source-content allowance | the three "across Images, a working record holding the source's content … is refused, not replaced" witnesses, on both backends |
| The allowance itself, with that condition never true | six same-Image merges of `test/put-validation-authority.test.js`; "…replaced only where the plan decides it" |
| The divergence message (the earlier wording back) | "inside one Image, work the plan reads as changed by the target only…", on both backends |
| The report gate's "both transactions ran before a commit" for the disjoint pair | "the report gate of the real lane passes complete proofs and refuses every vacuous one" |
| Conflict decided before the backend is asked (a confirmed conflict reported as not committed) | "a contract conflict stays a conflict on a backend that would confirm its error as not committed", on both backends |
| The two publication error classes in the portable root | "portable-runtime exposes identical collaborative owner functions as runtime.js" |

A correction. In the first round the kind check on an update was removed and the suite stayed
green, and the check was deleted as a duplicate of the single-record owner's refusal. That was
wrong: the only row then was a lexical environment written over an Object, which is the one kind
change the single-record validation refuses. An Object written over a Shape or a lexical
environment was published. The check is back, with rows for those.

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
- **A Core change or a new history event.** None is needed.
- **Reading Core's envelope in the Image service, or treating every failure inside the
  transaction as "not committed".** The adapter is the one reader of Core's envelope, and a
  failure that nothing confirms stays unknown.
- **Widening the source-content allowance until every same-Image merge applies.** It would wave
  through working changes the source never made. The base is the defect, and it has its own Bead.

## Amendment (2026-12-13) — Core `v0.4.4` authoritative outcome & settlement classification

Core `v0.4.4` (`dee0bcb700d79db489044571a6c3a0cd1120ff71`) replaces ad-hoc envelope field matching
with an authoritative, unforgeable public transaction-outcome contract exported from
`lagrange-server`: `ApplicationDatabaseError` (Core-branded and frozen; caller-constructed
instances are unbranded and forced to `unknown` / `unresolved` / `storageRetrySafe: false`),
`recoverApplicationCallbackError`, `APPLICATION_DATABASE_FAILURE_PROVENANCE`,
`APPLICATION_DATABASE_TRANSACTION_OUTCOME`, and `APPLICATION_DATABASE_TRANSACTION_SETTLEMENT`.

1. **Pins and fail-closed wiring.** `package.json` raises `peerDependencies["lagrange-server"]` to
   `">=0.4.4"`, `.github/workflows/test.yml` pins `lagrange-backend-integration` to `dee0bcb7`, and
   `createBackend({mode: 'lagrange'})` requires both `ApplicationDatabaseError` and
   `recoverApplicationCallbackError` from the public package (no legacy pre-0.4.4 fallback).
2. **Closed non-commit settlement vocabulary.** `src/backend/backend-contract.js` adds
   `PUBLICATION_NON_COMMIT_SETTLEMENT` (`'rolled-back'`, `'cleanup-pending'`, `'unspecified'`) and
   the optional `nonCommitSettlement(error)` capability beside `confirmsNoCommit(error)`.
   `RecordPublicationNotCommittedError` carries a read-only `settlement` property validated against
   this closed vocabulary and fixed non-leaking text; `authorizedMergeBranches` preserves
   `settlement` while continuing to strip `cause`.
3. **Authoritative Core `v0.4.4` classification and transaction association in `LagrangeBackend`.**
   `LagrangeBackend` records authentic Core errors actually rejected by `this.transaction()` in a
   per-instance private `WeakSet` (excluding any error thrown verbatim by the callback on a
   non-wrapping runtime) and authenticates every error exclusively through
   `error instanceof ApplicationDatabaseError`, `Object.isFrozen(error)`, and
   `recoverApplicationCallbackError(error)` not refusing with `'not_core_error'`. It maps
   transaction-associated authentic errors with `transactionOutcome === 'not_committed'`,
   `storageRetrySafe === true`, and `provenance !== 'ambiguous_outcome'` as follows:
   - `transactionSettlement === 'rolled_back'` with `rollbackError === null` -> `'rolled-back'`;
   - `transactionSettlement === 'abort_decided_cleanup_pending'` -> `'cleanup-pending'`;
   - everything else (`not_started`, `unresolved`, `committed`, `TRANSACTION_OUTCOME_UNKNOWN`,
     `TRANSACTION_COMMIT_DECIDED`, `ROLLBACK_FAILED`, cross-backend errors, autocommit `query()`
     errors outside `transaction()`, extracted `outerErr.rollbackError`, previously captured errors
     rethrown by a callback on a non-wrapping runtime, forged plain objects, copied fields,
     prototype-manipulated objects, proxies, caller-constructed `new ApplicationDatabaseError(...)`,
     or unwired adapters) -> `null` (`RecordPublicationOutcomeUnknownError`).
4. **Callback conflict recovery.** `LagrangeBackend.transaction()` recovers its exact callback
   `VersionConflictError` or `StreamRevisionConflictError` exclusively through public
   `recoverApplicationCallbackError(error)` (completed `rolled_back` only). A callback conflict in
   `abort_decided_cleanup_pending` is NOT unwrapped; it surfaces from `publishRecordChangesAtFrontier`
   as `RecordPublicationNotCommittedError` with `settlement: 'cleanup-pending'`. There is no
   automatic callback replay.
5. **Qualification witnesses (stand-in vs real 3-process Core kept distinct).**
   - *In-process stand-in contract witnesses (ordinary suite, without `lagrange-server` installed)*:
     `test/lagrange-backend.test.js`, `test/record-publication.test.js`,
     `test/branch-merge-atomicity.test.js`, `test/branch-history-authority.test.js`,
     `test/backend-selection.test.js`, and `test/support/backend-transaction-probe.js` exercise an
     in-process Core `v0.4.4` vault-branded error contract and a 2-participant transactional
     coordinator stand-in over SQLite rollback to prove completed-rollback conflict recovery,
     `abort_decided_cleanup_pending` (durable `ROLLBACK` decision + participant abort tombstones
     refusing delayed `PREPARE`/`COMMIT` + recovery cleanup), unresolved rollback / commit-decided /
     ambiguous commit, lost commit acknowledgement, per-instance transaction association (rejecting
     cross-backend, autocommit `query()`, extracted `rollbackError`, and rethrown-callback errors),
     and all forged/copied/prototype/proxy/caller-constructed negative controls.
   - *Real 3-process Core `dee0bcb7` integration witnesses (CI `lagrange-backend-integration` lane)*:
     `fixtures/real-lagrange-backend-scenarios.js`, `fixtures/record-publication-overlap-scenario.js`,
     `fixtures/real-lagrange-backend-process.js`, and `test/lagrange-backend-real.test.js` run
     against a real 3-process Core `v0.4.4` (`dee0bcb7`) source checkout on one physical host,
     proving completed-rollback conflict recovery (`VersionConflictError`,
     `StreamRevisionConflictError`), colliding and disjoint overlapping conditional publications
     with Core `v0.4.4` outcome telemetry, lost commit acknowledgement, and branding/forged-error
     negative controls against real Core `ApplicationDatabaseError` instances. They do not inject
     participant rollback failures to trigger `abort_decided_cleanup_pending` on the 3-process
     cluster.

Later: ADR 0105 (2026-12-20) runs a transaction callback again after an abort Core declares
storage-safe to retry, so item 4's last sentence now holds for callback conflicts only. A loser of
an overlap is therefore told of the conflict it lost to, where this ADR's witnesses saw a confirmed
non-commit.
