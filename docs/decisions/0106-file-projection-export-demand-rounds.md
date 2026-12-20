# ADR 0106: The authorized file-projection export demands every record it reads, in rounds

Status: implemented
Proven by: test/file-projection-export-authority.test.js, test/project-file-projection.test.js

ADR 0105 is the number of a proposed, inactive decision on a draft branch.

## Finding

Bead `lagrange-images-vhr2`. Before this decision, `authorizedExportProjectFileProjection` in
`src/project/file-projection.js`:

1. demanded `object/read` on the Project object and read its descriptor;
2. demanded `object/read` on each direct member target, removing duplicates with a key that joined
   the Image id and the object id with a colon;
3. called the unauthorised export, which read the descriptor a second time and then read, with no
   demand, every record a target reached: a CodeArtifact's `dependencies` and `derivedFrom`
   closure, and for any other target the whole reference closure of the graph-bundle fallback,
   Shapes and other Images included. Their contents went into the exported files.

So a principal holding `object/read` on a Project and on its member targets received the contents
of records it held no grant on. An accepted test encoded that. A member added between the two
descriptor reads was exported with no demand at all. Member targets `('a', 'b:c')` and
`('a:b', 'c')` shared one key, so the second was read without a demand.

The owner's rule: reading a Project or a CodeArtifact does not authorize reading its dependency
closure, even within the same Image. Authority over one record is authority over that record.

### Red witnesses

`test/file-projection-export-authority.test.js`, run against the unchanged export (lab, 9 tests,
9 failed):

```text
not ok  the authorized export demands every record it reads, round by round in canonical order
not ok  the authorized export is refused whole without object/read on img/config-shape
        Missing expected rejection.
not ok  ... on img/dep        Missing expected rejection.
not ok  ... on img/origin     Missing expected rejection.
not ok  ... on img/peer       Missing expected rejection.
not ok  ... on other/far-dep  Missing expected rejection.
not ok  ... on img/leaf       Missing expected rejection.
not ok  member targets that a joined key would confuse are two demands
not ok  a member added while the export is being authorized is neither read nor exported
        record "img"/"late" was read without a demand on it
```

## Decision

The authorized export demands `object/read` in rounds, the rule ADR 0104 set for the Project test
runner.

1. **The Project.** `object/read` on the Project object, before any read. The descriptor is then
   read once. Its member records are the Project's own storage and need no demand of their own
   (ADR 0080).
2. **The member targets.** Every distinct target of the observed descriptor.
3. **What each round references.** Every distinct record that the records of the previous round
   reference and that has not been observed yet. Pinned references are not followed; the export
   does not read them. This repeats until a round finds nothing new.

Within a round, each distinct `(imageId, objectId)` is demanded once, in canonical order over the
raw ids, through `requireObjectsInCanonicalOrder`. The whole round is demanded before any record
of it is read. Identities are compared as pairs; no ids are joined into a key. A record named by
several others is demanded once and read once in these rounds. The Project object is read for
its descriptor in step 1; if a member's closure refers back to it, it is demanded and read again
as a record of that closure, like any other.

The export is then made from the observed descriptor and the observed records only. The
projection reads through an object that serves exactly those records and refuses any other read.
It never returns to storage, so it cannot follow a graph that differs from the one that was
authorized: a member or a reference added meanwhile is neither read nor exported.

One refused demand refuses the whole export. Nothing is returned: no file, manifest, hash,
dependency detail or path. The refused record is never read.

For an export that succeeds, the demand set is the set of records the export reads. An export
that fails after its demands, for example on a referenced record that does not exist, has
demanded and read the rest of that closure first, and names only records the caller holds a
grant on. The CodeArtifact closure and the
graph-bundle fallback both read a target's non-pinned references through `getRecord` and nothing
else, so following `referencesOfRecord` covers both. If a later change made the projection read a
record outside that set, the export would fail instead of reading it.

## Scope

- This is authority to read Image records. Writing the files to a directory
  (`writeProjectFileProjectionToDirectory`) is a host effect with its own caller-side authority;
  the export returns data and writes nothing.
- The unauthorised `exportProjectFileProjection` is unchanged in what it produces. The authorized
  export of a Project equals it for a principal holding every grant.
- The export has no frontier parameter, so it reads no historical records.
- The authorized import and the other authorized Project seams are not changed here.

## Consequences

A principal that exported with grants on the Project and its direct targets now also needs
`object/read` on every record those targets reach: dependencies, `derivedFrom` origins, Shapes,
referenced objects, and records in other Images.

## Alternative not taken

Declaring that `object/read` on a CodeArtifact covers its same-Image closure, and repairing only
the joined key. Rejected by the owner: it makes one grant stand for records the grantor never
named.
