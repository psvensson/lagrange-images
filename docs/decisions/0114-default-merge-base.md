# ADR 0114: The default base of a branch merge

Status: implemented
Proven by: test/branch-merge-base.test.js, test/branch-merge-atomicity.test.js

## Finding

Bead `lagrange-images-7ut7`. With neither `baseBranch` nor `baseFrontier` stated, `mergeBranches`
and `mergeProjectBranches` each took the source branch's `parentRevision` as the base, or the
target branch's frontier when the source had none. `parentRevision` is where that one branch was
before its last advance. It is not an ancestor of the target branch, and for a source in another
Image it is a revision of the wrong Image.

Executed on main `9af44fd` (mock backend):

| Merge with no stated base | Result |
| --- | --- |
| One Image; `x` changed before the source branch was created, or committed to it before its last advance | refused with `BranchDivergenceError` (ADR 0109 §3): the plan would have put the target branch's old `x` back |
| One Image; the source moved back behind the target with `allowNonFastForward` | applied; `x`, **committed on the target branch**, was reverted |
| One Image; the target already contains the source and changed `x` again | a conflict on `x` that neither branch has |
| Two Images; the source advanced twice, or its branch was created over its work and never advanced | applied; `x`, **committed on the target branch**, was reverted |
| Two Images; the target was edited before the fork | conflicts on records only one side changed |
| Project merge in one Image; a member added before the source branch was created | reported clean, without that member |

The divergence rule of ADR 0109 cannot catch the reverts: the working records equal the target
branch, and it is the plan that is wrong. `mergeProjectBranches` returns a descriptor and has no
such rule.

Two Images gave the expected result when the two revision numbers happened to agree, which they do
for a small Image whose records were each written once before the fork.

## Decision

`resolveMergeBaseRevision` in `src/graph/branches.js` is the one owner of the base, for the Image
merge and the Project merge. `parentRevision` stays in the branch descriptor and decides nothing.

1. **A stated base is used as stated.** `baseFrontier` wins over `baseBranch`, as before. The base
   is a position in the **target** Image's history. A `baseFrontier` whose `imageId` is another
   Image is refused; before, its number was read on the target's history.
2. **One Image, no stated base: the earlier of the two branch frontiers.** ADR 0071 (Q5) decided
   this: one Image's history is linear, so the greatest common frontier of two tips is
   well-defined. A source ahead of the target has changed everything in between; a source the
   target already contains brings nothing.
3. **Two Images, no stated base: refused** with a `TypeError` that asks for the base, with nothing
   written, for `apply: false` too. ADR 0071 leaves a cross-Image merge base open, since revisions
   of two Images have no order. Nothing durable records where an Image was forked from, so there
   is nothing to derive it from. `forkImageFromFrontier` and `forkImageFromBranch` return it:
   `sourceFrontier` is the base for merging the fork back, and `targetFrontier` the base for
   merging the original into the fork.

The refusal in 3 breaks callers that relied on the old default across Images. In this
repository only one test file did.

## What this establishes, and what it does not

- The rows above, each with the same merge correct: on the default base in one Image, on the
  stated base across Images.
- The divergence rule is unchanged and still refuses a working change on neither branch. Its
  witness for a base later than the target now states that base.
- In one Image, a plan (`apply: false`) whose source is ahead now answers `fastForward: true`, as
  it already did when the caller stated the target branch as the base.
- **A stated base is not checked to be a common ancestor.** A base later than the true one still
  makes the plan revert target work.
- **A second merge of the same fork has no right base to state.** With the fork point, records the
  first merge brought over and the source changed again are reported as conflicts (safe). With the
  target's frontier after the first merge, target work the fork never received is reverted. State
  the fork point. Recording fork and merge ancestry durably is the Project sequencing question
  ADR 0071 leaves open (bead `lagrange-images-qwkn`).

## How this relates to earlier decisions

ADR 0109 §3 describes the two one-Image flows its divergence rule refused because of the old
default, and leaves the base to this Bead. Those flows now apply. ADR 0107 mentions the source's
parent revision as one base a merge may reconstruct; it no longer is one. Its demands are
unchanged, because the base is still read from the target Image's history. The older texts are not
edited beyond a pointer in ADR 0109.
