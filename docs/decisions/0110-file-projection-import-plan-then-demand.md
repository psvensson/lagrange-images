# ADR 0110: The authorized file-projection import resolves a plan, and demands every record its files select before reading it and before the first write

Status: implemented
Proven by: test/file-projection-import-authority.test.js, test/project-file-projection.test.js

The numbers 0105, 0109, 0111 and 0112 are not on this branch.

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
reuse, create or update, with the exact record ids involved. An id the import derives or mints is
fixed in RESOLVE and is part of the plan: a CodeArtifact revision id `<id>@<hash>`, which the
content of the caller's file decides, and the ids minted from a UUID: the ids of a bundle imported
without an id mapping, and the `<id>@<uuid>` fallback, where the file decides the prefix `<id>`
and no file decides the UUID. The plan knows which ids it minted, and from which provider: the
installed default, or a `crypto` the caller supplied.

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
3. **Every record the files select that RESOLVE or the Image service reads**: `object/read`,
   before the record is read, in rounds. Members are resolved in key order.
   - A CodeArtifact member: one round of the record at every artifact id the member names and at
     every dependency id those artifacts name, in the member or outside it. RESOLVE reads the
     artifact ids. The dependency ids are read by the Image service, which validates each
     dependency when it stores the artifact that names it. Then, for an artifact whose record
     exists and differs from the file, the revision id `<id>@<hash>`, alone.
   - An object (graph-bundle) member whose existing target is in this Image: the target, then every
     record each round references, until a round finds nothing new. This is the closure the export
     of that member reads (ADR 0106); the import exports the existing target to compare it with the
     file. Then, if the file differs and maps its records to ids, one round of every mapped id.
   - A bundle without an id mapping reads nothing more.
   - A member key the existing Project does not link: the member record id that key names, alone,
     before the working-state owner reads it.
   - With a supplied `crypto`: one round, at the end of RESOLVE, of every id minted from it. The
     Image service reads the record at such an id when it inserts there, and RESOLVE reads it to
     compare the planned record's edges with what is stored.

   Within a round each distinct `(imageId, objectId)` is demanded once, in canonical order over the
   raw ids, through `requireObjectsInCanonicalOrder`, and the whole round is demanded before any
   record of it is read. A record is demanded once in the rounds of an import. If a file names the
   Project object, or a closure reaches it, it is demanded again there as a record like any other
   (as in ADR 0106). The rounds are made by `observeRecordsInDemandRounds` in
   `src/project/object-demands.js`, the one helper the export, the import and the managed
   upgrade use. A closure walk follows the references of a record an earlier round already
   observed, so what such a record leads to is still demanded as a round.
4. **Every record the plan creates or updates at an id the caller's files select**: `object/write`,
   in canonical order, after RESOLVE and before the first write. One demand per id, whether or not
   a record exists there. The Project object's write was demanded in step 2 and is not repeated.
   A record at an id minted in RESOLVE from the default crypto provider is not demanded. An id
   minted from a supplied `crypto` is caller-selected and is demanded (see the owner's decisions
   below).
5. **Every new or changed edge to a record the import does not create**: `object/edge-write` on
   the target, in canonical order, after the write demands and before the first write (see
   "Edges").
6. **APPLY.**

One refused demand at any step refuses the import. Nothing has been written at that point and
nothing is returned. A record whose read demand was refused has not been read.

### What a planned write makes the Image service read

The Image service resolves some references of a record when it stores it: the Shape of an Object,
the artifact of each dependency of a CodeArtifact, the parent of a LexicalEnvironment, the code and
the environment of a Block. It also reads the record at the id itself for an insert-only or a
conditional write. Step 3 covers each of these that a caller's files can select:

- a planned CodeArtifact's dependencies are in its member's round;
- a planned Object's Shape, and every other reference of a record of a bundle, is a local id of the
  same bundle. With an id mapping those are mapped ids, all in the mapped-id round. Without one
  they are minted ids of the same batch. A raw reference in a bundle record, and an external
  reference, are refused by the graph-bundle owner before what they name is read, in this Image or
  another;
- every id the plan writes at was read by RESOLVE under a demand, or, for an id minted from a
  supplied `crypto`, demanded at the end of RESOLVE. The exceptions are the Project's own storage
  and the ids minted from the default provider (next sections).

The import lists these references by hand. `resolvedReferencesOfRecord`
(`src/graph/references.js`, bead `lagrange-images-36l5`, on main since `ad1fe2e`) is the one
listing of what the Image service resolves at put time, pinned by
`test/put-validation-authority.test.js`. The import does not use it yet. Moving the import's
listing to it is a follow-up and is not done here.

