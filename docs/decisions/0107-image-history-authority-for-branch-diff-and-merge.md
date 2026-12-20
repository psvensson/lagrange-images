# ADR 0107: Image-history authority for branch diff and merge

Status: implemented
Proven by: test/branch-history-authority.test.js, test/branch-demand-identity.test.js, test/branches-working-frontier.test.js

(0105 is the number of a proposed retry ADR, in review as this is written.)

## Finding

Bead `lagrange-images-qxga`. `authorizedDiffBranches`, `authorizedDiffProjectBranches` and
`authorizedMergeBranches` in `src/project/branches.js` demanded `object/read` on the branch heads
(and on the Project object for the Project diff) and `object/write` on the target branch head for
an applying merge. They then did much more than those grants name:

- **Reads.** `diffBranches`, `diffProjectBranches` and `mergeBranches` call
  `reconstructImageRecordsAtFrontier`, which reads the Image's head revision and its entire event
  history and replays it. A caller holding two branch-head grants received every record of both
  Images at those frontiers. A merge also reconstructs the base, at a base branch, at the source
  branch's parent revision, or at any historical `baseFrontier` the caller chooses.
- **Writes.** An applying merge wrote every merged record into the target Image, removed records
  from it and advanced the branch, on the one branch-head write grant.
- **No binding.** The apply wrote onto whatever the target Image held at that moment and advanced
  the branch from whatever version its head had at that moment.

A branch-head grant is authority over the branch descriptor. It is not authority over an Image,
its history or the records reachable from a frontier.

## The existing vocabulary

Operations before this decision: `object/read`, `object/write`, `object/create`,
`object/edge-write`, `foreign-runtime/call`, `project-test/execute`, `smalltalk-method/read`,
`common-lisp-definition/read` and `/write`. Resources: one object `(imageId, objectId)`, one
foreign-runtime target, one Smalltalk method position, one Common Lisp definition.

Nothing names an Image, its history or a frontier. The records at a historical frontier cannot be
named in advance either: their ids are known only after the history has been read, some no longer
exist, and a demand made after the read is too late.

## Decision

### 1. One new capability: `image-history/read` on an Image

`src/authority/object-resource.js` adds the operation `image-history/read` and the resource
`imageResource(imageId)`: the Image id as a single base64url part. An object resource has exactly
one separator and a foreign-runtime resource one or two, so an Image resource can never equal
either.

The name is injective over the ids it accepts. An id with a lone surrogate has no UTF-8 encoding;
encoding it would replace the surrogate with U+FFFD and give two ids one name. `imageResource`
refuses such an id instead, and `parseImageResource` refuses a name that is not the encoding of
well-formed text. The older resource names do not refuse yet (bead `lagrange-images-d9ga`); the
new one does not inherit that.

The grant means: this caller may read the Image's head revision and its event history, and so
every record the Image holds or has held, at any revision. It is deliberately broad, it is
explicit, and nothing implies it. In particular no set of `object/read` grants adds up to it.

### 2. Reads: heads, then histories, then the first read

Each of the three seams demands, before any read:

1. `object/read` on every branch head it reads (and on the Project object in each Image, for the
   Project diff), each distinct `(imageId, objectId)` once in canonical order through
   `requireObjectsInCanonicalOrder`;
2. `image-history/read` on each distinct Image it reconstructs, in raw id order.

For a merge the Images are the target Image (the target frontier and the base) and the source
Image. The base needs no further demand: it is always reconstructed from the target Image's
history, whichever revision it is. The base branch head is demanded only when it is read, which
is when no explicit `baseFrontier` replaces it.

A refusal happens before the first call on the ImageService.

### 3. Merge writes: all demanded before the first mutation

No new write capability is introduced. `object/create` already means "may instantiate this class"
in the creation lane; a record written at a known id is covered by `object/write` on that id, as
it already is for creating a branch.

An applying merge demands:

- `object/write` on the target branch head, before any read, as before;
- after the plan is made and before the first mutation, `object/write` on every target record the
  apply may write and on every record it removes, each once in canonical order.

"May write" is every record the plan lists with content. That includes records only the target
side changed: the apply writes onto the Image's current state, not onto the target branch's
frontier, so it can rewrite them.

The graph owner lists the mutations. `mergeBranches` takes an optional `beforeApply` callback and
calls it once with the record ids it will write and the ids it will remove, after planning and
before the first mutation. The listing and the apply use the same lists: the writes come from one
function (`mergePlanRecordsToWrite`) and the removals from one array. The authorized seam supplies
the demands. There is one merge implementation, and a throw from the callback leaves the target
untouched.

