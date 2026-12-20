# ADR 0113: The authorized managed-Project upgrade demands every record it reads and writes

Status: implemented
Proven by: test/managed-upgrade-authority.test.js, test/managed-project-upgrade.test.js

## Finding

Bead `lagrange-images-awai`. Before this decision, `authorizedUpgradeManagedProjectRelease` in
`src/project/managed-installation.js` demanded `object/write` on the installation head and then
called the trusted-host upgrade. For a caller holding that one grant, the upgrade:

1. read the head, the snapshot record and every member record with no demand, and answered from
   them: a wrong `expectedReleaseId` returned the installed release id in
   `ManagedProjectInstallationConflictError` (field and message), and a replay of the installed
   release returned the member target refs and the stored provenance;
2. read the reference closure of every installed member target with no demand;
3. read the three installation Shape records with no demand;
4. wrote one `createRecords` batch of new records (imported graph records, member records, the
   snapshot) with no demand on any of them. Their ids came from the caller's `crypto` option, so
   the caller chose them;
5. with `reuseAcrossInstallations: true`, listed the whole Image, read every other Project's
   installation (head, snapshot, member records, member targets) with no demand, returned the
   other Project's id and release id in `provenance.reusedInstallations`, and durably stored an
   edge from the caller's member record into the other installation's record.

The owner's rule: a grant on one object is authority over that object only. Every record that is
read, returned or written needs its own demand first. All mutation authority is established
before the first effect. A denial refuses the whole operation.

### Red witnesses

`test/managed-upgrade-authority.test.js`, run against the unchanged upgrade (lab, 10 tests, 8
failed; the two controls passed):

```text
not ok  mutation: every record the upgrade writes has object/write demanded on it before the first write
not ok  (c) reuseAcrossInstallations never scans the whole Image under a grant on one head
not ok  (c) reuseAcrossInstallations reads no record of another Project's installation without a demand on it
not ok  (c) reuseAcrossInstallations tells the caller nothing about another installation and creates no edge into it
not ok  (a) a stale expectedReleaseId does not tell a write-only caller the installed release
not ok  (a) replaying the installed release returns neither the installation nor its stored provenance to a write-only caller
not ok  (a) the installation's snapshot and member records are not read without a demand on them
not ok  (b) the closure of an installed member target is not read without a demand on each record
```

## Decision

The authorized upgrade makes these demands, in this order. Each list is demanded in canonical
`(imageId, objectId)` order through `requireObjectsInCanonicalOrder`, whole, before any record of
it is read or written.

1. **The head, for writing.** `object/write` on the installation head, first, as before.
2. **The head, for reading.** `object/read` on the installation head, before any read. The head
   record names the snapshot, and everything the upgrade answers is read through it.
3. **The snapshot.** `object/read` on the snapshot record the head names.
4. **The member records.** `object/read` on every member record the snapshot names.
5. **The installation Shapes.** `object/read` on the three installation Shape records. The
   upgrade compares them with their fixed definitions. Under demands it does not create a missing
   one: it refuses with `ManagedProjectInstallationError` and writes nothing.
6. **The installed member targets and what they reference.** With `reuseUnchangedMembers` (the
   default): `object/read` on every installed member target, then on every record the previous
   round references through a non-pinned reference and that has not been observed yet, until a
   round finds nothing new. This is ADR 0106's rule and its implementation: the round walk moved
   from `src/project/file-projection.js` to `observeRecordsInDemandRounds` in
   `src/project/object-demands.js`, and the export now calls it there. The reuse discovery and
   the import preparation then read the observed records only, through a reader that refuses any
   other read.
