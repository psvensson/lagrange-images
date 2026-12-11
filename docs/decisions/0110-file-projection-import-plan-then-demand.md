# ADR 0110: The authorized file-projection import resolves a plan, then demands every read and every write

Status: implemented
Proven by: test/file-projection-import-authority.test.js, test/project-file-projection.test.js

The numbers 0105 and 0107 to 0109 are not on this branch.

## Finding

Bead `lagrange-images-wnxa`. Before this decision, `authorizedImportProjectFileProjection` in
`src/project/file-projection.js`:

1. validated the caller's manifest;
2. demanded `object/write` on the Project object, and nothing else;
3. called the unauthorised import, which read and wrote records at ids the caller's files chose.

So a principal holding only `object/write` on one Project object could, by execution:

- overwrite any object in the Image in place. A bundle file's `localIdToObjectId` maps a bundle
  record to an object id; the import wrote the caller's Shape reference and slots there at the
  record's current version. Another Project's object lost its Project representation this way;
- create an object and a Shape at ids of its choice, and a CodeArtifact at an id of its choice;
- learn whether a CodeArtifact it could not read existed and whether it held a guessed content:
  the three cases returned `reusedArtifactIds` with the id, `createdArtifactIds` with a minted
  `<id>@<hash>` id, and `createdArtifactIds` with the id itself. The artifact was read with no
  demand, and two of the three probes also wrote;
- learn every existing member key of the Project from `removedMemberKeys`, without `object/read`.

The owner's rule: a grant on one object is authority over that object only. An id or a reference
in a file confers identity, not permission. Every record whose contents are inspected, returned or
modified needs its own demand before it is read. All mutation authority is established before the
first effect, and a denial refuses the whole operation before any output or mutation.

### Red witnesses

`test/file-projection-import-authority.test.js` as first committed (`a0aa1b2`), run against the
unchanged import (lab tree `5b41f854`, main `782c3a4` plus the test only): 7 tests, 6 failed. The
one that passed is the control, in which the owner of a Project imports an edit of its own object.

```text
not ok  a Project write grant does not overwrite another Project's object named by localIdToObjectId
not ok  a Project write grant does not overwrite a plain object outside the Project named by localIdToObjectId
not ok  a Project write grant does not create an object and a Shape at ids the caller chose
not ok  a Project write grant does not create a CodeArtifact at an id the caller chose
not ok  an import naming a CodeArtifact outside the Project is refused the same whatever that artifact holds
not ok  a caller without object/read on the Project learns nothing of its existing members from an import
```

## Decision

### One import, in two phases

`importProjectFileProjection` is restructured inside its one owner. There is still one
implementation; the unauthorised function and the authorized seam run the same code.

**RESOLVE** writes nothing. It runs against an import plan, not against the Image. A
read comes from storage, each record once. A write is not made: it is appended to the plan, and
the record it would leave is held in the plan, where every later read finds it in place of what
storage holds. RESOLVE reads the existing Project and its descriptor and resolves every member to
reuse, create or update, with the exact record ids involved. An id the import mints (a CodeArtifact
revision id `<id>@<hash>`, its `<id>@<uuid>` fallback, the ids of a bundle imported without an id
mapping) is minted in RESOLVE and is part of the plan.

**APPLY** makes exactly the writes of the plan, in the order RESOLVE planned them, each one the
call RESOLVE recorded. A write that is conditional on a record the plan itself wrote earlier uses
the version that earlier write was stored at.

The Project working state (`createProject`, `addProjectMember`, `readProjectDescriptor`), the Shape
admission owner (`ensureShape`) and the graph-bundle owner are called as before, with the plan in
place of the Image. They are not reimplemented.

The unauthorised `importProjectFileProjection` is RESOLVE then APPLY with demands that ask
nothing. It remains the trusted-host path.

### What the authorized seam demands, in order

1. **Caller input is validated first**, the manifest included, as before.
2. **The Project object**: `object/read`, then `object/write`, before any read. A caller without
   either learns nothing, including whether the Project exists.
