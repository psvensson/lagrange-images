# ADR 0110: The authorized file-projection import resolves a plan, and demands every record its files select before reading it and before the first write

Status: implemented
Proven by: test/file-projection-import-authority.test.js, test/record-reference-positions.test.js, test/project-file-projection.test.js, test/authority-resource-injectivity.test.js, test/project-identity-allocation-authority.test.js

Reconciled with ADR 0109 (`publishRecordChangesAtFrontier`), `lagrange-images-ij3q`, `lagrange-images-0pw6`, `lagrange-images-1q19`, and `lagrange-images-kgip`.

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

**APPLY** publishes the coalesced final change list in ONE atomic `GraphImageService.publishRecordChangesAtFrontier(imageId, changes, expectedFrontier)` transaction (ADR 0109), conditional on the Image frontier captured at the start of RESOLVE (before reading the Project or any record in `imageId`) and on every updated record's observed `_version`. Any cross-Image records read during RESOLVE are pre-flight checked for version stability immediately before publication. Every admitted record, edge, Project bookkeeping update and history event commits atomically, or nothing commits.

The Project working state (`createProject`, `addProjectMember`, `readProjectDescriptor`), the Shape
admission owner (`ensureShape`) and the graph-bundle owner are called as before, with the plan in
place of the Image. They are not reimplemented.

The unauthorised `importProjectFileProjection` is RESOLVE then APPLY with demands that ask
nothing. It remains the trusted-host path.

### What the authorized seam demands, in order