7. **The batch, for reading.** `object/read` on every record of the one `createRecords` batch:
   the imported graph records, the new member records and the new snapshot. The Image service
   reads the record at each candidate id before it inserts there, and what it finds (an
   occupant's version, its kind, its binding layout) decides its answer. A caller that may write
   an id but not read it is refused here, before that read.
8. **The batch, for writing.** `object/write` on every record of that batch. Both lists are made
   from the array that is written.

Then the batch is written and the head is advanced by compare-and-set. If another upgrade moved
the head meanwhile, the winner's installation is read to answer; its snapshot and member records
are demanded first, as in steps 3 and 4.

A wrong `expectedReleaseId` is answered after step 4 with the installed release id, and a replay
of the installed release with the installation and its stored provenance. Both come from the
head, the snapshot and the member records, which that caller was demanded `object/read` on. A
caller without `object/read` on the head is refused at step 2 and one without it on the snapshot
at step 3, before the release id is read.

One refused demand refuses the upgrade. The refused record is not read, and nothing has been
written when the refusal is one of steps 1 to 8.

### One implementation

There is one upgrade, `upgradeManagedProjectReleaseInternal`. The trusted-host
`upgradeManagedProjectRelease` calls it with no demands. The authorized seam makes demands 1 and
2 itself and passes a `demands` object (`read(identities)`, `write(identities)`), which the
upgrade calls before each read round and before the batch. The installation-state reader tells
its caller which records the head leads to through `beforeReachedRead`, and
`ensureInstallationShapes` tells which Shapes it reads through `beforeRead`.

### Cross-installation reuse

The authorized seam refuses `reuseAcrossInstallations: true` with a `TypeError`, after demands 1
and 2 and before any read, and does not forward the option. The owner approved refusing it
initially. Finding candidates means listing the
whole Image and reading every other installation; a caller's grants name records, not an Image.
The trusted-host upgrade keeps the option. No test or lane used it through the authorized seam.

The refusal follows the two head demands, not every demand, because the committed control ("without
`object/write` on the installation head the upgrade is refused before any Image access") and two
witnesses pass the option and expect an `AuthorityError` for a caller that lacks a head grant.
The refusal is static either way and tells nothing about stored state.

### Record ids from the caller's crypto provider

The seam keeps accepting the `crypto` option, and the owner approved demanding `object/write` on
every destination record id the caller selects. An id minted for a new record is demanded for
`object/read` and `object/write` in steps 7 and 8 like any other, so a caller can create a record
only at an id it holds both on. With v0 exact-match grants this is also the only way a caller
that holds grants can pass those steps: ids from the default provider are random and no grant can
name them beforehand. A host can also pass a `require` function that applies its own policy to
new ids.

This is the rule for the destination ids of this seam. The class-scoped `object/create` lane
(ADR 0062, ADR 0067), owner-minted allocation (ADR 0046) and the `object/edge-write` contracts are
separate and unchanged. The upgrade still publishes through `createRecords` and the head
compare-and-set; there is no second persistence path.

## What this establishes, and what it does not

Established, for the authorized upgrade:

- Every record of the target Image that is read was demanded for `object/read` first. This
  covers the reads the upgrade makes through the Image service and the reads the Image service
  makes on itself while it validates the batch and the head write: the record at each batch id,
  each existing record a batch record references, and the Shape of the head. The tests observe
  the first kind at the Image service and both kinds at the backend. The Image's own entry (that
  the Image exists) is read with no demand; it is not an object record.
- Every record written was demanded for `object/write` before the first write.
- The Image is not listed. A record of another installation is read only when it is in the
  reference closure of an installed member target of the caller's own installation, and then it
  is demanded like any other record of that closure.
- The result and every error are made from records the caller was demanded `object/read` on.
  That includes the Image service's refusal of an insert at an occupied id (a version conflict,
  "record already exists with another kind", a binding-layout mismatch): the occupant was
  demanded for reading in step 7. An `AuthorityError` names the refused record: an id held by a
  record the caller could read, or an id minted for this call.

Not established:

- **Atomic publication.** The apply is still two writes: the batch, then the head. When the head
  compare-and-set loses, or a demand is refused while the winner is read, the batch stays in the
  Image, unreachable from the head. The trusted-host upgrade behaves the same.
- **All demands before the first read.** Demands are made round by round, because a round's
  records are only known from the round before. All demands of steps 1 to 8 precede the first
  write; the demands for a winner's records after a lost compare-and-set do not.