3. **Every record RESOLVE reads that the files name or reference**: `object/read`, before the
   record is read, in rounds. Members are resolved in key order.
   - A CodeArtifact member: one round of the record at every artifact id the member names. Then,
     for an artifact whose record exists and differs from the file, the minted revision id, alone.
   - An object (graph-bundle) member whose existing target is in this Image: the target, then every
     record each round references, until a round finds nothing new. This is the closure the export
     of that member reads (ADR 0106); the import exports the existing target to compare it with the
     file. Then, if the file differs and maps its records to ids, one round of every mapped id.
   - A bundle without an id mapping reads nothing more.

   Within a round each distinct `(imageId, objectId)` is demanded once, in canonical order over the
   raw ids, through `requireObjectsInCanonicalOrder`, and the whole round is demanded before any
   record of it is read. A record is demanded once in the rounds of an import. If a file names the
   Project object, or a closure reaches it, it is demanded again there as a record like any other
   (as in ADR 0106). The rounds are made by one round observer, which the export now uses too.
4. **Every record the plan creates or updates**: `object/write`, in canonical order, after RESOLVE
   and before the first write. One demand per id, whether or not a record exists there. The Project
   object's write was demanded in step 2 and is not repeated.
5. **APPLY.**

One refused demand at any step refuses the import. Nothing has been written at that point and
nothing is returned. A record whose read demand was refused has not been read.

### The Project's own storage

The Project object is demanded in step 2. RESOLVE also reads the Project's member records and the
records of the Project representation that the working-state module owns: its two Shapes, the
"none" marker and that marker's Shape. These reads carry no demand of their own. Member records are
the Project's storage (ADR 0080). The representation records have ids and contents fixed by the
module, not chosen by the caller.

Writes are different. Every record the plan writes is demanded by id in step 4, a member record and
a representation record included. ADR 0080 left open whether `object/write` on the Project object
covers its member records; this decision does not answer that by widening the grant.

A record the plan holds is the plan's own content and is served from the plan without a demand.

### Decisions made here that the owner has not yet confirmed

These are the defaults the repair was built with. Each is a decision of this ADR until changed.

1. **Creating a record at an id needs `object/write` on that id**, the rule PR #411 uses for merge
   writes. `object/create` is not used here; whether creating a record should be an operation of
   its own is the owner's to decide.
2. **An id outside the Project's existing closure may be a target** when the caller holds the read
   and write grants on it. The import does not restrict targets to records the Project already
   reaches.
3. **The import needs `object/read` on the Project object** as well as `object/write`. It reports
   added, updated, removed and unchanged member keys, which describe the existing Project. A
   write-only caller can no longer import.
4. **Member records and representation records are read under the Project's read demand and
   written only under their own write demand** (previous section).
5. **A minted id is demanded like any other.** See what this does not establish.

## What this establishes, and what it does not

Established, each by a witness in `test/file-projection-import-authority.test.js`:

- No record the caller's files name or reference is read from storage before `object/read` on it
  was demanded. A refused caller gets the same refusal whatever the record holds and whether or
  not it exists, and no call names the record.
- `object/read` on a record does not admit writing it.
- Every write demand precedes the first write. A refusal for a record the plan would write later
  leaves the records it would write earlier unwritten.
- The writes made are the plan's writes and no others.
- A caller holding every demanded grant gets the result the unauthorised import gives.

Not established:

- **APPLY is not atomic.** It is a sequence of separate storage writes. A storage failure or
  another writer after the first write can leave part of an import applied. Same class as bead
  `lagrange-images-7pe2`.
- **The plan is not bound to the Image state it was made from.** An update of an existing record is
  conditional on the version RESOLVE observed, and a Shape, a CodeArtifact and a `createRecords`
  batch are insert-only, so those writes fail if their own record changed. A change to a record the
  plan only read is not detected, and the first write of a new member record is unconditional, as
  it was before.
- **No convergence at APPLY.** Called directly, `createProject` and `ensureShape` adopt an identical
  record that a concurrent writer created first. RESOLVE makes that decision against the plan; at
  APPLY a lost insert surfaces as the storage conflict of that write. A second import resolves
  again and converges.