### 4. The authorized plan is the applied plan

The plan is computed once, from the branch heads and frontiers read for it. It is not recomputed
after authorization, so a source branch that advances meanwhile adds nothing to the merge.

`mergeBranches` reads the target Image's head revision before anything the plan is made from,
and again in a check just before the first mutation. In an Image whose records all reside on its
home backend, every write appends to the Image's history and moves that revision. If it moved,
during planning or during authorization, the merge is refused with `BranchConflictError` and
nothing is written. A branch head is a record of its
Image, so an advance of the target branch, of the base branch or of a source branch in the same
Image is refused the same way. A source branch in another Image may advance freely: the plan was
made from the frontier read for it.

The final branch advance is also conditional on the branch head version read for the plan, so it
cannot replace an advance made after the merge began writing.

### What this establishes, and what it does not

Two things are established: every authority demand an applying merge needs is admitted before its
first mutation, and the plan applied is the plan that was authorized.

The head recheck is a check followed by sequential writes. It refuses a target that changed
before the check. It does not make the apply atomic and does not eliminate concurrent-writer
races: see "Not decided here".

## Consequences

- A caller that diffed or merged branches with branch-head grants alone is now refused. It needs
  `image-history/read` on each Image involved, and for an applying merge `object/write` on each
  record the plan may write or remove.
- The unauthorised `mergeBranches` refuses a merge whose target Image changed between its first
  read and its pre-apply check. Before, it applied the plan onto the changed state.

## Not decided here

- **Apply atomicity.** The apply is a sequence of separate writes: each record, then the removals,
  then the branch advance. All authorization now precedes the first of them, so the apply never
  starts writing and then meets a missing grant. The pre-apply check and the writes are not one
  atomic step: a storage failure, or another writer after that check, can still leave some
  records written and the branch not advanced, or an object written by that writer overwritten.
  Bead `lagrange-images-7pe2`.
- **Images with records on peers.** A write to a record that resides on a peer appends to the
  peer's history, not the home one, so it does not move the revision the check compares. Merging
  such an Image is already not faithful, because history replay drops relocated records. Same
  bead.
- **Other seams that read an Image head revision under an object grant**, for example creating or
  advancing a branch. Bead `lagrange-images-vo7f`.

## Alternatives rejected

- **Per-record `object/read` demands on the reconstructed records.** The history is read before
  any record id is known, so every demand would follow the read it should precede, and a refusal
  would reveal that a record exists or existed. Revisit when an Image can be read at a frontier
  record by record, with the ids to demand known from an authorized source.
- **Treating a branch-head grant, or `object/read` on every current record, as whole-Image
  authority.** That is the defect.
- **A second, authorized merge implementation that plans, authorizes and applies on its own.** Two
  implementations of one merge would have to agree on what is written. The callback keeps one.
- **`object/create` for records the merge adds.** It would give that pair a second meaning.

## Amendment (2026-12-11, bead `lagrange-images-36l5`): records outside the target Image

The two history demands cover reconstructing the target and the source Image from their
histories. They do not cover what a write resolves. A record the merge writes may name its
Shape, a dependency, a parent environment, its code or its environment in another Image, and
the Image service reads that record to validate the write. A resolution record is caller input,
so a caller holding only what a merge inside one Image demands could make the seam read a Shape
in an Image it held nothing on, and the three answers (no such Image, no such Shape, a Shape with
other slots, the last one naming the slot ids) differed.

The graph owner now lists those reads with the writes. `beforeApply` receives `foreignReads`
besides `writeIds` and `removeIds`: every record outside the target Image that the plan's writes
may resolve, for the same records, rehomed the same way, as the apply writes them.
`resolvedReferencesOfRecord` (`src/graph/references.js`) names which references of a record a
write resolves. The rule it restates is decided by the Image service's put-time validation
(`validateCandidateRecord`); the list is a delegated statement of that rule for callers that
must know it before the write, and a test pins, at the backend, that the validation reads
exactly the listed records of another Image for an Object, a CodeArtifact, a LexicalEnvironment
and a Block (a Shape holds no reference). `authorizedMergeBranches` demands `object/read` on
each listed record, in canonical order, before the first write. A caller without the grant gets
one `AuthorityError` naming the record, whatever the other Image holds; nothing is read from
that Image and nothing is written.

Consequences:

- The list is made from every record the plan may write, including one the apply then finds
  unchanged and does not write, exactly as `writeIds` is. A merge whose plan carries a target
  record that names its Shape in another Image now needs `object/read` on that Shape even when
  the caller supplied no such record. A caller that merged before on history and write grants
  alone is refused until it holds it.