- **Squatting.** `createRecords` is insert-only, so an existing record is never overwritten. A
  caller that holds `object/read` and `object/write` on an id that a later operation would derive
  can create a record there. The consequence, found in review and not tested here: a caller with
  those grants on the installation head id of another Project that is not installed yet can mint
  that id as the id of its own snapshot record. Its upgrade succeeds. Every later install of that
  Project then finds an object with the wrong Shape at its head id and fails ("has the wrong
  Shape"), and nothing repairs it. Whether such a grant should exist is the grantor's policy.
- **Change after observation.** A record of a reused closure that changes after it was observed
  is not detected. Only a moved head is. The trusted-host upgrade behaves the same.
- **A designed cross-installation capability.** The option is refused, not replaced.
- **Other seams.** `installManagedProjectRelease` has no authorized seam. Nothing else changed.

## Falsification

`test/managed-upgrade-authority.test.js`. The ten original witnesses hold a caller with
`object/write` on its head only; it is now refused at demand 2, so they cannot tell the later
demands apart. Nine tests added with the repair give the caller grants. They use a wider fixture:
the installation has two members, one changed and one reused by the upgrade, both closure rounds
hold several records, and the batch ids are minted out of canonical order. They observe calls at
the Image service and, because the service reads records on its own account inside
`createRecords`, every record read that reaches the backend. A control shows the backend recorder
sees such a read where the Image-service observer sees none.

The nine: that control; the exact demand sequence of a successful upgrade, each round whole
before its first read, each closure record fetched once; each single missing grant; a caller that
may write an occupied id but not read it; what a caller that may read the installation is told;
a missing Shape; a head moved during the upgrade; the closure reader; and the refusal of
`reuseAcrossInstallations` for a caller holding every grant.

Each guard was removed or weakened in turn and the file run (lab):

| Guard removed or weakened | Tests that went red |
| --- | --- |
| `object/read` demand on the head (step 2) | 8, among them exact grants and the original witnesses "(c) reuseAcrossInstallations never scans the whole Image" and "(c) ... reads no record of another Project's installation" |
| `beforeReachedRead` not passed to the first installation read | 5: exact grants, one missing grant, occupied id, "(a) a caller that may read ... is told the installed release", a head that moved |
| `beforeReachedRead` not passed to the re-read after a lost compare-and-set | 1: "a head that moved during the upgrade is re-read under demands" |
| snapshot demand in the installation-state reader (step 3) | the same 5 |
| member-record demand in the installation-state reader (step 4) | the same 5 |
| member records demanded one at a time, each just before its own read | 4: exact grants, one missing grant, occupied id, (a) |
| Shape read demand (step 5) | 4: exact grants, one missing grant, occupied id, a head that moved |
| Shape creation allowed under demands | 1: "a missing installation Shape is refused, not created" |
| closure read from the Image instead of in demand rounds (step 6) | the same 4 as the Shape read demand |
| closure records demanded one at a time, each just before its own read | those 4 and the closure reader |
| reuse discovery and import preparation read the Image, the rounds still demanded | 1: exact grants (a closure record is fetched more than once) |
| only the reuse discovery reads the Image | 1: exact grants |
| only the import preparation reads the Image | 1: exact grants |
| canonical ordering of a round | 5: exact grants, one missing grant, occupied id, (a), a head that moved |
| batch read demand (step 7) | 4: exact grants, one missing grant, occupied id, a head that moved |
| batch demanded for writing before reading | the same 4 |
| batch write demand (step 8) | 3: exact grants, one missing grant, a head that moved |
| refusal of `reuseAcrossInstallations` | 1: "(c) the authorized upgrade refuses reuseAcrossInstallations before any read" |
| head demanded for reading before writing | 8, among them both controls |
| closure reader serving a record that was not demanded | 1: the closure reader |

After the checks the working tree was byte-identical to before them (`git diff` hash).

The refusal of an undemanded read by the closure reader is not reachable through the seam: the
reuse discovery and the import preparation read nothing outside the demanded closure. It is
tested on the reader directly.

## Consequences

A caller that upgraded with `object/write` on the installation head now also needs `object/read`
on the head, the snapshot, the member records, the three installation Shapes and every record the
installed member targets reach, and `object/read` and `object/write` on every new record id. `test/support/managed-upgrade-grants.js`
computes that set for the tests that upgrade through the seam.
`test/managed-project-upgrade.test.js` and `test/portable-runtime-collaborative.test.js` asserted
that the head grant alone upgrades; they now hold the full set, and the first also asserts that
the head grant alone is refused.

One thing changed for the trusted-host path. The installation-state reader now validates every
member reference of the snapshot before it reads the first member record, because the round has
to be known whole before it is demanded. A snapshot that is corrupt in two ways (a malformed
member reference after a member record that is itself missing or malformed) is now reported as
the malformed reference, where it was reported as the earlier member record. Both are
`ProjectInstallationStateError`. A well-formed installation is read exactly as before.

## Amendment (2026-12-13, bead `lagrange-images-a3hj`): `object/edge-write`, `project/materialize`, and single atomic `publishRecordChangesAtFrontier` publication

This amendment closes the remaining edge-write, creation-admission, and atomicity gaps in
`upgradeManagedProjectReleaseInternal` and `authorizedUpgradeManagedProjectRelease`
(`src/project/managed-installation.js`):

1. **Frontier observation before any read.** `upgradeManagedProjectReleaseInternal` captures
   `expectedFrontier = await images.frontier(targetImageId)` BEFORE reading the installation head,
   snapshot, member records, installation Shapes, or reused member target closures. Any concurrent
   mutation to `targetImageId` (including a reused installed record or the installation head)
   between observation and publication is refused atomically with zero records written.
2. **`object/edge-write` on every non-fresh, non-exempt edge target (step 9).** After steps 1–8
   and before APPLY, every reference held by the planned batch (`plan.recordInputs`, new member
   records, and new snapshot) is enumerated through the single canonical owner
   `addedReferencesOfRecord` / `positionedReferencesOfRecord` (`src/graph/references.js`) and
   classified:
   - unpinned local references to fresh records inserted in THIS SAME atomic publication -> exempt
     (only when committed atomically in the same publication and independently admitted by
     `project/materialize`);
   - fixed installation-representation Shapes (`PROJECT_INSTALLATION_MEMBER_SHAPE_ID` and
     `PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID` in their exact `['shape']` position on installation
     records ONLY; the installation head keeps its existing `PROJECT_INSTALLATION_HEAD_SHAPE_ID`)
     -> infrastructure exempt (unsteerable);
   - a kept member key pointing to the EXACT same target it already held in the current
     installation (`['slot', 'installation-member-target']` position ONLY) -> unchanged
     relationship, exempt;
   - every other reference to an existing record (including new imported records referencing reused
     installed records in all 11 reference positions, a new member key pointing into a reused
     closure, or a kept member key whose target changed) -> demands `object/edge-write`
     (`OBJECT_EDGE_WRITE_OPERATION`) in canonical `(imageId, objectId)` order via
     `requireObjectsInCanonicalOrder` before APPLY.
3. **`project/materialize` on every freshly created record kind/representation (step 10).** Before
   APPLY, every freshly created record in the batch (Shapes, Objects, CodeArtifacts with exact
   `representation`, LexicalEnvironments, Blocks, plus new member and snapshot Objects) is
   admitted via `requireProjectMaterializations` (`project/materialize` on
   `(targetImageId, projectId, kind[, representation])`) in canonical order.
4. **Single atomic publication.** Both `upgradeManagedProjectRelease` and
   `authorizedUpgradeManagedProjectRelease` now publish ALL fresh batch records (`{insert}`) PLUS
   the installation head update (`{update, expectedVersion: existingState.headVersion}`) in ONE
   atomic `GraphImageService.publishRecordChangesAtFrontier(targetImageId, changes, expectedFrontier)`
   call (ADR 0109). There is no second `putObject` transaction and no orphaned batch on head race,
   stale reused record, or mid-transaction backend failure. For authorized callers, non-conflict
   publication failures (`RecordPublicationNotCommittedError`,
   `RecordPublicationOutcomeUnknownError`) are re-raised without backend `cause` text.

Proven by `test/managed-upgrade-edge-authority.test.js`, `test/managed-upgrade-authority.test.js`,
`test/managed-project-upgrade.test.js`, and `test/project-identity-allocation-authority.test.js`.