### The Project's own storage

The Project object is demanded in step 2. Through the working-state owner the import then reads,
with no demand of their own, exactly two kinds of record:

- the four records of the Project representation, whose ids and contents the working-state module
  fixes: `lagrange-project/project/v1`, `lagrange-project/member/v1`,
  `lagrange-project/none-shape/v1` and `lagrange-project/none/v1`;
- the records the stored Project object's indexed part names. The working-state owner reads these
  as the Project's member records (ADR 0080), by object id.

Any other record the working-state owner asks for is demanded with `object/read` first. That is
the member record id of a key the Project does not link yet: the caller's key produced that id,
and the Project grant does not cover it.

Writes are different. Every record the plan writes at one of these ids is demanded by id in step 4,
a member record and a representation record included. ADR 0080 left open whether `object/write` on
the Project object covers its member records; this decision does not answer that by widening the
grant.

A record the plan holds is the plan's own content and is served from the plan without a demand.

### Destinations a file cannot select

A caller's files select member targets and their closures. They do not select a record of the
Project's own representation as a destination. Those are, for the Project being imported:

- the Project object;
- the four representation records;
- a member record the stored Project object links;
- the member record id a manifest key derives, linked or not.

Only the working-state owner writes these. A write the caller's files select at one of these ids
is refused in RESOLVE, whatever grants the caller holds, with nothing written and nothing read that
was not demanded. The ids that count as selected by the files are the ids a bundle maps its
records to, the artifact ids, the revision ids, and the ids minted from either provider.

The reason is the previous section. The import reads whatever the stored Project object's indexed
part names, with no demand. A bundle that mapped an object record onto the caller's own Project
object could write that indexed part, naming a record the caller could read at that moment; every
later import holding only the Project grants would then read it. A grant held once would have
become a standing read.

One case is not a write and is dropped: an object identical to the record already at the id. A
member whose closure reaches the representation records carries such copies. A subproject member
does: its target is another Project's object, whose closure holds the representation Shapes and
the "none" marker, and the bundle maps them to their own ids. The import of such a member still
works, writes nothing at those ids and needs no `object/write` on them. Before, it rewrote the
marker with the same content.

The other Project's object and member records in such a closure are not this Project's
representation. They are destinations like any other, under `object/read` and `object/write`.

### Allocating a new id

One helper decides whether an id is owner-allocated or caller-selected: `allocateRecordId` in
`src/project/object-demands.js`. The plan's `mint` calls it for both minting sites. An
owner-allocated id is left out of the demands only under four conditions:

1. **Trusted composition.** The UUID comes from `getDefaultCryptoProvider()`, the provider the
   host installed. A `crypto` that is passed to the seam is the caller's, whatever object it is,
   the installed default provider's own object included. It never has allocator status: every id
   minted from it is caller-selected, demanded with `object/read` in one round at the end of
   RESOLVE and with `object/write` with the other writes.
2. **Fresh.** The UUID is drawn at RESOLVE time for this record. A file can put a prefix before
   it (`<id>@`), and cannot fix the UUID.
3. **Insert-only.** The two minting sites store the record with `putCodeArtifact` and
   `createRecords`, which create and never update.
4. **Safe collision handling.** RESOLVE reads the record at every owner-allocated id. If one is
   there the import is refused before any write, with a message that names neither the id nor
   anything about the occupant.

The managed upgrade (`src/project/managed-installation.js`) is not changed by this decision. On
main it demands `object/read` and `object/write` on every id of its batch whatever provider minted
it. Reconciling the two seams to this one rule, through this helper, is bead
`lagrange-images-1q19`.

### Edges

A record the plan writes holds references: edges. Storing an edge to a record is an authority of
its own, apart from writing the record that holds the edge and from reading its target (ADR 0062,
ADR 0065, ADR 0067). At the end of RESOLVE the plan enumerates every reference of every record it
will write with the canonical enumeration, `referencesOfRecord` (`src/graph/references.js`). Each
planned record is first normalized by its model owner (`createObjectRecord`, `createShapeRecord`,
`createCodeArtifactRecord`, `createLexicalEnvironmentRecord`, `createBlockRecord`), so the import
has no edge enumeration of its own. Each edge is classified against the record storage holds at
the same id:

| classification | when | demand |
| --- | --- | --- |
| unchanged | the stored record holds the same reference at the same position of the enumeration | none |
| infrastructure | the edge is one of the edges of the Project representation listed below | none |
| created | the target is a record this import creates: the plan writes it, and RESOLVE found no record at its id | none (see "Edges to records the import creates") |
| demanded | every other new or changed edge | `object/edge-write` on the target |

