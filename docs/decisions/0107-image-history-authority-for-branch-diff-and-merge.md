# ADR 0107: Image-history authority for branch diff and merge

Status: implemented
Proven by: test/branch-history-authority.test.js, test/branch-demand-identity.test.js, test/branches-working-frontier.test.js

(0105 is the number of a proposed retry ADR and 0106 of the file-projection export ADR; both are
in review as this is written.)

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
and again just before the first mutation. Every write to the target Image appends to its history
and moves that revision. If it moved, during planning or during authorization, the merge is
refused with `BranchConflictError` and nothing is written. A branch head is a record of its
Image, so an advance of the target branch, of the base branch or of a source branch in the same
Image is refused the same way. A source branch in another Image may advance freely: the plan was
made from the frontier read for it.

The final branch advance is also conditional on the branch head version read for the plan, so it
cannot replace an advance made after the merge began writing.

## Consequences

- A caller that diffed or merged branches with branch-head grants alone is now refused. It needs
  `image-history/read` on each Image involved, and for an applying merge `object/write` on each
  record the plan may write or remove.
- The unauthorised `mergeBranches` refuses a merge whose target Image changed between planning
  and applying. Before, it applied the plan onto the changed state.

## Not decided here

- **Apply atomicity.** The apply is a sequence of separate writes: each record, then the removals,
  then the branch advance. All authorization now precedes the first of them, so the apply never
  starts writing and then meets a missing grant. A storage failure or another writer after the
  first write can still leave some records written and the branch not advanced. Bead
  `lagrange-images-7pe2`.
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