- A reference that still names the SOURCE Image after rehoming (a caller-supplied resolution may
  hold one) is outside the target Image and is demanded individually, although the source
  history is held.
- With the grant held, resolving a record of another Image may also read that Image's own
  record, so "no such Image" and "no such record" remain different answers to a caller that
  holds the grant on that record.

Not established by this amendment:

- The other write seams. Only the merge demands these reads. Whether another authorized seam can
  be made to write a caller-supplied record naming an ungranted record is established seam by
  seam: the file-projection import can (a CodeArtifact dependency; bead `lagrange-images-wnxa`);
  the others were judged unreachable by reading only (bead `lagrange-images-36l5`), not by
  execution.
- References the validation does not resolve (slot and indexed values, bindings, content,
  provenance, behavior) are stored as identities and are not demanded.
- A reference to a record inside the target Image is read under the history demand, not under a
  demand of its own.
- The order of the read demands relative to the write demands is not a claim: both precede the
  first write.

## Amendment (2026-12-12, bead `lagrange-images-7pe2`): apply atomicity is decided by ADR 0109

"Not decided here" left two items to that bead. [ADR 0109](0109-atomic-merge-publication.md)
decides both:

- **Apply atomicity.** The apply is no longer a sequence of separate writes. `applyImageMerge`
  prepares one change list (the plan's record writes, its removals and the advance of the target
  branch) and `GraphImageService.publishRecordChangesAtFrontier` commits it in one backend
  transaction, conditional on the Image frontier `mergeBranches` observed before planning and on
  the stored version of every record it names, or commits nothing. Where the text above says the
  apply "writes onto the Image's current state, not onto the target branch's frontier" and that
  the head recheck "does not make the apply atomic", ADR 0109 is the current statement: working
  changes that are on neither branch are refused, and the recheck remains only as the earlier of
  two refusals.
- **Images with records on peers.** An applying merge on an Image service with peer topology is
  refused. The diff and the plan without apply are unchanged.

Everything this ADR decides about authority is unchanged: the demands, their order, and the
`beforeApply` contract (`writeIds`, `removeIds`, `foreignReads`). The one mutating call the merge
now makes names a subset of the announced records and the target branch head.

## Amendment (2026-12-13, bead `lagrange-images-rm0h`): `object/edge-write` on newly introduced and position-moved edges

Under the owner's edge-write rule (2026-12-12), every newly introduced or structurally moved edge
to a record not freshly created in the same atomic publication requires `object/edge-write`
(`OBJECT_EDGE_WRITE_OPERATION`) on its target before the first mutation.

- **Single canonical edge enumeration.** `mergePlanEdgeWriteTargets` (`src/graph/merge.js`)
  computes the exact added edges for every record in `mergePlanRecordsToWrite(mergePlan)` (rehomed
  to `targetImageId` and normalized through the record-model owners) against the target Image's
  observed working records at `observedHead`, using the single canonical owner
  `addedReferencesOfRecord` over `positionedReferencesOfRecord` (`src/graph/references.js`).
  - Moving a reference to a different structural position on the same record (e.g. slot A to slot B
    or slot to `behavior`) is an added edge and requires `object/edge-write`.
  - Unchanged references already stored at the same structural position in the target Image's
    working state are not demanded.
  - Unpinned local references to records freshly inserted in this SAME atomic
    `publishRecordChangesAtFrontier` publication (absent from the observed working records) are
    exempt (ADR 0067).
  - The target branch head's unchanged reference to `BRANCH_HEAD_SHAPE_ID` is fixed infrastructure
    and unsteerable by source content or resolutions.
- **`beforeApply` and `authorizedMergeBranches`.** `mergeBranches` (`src/graph/branches.js`) now
  passes canonical sorted unique `edgeWriteTargets` alongside `writeIds`, `removeIds`, and
  `foreignReads` to `beforeApply`. `authorizedMergeBranches` (`src/project/branches.js`) demands
  `object/edge-write` on `edgeWriteTargets` via `requireObjectsInCanonicalOrder` before the first
  mutation, after `foreignReads` (`object/read`) and `writeIds`/`removeIds` (`object/write`). A
  missing `object/edge-write` grant refuses the merge with `AuthorityError` naming the operation
  and target with zero writes and unchanged target Image state.

Proven by `test/merge-edge-authority.test.js`, `test/branch-history-authority.test.js`,
`test/branch-merge-atomicity.test.js`, and `test/put-validation-authority.test.js`.