The demand is `OBJECT_EDGE_WRITE_OPERATION` on `objectResource(imageId, targetObjectId)`: the
operation and the resource of the creation and mutation lanes, imported from
`src/callable/image-creation-binding.js`. The demanded targets go through
`requireObjectsInCanonicalOrder`, each once, after the write demands and before the first write.
The target of an edge is not read to classify it, so the refusal is the same whether or not a
record is there. Where the import or the Image service also reads the target (step 3),
`object/read` on it is demanded separately, as before.

The position of a reference is its index in the enumeration. A reference added or removed earlier
in a record shifts the later ones; they then count as changed and are demanded. The rule errs
toward demanding. A record the import rewrites is not a record it creates: an edge to it is
demanded.

By kind of edge:

| edge | who sets it | a new or changed edge is |
| --- | --- | --- |
| Shape, behavior, slot reference or indexed reference of an object in a member's bundle | the bundle file | created if the import creates the target, otherwise demanded |
| dependency of a CodeArtifact | the manifest, or the bundle file | created if the import creates the artifact it names, otherwise demanded (and read, step 3) |
| `derivedFrom` origin of a CodeArtifact | the manifest, or the bundle file | created or demanded by the same rule; the origin is not read |
| content reference of a CodeArtifact; parent and bindings of a LexicalEnvironment; code and environment of a Block | the bundle file | created or demanded by the same rule |
| target of a member record | the manifest (an artifact id) or the bundle (its root) | created if the import creates the target, otherwise demanded |
| namespace of the Project object | the manifest | demanded, unless it names the "none" marker or a member record of this Project (below) |
| the Project object to its Shape, to the "none" marker and to its member records; a member record to the member Shape | the working-state owner | infrastructure |
| any reference the stored record already holds at the same position | nobody: it is kept | unchanged |

### Edges of the Project representation