- **Minted ids are refused under authority.** A bundle without an id mapping, and the `<id>@<uuid>`
  fallback, create records at ids minted during the call. No caller can hold a grant on such an
  id, so the authorized import refuses and writes nothing. Which authority admits creating a record
  at an id the Image mints is not decided here.
- **Reads inside a write.** `putObject`, `putCodeArtifact` and `createRecords` read a referenced
  Shape or dependency to validate the record they store. Those reads carry no demand.
- **Member record ids are not collision-free.** `project/<projectId>/member/<key>` joins two ids
  that may both contain `/`. A member record id of one Project can equal a record id of another
  (`project/a/member/k` is also the Project object of the Project `a/member/k`), and RESOLVE reads
  the record at a member id as Project storage, with no demand. It does not write there without
  the write demand. The id scheme belongs to the Project working-state owner and is unchanged.
- **A planned record is the write's input.** A later RESOLVE step sees a record the plan holds as
  the fields the write was given, not as storage will normalize them.
- **Backend.** The witnesses run through the public seam on the mock backend. No real Lagrange
  lane covers this seam.

## Consequences

- A principal that imported with `object/write` on the Project object alone is now refused. It
  needs `object/read` on the Project object, `object/read` on every record its files name or
  reference that RESOLVE reads, and `object/write` on every record the import creates or updates,
  its member records included.
- The first import into an Image that holds no Project yet also writes the Project
  representation's four records, and needs `object/write` on each.
- `test/project-file-projection.test.js` asserted that `object/write` on the Project object was
  enough to import a whole Project into an empty Image. It now asserts that the Project grants
  alone are refused with nothing written, and that the import succeeds with the full grant set.
- A failed import that fails in RESOLVE has written nothing, for the unauthorised import too.
  Before, a file missing for a later member was found after earlier members had been written.

## Falsification

The six red witnesses of the first commit hold `object/write` on the Project object alone. The
repaired seam refuses them at its first demand, `object/read` on the Project object. With that
demand removed, five of them are still refused, by the later demands; the member-key witness goes
red. So twelve witnesses were added in which the caller holds every grant on its own Project and
records, and each reaches one later guard.

Each guard was removed in turn from `src/project/file-projection.js` and
`test/file-projection-import-authority.test.js` (19 tests) was run on the lab. Every removal
turned at least one witness red:

| guard removed | red | witnesses that went red |
| --- | --- | --- |
| `object/read` on the Project object | 3 | no member keys without `object/read`; Project demanded before any read; the demand rounds |
| `object/write` on the Project object before any read | 2 | Project demanded before any read; the demand rounds |
| `object/read` on the records RESOLVE reads | 7 | owner does not read the other Project's object, or the plain object; nothing learned of a CodeArtifact or a Shape; closure of the existing target; minted revision id; every write before the first; the demand rounds |
| `object/write` on the records the plan writes | 7 | read does not admit overwriting (both victims); member record; every write before the first; minted revision id; freshly minted ids; the demand rounds |
| write demands made one write at a time, each just before its write | 3 | every write before the first (the Shape was written); member record; the demand rounds |
| the round of a CodeArtifact member's ids | 1 | the demand rounds |
| the rounds over the existing target's closure | 1 | the demand rounds |
| the round of the ids a bundle file maps its records to | 1 | every write before the first (asserts that round) |
| canonical order within a round | 2 | the demand rounds; every write before the first |
| the Project object's write not repeated in the last round | 1 | the demand rounds |
| member records written under the Project grant, without their own demand | 2 | member record; the demand rounds |
| demand before read inside a round (read first, then demand) | 7, and 12 of the 13 export witnesses | the seven of the read-demand row |

The last row was run with `test/file-projection-export-authority.test.js` as well, because the
export now uses the same round observer.

After the mutation runs the working tree's diff was byte-identical to the diff before them.

Not falsified by a witness: the plan's handling of versions between its own writes is exercised
only by the imports that create a Project and add members (`test/project-file-projection.test.js`
and the demand-rounds witness), not by a removal.