1. **Caller input is validated first**, the manifest and `require`/`authority` callback included. `importableManifestFromFiles` also validates `projectObjectId(manifest.projectId)` (refusing `/member/` in `projectId`, bead `lagrange-images-ij3q`) and refuses any manifest member key for which `projectMemberKeyIsUnambiguous(projectId, key)` (`src/project/working-state.js`) is false — before any authority check or storage read. `assertRequireOrAuthority` enforces the strict synchronous `undefined`-returning `require(demand)` contract (`src/authority/authority-service.js`, bead `lagrange-images-kgip`).
2. **The Project object**: `object/read`, then `object/write`, before any read (including before `images.frontier(imageId)`). A caller without either learns nothing, including whether the Project exists.
3. **Frontier capture & every record the files select that RESOLVE or the Image service reads**: RESOLVE first captures `expectedFrontier = await images.frontier(imageId)`, then demands `object/read` before every read, in rounds. Members are resolved in key order.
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
   - With a supplied `crypto`: each id minted from it is demanded with `object/read` when it is
     minted (`mint`), before the plan or the Image service inspects what is there. RESOLVE reads
     it to compare the planned record's edges with what is stored, and the storage backend enforces
     insert-only occupancy (`expectedVersion: 0`) at commit (`createRecords` does not pre-read
     `candidate.id`).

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
5. **Every new or changed edge to a record the import does not create, other than the four
   fixed-position Project-representation edges**: `object/edge-write` on the target, in canonical
   order, after the write demands and before creation admission (see "Edges" and "Edges of the
   Project representation").
6. **Every freshly created record in the planned publication**: `project/materialize`
   (`PROJECT_MATERIALIZE_OPERATION`) on `projectMaterializeResource(imageId, projectId, kind,
   {representation?})` via `requireProjectMaterializations` (`src/project/object-demands.js`),
   deduplicated and sorted canonically per distinct `(kind, representation?)` across the closed
   durable record-kind vocabulary (`shape`, `object`, `code-artifact` with its exact
   `representation`, `lexical-environment`, `block`), before APPLY. Every `{insert}` in the
   atomic change list — owner-allocated and caller-selected alike, Project representation records
   when created included — requires `project/materialize`; updates to existing records are
   governed by `object/write` and require no `project/materialize`.
7. **APPLY**: pre-flight version check of any cross-Image records read during RESOLVE, then ONE
   atomic `GraphImageService.publishRecordChangesAtFrontier(imageId, changes, expectedFrontier)`.

One refused demand at any step refuses the import. Nothing has been written at that point and
nothing is returned. A record whose read demand was refused has not been read.

### What a planned write makes the Image service read

The Image service resolves some references of a record when it stores it: the Shape of an Object,
the artifact of each dependency of a CodeArtifact, the parent of a LexicalEnvironment, the code and
the environment of a Block. For insert-only writes (`putCodeArtifact`, `createRecords`), occupancy
is enforced at commit via `expectedVersion: 0` without a pre-read of `candidate.id`; conditional
updates (`putObject`, `putLexicalEnvironment`) check the stored record at the id. Step 3 covers
each of these that a caller's files can select:

- a planned CodeArtifact's dependencies are in its member's round;
- a planned Object's Shape, and every other reference of a record of a bundle, is a local id of the
  same bundle. With an id mapping those are mapped ids, all in the mapped-id round. Without one
  they are minted ids of the same batch. A raw reference in a bundle record, and an external
  reference, are refused by the graph-bundle owner before what they name is read, in this Image or
  another;
- every id the plan writes at was read by RESOLVE under a demand, or, for an id minted from a
  supplied `crypto`, demanded when it was minted. The exceptions are the Project's own storage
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
was not demanded. Two writes of one import selecting the same id are refused in RESOLVE by the same
gate (`admitSelectedWrite`), so a later write cannot replace an earlier one in the plan's index and
hide its edges. The ids that count as selected by the files are the ids a bundle maps its
records to, the artifact ids, the revision ids, and the ids minted from either provider.

The reason is the previous section. The import reads whatever the stored Project object's indexed
part names, with no demand. A bundle that mapped an object record onto the caller's own Project
object could write that indexed part, naming a record the caller could read at that moment; every
later import holding only the Project grants would then read it. A grant held once would have
become a standing read.

One case is not a write and is dropped: an object identical to the record already at the id (or
already planned at the id by an earlier member whose closure shares it). A member whose closure
reaches the representation records carries such copies. A subproject member does: its target is
another Project's object, whose closure holds the representation Shapes and the "none" marker, and
the bundle maps them to their own ids. The import of such a member still works, writes nothing at
those ids and needs no `object/write` on them. Before, it rewrote the marker with the same content.
The record at the id is compared only for an object write, only if the plan already holds it or
`object/read` on the id has already been demanded, and never at an id the import minted; otherwise
the refusal is decided from the id alone and nothing is read.

The other Project's object and member records in such a closure are not this Project's
representation. They are destinations like any other, under `object/read` and `object/write`.

### Allocating a new id

The single canonical allocator `createCanonicalRecordAllocator` in `src/project/object-demands.js`
(beads `lagrange-images-0pw6`, `lagrange-images-1q19`) decides whether a minted id is
owner-allocated or caller-selected, enforces the structural reserved-namespace boundary (refusing
any id containing `/` or starting with `~`, plus ill-formed Unicode and session duplicates), and
tracks allocated ids for insert-only publication and safe static collision translation
(`OwnerAllocationCollisionError` via `translateOwnerAllocationCollision`). The plan's `mint`
calls it for both minting sites (using an unreserved `<spec.id>@` prefix when `spec.id` is
unreserved and an unprefixed opaque UUID otherwise). An owner-allocated id is left out of
id-scoped `object/read`/`object/write` demands only under four conditions (while creation still
requires `project/materialize`):

1. **Trusted composition.** `ownerAllocated` is true ONLY when the caller passed NO `crypto`
   (`crypto === undefined || crypto === null`), resolving `getDefaultCryptoProvider()`. Any
   caller-supplied `crypto` — including the installed default provider's own object — produces
   `ownerAllocated: false`: every id minted from it is caller-selected, demanded with `object/read`
   when minted and with `object/write` before APPLY.
2. **Fresh & unreserved.** Every minted id is well-formed Unicode, free of `/` and leading `~`,
   and unique within the allocator session.
3. **Insert-only.** Both minting sites produce `{insert}` changes in the atomic publication and
   never update an existing record.
4. **Safe collision handling.** RESOLVE checks every owner-allocated id and refuses occupied ids
   with `OwnerAllocationCollisionError` (no id, no collection, no version, no `cause`) before any
   write. If another writer mutates `imageId` between RESOLVE and APPLY, `publishRecordChangesAtFrontier`
   atomically rejects with `StreamRevisionConflictError` and zero writes; if an in-transaction
   `VersionConflictError` hits an owner-allocated id, `applyImportPlan` translates it through
   `translateOwnerAllocationCollision` to `OwnerAllocationCollisionError` with zero writes.

Both `src/project/file-projection.js` and `src/project/managed-installation.js` now share this
single canonical allocator owner (`lagrange-images-1q19`).

### Edges

A record the plan writes holds references: edges. Storing an edge to a record is an authority of
its own, apart from writing the record that holds the edge and from reading its target (ADR 0062,
ADR 0065, ADR 0067). At the end of RESOLVE the plan computes the added edges of every record it
will write with `addedReferencesOfRecord` (`src/graph/references.js`), built on the single
position-labelled traversal `positionedReferencesOfRecord` (`referencesOfRecord` delegates directly
to it, so the two cannot differ; pinned by `test/record-reference-positions.test.js`). Each
planned record is first normalized by its model owner (`createObjectRecord`, `createShapeRecord`,
`createCodeArtifactRecord`, `createLexicalEnvironmentRecord`, `createBlockRecord`), so the import
has no edge enumeration of its own. Each reference is classified against the record storage holds at
the same id:

| classification | when | demand |
| --- | --- | --- |
| unchanged | the stored record holds the same reference at the same structural position (matched as a multiset within multi-valued positions) | none |
| infrastructure | the edge is one of the four fixed-position edges of the Project representation listed below | none |
| created | the target is a record this import creates: the plan writes it, and RESOLVE found no record at its id | none (see "Edges to records the import creates") |
| demanded | every other new or changed edge | `object/edge-write` on the target |

The demand is `OBJECT_EDGE_WRITE_OPERATION` on `objectResource(imageId, targetObjectId)`: the
operation and the resource of the creation and mutation lanes, imported from
`src/callable/image-creation-binding.js`. The demanded targets go through
`requireObjectsInCanonicalOrder`, each once, after the write demands and before the first write.
The target of an edge is not read to classify it, so the refusal is the same whether or not a
record is there. Where the import or the Image service also reads the target (step 3),
`object/read` on it is demanded separately, as before.

The eleven structural positions across all record kinds (`positionedReferencesOfRecord` in
`src/graph/references.js`) are:

- `object`: `['shape']`, `['behavior']`, `['slot', <slotId>]`, `['indexed']`
- `code-artifact`: `['content']`, `['dependency', <role>]`, `['derivedFrom']`
- `lexical-environment`: `['parent']`, `['binding', <bindingId>]`
- `block`: `['code']`, `['environment']`

Identity is by structural position, not flat index: moving the same target from a slot to
`behavior` or to another slot is an added edge even if the flat reference list has the target at
the same index. Within a multi-valued position (`['indexed']`, `['derivedFrom']`,
`['dependency', <role>]`), matching is a multiset following ADR 0065
(`src/callable/image-mutation-binding.js`): order does not matter, multiplicity does (reordering
or removing elements adds no edges; adding another occurrence adds one). A pinned reference is
distinct from an unpinned reference and from another revision, and another Image is another
target. A record the import rewrites is not a record it creates: an edge to it is demanded.

By kind of edge:

| edge | who sets it | a new or changed edge is |
| --- | --- | --- |
| Shape, behavior, slot reference or indexed reference of an object in a member's bundle | the bundle file | created if the import creates the target, otherwise demanded |
| dependency of a CodeArtifact | the manifest, or the bundle file | created if the import creates the artifact it names, otherwise demanded (and read, step 3) |
| `derivedFrom` origin of a CodeArtifact | the manifest, or the bundle file | created or demanded by the same rule; the origin is not read |
| content reference of a CodeArtifact; parent and bindings of a LexicalEnvironment; code and environment of a Block | the bundle file | created or demanded by the same rule |
| target of a member record | the manifest (an artifact id) or the bundle (its root) | created if the import creates the target, otherwise demanded |
| namespace of the Project object | the manifest | demanded, unless it names the "none" marker (`lagrange-project/none/v1`) |
| the Project object to its Shape, to the "none" marker in its namespace slot, and to this Project's derived member record ids in its indexed part; such a member record to the member Shape | the working-state owner | infrastructure |
| any reference the stored record already holds at the same structural position | nobody: it is kept | unchanged |

### Edges of the Project representation

The working-state owner (`src/project/working-state.js`) writes the Project object and its member
records, through the plan. A file cannot select one of them as a destination (see "Destinations a
file cannot select"). Exactly these four position-pinned edges, and no others, are exempt from
`object/edge-write`. The list is `isInfrastructureEdge` in `src/project/file-projection.js`:

| edge (source, position, target) | why its owner contract justifies it | what the caller's input can do to it |
| --- | --- | --- |
| `(project, ['shape'], lagrange-project/project/v1)` | the working-state owner gives every Project object this Shape | nothing. No input names the Shape of a Project. |
| `(project, ['slot', 'project-namespace'], lagrange-project/none/v1)` | the owner's marker for "no namespace" | the namespace slot is the manifest's choice. Only `lagrange-project/none/v1` is exempt; any other target — including a representation record or one of this Project's own member records — is demanded. |
| `(project, ['indexed'], id)` where `id` is in `project.memberRecordIds` (derived for this Project's manifest keys) | the indexed part is the Project's list of member records (ADR 0080). Each manifest key passed `projectMemberKeyIsUnambiguous`, so its derived id can be no other Project's member record; if the Project does not link it yet, the import demands `object/read` and `object/write` on that id. | choose an unambiguous manifest key `key`, deriving `project/<projectId>/member/<key>` in the indexed position only. A record planted in the stored Project's indexed part by another seam (bead `lagrange-images-ij3q`) is not in `project.memberRecordIds` and earns no exemption. |
| `(id, ['shape'], lagrange-project/member/v1)` where `id` is in `project.memberRecordIds` | the working-state owner gives every member record this Shape | nothing beyond the key rule above. No input names the Shape of a member record; the member's target slot is the file's choice and is demanded. An object a bundle maps onto a prefix-matching id (`project/<projectId>/member/forged`) is not in `project.memberRecordIds` and gets no exemption. |

Witness ("the edges of the Project representation are not demanded, and a file cannot point one
of them at another record" and "a member key whose record id could be another Project's is not
added, and a record planted in the indexed part earns no exemption"):

- An import that adds a member demands no `object/edge-write`. Neither does an import that
  creates a Project in an Image that already holds the representation records: the new Project
  object names the existing Project Shape and the existing marker.
- A namespace naming an arbitrary record, the member Shape, one of this Project's own member
  records, or a record planted in the stored Project's indexed part by another seam is refused
  without `object/edge-write` on it and imports with it.
- A member whose target is an existing record outside the Project is refused without
  `object/edge-write` on it and imports with it.
- A manifest that names a Shape, an indexed part or a member record id of its own changes
  nothing: after the import the Project object's links are the ids its keys derive, and the
  Shapes are the owner's.
- A record that is not a member record derived for a manifest key of this Project gets no
  exemption for naming the member Shape: another Project's member record, carried in a subproject
  member's bundle and mapped to an id spelled with this Project's prefix (`project/app/member/forged`),
  is refused without `object/edge-write` on the member Shape and imports with it.
- A manifest key whose derived id splits into `(projectId, key)` in more than one way (such as
  `x/member/y` on Project `app`, which collides with Project `app/member/x`'s member `y`) is
  refused from the manifest alone before any demand or read, whatever is stored and whatever
  grants are held.

Under the multiset rule for `['indexed']`, removing a member does not turn the remaining links
into added edges.

For the `isInfrastructureEdge` exemption, "member record id" means ONLY `project.memberRecordIds`
(the ids derived for this Project's unambiguous manifest keys), never what the stored Project's
indexed part happens to hold. For the destination guard (`isProjectOwned`), both
`project.memberRecordIds` and the stored Project's linked ids remain protected, so a file cannot
overwrite a linked member record even when the manifest removes its key. Still, an unambiguous
member record id `project/<projectId>/member/<key>` can equal the Project object id of a Project
named `<projectId>/member/<key>`; the import demands `object/read` and `object/write` on such
an id before it reads or writes there when this Project does not already link it.

### Edges to records the import creates

An edge whose target is a genuinely new record created in THIS SAME atomic publication
(`!before` and inserted in `changes`, independently admitted by `project/materialize`) is
classified `created` and is not demanded with `object/edge-write`, meeting ADR 0067's exact
condition because `applyImportPlan` publishes the entire plan in ONE atomic
`GraphImageService.publishRecordChangesAtFrontier` transaction (ADR 0109). An edge to any
pre-existing record (even one targeted by a colliding insert) is NOT classified `created` and
still requires `object/edge-write`.

### Creation (`project/materialize`)

Allocating an id, creating a record, storing an edge and executing code are four distinct
authorities. `src/project/object-demands.js` defines the bounded heterogeneous creation contract:

- Operation: `PROJECT_MATERIALIZE_OPERATION = 'project/materialize'`
- Closed record-kind vocabulary: `PROJECT_MATERIALIZE_RECORD_KINDS = ['shape', 'object', 'code-artifact', 'lexical-environment', 'block']`
- Injective resource encoder/decoder: `projectMaterializeResource(imageId, projectId, kind, {representation?})` and exact inverse `parseProjectMaterializeResource(resource)`, encoded as 3 dot-separated strict base64url parts for `shape`/`object`/`lexical-environment`/`block` and 4 parts for `code-artifact` (requiring a non-empty well-formed `representation`, forbidden for the other 4 kinds), rejecting `/member/` in `projectId` via `projectObjectId` and pairwise disjoint from `imageResource` (1 part) and `objectResource` (2 parts).
- Enforcer: `requireProjectMaterializations(require, {imageId, projectId, entries})`, deduplicating and sorting canonically, building all resources before the first demand, and calling `invokeRequireSynchronously`.

Every `{insert}` in the planned publication — including owner-allocated records and Project
representation records when created — requires `project/materialize` before APPLY (zero hidden
creation exemptions). Updating an existing record requires `object/write`, not
`project/materialize`. Allocation alone never conveys creation authority.

The import evaluates no code: inert Blocks and CodeArtifacts are materialized under
`project/materialize` with zero execute grants (`block/execute`, `project-test/execute`,
`common-lisp-program/execute`) and zero evaluator, invocation, compiler or dispatcher calls.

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
fallback, work under authority. Fresh records created by the import require `project/materialize`
for each distinct `(kind, representation?)` created (alongside the Project object and member record
demands), rather than `object/create`, because heterogeneous bundle records carry no class this
seam could name.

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
  crypto provider, which RESOLVE reads to find them free (and whose insert-only writes enforce
  occupancy at commit via `expectedVersion: 0` without pre-reading `candidate.id`). This is
  asserted for six imports: one that adds a CodeArtifact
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
- A default-allocated id that is already in use refuses the import in RESOLVE before any write,
  with a message that says nothing of the occupant; a collision that arises between RESOLVE and
  APPLY is translated to a static `OwnerAllocationCollisionError` naming neither the id nor the
  occupant's version (with no `cause`), with zero partial writes under atomic
  `publishRecordChangesAtFrontier`.
- A file cannot select the Project object, a representation record, a linked member record
  (including one whose key the manifest omits) or a derived member record id as a destination,
  with every grant held; two non-identical writes of one import at the same id are likewise
  refused in RESOLVE. An identical object at such an id is dropped only when the id was not
  minted and `object/read` was demanded (or the plan holds it), so a subproject member and
  shared-closure members still import, while a supplied-`crypto` id is demanded at mint time and
  a Project-owned minted destination is refused from the id alone without reading storage.
- A new or changed edge (by structural position, `addedReferencesOfRecord`) to a record the
  import does not create is demanded with `object/edge-write` on its target before the first
  write: a dependency, a `derivedFrom` origin, a namespace (including one naming a member record
  or a planted indexed record), a member's target, the Shape of a new object, a slot reference
  moved to another slot or to `behavior`, a Block's `code` and `environment`, and a
  LexicalEnvironment's `parent` and `binding`. Each is refused without the grant, with nothing
  written, and imports (or reaches the write) with it. The `derivedFrom` origin and the namespace
  are not read.
- An edge the stored record already holds at the same structural position is not demanded: a
  member whose records are rewritten with the references they had demands no `object/edge-write`.
- Exactly the four position-pinned edges of the Project representation are not demanded; no
  manifest field, prefix-matching bundle destination, ambiguous manifest key, or record planted
  in the stored Project's indexed part steers or widens that exemption.
- The import evaluates no code: with a Block and its CodeArtifact in a member's closure, no
  method of the runtime's executing, invoking, compiling or dispatching services is called.
- Each refusal of authority has a control in which the same files, with the grants added, reach
  the record.
- The writes made are the plan's writes and no others.
- A caller holding every demanded grant gets the result the unauthorised import gives.

### Draft blockers resolved

All three prior draft blockers are resolved:

1. **Bounded creation authority (`project/materialize`)**: implemented in `src/project/object-demands.js` and enforced uniformly for every freshly created record in `authorizedImportProjectFileProjection` before APPLY.
2. **Atomic APPLY (`publishRecordChangesAtFrontier`)**: implemented via ADR 0109's single conditional publication owner in `src/image/graph-image-service.js`, binding the entire plan to RESOLVE's `expectedFrontier` and every updated record's `_version`.
3. **Fresh-target `object/edge-write` exemption**: now applies strictly to `project/materialize`-admitted fresh creations committed atomically in the same `publishRecordChangesAtFrontier` transaction (ADR 0067).

### Not established / honest boundaries

- **Images with peer topology are refused.** `publishRecordChangesAtFrontier` (ADR 0109) requires a local Image with no peer topology.
- **Cross-Image dependencies are pre-flight checked, not multi-Image atomic.** Single-Image frontier binding is atomic via `publishRecordChangesAtFrontier`; when RESOLVE reads records in another Image (`depImageId !== imageId`), `applyImportPlan` re-checks their `_version` immediately before publication and refuses drift with zero writes, because no multi-Image atomic transaction lock exists.
- **No convergence at APPLY.** Called directly, `createProject` and `ensureShape` adopt an identical record that a concurrent writer created first. RESOLVE makes that decision against the plan; at APPLY a concurrent change surfaces as `StreamRevisionConflictError` / `VersionConflictError` with zero writes, and a second import resolves again and converges.
- **The representation records tell a caller whether the Image holds a Project.** They are read under the Project grant. A caller holding the grants on its own Project is asked for `object/write` and `project/materialize` on them only when they are missing, and gets a conflict if one differs from the module's.
- **Edge kinds no witness executes.** The classification is one rule over `positionedReferencesOfRecord` / `addedReferencesOfRecord` (`src/graph/references.js`), proven across all 11 structural positions by `test/record-reference-positions.test.js`. Only an `indexed` reference of a non-Project bundle object and a `content` reference of a CodeArtifact are covered by the unit rule without an end-to-end import witness.
- **A Project that reaches itself.** If a member's closure holds this Project's own object or member records (two Projects that name each other as subprojects), an import of that member in place is refused unless those records are identical to what the plan holds.
- **Not every demand is in a round.** A member record id of a new key and a revision id are demanded alone, where the import reaches them.
- **A planned record is the write's input.** A later RESOLVE step sees a record the plan holds as the fields the write was given, not as storage will normalize them.
- **The put-time listing is by hand** (see "What a planned write makes the Image service read").
- **Backend.** The witnesses run through the public seam on the mock backend. Real Lagrange overlapping publication isolation is proven for `publishRecordChangesAtFrontier` by `fixtures/record-publication-overlap-scenario.js` (ADR 0109); no separate real Lagrange lane covers `file-projection.js`.

## Consequences

- A principal that imported with `object/write` on the Project object alone is now refused. It
  needs `object/read` on the Project object, `object/read` on every record its files select
  (dependencies and the member record ids of new keys included), `object/write` on every
  record the import creates or updates at an id its files select (its member records included),
  and `project/materialize` on `(imageId, projectId, kind[, representation])` for every distinct
  kind (and CodeArtifact representation) of fresh record created in the atomic publication.
- It also needs `object/edge-write` on every existing record that a new or changed edge of the
  import names: a dependency, a `derivedFrom` origin, a namespace, a member's existing target,
  the Shape of a new object, a reference moved inside a member's records. An import that only
  rewrites records with the references they had, or creates a closure of new records (under
  `project/materialize` in the same atomic publication), needs none.
- The first import into an Image that holds no Project yet also creates the Project
  representation's four records, and needs `object/write` on each plus `project/materialize`
  for `shape` and `object`.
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

### Fifth round, structural positions, unsteerable exemptions, mint-time demands and late collision (44 tests across two files, plus `graph-create-records` and `managed-upgrade-authority`)

Run on `test/file-projection-import-authority.test.js` (42 tests) and
`test/record-reference-positions.test.js` (2 tests) — with the `createRecordBatch` mutant also
run on `test/graph-create-records.test.js` (21 tests) and `test/managed-upgrade-authority.test.js`
(19 tests) — backing up mutated sources to `/tmp/wnxa-mut/` and restoring with `git diff` SHA-256
verified identical before and after:

| guard removed | red | witnesses that went red |
| --- | --- | --- |
| two writes at one id refused in RESOLVE (drop `!planned.has(key)`) | 1 | two writes of one import at one id |
| structural-position check in `addedReferencesOfRecord` (drop `samePosition`) | 4 | representation edges; moved reference (slot swap); reference moved to another structural position (slot to behavior); `addedReferencesOfRecord` unit witness |
| multiset multiplicity in `addedReferencesOfRecord` (drop `!used[index]`) | 1 | `addedReferencesOfRecord` unit witness |
| `{unbound}` / `{cell}` binding guard in `positionedReferencesOfRecord` (drop `Object.hasOwn(binding, 'value')`) | 2 | both `record-reference-positions` witnesses |
| Block `code` in `positionedReferencesOfRecord` | 4 | stores executable definitions and evaluates none; Block and LexicalEnvironment edges; both `record-reference-positions` witnesses |
| Block `environment` in `positionedReferencesOfRecord` | 3 | Block and LexicalEnvironment edges; both `record-reference-positions` witnesses |
| LexicalEnvironment `parent` in `positionedReferencesOfRecord` | 3 | Block and LexicalEnvironment edges; both `record-reference-positions` witnesses |
| LexicalEnvironment `binding` in `positionedReferencesOfRecord` | 3 | Block and LexicalEnvironment edges; both `record-reference-positions` witnesses |
| member-Shape exemption limited to `project.memberRecordIds` (matched by `project/<id>/member/` prefix) | 1 | representation edges (forged-member case) |
| member-link exemption restricted to `['indexed']` position (allowed in namespace slot) | 1 | representation edges (namespace naming a member record) |
| namespace slot exempts only `lagrange-project/none/v1` (also exempts `project.memberRecordIds`) | 1 | representation edges (namespace naming a member record) |
| namespace slot exempts only `lagrange-project/none/v1` (also exempts stored `linked` ids) | 2 | representation edges; ambiguous key / planted indexed record |
| ambiguous manifest member key refused (`projectMemberKeyIsUnambiguous`) | 2 | unlinked member record id demanded; ambiguous key / planted indexed record |
| destination refusal for linked member whose key the manifest omits (drop `linked` from `isProjectOwned`) | 1 | destinations a file cannot select (`linkedMemberBeingRemoved`) |
| minted destination refused from id alone without reading (drop `!minted.has(key)`) | 1 | supplied-`crypto` destination demanded at mint time and Project-owned refused from id alone |
| supplied-`crypto` id demanded at mint time (drop `demandReadOnce` in `mint`) | 2 | id minted from supplied `crypto`; supplied-`crypto` destination demanded at mint time |
| late APPLY collision on owner-allocated id translated (drop `VersionConflictError` catch in `applyImportPlan`) | 2 | default-allocated id taken between RESOLVE and APPLY; default-allocated lexical-environment id taken between RESOLVE and APPLY |
| insert-only `createRecordBatch` passes `existing: null` instead of pre-reading `candidate.id` (`src/image/graph-image-service.js`) | 3 | default-allocated lexical-environment id taken between RESOLVE and APPLY; `PREEXISTING-ID COLLISION ON LEXICAL ENVIRONMENT` (`graph-create-records`); `a caller holding exactly the demanded grants upgrades` (`managed-upgrade-authority`) |

Not falsified by a witness: the plan's handling of versions between its own writes is exercised
only by the imports that create a Project and add members (`test/project-file-projection.test.js`,
the import into an empty Image and the demand-rounds witness), not by a removal.

### Sixth round, `project/materialize`, canonical allocation, and atomic `publishRecordChangesAtFrontier` APPLY (47 tests in `file-projection-import-authority.test.js`, plus 50 tests in `authority-resource-injectivity.test.js`)

Run after backing up `src/project/file-projection.js` and `src/project/object-demands.js` to `/tmp/wnxa-step23-mut/` and verifying byte-identical SHA-256 after restore:

| guard removed | red | witnesses that went red |
| --- | --- | --- |
| drop `requireProjectMaterializations` (`admitCreations: () => {}`) | 4 | demand rounds; unmapped bundle (allocation alone is not creation authority); `project/materialize` per distinct `(kind, representation?)`; fresh-target edge exemption requires `project/materialize` |
| omit CodeArtifact `representation` from `projectMaterializeResource` (3 parts instead of 4) | 3 | `projectMaterializeResource (code-artifact representation)` injectivity; `projectMaterializeResource`/`parseProjectMaterializeResource` round-trip; `project/materialize` per distinct `(kind, representation?)` |
| ignore RESOLVE-time `expectedFrontier` (read `images.frontier(imageId)` at APPLY time) | 1 | stale plan protection (non-mutated record in `imageId` mutated between RESOLVE and APPLY) |
| drop cross-Image dependency version re-check in `applyImportPlan` | 1 | stale plan protection (cross-Image dependency mutated between RESOLVE and APPLY) |
| bypass `publishRecordChangesAtFrontier` (separate per-record puts) | 15 | atomic APPLY mid-transaction failure, stale plan protection, default-allocated race, demand rounds, batch/control/materialization witnesses |