The working-state owner (`src/project/working-state.js`) writes the Project object and its member
records, through the plan. A file cannot select one of them as a destination (see "Destinations a
file cannot select"). These edges of those records, and no others, are exempt from
`object/edge-write`. The list is `isInfrastructureEdge` in `src/project/file-projection.js`.

| edge | why its owner contract justifies it | what the caller's input can do to it |
| --- | --- | --- |
| the Project object to `lagrange-project/project/v1`, its Shape | the working-state owner gives every Project object this Shape | nothing. No input names the Shape of a Project. |
| the Project object to a member record of this Project (its indexed part) | the indexed part is the Project's list of member records (ADR 0080). A member record sits at the id its key derives, and the import demands `object/read` and `object/write` on that id when the Project does not link it yet. | choose the key, and so an id of the form `project/<projectId>/member/<key>`. No input puts another id there. |
| the Project object to `lagrange-project/none/v1` | the owner's marker for "no namespace" | the namespace slot is the manifest's choice. Any other record named there is demanded, with one exception: a member record of this Project, which the same Project object links in any case. |
| a member record to `lagrange-project/member/v1`, its Shape | the working-state owner gives every member record this Shape | nothing. No input names the Shape of a member record. The member's target is the file's choice and is demanded. |

Witness ("the edges of the Project representation are not demanded, and a file cannot point one
of them at another record"):

- An import that adds a member demands no `object/edge-write`. Neither does an import that
  creates a Project in an Image that already holds the representation records: the new Project
  object names the existing Project Shape and the existing marker.
- A namespace naming an arbitrary record, or the member Shape (a representation record that is
  not on the Project object's list), is refused without `object/edge-write` on it and imports
  with it. A namespace naming one of the Project's own member records is not demanded.
- A member whose target is an existing record outside the Project is refused without
  `object/edge-write` on it and imports with it.
- A manifest that names a Shape, an indexed part or a member record id of its own changes
  nothing: after the import the Project object's links are the ids its keys derive, and the
  Shapes are the owner's.
- A record that is not a member record of this Project gets no exemption for naming the member
  Shape: another Project's member record, carried in a subproject member's bundle and mapped to
  an id the caller chose, is refused without `object/edge-write` on the member Shape and imports
  with it.

The removal of a member shifts the links after it in the Project object's indexed part; those
count as changed and fall under the exemption for links (the role, removal and namespace
witness).

A member record id is a record the stored Project object links, or the id a manifest key derives.
The first rests on the stored indexed part being what the working-state owner wrote (bead
`lagrange-images-ij3q`, under "Not established"). The second can equal the id of another record,
because the id scheme is not collision-free; the import demands `object/read` and `object/write`
on such an id before it reads or writes there.

### Edges to records the import creates

An edge whose target the same import creates is classified `created` and is not demanded. ADR 0067
exempts an edge to a fresh object only inside the transaction that creates the object. APPLY is a
sequence of separate writes, not one publication, so this import does not meet that condition and
does not claim that exemption. The behaviour is kept for now and blocks the pull request leaving
draft (see "What blocks leaving draft"). The exemption becomes valid when APPLY publishes the
plan's writes as one atomic publication through the owner of bead `lagrange-images-7pe2`
(`publishRecordChangesAtFrontier`, PR #419, not merged and not used here). `applyImportPlan`
takes the plan's one list of writes, so that change replaces that function and nothing else.

### Creation

Allocating an id, creating a record, storing an edge and executing code are four different
authorities (the owner, 2026-12-12). This import demands nothing for creation as such. A record
created at an id the caller's files select is under `object/write` on that id, as approved on
2026-12-11. A record created at an id the default provider allocated is under no demand of its
own. Neither demand looks at the kind of the record, and a bundle can hold a Block or a
CodeArtifact.

No operation is added here. The contract for it, a bounded heterogeneous Project materialization,
is being designed separately (ADR 0046, ADR 0062, ADR 0067, ADR 0074); `object/write` on the
Project object is not widened and the class-scoped `object/create` is not generalized. What this
decision adds is the place for the demand: RESOLVE returns `creations`, one entry per record the
import creates, with its image id, object id, kind and `executable` (true for a Block and a
CodeArtifact). `importManifestIntoImage` hands it to `admitCreations` after the edge demands and
before APPLY. Both callers pass a function that does nothing. The same list decides which edges
are classified `created`.

The import evaluates no code. It stores a Block and a CodeArtifact as records. Witness ("the
import stores executable definitions and evaluates none"): a member whose closure holds a Block
and its CodeArtifact is imported into an empty Image of a runtime whose executor, invocation
service, compilation service, code executor and compiler registries, dispatchers, foreign
runtimes and toolchains have every method tapped; the import makes no call to any of them.
Control: the stored Block is then invoked and executed through the same runtime, returns its
result, and the tap records the calls.

### The owner's decisions

Recorded on bead `lagrange-images-wnxa`, 2026-12-11:

- **Approved: `object/write` on every caller-selected destination record id.** Creating a record
  at an id the caller's files select needs `object/write` on that id, the rule ADR 0107 uses for
  merge writes.
- **Preserved: the class-scoped `object/create` contract, owner-minted allocation and the
  edge-write contract.** This import does not change the creation lanes that demand
  `object/create` on a class. A record at an id the import minted from the default crypto provider
  is the owner's allocation: nothing the caller passes selects its UUID, nobody can hold a grant
  on it, its write is insert-only, and it is not demanded by id. This document first read the
  edge-write contract as "writing a reference needs no grant on the record it names". That
  reading was wrong and is replaced by the edge decision of 2026-12-12 below.
- **No second persistence mechanism.** APPLY replays the plan through the Image service. It will
  reuse the atomic publication owner of bead `lagrange-images-7pe2` when that exists; none is built
  here.

Recorded on the same bead, 2026-12-12:

- **Destination authority.** Both `object/read` and `object/write` stay demanded for a
  caller-selected destination id. Read authority is not replaced by a uniform collision error.
- **Member keys.** `object/read` on the member record id a new key derives, before the id is
  inspected. The distinction between the records the Project canonically links and an id selected
  through caller input is kept: see "The Project's own storage" and "Destinations a file cannot
  select".
- **Allocation.** A caller-supplied `crypto` never acquires trusted allocator status. The
  default-provider exemption requires trusted composition, fresh allocation, insert-only behaviour
  and safe collision handling: see "Allocating a new id". The import and the managed upgrade are
  to be reconciled to one rule (bead `lagrange-images-1q19`).
- **One demand-round helper.** The export, the import and the managed upgrade use the one
  helper in `src/project/object-demands.js`, `observeRecordsInDemandRounds`.

Recorded on the same bead, later on 2026-12-12:

- **Four authorities.** Allocation, creation, graph-edge authority and execution authority are
  distinct. Owner-minted allocation is permission to allocate an identity. It is not permission
  to create records of arbitrary kinds. Caller-controlled destinations and crypto providers do
  not acquire owner-allocation privileges.
- **Executable definitions.** An authorized Project import may materialize Blocks and
  CodeArtifacts without execute authority, provided their creation is explicitly authorized and
  no code is evaluated. A bounded heterogeneous Project materialization contract is to be
  designed. `object/write` on the Project is not to be overloaded, and the class-scoped
  `object/create` not generalized, without an explicit decision.
- **Graph edges.** A new caller-selected edge to an existing record requires `object/edge-write`
  on its target: a namespace link, a `derivedFrom` origin, a slot reference, an indexed reference
  and every other caller-controlled relationship, enumerated by the canonical reference
  enumeration. New or changed edges are told apart from unchanged ones. Where the target is read,
  `object/read` is required separately. A canonical infrastructure relationship may be justified
  by its owner contract if the exception is documented and a caller cannot steer it toward an
  arbitrary object.
- **Fresh records.** ADR 0067's rule for an edge to a fresh object is local to the transaction
  that creates the object. Its exception is not extended to a RESOLVE and APPLY that are not one
  atomic publication. The import is to use the publication owner of bead `lagrange-images-7pe2`,
  not a second transaction owner.
- **Draft.** The pull request stays draft until the creation and edge-authority findings are
  resolved, or what the import exposes is narrowed to a subset shown to be safe.

With the default provider, the import of a bundle without an id mapping, and the `<id>@<uuid>`
fallback, work under authority. The records are created under the demands on the Project object
and on the member record that will point at them, with no `object/create` demand, because a
bundle record carries no class this seam could name.

For the owner to confirm:

1. **An id outside the Project's existing closure may be a target** when the caller holds the read
   and write grants on it. The import does not restrict targets to records the Project already
   reaches.
2. **The import needs `object/read` on the Project object** as well as `object/write`. It reports
   added, updated, removed and unchanged member keys, which describe the existing Project. A
   write-only caller can no longer import.
3. **A dependency needs `object/read`**, because the Image service reads it. The caller learns
   from the import whether it is a CodeArtifact.

## What this establishes, and what it does not

Established, each by a witness in `test/file-projection-import-authority.test.js`. The witnesses
tap the storage backend, so they see the reads the Image service makes for itself:

- No record the caller's files select reaches the backend before `object/read` on it was
  demanded: an artifact id, a dependency id, an id a bundle maps a record to, a record in the
  closure of a member's existing target, a member record id the Project does not link, a revision
  id `<id>@<hash>`. A refused caller gets the same refusal whatever the record holds and whether or
  not it exists.
- The records read with no demand of their own during a whole import, RESOLVE, APPLY and the
  descriptor read after it, are exactly these: the four representation records, the records the
  stored Project object's indexed part names, and the ids minted in RESOLVE from the default
  crypto provider, which RESOLVE reads to find them free and the Image service reads when it
  inserts there. This is asserted for six imports: one that adds a CodeArtifact
  member to an existing Project, one into an empty Image, one of a bundle without an id mapping,
  one that updates an object in place, one that creates three objects in one batch, and one that
  changes a member's role, removes another member and names a namespace.
- `object/read` on a record does not admit writing it.
- Every write demand precedes the first write. A refusal for a record the plan would write later
  leaves the records it would write earlier unwritten. Every record of a batch is demanded, and so
  is each of the four representation records an import into an empty Image creates.
- No record is written without `object/write` on its id having been demanded, except at an id
  minted in RESOLVE from the default crypto provider. An id minted from a supplied `crypto` is
  demanded to read and to write: an occupied id and a free id are refused the same way, unread.
- Nothing in the caller's files decides the UUID of a default-minted id: a mapping that names an
  id for one record of a bundle leaves that id untouched, and the same files imported twice are
  minted different ids.
- A `crypto` that is passed never allocates for the owner, the installed default provider's own
  object included, on the bundle path and on the `<id>@<uuid>` fallback.
- A default-allocated id that is already in use refuses the import before any write, with a
  message that says nothing of the occupant.
- A file cannot select the Project object, a representation record, a linked member record or a
  derived member record id as a destination, with every grant held. An identical object at such
  an id is not written, so a subproject member still imports.
- A new or changed edge to a record the import does not create is demanded with
  `object/edge-write` on its target before the first write: a dependency, a `derivedFrom` origin,
  a namespace, a member's target, the Shape of a new object, a slot reference moved to another
  record. Each is refused without the grant, with nothing written, and imports with it. The
  `derivedFrom` origin and the namespace are not read.
- An edge the stored record already holds at the same position is not demanded: a member whose
  records are rewritten with the references they had demands no `object/edge-write`.
- The edges of the Project representation are not demanded, and no manifest field points one of
  them at another record.
- The import evaluates no code: with a Block and its CodeArtifact in a member's closure, no
  method of the runtime's executing, invoking, compiling or dispatching services is called.
- Each refusal of authority has a control in which the same files, with the grants added, reach
  the record.
- The writes made are the plan's writes and no others.
- A caller holding every demanded grant gets the result the unauthorised import gives.

### What blocks leaving draft

1. **No creation demand.** The import creates records, of any kind a bundle can hold, Blocks and
   CodeArtifacts included, under `object/write` on the id when the files select it and under no
   demand of their own when the default provider allocated it. The owner's rule is that creation
   is explicitly authorized. The operation is not designed yet; `creations` and `admitCreations`
   are where it attaches.
2. **Edges to records the import creates are not demanded**, and the only rule that would exempt
   them (ADR 0067) needs the creation and the edge in one atomic publication.
3. **APPLY is not atomic** (first item below). Item 2 is resolved by publishing the plan through
   the owner of bead `lagrange-images-7pe2`.

### Not established

- **APPLY is not atomic.** It is a sequence of separate storage writes. A storage failure, another
  writer after the first write, or a write the Image service refuses (a dependency the caller may
  read that is not a CodeArtifact) can leave part of an import applied. Same class as bead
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
- **What the Project object's indexed part names is read as its member records, whatever it is.**
  The working-state owner reads each indexed reference by object id and does not check that the
  record is a member record of this Project. If the indexed part of a Project object names another
  Project's member record, the import reads it with no demand and returns its key, role and target
  in `removedMemberKeys` and the descriptor; if the import rewrites such a record, the Image
  service reads the Shape it names. This import no longer lets a file write the Project object or
  a member record of the Project (see "Destinations a file cannot select"), so it cannot put such
  a reference there. A reference put there by another seam is still read (bead
  `lagrange-images-ij3q`). The check belongs to the Project working-state owner.
- **The representation records tell a caller whether the Image holds a Project.** They are read
  with no demand. A caller holding the grants on its own Project is asked for `object/write` on
  them only when they are missing, and gets a conflict if one differs from the module's.
- **No creation authority.** See "What blocks leaving draft", item 1.
- **Edge kinds no witness executes.** The classification is one rule over `referencesOfRecord`,
  and the witnesses execute it for an object's Shape and slot references, a CodeArtifact's
  dependency and `derivedFrom`, a Block's code, a member record's target and the Project
  object's namespace and links. A behavior reference, an indexed reference of a bundle object, a
  content reference, and a LexicalEnvironment's parent and bindings are covered by the rule and
  were not executed.
- **`creations` is not visible outside the module.** Its use for the `created` classification is
  witnessed. Its `kind` and `executable` fields have no consumer yet and no witness.
- **A collision that arises after RESOLVE.** If another writer takes a default-allocated id
  between RESOLVE's check and the insert, the insert fails as the storage conflict of that write,
  which is not this import's message, and earlier writes of the plan stay applied.
- **A Project that reaches itself.** If a member's closure holds this Project's own object or
  member records (two Projects that name each other as subprojects), an import of that member in
  place is refused unless those records are identical to what the plan holds.
- **Member record ids are not collision-free.** `project/<projectId>/member/<key>` joins two ids
  that may both contain `/`, so a member record id of one Project can equal a record id of another
  (`project/a/member/k` is also the Project object of the Project `a/member/k`). The import now
  demands `object/read` on such an id before reading it when the Project does not link it, and
  `object/write` before writing it. The id scheme belongs to the Project working-state owner and
  is unchanged.
- **Not every demand is in a round.** A member record id of a new key and a revision id are
  demanded alone, where the import reaches them.
- **A planned record is the write's input.** A later RESOLVE step sees a record the plan holds as
  the fields the write was given, not as storage will normalize them. See the third difference
  under Consequences.
- **The put-time listing is by hand** (see "What a planned write makes the Image service read").
  That a bundle record of kind LexicalEnvironment or Block cannot name a parent, code or
  environment outside the bundle follows from the graph-bundle owner's one token check, which was
  read; the witness executes it for an Object's Shape and slot.
- **Backend.** The witnesses run through the public seam on the mock backend. No real Lagrange
  lane covers this seam.

## Consequences

- A principal that imported with `object/write` on the Project object alone is now refused. It
  needs `object/read` on the Project object, `object/read` on every record its files select
  (dependencies and the member record ids of new keys included), and `object/write` on every
  record the import creates or updates at an id its files select, its member records included.
- It also needs `object/edge-write` on every existing record that a new or changed edge of the
  import names: a dependency, a `derivedFrom` origin, a namespace, a member's existing target,
  the Shape of a new object, a reference moved inside a member's records. An import that only
  rewrites records with the references they had, or creates a closure of new records, needs none.
- The first import into an Image that holds no Project yet also writes the Project
  representation's four records, and needs `object/write` on each.
- `test/project-file-projection.test.js` asserted that `object/write` on the Project object was
  enough to import a whole Project into an empty Image. It now asserts that the Project grants
  alone are refused with nothing written, and that the import succeeds with the full grant set.
- The unauthorised import behaves as before, with these differences:
  1. An import that fails in RESOLVE has written nothing. Before, a file missing for a later
     member was found after earlier members had been written.
  2. A concurrent identical insert is not adopted at APPLY (see "No convergence at APPLY").
  3. A Value in a file that is not in canonical form, written by one member and reached by a later
     member of the same import, was reported as updated, with two writes; it is now reported as
     unchanged, with one write, because the later member compares against the plan's record and
     not against what storage normalized. The stored result is the same. This difference was
     found and executed by the independent review, not by a witness in this repository.
  4. A file that selects a record of the Project's own representation as a destination is
     refused, and an identical object at such an id is not rewritten (the "none" marker keeps its
     version when a subproject member is imported).
  5. A default-allocated id that is already in use refuses the import in RESOLVE, before any
     write. Before, the insert failed at APPLY.
  6. RESOLVE passes each planned record through its model owner to enumerate its edges, so a
     record its model owner rejects fails in RESOLVE with nothing written, where it failed at its
     own write before. No witness executes this. The edge demands themselves ask nothing on this
     path.

## Falsification

The six red witnesses of the first commit hold `object/write` on the Project object alone. The
repaired seam refuses them at its first demand, `object/read` on the Project object. With that
demand removed, five of them are still refused, by the later demands; the member-key witness goes
red. So witnesses were added in which the caller holds every grant on its own Project and records,
and each reaches one later guard.

A guard is falsified by removing it from `src/project/file-projection.js` and running
`test/file-projection-import-authority.test.js` on the lab. The source is copied aside first and
copied back after each run.

### First round, on commit `7ca6444` (19 tests)

| guard removed | red | witnesses that went red |
| --- | --- | --- |
| `object/read` on the Project object | 3 | no member keys without `object/read`; Project demanded before any read; the demand rounds |
| `object/write` on the Project object before any read | 2 | Project demanded before any read; the demand rounds |
| `object/read` on the records RESOLVE reads | 7 | owner does not read the other Project's object, or the plain object; nothing learned of a CodeArtifact or a Shape; closure of the existing target; revision id; every write before the first; the demand rounds |
| `object/write` on the records the plan writes | 7 | read does not admit overwriting (both victims); member record; every write before the first; revision id; freshly minted ids; the demand rounds |
| write demands made one write at a time, each just before its write | 3 | every write before the first (the Shape was written); member record; the demand rounds |
| the round of a CodeArtifact member's ids | 1 | the demand rounds |
| the rounds over the existing target's closure | 1 | the demand rounds |
| the round of the ids a bundle file maps its records to | 1 | every write before the first (asserts that round) |
| canonical order within a round | 2 | the demand rounds; every write before the first |
| the Project object's write not repeated in the last round | 1 | the demand rounds |
| member records written under the Project grant, without their own demand | 2 | member record; the demand rounds |
| demand before read inside a round (read first, then demand) | 7, and 12 of the 13 export witnesses | the seven of the read-demand row |

These rows were not run again after the review, except the three repeated below. The guards of
the other nine rows are unchanged in the source; the witnesses that went red are still in the
file.

### Second round, after the independent review (26 tests)

The review found that a wrapper around the Image service cannot see the reads the service makes
for itself, and that two wrong implementations stayed green. The witnesses now tap the storage
backend, with a control showing the tap sees a read the wrapper misses.

| guard removed | red | witnesses that went red |
| --- | --- | --- |
| dependency ids in the round of a CodeArtifact member | 2 | dependency demanded before anything is stored; the demand rounds |
| every record of a write demanded (only the first record of each write demanded) | 1 | every record of one batch (refused without `object/write` on `new-zz`) |
| `object/write` on the four representation records | 1 | import into an empty Image |
| `object/read` on a record the working-state owner reads that is not Project storage (every such read served with no demand) | 3 | member record id of an unlinked key; import into an empty Image; the demand rounds |
| a closure walk follows records an earlier round observed (only newly observed records followed) | 1 | the demand rounds |
| minted ids left out of the write demands (minted ids demanded) | 2 | bundle without an id mapping; revision id (its `<id>@<uuid>` fallback) |
| the put-method check before any demand | 1 | Image service that cannot write |
| write demands made one write at a time (repeated) | 5 | member record; import into an empty Image; every write before the first; bundle without an id mapping; the demand rounds |
| the whole round of a CodeArtifact member (repeated) | 2 | dependency demanded before anything is stored; the demand rounds |
| demand before read inside a round (repeated, with the export witnesses) | 11, and 12 of the 13 export witnesses | every witness in which a refused record must not reach the backend |

After each round the diff of `src` and `test` was byte-identical to the diff before it.

After the second round, the backend bound was added to two existing witnesses and one witness was
added (a role change, a removed member and a namespace), giving 27 tests. No guard was added with
them, and they were not part of a mutation run.

### Third round, the provider of a minted id (28 tests)

| guard removed | red | witnesses that went red |
| --- | --- | --- |
| ids minted from a supplied `crypto` treated as caller-selected (minted ids exempt whatever the provider) | 1 | id minted from a supplied crypto |
| `object/read` on the ids minted from a supplied `crypto` | 1 | id minted from a supplied crypto |

The diff of `src` and `test` was byte-identical before and after this round too.

### Fourth round, destinations, allocation, edges and the one round helper (35 tests)

Run on commit `f648c35` plus the source and witnesses of the commit that adds the edge demands,
before `origin/main` `ad1fe2e` was merged. That merge touches neither of the two mutated files
nor the witness file. Rows marked "three files" were run on the import, export and managed
upgrade witness files (67 tests); the others on the import witness file.

| guard removed | red | witnesses that went red |
| --- | --- | --- |
| the destination rule (a file's write at a record of the Project's representation admitted) | 3 | destination rule; subproject member (the marker is rewritten); representation edges (its forged-member case) |
| an identical object at such an id dropped (refused like any other) | 2 | subproject member; representation edges (its forged-member case) |
| the collision check in RESOLVE | 1 | default-allocated id already in use |
| a passed `crypto` never allocates for the owner (the default provider's own object, passed, counted as the owner's) | 1 | id minted from a supplied crypto |
| the `<id>@<uuid>` fallback follows the provider (exempt whatever the provider) | 1 | id minted from a supplied crypto |
| the `object/edge-write` demand | 5 | dependency (and `derivedFrom`); moved reference; role, removal and namespace; representation edges; the demand rounds |
| edge demands before the first write (demanded after APPLY) | 5 | the same five |
| the unchanged classification (every edge counts as new) | 5 | subproject member; moved reference (its kept case); role, removal and namespace; control: owner edits its own object; representation edges |
| unchanged means the same position (same target anywhere in the record) | 1 | moved reference |
| the infrastructure exemption (none) | 5 | dependency; role, removal and namespace; controls; representation edges; the demand rounds |
| the exemption limited to the listed edges (any edge of a Project record exempt) | 2 | role, removal and namespace; representation edges |
| the exemption limited to the listed edges (any edge between two Project records exempt) | 1 | representation edges (namespace naming the member Shape) |
| the Project object to its Shape exempt | 1 | representation edges (a Project created beside an existing one) |
| the Project object to the "none" marker exempt | 1 | representation edges (the same case) |
| the Project object to its member records exempt | 2 | role, removal and namespace; representation edges |
| a member record to the member Shape exempt | 4 | dependency; controls; representation edges; the demand rounds |
| that exemption limited to this Project's member records (any record naming the member Shape exempt) | 1 | representation edges (its forged-member case) |
| the created classification (an edge to a record the import creates demanded) | 12 | every witness whose import creates a record another new record names |
| created means no record was stored there (any record the plan writes counts as created) | 2 | moved reference; representation edges |
| a closure walk follows records an earlier round observed, in the one helper (three files) | 1 | the demand rounds (import). The export and the upgrade make one walk each and are not affected. |
| demand before read inside a round, in the one helper (three files) | 31 | 15 of the import's witnesses, 12 of the export's, 4 of the managed upgrade's |
| the helper's reader refuses a record that was not observed (three files) | 1 | the managed upgrade file's witness of the reader |

The diff of `src` and `test` was byte-identical before and after this round.

Not falsified by a witness: the plan's handling of versions between its own writes is exercised
only by the imports that create a Project and add members (`test/project-file-projection.test.js`,
the import into an empty Image and the demand-rounds witness), not by a removal.
