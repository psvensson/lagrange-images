# ADR 0101: Life first, with early installable self-development

Status: accepted

## Context

ADR 0100 shifts the overall direction toward useful distributed image worlds.
Its decision-workload example is valuable later, but the owner clarified that the
existing Life application should remain the first application we qualify, and that
development of the Images environment inside itself through installable services
should start as soon as possible. This decision refines the sequencing in ADR 0100
sections 1 and 4; all its architectural, evidence and authority constraints remain.

Life is already an independently authored, native-imported application with a
frozen oracle and recovered release. The real shared-server M6 acceptance remains
open under `lagrange-images-0pxf.4`. Its held candidates are not evidence of
a passing distributed application. Object Environment has separately demonstrated
an authorized source-cluster YAXO editing journey and an image read service; those
are useful bootstrap clients, not Life acceptance or managed service deployment.

At the reviewed Core source `6d33210fcc9054438017ebddfdec8370de38592c`,
[the deployment contract](https://github.com/psvensson/lagrange/blob/6d33210fcc9054438017ebddfdec8370de38592c/architecture/minimal-deployment-surface.md)
and [capability inventory](https://github.com/psvensson/lagrange/blob/6d33210fcc9054438017ebddfdec8370de38592c/docs/current-capabilities-and-limitations.md)
identify genuine managed WASI request/call Components, create-only immutable Bindings,
and unsupported managed OCI activation. Images has a Node-independent portable
composition root, but that alone does not establish a working managed Component
host, database/transaction capability, or principal transport.

## Decision

### 1. Life is the first acceptance application

Finish the unchanged M5/M6 Life journey before starting another business
application vertical. Reconcile held PRs #316/#321/#324 and the existing Beads;
use the existing bounded M6 profile and the exact frozen Life release, first-write
and S0/S1/S2 assertions, original budgets and cleanup rules. Pin a Core dependency
with applicable upstream evidence. A public round-trip and measured installation
stage should discriminate the cause before another complete shared-server run.
No new Life-specific installer, cluster protocol, or lowered replication target.

Once the existing witness is sound, use Life as the first installed application
whose named operation is exposed through a real Lagrange Artifact/Binding/Cell
path. Preserve the independently authored model and oracle. A wrapper is allowed
only to compose existing public execution/authority operations; it must not
reimplement Life in a different runtime. Continue actual restart and multi-host
qualification separately, retaining the source/package/topology distinctions.

### 2. Start a self-use vertical now, not after broad distributed qualification

In parallel with the Life repair, use Images Projects to author a small
development tool for the existing environment. The first tool should do useful
work on Life: inspect its Project, select a method or test case, run a bounded
test, and present an evidence summary. Start with an ordinary Project and
native method/Block logic plus already available authorized semantic APIs. The
existing Object Environment client, renderer and its authorized image service
are a bootstrap surface; a headless client supplies a reproducible proof.

Do not simply wrap GitHub or another IDE and call that self-hosting. The tool's
application behavior, state, tests, history and release should be ordinary
image material. The first self-development witness should:

1. Install a closed, immutable tool Project release in a fresh target and recover
   its target identity through the existing managed installation owner.
2. Use the tool to inspect Life and report its independently known test outcome.
3. Inspect the tool's own native method/source and obtain a version-aware
   observation. In an isolated candidate, change one observable tool behavior
   (for example, its test-summary calculation).
4. Run independent existing tests plus a test of the changed tool. Show that the
   running original and Life state were not silently modified; deny an
   unauthorized or stale replacement through the existing authorized APIs.
5. Capture and install the verified successor as an explicitly selected version,
   reopen/recover it, and use that tool for the next small real development change.

The single-user trusted bootstrap may initially run locally against existing
runtime seams while the service boundary is being qualified. Label local and
adapter evidence honestly. No waiting for feature-complete collaboration,
complete language compatibility or a commercial decision product. Do not fork
the runtime/compiler to get this witness to work.

### 3. Installable services are a forcing constraint, not a new deployment model

Use ordinary managed Project releases for graph material and Lagrange's real
Artifact/Binding/Cell contract for service invocation. These are separate
acceptance boundaries. The target is a reusable Images engine with a small
authorized operation surface, serving both Life and the development tool without
a distinct complete VM per application. Determine the single cross-project
interaction owner and a compatible public invocation world before implementing
the boundary. Begin with a read-only named operation, then add the smallest
candidate mutation required by the self-use witness.

First falsify or prove that the existing portable runtime can be composed in a
supported managed WASI Component host, including canonical Values, real
authorized backend reads, capability and principal mapping, resource budgets,
and required crypto/execution facilities. Node independence is not WASI
compatibility; the nested image-native WASM lane, transactional effects and
provider dependencies require their own proofs. Existing externally hosted
Images/OE services remain an explicit bootstrap path, not a managed Cell claim.
If the managed host cannot satisfy a necessary public capability, record that
gap at its owner rather than exposing private Core internals, adding a new RPC
or scheduling system, or silently assuming managed OCI support.

The first managed-service proof must actually install an immutable Artifact,
declare a Binding, admit a genuine ready Cell and invoke the named operation
with Core-authenticated authority. Keep table access policies distinct from
Images object/method authorization. A project/release identifier, a Service
identity or a reference never conveys authority. No arbitrary eval, shell,
code upload, broad service installation or grant APIs on this surface.

Current Core Binding create-only semantics preclude a claim of in-place service
replacement. Use distinct immutable candidates and an explicit authorized
selection/quiescent transition until the owning lifecycle contract supports
something stronger. Graph upgrade, running engine upgrade and application
activation are different effects. Retain the old working tool and an external
recovery/bootstrap client. A failed self-edit must not strand the only means
of repairing the environment.

### 4. Stop after the first real self-edit; expand from observed pressure

The existing experimental decision oracle and native witness are preserved,
not promoted or discarded. Resume them when the installable development loop
is usable, or when they expose a specific missing semantic required by that loop.
They do not gate Life or self-development. Build only tools the development
process actually uses. More language runtimes, a universal IDE, a general
agent host and a replacement for Git/CI/Beads are not prerequisites.

Keep Beads as authoritative active work/dependency state; GitHub review and
exact-head CI remain publication gates. Project-based notes, tests and evidence
may be used without creating a competing task queue or granting the environment
unreviewed control over its own bootstrap. A later migration of those external
authorities requires its own explicit decision and proof.

## Ownership and proof discipline

ADR 0058: Images owns image, language, execution and Project semantics; Object
Environment owns human commands, presentation and rendering. ADR 0092: Core
owns routing, runtime lifecycle and physical placement. Lagrange AI remains the
peer model/agent integration owner. No changes to these boundaries are adopted.
Use existing public seams; update the ownership registry before adding any new
interaction owner.

Prefer reserved lab workers for heavy development, the unchanged Life acceptance
and integration measurements; preserve resource/thermal gates, source identity,
proof scope and failure evidence. No hosted probe or local adapter result stands
in for physical cluster proof. The first self-use experiments must remain
small and falsifiable, not trigger a broad platform expansion.

This ADR is an accepted priority/acceptance direction only. It does not assert
that the managed Images engine, service installation, online upgrade, or complete
self-development journey is already implemented.
