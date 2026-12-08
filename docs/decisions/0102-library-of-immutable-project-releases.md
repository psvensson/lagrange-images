# ADR 0102: Library of immutable Project releases

Status: accepted

## Context and forcing application

ADR 0101 makes native Life and early installable self-development the forcing
applications. A fresh Image needs to discover programs, tools and reusable
libraries, inspect them, select an exact release and install it. Do not equate
an Image (a live persistent world), a working Project, a release, its material,
an installation, and an activated service (ADRs 0073-0076, 0100-0101).

Relevant precedents are the in-image [SqueakMap](https://map.squeak.org/help)
catalog, [Racket catalogs](https://docs.racket-lang.org/pkg/catalog-protocol.html),
[Flatpak](https://docs.flatpak.org/) applications/shared runtimes and restrictive
permissions, [Nix](https://nix.dev/) immutable storage and generations, and
[The Update Framework](https://theupdateframework.io/) secure update metadata.
These are design precedents, not imported runtime dependencies.

The owner-approved adversarial review identified failure modes: publisher
impersonation, equivocation/replay, dependency substitution, unsafe sharing,
authority escalation, stale target observations, state loss and self-bootstrap
deadlock. An application store that also owns executable semantics, trust,
dependency resolution and deployment would amplify these problems.

## Decision 1 — discovery is not installation

Use Library for the user-facing experience, Catalog for discovery. A catalog
lists descriptive entries and exact immutable Project release identities.
Applications, libraries, development tools, datasets, simulations, templates,
services and collections may be useful labels, not distinct executable formats.
A full Image template may require a separate Image-level contract; do not
pretend a Project release is a complete bootable Image.

Five independent identities/facts:
- publisher identity and local permission to publish a particular Project;
- stable Project lineage (opaque projectId, never a display name or URL);
- exact immutable releaseId and linked graph material identity;
- target-specific installation/head and eventually selected service generation;
- descriptive names and version labels, which are not resolution keys.

Do not silently choose a publisher, newest version, first catalog, or substitute
another release. Duplicate exact entries and conflicting publisher bindings
must refuse. Publisher lineage change, key rotation and delegation are explicit
trust-policy operations; no permanent dependence on catalog URL. Exact digest
integrity is not proof of publisher authenticity, safety or authorization.

Keep discovery descriptions separate from executable requirements. Compatibility,
interface, dependency, migration and capability requirements used for admission
must be authenticated and bound to the immutable release or its explicitly
versioned deployment descriptor. Never let a mutable catalog override them.
Never place meaning-required fields in stripped graph metadata (ADR 0074).

## Decision 2 — independently owned responsibilities

- Library discovery/read composition: `src/project/local-library.js`, initially
  a trusted-host semantic model and inspection/view composition only. Object
  Environment owns graphical presentation, user Commands and interaction UX
  (ADR 0058); a future native Library Project may implement browsing, search
  and collections using public semantic operations. Do not expose a raw trusted
  host read to an untrusted agent.
- Project model and release-material linkage owners retain canonical identity,
  validation, profile selection and exact dependency declarations. Discovery
  delegates to them; no second manifest or graph serializer.
- Installation-state owner supplies current installed descriptors. A Library
  view is a projection; no competing installed-status database.
- Managed installation owner owns prepare/admit/publish/upgrade. Graph and
  language owners validate their invariants. No second installer or caller-
  supplied arbitrary prebinding. Actual activation and service lifecycle remain
  Core-owned; authority remains separately enforced.
- Remote trust/acquisition contracts are not implemented by this decision.
  Resolve ownership before adding them. Prefer an established secure-update
  verifier, not custom cryptography/protocol, and bounded host-policy retrieval.
  Logical responsibilities do not imply microservices.

## Decision 3 — safety before an installation command

Initially unknown applications should be offered in a separately authorized
Image; installing here is explicit composition. A separate Image is not a
sandbox by itself, and WASM is not a grant. Capability policy must actually
enforce isolation. Discovery, material acquisition, target graph creation,
execution and activation are independently authorized effects. Signatures,
references, roles and membership grant nothing. No install hooks or automatic
execution. Inspection must not execute foreign/native application code.

Keep exact dependency pairs initially; do not invent a solver. Manifest v1
declares exact dependencies but current managed install does not enforce the
complete admission contract. Require exact satisfiability, explicit incompatible
generation refusal or isolated target, and an admitted plan bound to the
observed target. A hash comparison followed by an unguarded write is not a
concurrency proof; establish actual transactional version/generation protection
at the existing owner, or refuse shared mutable reuse. No name-based binding,
implicit upgrades or bypass of language-owned seals.

Immutable artifacts can be reused by verified content identity. Mutable
application objects are independent by default. Shared executable infrastructure
requires explicit compatible generation binding; a change to that generation
cannot silently change another installed application's semantics. Keep whole-
graph injectivity and alias topology (ADR 0076 amendment, #377). Do not promise
arbitrary simultaneous library versions in one Image; refuse or use another
Image initially.

V1 release manifests and material remain unchanged and closed. Native Life's
successful diagnostic reused 1946 of 2127 records, not bytes or physical cluster
performance; #378 is not managed admission. The semantic-requirement evolution
named in ADR 0075 is separate and must be justified by native portability.
Preserve language-owned globals, class-state and revision guards; do not
restore source IDs or blanket metadata.

## Decision 4 — lifecycle and recovery

Keep available, saved, acquired/verified, installed, locally changed, and active
facts distinct. They are not a single linear state machine. A selected installed
releaseId is a historical installation fact, not a proof of current graph
equality, compatibility or execution. A refresh or removed subscription never
uninstalls, upgrades or activates software. Downloaded release material, user
data, retained generations, shared dependencies and reachable history have
independent lifetimes. Detach is not delete; GC obeys existing reachability and
retention owners. An upgrade requires explicit state/migration policy, not
overwrite/reset; external effects are not undone by graph rollback.

The first Library may be a small native Project. Keep an independent minimal
trusted host/recovery path for acquiring/verifying/installing an exact release
and selecting a known-good version. The Library cannot widen its own authority,
change trust policy or disable the only recovery mechanism. No self-hosting
claim until an isolated candidate self-edit, test, successor installation and
independent recovery are demonstrated.

## Decision 5 — remote catalogs later, safely

Local bootstrap is explicitly operator-supplied trust configuration. Remote
catalogs may be independently hosted/subscribed (official, community,
organization or personal). Before using untrusted distribution, evaluate an
existing TUF implementation: trusted roots/delegation, snapshot consistency,
expiry, rollback/freeze protection, key rotation and authorized publication of
each Project. Bind target digest/length to authenticated metadata and retain
last accepted state. HTTPS alone or a digest alone is insufficient. Offline
or expired metadata is distinct from installed state. No global automatic
discovery, no arbitrary URLs/redirects, credential forwarding, internal-network
retrieval, unbounded payload/decompression or automatic actions. Treat
descriptions as untrusted display/agent data even when signed; not instructions
or executable markup. OCI/ORAS may later carry material, without becoming the
Project or trust owner. Do not build a new package registry first.

## First implemented candidate slice — trusted local discovery

`createLocalReleaseLibrary({publisherBindings, entries})` is a small trusted
host model, not an authenticated catalog wire format. Both inputs are explicit
local operator configuration. Publisher bindings are unique projectId to
publisherId pairs. Entries have exact projectId/releaseId/publisherId plus
name/category display text. A publisher label is a locally asserted association,
not a verified remote identity. No location, version solver, scripts, grant,
requested-capability override or mutable trust setter. Snapshot inputs, keep
opaque identities in maps, sort deterministically, reject duplicate pairs and
unbound or conflicting publishers. No automatic release selection.

`listEntries()` returns the immutable discovery snapshot.
`inspectRelease({projectId, releaseId, release, material})` requires explicit
selection in that snapshot, checks exact manifest identity and delegates linked
material validation to the existing owner. The result is a read-only integrity
inspection, never an install plan, signature verdict, permission or cache
receipt. It supplies actual normalized manifest information, not catalog claims
about dependencies. No execution or acquisition.

`read({images, targetImageId})` derives a view from the actual
`listManagedProjectInstallations` owner, including installed Projects not present
in the catalog. For each discovery entry report the selected installed releaseId
(or null) and exact equality only. No live-integrity/active claim. Rebuilding the
local catalog does not change installed state. This uses a trusted Image read
facade; no public authorization seam or remote persistence is added.

The focused witness in `test/local-release-library.test.js` covers exact selection
and material tampering using the frozen Life source-package fixture (not native
Life deployment), conflicting publishers, duplicate exact identities, display
name collisions, immutable snapshots, and real managed installation descriptors
in a mock backend. The test's direct trusted installation is a setup operation,
not Library admission. No local cache, network, durable catalog subscription,
installation, activation, self-edit, or real cluster proof is claimed.

## Work ordering and falsification

Beads is authoritative for the tasks, dependencies and receipts:
`lagrange-images-iqzv` local discovery, `1emy` managed admission,
`v9sl` external-input identity hardening, `92s0` native Library self-use,
`vy35` remote trust/acquisition. Native editable portability (`mr65`) and
original real Life acceptance (`0pxf.4`) retain their scope and priority.
Do not gate the read-only local discovery experiment on all future features.

Before public installation/distribution, preserve tests at existing owners:
two publishers claim the same lineage; exact release mismatch/tamper; missing
or conflicting dependency; target mutation between review and publication;
distinct mutable state with shared infrastructure; interrupted retrieval;
denied authority; subscription removal preserves installs; local modification
not reported as pristine; failed self-upgrade recoverable; replay/expiry/
malicious metadata. Source inspection identified delimiter-joined identity keys
and externally influenced plain-object map keys; reproduce and repair those
specific cases, do not claim remote safety before verification. Installed list
currently scans Image objects; measure before adding an index, and any index
must remain a rebuildable projection.

Next forcing witness: use the local Library to inspect an actual native Life
release, obtain an admitted exact dependency/target plan, install and explicitly
activate via existing owners, then publish and discover a verified successor.
Build only the needed native tooling around that loop. Defer version solving,
automatic upgrades, public marketplace, peer-to-peer transport and broad
service automation. Hosted/local/adapter/real-cluster evidence remain distinct.
