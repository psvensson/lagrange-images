# Roadmap

This roadmap is deliberately limited to **image/Project semantics, language/execution and generic graph primitives**. Graphical presentation and human-facing collaboration UX live in [Lagrange Object Environment](https://github.com/psvensson/lagrange-object-environment); see [object-environment-boundary.md](object-environment-boundary.md) and ADR 0058.

The ordering is by architectural pressure, not language popularity. Completed implementation detail belongs in the ADRs and tests; this file preserves the remaining frontier.

## Next strategic phase — useful distributed application worlds

[ADR 0100](decisions/0100-application-driven-distributed-image-worlds.md) records the application-driven direction. [ADR 0101](decisions/0101-life-first-installable-self-development.md) refines its sequencing: Life first, with early installable self-development as the next forcing consumer.

The next phase changes the **overall** priority from widening the substrate to proving useful
applications that combine durable objects, executable behavior, distributed computation, live
evolution and human/agent collaboration. ADR 0085 remains the language-convergence decision;
Cuis remains the first independently authored native-import forcing path and a regression
witness. It is not a mandate to exhaust Cuis compatibility before using the platform.

The intended outcome is an application that can be installed, operated, inspected, changed and
recovered without reconstructing its identity or state. The same application must be useful to
ordinary programmatic clients, humans through Object Environment, and authorized agents through
public semantic operations. The underlying capabilities must remain language- and UI-neutral
where their semantics genuinely are. No new runtime or wire contract is adopted by this roadmap.

### Evidence boundary at the start of this phase

Keep evidence levels separate:

- Mock and neutral/WASM differential tests establish semantic behavior, not durability.
- Independent SQLite-backed `LagrangeBackend` runtimes establish adapter semantics, process
  restart, graph relocation and simulated compute-near-object behavior, not a physical
  Lagrange cluster's routing, replication, availability or recovery.
- Real public-package transaction/kernel and shared-server integration witnesses must state
  their exact dependency, configuration and observed acceptance boundary. Two Images
  runtimes attached to one server do not establish independently routed multi-node execution.
- A source checkout, a published package, a multi-process single-host cluster and a physical
  multi-host cluster are distinct proof environments. Do not promote results between them.
- Managed Project installation/upgrade inside an Image is not activation, rollout or
  rollback of a Lagrange service. Graph history is not replay of arbitrary external effects,
  and compiler resumption is not durable recovery of a suspended activation.

The detailed earlier milestones below preserve their actual witnesses and remain regression
requirements. Their checked items are not a production-readiness declaration. The first
unresolved real shared-server Life witness is tracked by `lagrange-images-0pxf.4` (see
[ADR 0092](decisions/0092-object-residency-placement-and-remote-resolution-owners.md) and
[runbook](runbook.md)); reconcile held PRs
[#316](https://github.com/psvensson/lagrange-images/pull/316),
[#321](https://github.com/psvensson/lagrange-images/pull/321) and
[#324](https://github.com/psvensson/lagrange-images/pull/324)
against current main and applicable upstream evidence, rather than blindly rebasing,
merging or duplicating them.

### First forcing application — unchanged Life, then the environment itself

Retain the existing Life native-import/recovered-release oracle. Close its real
shared-server acceptance first; do not make a new business application a
prerequisite. Extend it to a genuinely installed, callable application using a
reusable Images engine through the supported public Core deployment boundary.

Begin a small self-development Project immediately in parallel with that repair:
use the existing Object Environment and public Images APIs to inspect Life and
run its tests, then use an installable tool to inspect and change its own native
behavior in an isolated candidate. Prove capture, installation, recovery and a
version-aware self-edit before broadening it. The initial local bootstrap is
explicitly distinct from managed Core service acceptance.

The separate decision-workload experiments are retained, but are no longer the
first application vertical or a dependency of Life/self-use. Revisit them after
the first useful self-development loop, or on concrete shared semantic pressure.

### Early Library — discover and inspect installable Projects

[ADR 0102](decisions/0102-library-of-immutable-project-releases.md) adds an early
Library of immutable releases as a forcing tool for Life and self-development.
Begin with a trusted local catalog and exact-release inspection, using existing
release validation and installed descriptors. No automatic installation, upgrade
or execution; no competing manifest or task tracker. Managed admission must
prove exact dependency and target-generation compatibility, preserve independent
mutable state, and enforce existing authority. A separate Image is not by itself
a sandbox. Make the Library a native tool only after this loop is usable, retaining
independent recovery. Federated authenticated catalogs and bounded acquisition
follow; reuse established secure-update protocols rather than inventing one.
The original Life critical path is unchanged; Beads owns task ordering.

### Priority 1 — real Lagrange integration and distributed proof (~35% of effort)

**First unblock the existing vertical.** Use the exact recovered Life release and original
oracle, the public backend contract and the existing diagnostic ladder. Pin a current,
applicable Core revision; use the bounded public write round-trip and phase instrumentation
before attempting the full shared-server witness. Preserve existing semantic assertions,
time budgets and topology facts. Classify upstream failures at their owner and record a
source-bound reproducer/dependency; Images must not become a second Core qualification system.

Then prove actual Core-backed restart/recovery and independently routed, multi-host invocation
using Lagrange's public distributed invocation and host capabilities. The Images locator,
placement-intent and remote-resolution owners remain responsible for logical graph semantics,
not physical partition placement, replication, transport, service admission or scheduling.
Reuse the Core-owned Call Cell and supported WASI Component interfaces; native OCI
activation remains a future provider until qualified at its owner. No Images RPC
network, duplicate cluster locator, or second retry policy.

**Acceptance pressure:** demonstrate the same frozen result and stable ObjectRefs through
local execution, real shared-server sessions, then actual multi-host execution and restart.
Exercise interrupted work, lost acknowledgments and duplicate invocation with owner-defined
idempotency/failure semantics; do not infer exactly-once effects from retries. Include denial
and revocation checks. For Life and subsequent measured workloads, compare local versus placed/batched
execution at increasing data size/concurrency and available host counts; measure useful
throughput, p50/p99, CPU, bytes transferred, storage/history amplification and recovery.
Record physical versus modeled host topology, version identities and oracle results.
Require bounded semantic work near the data, not a network RPC per object message.
If the placement overhead does not improve the chosen workload, keep work local and report
the negative result rather than hiding it. Scale only on measured pressure.

### Priority 2 — deployable Life and development tools (~20%)

Connect an immutable, verified Project release to an explicitly admitted Lagrange application
Binding with a compatible, reusable Images execution engine. The existing managed Project
installation/upgrade owner handles graph materialization, release identity and target
mapping. Lagrange owns engine/service provisioning, Binding admission, invocation, lifecycle
and deployment transitions. The first managed engine witness is one read-only operation over
Life. Prove the existing portable runtime and required public capabilities in a supported
managed WASI host; do not assume Node independence establishes Component compatibility or
that managed OCI activation exists. Use distinct immutable Binding candidates under the
current create-only contract; no implied service replacement or online upgrade. A new cross-repository interaction must have a single named owner
and a reviewed public contract before implementation; see [Lagrange integration](lagrange-integration.md).

**Acceptance pressure:** a headless client invokes a named, typed operation from a selected
release via Core's supported public application path, without embedding a full VM per
application. Install/retry, incompatible engine version, unauthorized invocation, partial
deployment and process replacement have explicit outcomes. Prove a second application can
reuse the engine while preserving authorization and state isolation; do not infer tenancy
from application namespace labels. Start with one operation and one supported deployment
mode, then address versioned activation/rollback under Priority 4. A Project ref or release
must never confer authority.

### Priority 3 — self-development and semantic programming for humans and agents (~20%)

Build outward from existing authorized read, version-aware replacement, execution inspection,
Project/test and graph/history APIs. The first consumer is the environment's own installable development tool. It should
inspect Life and run its tests, then complete a bounded change to its own behavior
through semantic operations, without needing private imports, raw database access,
a shell, or blanket authority. Keep a working bootstrap/recovery client and use
an isolated candidate so a failed self-edit cannot disable the environment. Provide bounded discovery (including
actual method dependencies and explicitly qualified dynamic-send uncertainty), typed and
paginated descriptions, revision-pinned reads, explicit conflict results and useful execution
diagnostics. Distinguish declared, inferred and observed relationships.

Images owns the canonical semantic operations and their authorization at the existing owner
boundaries. Object Environment owns human presentations, commands and collaboration UX.
[Lagrange AI](https://github.com/psvensson/lagrange-ai) is a peer service, not an Images
runtime: it owns model-facing/agent integration, and its MCP adapter may consume the same
public operations as other clients. Do not duplicate MCP protocol/session management in
Images, build a general agent host here, or tie an agent's identity to a database partition.

**Acceptance pressure:** a restricted agent or deterministic test client discovers a rule and
its relevant context, examines a failing case and execution trace, reads an expected revision,
forks or isolates a candidate, proposes a method change, runs bounded tests, compares the
results with the oracle, and produces durable evidence for a reviewer. No direct production
mutation by default: publication is a separate authorized operation. Denied objects, guessed
refs, stale writes, concurrent conflicting edits, cancelled work and malicious instructions
in stored data must not expand authority or bypass approval. Reuse normal conflict/branch
semantics; do not add agent-specific copies. Start read-only, then enable only the smallest
candidate mutation needed. Evaluate the semantic path against a file/API-based baseline
on correctness, task completion, information retrieved, cost and operator effort; expand
only if it is useful.

### Priority 4 — safe live application evolution (~15%)

Advance the existing immutable method revisions, Shape migration, managed Project upgrade and
graph/frontier semantics into one coherent running-application transition. Define a scoped
revision/activation contract so that in-flight and new calls cannot accidentally mix
incompatible method, dependency and data-layout versions. Keep stable object identity and
explicit migration preconditions. Separate evaluation on historical data, candidate
publication, activation, schema migration and recovery; none imply the others.

**Acceptance pressure:** evaluate two rule versions over the same pinned corpus, attribute
answers to the exact rule/artifact, input frontier or explicit input material, relevant
configuration and external-effect policy, and publish the approved candidate while concurrent
calls continue under a documented compatibility contract. Prove stale and divergent changes
are refused, a failed or interrupted migration is recoverable, and restart resolves the
committed version rather than guessing. Specify whether old behavior can still run, how
in-flight invocations finish, and what rollback can actually restore. Never promise reversal
of committed external effects, arbitrary time travel, or lossless downgrade of incompatible
data. If safe online activation is not yet possible, use a measured, explicit quiescent
transition instead of concealing the limitation.

### Priority 5 — application-driven language and platform refinement (~10%)

Maintain the Cuis native import path and its real oracle, the native Common Lisp and Rust/
foreign-component paths, and neutral/WASM agreement. Add language/library/ABI features,
compiler improvements, indexed queries, batching or cache changes only when the forcing
application, existing compatibility witness or a demonstrated consumer exposes the missing
semantic or measured bottleneck. Prefer reusing existing mature external toolchains and
proven owners. Do not treat general Smalltalk or Common Lisp completeness as a milestone
for application delivery.

### Early self-use and later collaboration

Begin using ordinary Images Projects now for a real development activity (Life
inspection, executable tests and review evidence), rather than postponing self-use
until the platform is finished. Capture/install the tool as an immutable Project,
then invoke its named operation through the actual supported Core service path.
Use the tool to change one of its own native methods in an isolated candidate,
verify it, select/install the successor explicitly and reopen it. The initial
bootstrap can remain external; the application's behavior and state should live
in the image. No arbitrary eval or deployment privileges. Retain a working tool
and recovery client outside the candidate being edited.

Once the single-candidate workflow is sound, extend it to multiple humans and agents
working on isolated named frontiers with explicit conflicting revisions, review evidence,
authorized merges and recovery from stale observations. Git remains a projection/interop
path; existing Beads, GitHub review, CI and release authorities are not displaced by
self-use. Do not rewrite the Images runtime in itself or build a general IDE.

### Sequencing and stop conditions

The percentages above are indicative allocation of effort, not deadlines or quotas.
Real Life integration is the critical path. A minimal installable-tool Project,
read-only semantic client and managed-host compatibility investigation may proceed
independently against pinned existing seams while Life is repaired; their SQLite/local
evidence stays local. The decision workload is not on the critical path.
Do not proceed to remote service claims before Core qualification, or to live production
mutation before version-aware admission, authority and failure behavior are established.
The first complete vertical is more important than a broad feature inventory.

Before each slice, identify the actual consumer and falsifiable acceptance, name the existing
subsystem and interaction owners, and create/reconcile the relevant Beads with dependencies.
Beads is the authoritative work graph; this roadmap is not a parallel task queue. Preserve
exact-head CI, required real integration, resource/thermal gates and original failure
receipts. No new authority model, deployment controller, arbitrary language runtime, or
speculative universal distributed-object abstraction is authorized by this strategy.
Resume parked horizontal work only when a named consumer, failing witness or measured
bottleneck changes its premise.

### Deferred forcing workload — a live, distributed decision workload

After the first self-development loop, consider a deliberately small, headless application to drive a later vertical: a versioned
decision workload over many domain records, with executable rules, independently checkable
answers, a historical case corpus, candidate rule revisions and an explicit publication step.
Start with deterministic eligibility or allocation rules, including a real cross-record
constraint and observable mutation; a synthetic dataset is acceptable for engineering
qualification, not for proving customer demand. Retain Life as the unchanged-import witness
rather than modifying it into this new application.

Represent rules, application state, test cases, evidence and notes using existing Project and
image graph semantics. Keep large tabular datasets in Lagrange's natural storage model when
that is more appropriate; an Image may refer to them through explicit, authorized interfaces.
Do not materialize every database row as an image object or introduce a decision-specific
record kind. Freeze the corpus, input/answer oracle, workload, comparison baseline and
measurement protocol before optimization. Establish a conventional Core-only baseline so that
the value and overhead of Images can be measured separately from Core's distributed execution.

A successful vertical should allow an operator to install the application, evaluate decisions
near their data, inspect a problematic decision, propose a changed rule, test that rule on a
bounded historical corpus, compare results, approve a revision, and observe new decisions
without losing existing object identity or confusing old and new behavior. A restart and a
failure during publication must leave a truthful and recoverable outcome. The same semantics
should be usable headlessly and eventually through Object Environment and an agent client.

This is an engineering forcing application, not a commitment to a commercial decision product
or a claim that Images must underlie every Lagrange application. Validate the use case against
real users, existing products and actual change/evaluation costs before broadening it into a
product. If a smaller or more credible real workload exposes the same pressures, change the
forcing application explicitly with evidence rather than building speculative facilities.

## Primary convergence directive

ADR 0085 makes **progressive native import of an existing application** the main language-convergence path.

The platform has enough horizontal proof. Do not spend roadmap time accumulating additional foreign-runtime, package-depth or language-spike demonstrations unless they advance the retained native-import witness, a prioritized application vertical above, or expose a concrete generic owner required by one of them.

Cuis is the first forcing ecosystem:

```text
existing Cuis application
        |
        v
source/package graph + real Cuis semantics
        |
        v
canonical semantic import
        |
        v
native Classes / Shapes / methods / Blocks / roots
        |
        v
lagrange-code -> Lagrange WASM
        |
        v
Lagrange objects / storage / history / placement
```

OpenSmalltalkVM remains importer/toolchain, semantic oracle and explicit foreign-service escape hatch. It is **not** an automatic fallback executor for unsupported native import.

See [native-import.md](native-import.md) for the current model and ADR 0085 for the decision.

## Current foundation

The substrate already proves:

- stable language-neutral Value/ref/Shape/object identity and history;
- atomic current-state + history mutation through the backend transaction contract;
- public Lagrange durable backend and restart-compatible mapping;
- CodeArtifacts, LexicalEnvironments, Blocks and language-owned dispatch;
- a substantial Symmetric Smalltalk object/class/kernel/library model;
- neutral + hybrid resumable Lagrange-WASM execution;
- explicit artifact dependency/provenance graphs and toolchain providers;
- real Cargo/rustc closed-input builds in digest-pinned OCI;
- raw/callable/Component WASM lanes with structured interface values;
- transient execution authority and authorized object read/mutation/creation/observation lanes;
- real OpenSmalltalkVM/Cuis runtime, toolchain and multi-package dependency proofs;
- deterministic Cuis package/class/method semantic export and ordinary-object materialization;
- real SBCL through the unchanged generic foreign-runtime contracts (ADR 0084);
- mixed native/foreign-WASM/live-runtime composition;
- durable Project working state, portable releases and managed install/restart recovery;
- Node-independent portable runtime closure and public Object Environment bindings.

## 1. Symmetric Smalltalk substrate

Keep language work here when it is language semantics or execution substrate rather than editor/REPL UX. Under ADR 0085, preserve the native-import path; broaden the language under pressure from imported Cuis code or the prioritized application vertical above.

Next pressures:

- [ ] primitive-backed methods only where M1-M5 imported code requires them;
- [ ] broaden the standard image only from real imported library/application pressure;
- [x] debugger-grade activation/resumption metadata without putting debugger UI here (`ACTIVATION_STACK_REPORT_V1`, `CONDITION_INSPECTION_REPORT_V1`, `captureActivationStackReport`, `captureConditionAndStackReport`, `listAvailableRestarts`, `invokeCapturedRestart`, and `authorizedInspectExecutionCondition` in `src/execution/debug-inspect.js`, proven across Symmetric Smalltalk and in-image Common Lisp in `test/polyglot-debug-inspect.test.js`);
- [x] preserve the current owner boundaries for classes, Shapes, method dictionaries, instance/class state, namespaces and object residency as native import begins using them (`classProvenance`, `methodProvenance`, and `methodSource` in `src/language/smalltalk-class-builder.js`, `retainSource`/`retainProvenance` in `src/language/cuis-native-import.js` and `src/language/smalltalk-authorized-import.js`, and upstream `msgpack-smalltalk` `bin8`/`bin16`/`bin32` `ByteArray`, `readFixRaw:`, and external `ReadStream`/`WriteStream` entry points in `src/language/smalltalk-msgpack-fixture.js`, proven in `test/smalltalk-authorized-browse.test.js` and `test/smalltalk-msgpack-authentic.test.js`).

Already established foundations include cascades, collection/species conventions, nested namespaces (ADR 0061) and transient-to-durable object residency/promotion (ADR 0060).

The REPL, source browser, inspector and debugger presentation belong in Lagrange Object Environment; this repository exposes the semantic/compiler/execution APIs they need.

The first of those is delivered: `authorizedDescribeSmalltalkClass` / `authorizedDescribeSmalltalkMethod` (ADR 0087, ADR 0096, [seams](seams.md#authorized-native-smalltalk-browsing)) let a class or method browser read ordinary native facts under independent Class `object/read` and exact logical-position `smalltalk-method/read` checks, with a Cuis-imported class browsing exactly as an ordinary native one. The method-position resource is nameable from `{imageId, Class/Metaclass, selector}` before the current immutable Block is known and remains stable across replacements; direct Block reads still require Block `object/read`. When `retainSource: true` and/or `retainProvenance: true` (or explicit `source`/`category`/`provenance` on class/method declarations) are provided, `methodSource`, `classProvenance`, and `methodProvenance` surface durable, revision-bound method source and `{package, category, file}` provenance; otherwise `source` and `provenance` remain `null`.

## 2. Callable Component and authority refinements

The structured foreign/component boundary is functionally closed for current needs. Keep only refinements with concrete application pressure:

- [x] per-call resource reads once async-capable host imports work (`snapshotAsync()`, `refresh()`, and `perCallRead: true` on `createPreboundImageResourceProvider` in `src/callable/image-resource-provider.js`, performing a live `require(demand)` check and fresh `images.getObject` read per call while preserving synchronous `snapshot()` compatibility, proven in `test/callable-authority-refinements.test.js`);
- [x] async foreign callbacks/effects only through explicit contracts, including delegated/attenuated authority semantics (`allowedOperations`, `allowedResources`, `attenuateDemand`, `asyncEffects`, and `UndeclaredAsyncHostEffectError` in `src/callable/host-import-registry.js` and `hostImportPolicies` in `src/callable/wasm-component-binding.js`, narrowing `require` per declared host import specifier while keeping `provider` input strictly `{require}`, proven in `test/callable-authority-refinements.test.js`);
- [x] reusable foreign Component instance/reset contracts only if measurements justify them (`WASM_COMPONENT_INSTANCE_REUSE_NONE`, `WASM_COMPONENT_INSTANCE_REUSE_RESET_V1 = 'stateless-reset-v1'`, `ComponentInstanceResetContractError`, and `poolStats` in `src/wasm/jco-component-runtime.js` and `src/callable/wasm-component-binding.js`, rebinding host imports per activation via an ephemeral proxy holder, enforcing an explicit `lagrange-reset`/`reset` export, and evicting on trap or missing reset, proven in `test/callable-authority-refinements.test.js`);
- [x] per-call authority transport for long-lived foreign runtimes when an explicit foreign service requires it (`FOREIGN_RUNTIME_CALL_OPERATION`, `FOREIGN_RUNTIME_RESOURCE_V0`, `foreignRuntimeCallResource`, and `parseForeignRuntimeCallResource` in `src/authority/object-resource.js`, `ExpiredForeignRuntimeCallAuthorityError` and call-scoped `context.require` in `src/foreign-runtime/service.js`, and `requireCallAuthority`/`transportCallAuthority` in `src/callable/foreign-runtime-binding.js` and `src/foreign-runtime/callable-executor.js`, proven in `test/callable-authority-refinements.test.js`).

The portable graphics capability boundary remains an Object Environment concern as recorded in ADR 0063 and the environment repository. Images stays renderer-agnostic.

Do not put principals, grants or cached authorization decisions into durable artifacts, refs or resource handles.

## 3. Image-native Lagrange WASM

The hybrid tail/resumable execution model is established. Optimize only under measured native-application pressure:

- [x] tighter live-Value-handle analysis at suspension points (`collectFreePlanVariables` and `analyzeLivePlanVariables` in `src/wasm/group-optimizations.js`, wired into `src/wasm/resumable-compiler.js` and `src/wasm/resumable-compiler-v2.js` to eliminate dead Value handles from `savedValues` at each suspension point, proven in `test/wasm-group-optimizations.test.js`);
- [x] module-size/budget splitting of logical compilation groups (`partitionCompilationGroupByBudget` and `WasmModuleBudgetExceededError` in `src/wasm/group-optimizations.js`, wired into `installWasmBlockTree` and `installWasmV1BlockTree` via `moduleBudget: {maxMembersPerModule, maxByteBudget}` to split large compilation groups into bounded `wasm-module/v2` shards, proven in `test/wasm-group-optimizations.test.js`);
- [x] direct optimized calls between entries in one shared module (`planIntraModuleDirectCalls` in `src/wasm/group-optimizations.js` and native WebAssembly `call` `0x10 <funcIdx>` emission in `src/wasm/compiler-v1.js` and `src/wasm/resumable-compiler-v2.js` for intra-module sibling calls, proven in `test/wasm-group-optimizations.test.js`);
- [x] condition/exception unwinding across suspension points (`runUnwindProtection` in `src/execution/conditions.js` running `ensure:`/`ifCurtailed:`/`unwind-protect` cleanups uninterruptibly across WASM suspension and cancellation unwinds, proven in `test/conditions.test.js` and `test/activation-cancellation-resumption.test.js`);
- [x] debugger activation/resumption metadata (`updateActivationFrameWasmState`, `snapshotWasmResumptions`, and `executionLane`/`wasmState`/`suspensionCount`/`resumedCount`/`lastSuspension` in `src/execution/conditions.js` and `src/execution/debug-inspect.js`, proven in `test/activation-cancellation-resumption.test.js`);
- [x] optimized/non-materialized closure representations (`analyzeClosureEscape` and `optimizeNonEscapingClosures` in `src/wasm/group-optimizations.js`, inlining non-escaping inline Block applications and single-assignment local Block bindings to eliminate closure materialization and host apply round-trips, proven in `test/wasm-group-optimizations.test.js`);
- [x] explicit cancellation semantics for suspended activations (`ActivationCancelledError` and `AbortSignal` propagation across `ActivationExecutor.execute`, neutral-expression evaluation, Smalltalk loops, and WASM suspension/resumption loops with clean WASM instance retirement, proven in `test/activation-cancellation-resumption.test.js`).

Do not conflate compiler-generated resumption with durable continuation state, retry or distributed recovery.

## 4. Cuis progressive native import

This is the primary language roadmap. Milestones are ordered and should be treated as irreversible movement toward native execution/storage rather than independent proofs.

### M1 — native class import

Starting from the frozen `smalltalk/cuis-semantic-export-v1` identity contract and its native-class declaration successor `smalltalk/cuis-semantic-export-v2` (ADRs 0072 and 0085):

- [x] extend the canonical export with ordered locally declared instance-variable names under v2, keeping v1 frozen; the M1 fixture requires no class-side layout facts;
- [x] add the Cuis native-import adapter that routes class declarations through the existing native Smalltalk class/Shape/state owners;
- [x] import an unchanged multi-class Cuis package as executable native classes/metaclasses;
- [x] instantiate an imported class as an ordinary Lagrange object with durable native slots;
- [x] prove no OpenSmalltalkVM participates after import in construction or slot access.

`CuisExportClass`/`CuisExportMethod` remain inspection/proof representations. They are not the executable native-import destination.

### M2 — native method compilation

- [x] translate/compile imported Cuis method source through the existing Smalltalk semantic compiler;
- [x] install imported methods as ordinary native methods/Blocks in ordinary native method dictionaries;
- [x] execute an imported create -> mutate -> read behavior through native dispatch and Lagrange WASM;
- [x] make unsupported semantics explicit import/compile failures; no silent live-Cuis fallback.

M2 deliberately stopped before method replacement. ADR 0086 completes the separate native
method-history proof between M2 and M3:

- [x] real Cuis A import -> exact A replay -> changed B import -> exact B replay;
- [x] Class/Metaclass + selector remains the logical position while B receives new immutable native
  semantic/Block/`wasm-function/v2` identities;
- [x] only the native MethodDictionary binding/version advances, exactly once for B;
- [x] identical concurrent B converges and divergent C wins visibly without overwrite or backend
  conflict leakage;
- [x] the importer owns no previous-source/revision table and Project tokens do not participate.

### M3 — Cuis compatibility-library closure

The pressure source is fixed: the pinned upstream Cuis JSON package that the integration setup
already downloads, imported through the existing canonical export and native import adapter. The
acceptance target is one behavior of its own public protocol — `Json render: <native integer>` —
executing entirely natively after Cuis is gone, not "all of JSON imports". Every compatibility
feature must be demanded by that consumer and repaired at its own owner
(`docs/native-import.md`, "The M3 forcing harness").

- [x] drive the pinned package through toolchain -> canonical export -> native import as a real
  forcing harness, record the real-Cuis oracle for the acceptance target, and classify the first
  unsupported semantic instead of pretending it succeeded;
- [x] import a caller-declared scope of the unmodified canonical manifest, so one useful behavior
  can be imported without first satisfying declarations it never uses; the package's own `Json`
  class now imports natively with Cuis gone;
- [x] correspond complete Cuis semantic class identities to already-proven native classes through
  one closed, name-independent mapping seam whose entries each declare the position they are proved
  in, so the package's own `Integer>>jsonWriteOn:` extension installs through the existing kernel
  Integer's existing MethodDictionary and real native integer receivers dispatch into it;
- [ ] map Cuis base classes/protocols to existing native classes only when required behavior is explicitly equivalent and tested;
- [x] add a native `WriteStream` (`class>>on:`, `contents`, plus the instance-side `on:` initializer
  those two need) at the ordinary Smalltalk class/library owner
  and publish it through the ordinary global namespace, because the pinned package's own
  `Json class>>render:` names it; its semantics are anchored to a recorded real-Cuis oracle rather
  than to Squeak/Pharo recollection, and the acceptance path now compiles past `WriteStream`;
- [x] translate the one proven Cuis dialect idiom the acceptance path needs (`String new` -> an
  empty native Text value) at the import boundary that already owns dialect translation, measured
  rather than assumed: the seed is never mutated, compared or kept, and only its species reaches
  the result. With it the acceptance target's whole scope IMPORTS natively for the first time.
  Executing it still needed `printOn:base:` and then a result for a written stream, each at the
  native library owner (the second turned out NOT to need a Text that answers `species` — see
  below);
- [x] add native `Integer >> printOn:base:` at the native Integer owner, because the pinned
  package's own `Integer>>jsonWriteOn:` sends it; base-10 output is proved against real Cuis for
  positive, zero, negative and 30-digit integers, and it composes existing arithmetic and the
  byte/text conversion rather than adding a primitive;
- [x] add the one native `WriteStream >> nextPutAll:` execution named, and let `contents` BUILD its
  answer from what was written, preserving the backing's class — upstream's own shape, since its
  `contents` is a class-preserving copy that never sends `species`, and `species new` could never
  have worked for a text backing because a native text Value is not allocatable;
- [x] **M3 acceptance behaviour green**: `Json render: <native integer>` from the pinned upstream
  Cuis JSON package executes entirely natively with Cuis absent and matches the recorded real-Cuis
  oracle for 3, 0, -3 and the 30-digit integer, asserted as result kind and value;
- [x] add `#[...]` `ByteArray` literal syntax (`0..255` integer elements, including radix literals),
  binary `ByteArray` `ReadStream`/`WriteStream` (`ByteArray class>>new` / `streamContents:`,
  `readStream`, `writeStream`, `asByteArray`, `asArray`, `do:`, `collect:`), bulk/positionable
  `ReadStream` methods (`peek`, `position`, `position:`, `reset`, `size`, `contents`, `next:`,
  `upToEnd`, `upTo:`), and `Interval` positive/negative `by:`-step and collection protocol (`to:by:`,
  `step`, `size`, `isEmpty`, `first`, `last`, `at:`, `collect:`, `select:`, `asArray`) across both
  neutral and WASM lanes (`test/smalltalk-bytearray-streams-breadth.test.js`);
- [ ] add missing native library/kernel semantics only for real imported consumers;
- [ ] use real OpenSmalltalkVM/Cuis as a semantic oracle where differential proof is useful;
- [ ] keep FFI or other deliberately non-native facilities behind explicit interfaces rather than heap mirroring.

### M4 — native application state and restart

The pressure source changes here, deliberately: the pinned upstream Cuis **YAXO** package replaces
JSON, because JSON's parse result is a tree of base collections while YAXO's is a graph of instances
of classes the package itself defines — which is what an M4 restart proof has to be about
(`docs/native-import.md`, "The M4 forcing application").

- [x] pin YAXO and its own upstream test package by Git blob hash from the distribution commit the
  JSON harness already pins, record their identity and MIT license, and drive them through
  toolchain -> canonical export -> scoped native import as a real forcing harness;
- [x] measure the smallest useful public parsing path against real pinned Cuis rather than reading it
  off the source, and record that oracle: `XMLDOMParser class>>parseDocumentFrom:` answers an
  `XMLDocument`, children are `OrderedCollection`s of `XMLElement`s reached by name, text is an
  `XMLStringNode` child, and `attributeAt:put:` interns its key so the package's smallest mutation
  replaces the parsed attribute in place and leaves every identity alone;
- [x] import the declared M4 minimum class scope natively with Cuis gone — nine classes, upstream
  layouts, three levels of real inheritance, write-free exact replay;
- [x] classify the first unsupported native semantic on that vertical instead of pretending it
  succeeded: a `super` send, consumed by the entry point itself
  (`^(super parseDocumentFrom: aStream) document`), owned by the Symmetric Smalltalk personality and
  proven there rather than at the import boundary;
- [x] implement `super` at the native language owner (bead `lagrange-images-xxm.1`, ADR 0089): a
  reserved pseudo-variable rather than a Value, `self` unchanged, lookup starting above the running
  method's DEFINING Behavior taken from the ADR 0050 trusted dispatch frame, lowered to an ordinary
  send of a language-owned primitive that delegates to the existing lookup and invocation owners —
  so the unedited upstream entry point and the class-side implementation its super send names now
  import natively with Cuis gone, with no importer rewrite;
- [x] measure and repair Cuis's legacy assignment arrow before widening name resolution (bead
  `lagrange-images-xxm.3`): preserve the pinned oracle's legal underscore identifier forms, emit a
  distinct token refused by direct native syntax, translate only at the Cuis adapter, share one
  drift-free replacement plan with `String new`, and execute a real pinned YAXO setter/read-back;
- [x] make a natively imported class's NAME resolvable (bead `lagrange-images-xxm.2`): when the
  native global-namespace protocol is present, publish every scoped Cuis declaration into its root
  namespace through the existing global owner before method compilation; prove sibling lookup by
  execution, write-free replay, and explicit collision refusal rather than a silent rebind;
- [x] classify and repair the next freshly measured YAXO RED (bead `lagrange-images-xxm.9`): the
  pinned oracle proves `UnicodeString writeStream` answers a `Utf8EncodedWriteStream` whose fresh
  contents retain UnicodeString species, while the native image has one textual representation;
  translate only that exact construction to an ordinary native text-backed WriteStream, publish no
  alias, and execute the real upstream `XMLTokenizer>>initialize` with both buffers read back;
- [x] measure and repair the `$<` Character-literal RED in upstream
  `XMLTokenizer>>nextEntity` (bead `lagrange-images-xxm.10`, ADR 0090): the pinned oracle proves a
  distinct Character semantic whose literal, String-index, stream and real tokenizer products are
  identical; direct native syntax lowers to a canonical image-local Character object, native
  `Text>>at:` shares that interner, and the real unchanged method takes both observable branches;
- [x] measure and repair the freshly exposed `UnicodeString streamContents:` name-resolution RED
  in upstream `XMLTokenizer>>nextWhitespace` (bead `lagrange-images-xxm.11`, ADR 0091): keep generic
  Block/stream/result semantics in native `Text class>>streamContents:` over the existing
  WriteStream owner, translate only the exact foreign receiver locator, publish no UnicodeString
  alias, and execute the unchanged method before classifying its next identity-inequality RED;
- [x] measure and repair the ordinary identity-inequality `~~` RED in unchanged
  `XMLTokenizer>>nextWhitespace` (bead `lagrange-images-xxm.12`, ADR 0048 reconciliation): install
  it at the native equality owner as ordinary composition through overridable `==` and Boolean
  `not`, with no primitive/importer/compiler rule; unchanged execution now reaches `isSeparator`;
- [x] classify the freshly executed `Character>>isSeparator` RED without preempting the later
  `WriteStream>>nextPut:` source (bead `lagrange-images-xxm.13`);
- [x] classify and repair the ordinary native `WriteStream>>nextPut:` RED (bead
  `lagrange-images-xxm.14`): pinned Utf8EncodedWriteStream semantics — Character only through
  `codePoint`, exact self return, one ordered accumulation and one `contents` constructor reusing
  the existing UTF-8 codec owner; unchanged `nextWhitespace` writes through the product stream and
  exposes `next`;
- [x] classify the `next` RED as application scope, not native stream protocol (bead
  `lagrange-images-xxm.15`): import the unchanged package-owned `XMLTokenizer>>next` into the M4
  method closure, delete the synthetic probe bridge, prove the claimed binding structurally, and
  record the exposed two-keyword `ifNil:ifNotNil:` base-protocol RED without repairing it;
- [x] measure and repair the two-keyword `ifNil:ifNotNil:` RED at the nil-checking protocol owner
  (bead `lagrange-images-xxm.16`): pinned Cuis answers — nil arm only on `UndefinedObject`, guard
  arm only on `Object`, zero-argument blocks observing the oracle exactly; the unchanged separator
  loop then completes through the package's own `peek`/`next` pair against an instrumented stream
  (cached entry answers and clears without consuming; uncached entry steps once; one stream read
  per consumed character), and the recorded one-argument cull divergence (bead
  `lagrange-images-4j9`) stays deferred to a real consumer;
- [x] land the M4 import investigation (bead `lagrange-images-xg3`): its import-boundary repairs
  (beads `lagrange-images-8yv` empty hooks, `lagrange-images-9qf` class variables across the
  export/import/class-builder owners) landed together, and the remaining measured work list is
  filed (`x4i` literal-array syntax, `qpr` read-stream/Character naming, `23y` the
  initialize base-protocol cluster); this survey does not schedule further compatibility work;
- [x] build the complete durable M4 acceptance skeleton in `test/support/yaxo-m4-acceptance.js`:
  the Project-rooted restart/identity/second-mutation tail is present but not yet reached;
- [x] repair the acceptance's nonempty literal-array RED at the native parser/compiler (`x4i`);
- [x] publish the installed native Character class through standard-image composition (`qpr`);
- [x] execute native Array `asSet` through an ordinary Set with Dictionary membership (`23y`);
- [x] fill native Arrays through ordinary `atAllPut:` indexed writes (`7cd`);
- [x] enumerate Text through native `size`/`at:` and ordinary `do:` (`dph`);
- [x] convert ASCII Characters through native `asciiValue`, with nil outside ASCII (`cmy`);
- [x] construct Characters through public `Character class>>codePoint:` and the existing interner (`0q8`);
- [x] classify ASCII digits through native `Character>>isDigit` (`ra9`);
- [x] classify all initializer Latin-1 Characters through bounded native `isLetter` (`utl`);
- [x] construct inclusive native Character ranges as Arrays of canonical elements (`31o`);
- [x] convert uppercase radix digits through native `Character>>digitValue` (`mtr`);
- [x] construct the native Text ReadStream input (`ew7`);
  the unchanged initializer completes and the public parser enters `startDocument`; its next
  unchanged package `XMLDOMParser>>stack` is included (`c7u`);
- [x] execute unary Block `whileFalse` through the existing loop owner (`pq5`);
- [x] read canonical Characters through native ReadStream `next` (`w6v`);
  the public parser selects the required canonical tokenizer closure through `nextName`;
- [x] reuse the native WriteStream buffer through `reset` (`p6u`);
- [x] classify seven-bit ASCII Characters through native `isAscii` (`d6k`);
  the unchanged tag-name loop completes; the public parser selects its whitespace and attribute
  parsing closure (`9gn`, `nmw`, `pke`);
- [x] answer native `isString` through ordinary Object/Text/Symbol methods (`6gw`);
  the attribute-value loop completes; the public parser selects its actual SAXDriver/handler
  callbacks and XMLElement factory/initializer (`4gs`, `e1q`, `r2j`, `dd1`, `fys`, `ewq`, `91u`, `yll`);
- [x] intern native Text through `asSymbol` using existing canonical Symbol identity (`tqr`);
  the factory names the real XMLElement and executes its reached inherited `namespace:uri:`
  initializer (`ekx`) and `setAttributes:` initializer (`myp`); the element callback reads its
  reached `incremental` getter (`6nn`) and `top` accessor (`0vo`), then attaches elements through
  inherited `addElement:` (`d8h`); reached `nextPCData` (`4yq`) scans character data and
  SAXDriver `handlePCData:` (`uza`) forwards it to reached XMLDOMParser `characters:` (`6kd`),
  whose reached `XMLStringNode class>>string:` factory (`q38`) allocates the native text node
  and initializes its text through reached instance-side `string:` (`7iu`); reached
  `XMLElement>>addContent:` (`agp`) attaches it. Reached `XMLTokenizer>>nextEndTag` (`t01`)
  reads closing-tag names through reached `nextTrimmedBlanksUpTo:` (`2fg`); reached
  `SAXDriver>>handleEndTag:` (`fbb`) forwards the tag to the reached four-argument
  XMLDOMParser `endElement:` callback (`rjt`); reached `pop` (`1qs`) returns the current element,
  whose reached inherited `XMLNodeWithElements>>namespace` getter (`oll`) returns its namespace;
  reached `XMLElement>>localName` (`omz`) returns its Symbol. Native string equality (`6lc5`)
  repairs closing-name comparison with matching hashes and distinct identities. The next actual
  failure was native ReadStream `atEnd` (`ilxv`), reached by unchanged `XMLTokenizer>>atEnd`;
- [x] answer native ReadStream `atEnd` at the existing stream owner (`ilxv`): one ordinary library
  method, `^ position >= readLimit`, over the ADR 0053 Integer protocol — no new primitive, no IR
  op; the unchanged package `atEnd` then forwards `stream atEnd` to it and `nextEntity` passes its
  end-of-input guard;
- [x] import the reached unchanged `XMLTokenizer>>handleEndDocument` (`y4lo`) and
  `XMLTokenizer>>log:` (`bdvt`): the public parsing vertical meets no further refusal;
- [x] establish imported application roots, globals/class state and domain objects as ordinary
  Lagrange image state — one durable Project root member (`application/root`) names the document;
- [x] create a linked application domain graph through imported/native application code —
  `XMLDocument -> XMLElement -> XMLStringNode` instances constructed by the unchanged package code;
- [x] restart Images and recover the same ObjectRefs, state and relationships — runtime A closes,
  fresh runtime B over the same durable backend reacquires the root through the Project locator
  alone, and every recovered ref is the same `yaxo-m4/object/...` identity;
- [x] resume behavior without a Cuis snapshot/Spur heap as authoritative persistence — the restart
  runtime asserts zero toolchain and foreign-runtime providers, and the second mutation observes
  the first (`en -> sv`) before making its own (`sv -> se`);
- [x] prove one authority for native state: the full flow is the green,
  never-shortened `runM4Acceptance` in
  `test/support/yaxo-m4-acceptance.js`
  (`test/cuis-yaxo-native-import-real.test.js`, "M4 acceptance: the real YAXO application graph is
  native, durable and restartable"), structurally guarded by `test/yaxo-m4-contract.test.js`
  against re-import replay, host-side mutation, alternative root locators and shared runtime
  machinery.

### M5 — one real independently authored Cuis application

- [x] choose a nontrivial existing application/package set: the pinned Cuis distribution carries no
  convincing independently authored application, so M5 selected **Life** (Conway's cellular
  automaton) from one new immutable external pin, `Cuis-Smalltalk/Games @ 52aad9c5…`
  (`Life/Life.pck.st`, blob `f9180bba…`, MIT), chosen through the hard-gate-then-score selection
  and a frozen, real-Cuis-oracle-verified acceptance contract (bead `lagrange-images-nfv1.1`,
  with Construction recorded as the objective-condition fallback);
- [x] keep its core application source unchanged for Lagrange: the scoped import accepts only the
  declared upstream classes/methods, and the witness proves the unchanged pattern protocol;
- [x] represent the complete source/package closure in a Project/release: the pinned package
  artifact plus the real-toolchain-derived canonical semantic export as a managed, replay-safe
  release that installs into a fresh image of a real backend (bead `lagrange-images-nfv1.2`);
- [x] install into a fresh Image and import natively with the original environment GONE: the
  recovered release alone produces the native Life installation, in a runtime composed with no
  Cuis/toolchain/foreign provider at all (bead `lagrange-images-nfv1.3`);
- [x] run useful existing application behavior using native classes, methods and domain objects:
  the frozen blinker oracle executes unchanged `LifeModel>>nextState` twice over a constructed
  4x5 grid — `|00000|01110|00000|00000| -> |00100|00100|00100|00000| -> (first state)` — and
  again after a full runtime restart, found through the native global namespace alone;
- [x] require neither OpenSmalltalkVM nor a Cuis image in the ordinary execution path after
  import: both witness runtimes assert empty toolchain and foreign-runtime provider registries,
  and the whole witness runs in the ORDINARY test lane without any integration environment;
- [x] expose any remaining foreign dependency as an explicit, inspectable boundary: the measured
  export records the GUI-adjacent superclass identities the acceptance scope does not import
  (`GridCell -> PluggableButtonMorph`, `LifeView -> SystemWindow`) as visible, recorded foreign
  boundaries; the correspondence seam itself is closed and refuses anything beyond its entries.

### M6 — distribution without language rewrites

M6.2 measured the first RED (bead `lagrange-images-0pxf.3`, `test/cuis-life-m6-two-node-red.test.js`):
with the exact M5 Life installation on node B and an independent node A, the `cells` LifeArray
instance the unchanged `nextState` path needs on every send cannot be placed on A through any
existing owner — node A refuses the image scope (`image not found`), its object owner refuses the
record's layout edge (`shape not found`), and no backend or image operation can release the record
from B — and once the record is relocated as raw evidence the unchanged oracle fails on B at the
receiver lookup (`Symmetric Smalltalk receiver not found`) while node A, holding the record alone,
fails at the Behavior lookup. ADR 0092 and bead `lagrange-images-0pxf.12` implemented the generic
owners (`ObjectLocator` with `whole-image/v1` and `per-object/v1`, `PlacementPolicy` in
`src/graph/placement.js`, and `RemoteRecordResolver` in `src/graph/remote-resolution.js`) and proved
M6.3-M6.6 across two independent SQLite-backed `LagrangeBackend` nodes in
`test/cuis-life-m6-distributed-acceptance.test.js` (while `lagrange-images-0pxf.4` tracks the real
`lagrange-server` shared-server phase budget):

- [x] run the same M5 application with application objects placed across independent SQLite-backed Images adapter nodes (`test/cuis-life-m6-distributed-acceptance.test.js`: `cells` relocated to node A while `model`, classes and WASM methods remain on node B; survives full two-node SQLite restart and relocates back to node B without identity loss);
- [x] keep placement/routing entirely out of the Cuis importer and application semantics (the exact same installed Life image runs all-local and split across nodes without rebuild or reimport);
- [x] prove generic Images owners decide logical object location and execution placement in the adapter witness (`ObjectLocator`, `PlacementPolicy`, and `RemoteRecordResolver`);
- [x] measure useful compute-near-object/distributed behavior without rewriting the application as a hand-authored distributed program (`PlacementPolicy.selectExecutionNode` and `PlacementPolicy.dispatchSend` route `LifeModel>>nextState` to the node where the blinker data closure resides, eliminating cross-node per-object reads and writes while producing identical `FROZEN_STATES` transitions in `test/cuis-life-m6-distributed-acceptance.test.js`).

### Support work, not parallel goals

The existing OpenSmalltalkVM/Cuis runtime/toolchain remains supported. Additional work is justified only when it advances M1-M6, serves as an oracle, or supports an explicit foreign boundary:

- [ ] opt into Cuis snapshot toolchain result reuse only if ADR 0083's determinism revisit condition is actually met;
- [ ] broader Cuis ecosystem inputs/support files only when required by the target application;
- [ ] explicit Cuis service interfaces only for deliberately foreign application boundaries;
- [ ] runtime placement/reconciliation only when an explicit retained foreign service needs it.

Do not add arbitrary `perform:`, eval, oop export or transparent heap synchronization.

Inspecting, editing and navigating imported structures belongs to Lagrange Object Environment through public Images APIs.

## 5. Package and compiler ecosystems

### Generic import/toolchain work

Keep generic work only when it directly supports the native-import application closure or another shipping path:

- [x] package/archive importer conventions with explicit immutable dependency artifacts (`LAGRANGE_PACKAGE_ARCHIVE_V1`, `PACKAGE_ARCHIVE_IMPORT_RECEIPT_V1`, `createPackageArchiveManifest`, `putPackageArchiveArtifact`, and `importPackageArchive` in `src/code/package-archive.js`, proven in `test/toolchain-durable-derivation-package-archive.test.js`);
- [x] git/private-registry dependency import conventions (`GIT_DEPENDENCY_SPEC_V1`, `normalizeGitDependencySpec`, `normalizeGitDependencyList`, and `exportProjectFileProjection` / `importProjectFileProjection` in `src/project/file-projection.js`, proven in `test/project-file-projection.test.js`);
- [x] indexed durable lookup for derivation keys (`TOOLCHAIN_DERIVATION_INDEX_SHAPE_ID`, `TOOLCHAIN_DERIVATION_INDEX_V1`, `toolchainDerivationIndexObjectId`, `readToolchainDerivationIndexEntry`, and `rebuildToolchainDerivationIndex` in `src/toolchain/toolchain-service.js`, proven in `test/toolchain-durable-derivation-package-archive.test.js`);
- [x] cross-install content-addressed reuse with truthful installation provenance (`PROJECT_INSTALLATION_PROVENANCE_V1`, `upgradeManagedProjectRelease`, `authorizedUpgradeManagedProjectRelease`, `installManagedProjectRelease({reuseExistingInstallations: true})`, `readManagedProjectInstallationState`, and `listManagedProjectInstallations` in `src/project/managed-installation.js` and `src/project/installation-state.js`, proven in `test/managed-project-upgrade.test.js`).

### Rust

Rust remains the mature existing-compiler -> WASM path:

- [x] standard package importer built on explicit artifact/dependency semantics when a real Project needs it (`importPackageArchive` in `src/code/package-archive.js`, proven in `test/toolchain-durable-derivation-package-archive.test.js`);
- [x] Lagrange Rust SDK/crate for explicit host calls under concrete pressure (`LAGRANGE_RUST_SDK_V1`, `LAGRANGE_RUST_HOST_IMPORTS`, `generateLagrangeRustSdkCrate`, `materializeLagrangeRustSdkArtifacts`, `createLagrangeRustHostBindings`, and `installLagrangeRustComponentWithHostSdk` in `src/toolchain/rust-sdk.js`, proven in `test/rust-host-sdk.test.js`);
- [x] portable precompiled WASM/Component dependency reuse (`PRECOMPILED_WASM_REUSE_RECEIPT_V1` and `reusePrecompiledWasmArtifact` in `src/code/package-archive.js`, proven in `test/toolchain-durable-derivation-package-archive.test.js`).

### Common Lisp

ADR 0084 completed the required neutrality proof: real SBCL executes through unchanged generic foreign-runtime/callable/release contracts. ADR 0099 implemented the in-image Common Lisp compiler and runtime (`src/language/common-lisp.js`) over `lagrange-code/v2` across both `neutral` and `wasm` lanes, with bidirectional Symmetric Smalltalk and polyglot Lisp/Smalltalk/WASM Project interop:

- [x] ASDF/package import and source closure (`defpackage` and `in-package` with `:use`/`:export` and package namespaces, plus declarative `.asd` / `defsystem` multi-file and multi-system topological import and portable `Project` release recovery via `parseCommonLispDefsystem`, `installCommonLispSystem`, `installCommonLispSystemFromArtifact`, and `readCommonLispSystemDefinition` in `common-lisp/system-v0`, proven across `captureCurrentGraphProjectRelease` -> `installManagedProjectRelease` -> SQLite backend restart in `test/mixed-language-project.test.js`);
- [x] reader/macroexpansion representation (`common-lisp/source-v0`, `common-lisp/syntax-v0`, `common-lisp/macro-v0`, `common-lisp/reader-macro-v0`, `common-lisp/setf-v0`, `defmacro`, `gensym`, `macroexpand-1`, `macroexpand`, `set-macro-character`, `get-macro-character`, `set-dispatch-macro-character`, `get-dispatch-macro-character`, `read-delimited-list`, `(defun (setf ...))`, `defsetf`, extended `loop`, `format`);
- [x] CLOS/native object mapping (`defstruct` and CLOS `defclass` with topological CPL and multiple inheritance, `defgeneric`, `defmethod` with `:around`/`:before`/primary/`:after`, `call-next-method`, `make-instance`, `slot-value`, `typep`, `class-of`, `class-name`, `type-of` backed by native Lagrange Shapes and Classes);
- [x] dynamic bindings and multiple values (`values`, `values-list`, `multiple-value-bind`, `multiple-value-list`, `multiple-value-call`, `nth-value`, `multiple-value-prog1`, `gethash` secondary values, plus `let`/`let*` dynamic special-variable binding and `unwind-protect` restoration for `defvar`/`defparameter` and `(declare (special ...))` variables);
- [x] conditions/restarts (`unwind-protect`, `handler-case`, `handler-bind`, `ignore-errors`, `use-value`, `restart-case`, `find-restart`, `invoke-restart`, lexical `block`/`return-from` over the shared condition runtime);
- [x] native semantic compilation where the proven import architecture genuinely applies (`compileCommonLispSemanticProgram` -> `lagrange-code/v2` -> `neutral-expression/v2` and `wasm-module/v2`/`wasm-function/v2`).

Do not pre-generalize the Cuis importer for Lisp. Extract shared owners only when Lisp demonstrates a genuinely shared concern.

### Java and additional runtimes

Java/JAR/JVM and other runtime spikes are parked as roadmap priorities. Resume them only for a concrete product need or when they falsify a generic owner required by the main native-import path.

A package/Project UI is not part of this layer; portable artifact and Project relationship semantics are.

## 6. Execution, authority and distribution

M6 depends on the generic distribution owners, not on language-specific routing. ADR 0092 names
them — the object locator (residency, whole-image first), a separate placement policy owner, and
remote resolution as an interaction owner over Lagrange's routing — and fixes that Images never owns
transport, membership, replication or consensus:

- [x] object locator and placement policy (`src/graph/locator.js`, `src/graph/placement.js`, `src/graph/remote-resolution.js`);
- [x] local vs remote call semantics (`dispatchSend`, `dispatchApply`, `selectExecutionNode`, `selectBlockExecutionNode`, `relocateBlockClosure` in `src/graph/placement.js`, proven in `test/distributed-callable-placement.test.js`);
- [x] Lagrange WASM placement (`WASM_PLACEMENT_RECEIPT_V1` and `relocateWasmArtifactClosure` in `src/graph/placement.js`, moving WASM callable Blocks and their transitive `wasm-function/*` + `wasm-module/*` + `wasm-binary/v1` closure for zero-remote-read execution, proven in `test/distributed-recovery-idempotency-wasm.test.js`);
- [x] distributed routing for native Blocks and explicitly retained foreign/component boundaries (`selectBlockExecutionNode`, `dispatchApply`, and `relocateBlockClosure` in `src/graph/placement.js`, proven in `test/distributed-callable-placement.test.js`);
- [x] explicit failure/retry/idempotency semantics (`idempotencyKey` operation deduplication, `PlacementIdempotencyConflictError`, durable relocation replay convergence, and `retry` with locator invalidation in `src/graph/placement.js`, proven in `test/distributed-recovery-idempotency-wasm.test.js`);
- [x] durable deployment/reconciliation contract for intentionally foreign runtime definitions (`FOREIGN_RUNTIME_PLACEMENT_RECEIPT_V1` and `reconcileForeignRuntimePlacement` in `src/graph/placement.js`, proven in `test/distributed-recovery-idempotency-wasm.test.js`);
- [x] adapter-level compute-near-object measurements using the imported application (not a measured real Core `ctx.call()` win) (`WORKLOAD_BENCHMARK_REPORT_V1`, `MUTABLE_DOMAIN_CLOSURE_V1`, `discoverMutableDomainClosure`, and `measureComputeNearObjectWorkload` in `src/graph/workload-benchmark.js`, proven on the M5 Life workload in `test/m5-project-closure-workload-benchmark.test.js`).

**Cross-project convergence boundary (design direction, not implemented):**
M6 must consume Lagrange's existing distributed invocation and host-capability
owners when it crosses node boundaries. The Images object locator, logical
placement intent, method dispatch, activation and Project graph installation
remain Images concerns under ADR 0092; neither that ADR nor M6 authorizes
another cluster router, service manager, scheduler or retry owner. A future
Images application package may depend on a reusable Images engine rather
than including a full VM for every installed application. Lagrange's
WASM host API and native OCI SDK projections must expose the same supported
capabilities and semantics for equivalent invocation worlds; Images should
consume that contract instead of inventing a third distributed execution
protocol. This does not make remote message sends or managed application
upgrades supported today.

OCI/JVM foreign-runtime lifecycle/placement is not a prerequisite for Cuis M1-M5.

Authority remains transient execution context. Project structure must not imply transitive authority accidentally.

## 7. Durable graph and backend

The native-import path depends on the image graph becoming the authoritative application store:

- [x] SQLite-backed adapter process-restart durability proof (multi-process OS restart proof across separate child processes over an on-disk SQLite-backed `LagrangeBackend`, recovering polyglot Smalltalk/Common Lisp classes, Shape-migrated objects, named branches, historical frontier reconstruction, history-safe GC tombstones, and managed Project installations without recompilation, proven in `test/lagrange-process-restart-durability.test.js`);
- [x] independent peer-backend failure/recovery semantic tests (`PLACEMENT_RECOVERY_REPORT_V1` and `reconcileInterruptedRelocations` in `src/graph/placement.js`, healing interrupted relocations and split-brain state across peer backends, proven in `test/distributed-recovery-idempotency-wasm.test.js`);
- [x] logical snapshot/revision frontiers beyond the first `GraphImageService.frontier()` seam (`createBranch`, `getBranch`, `listBranches`, `advanceBranch`, `deleteBranch`, `forkImageFromFrontier`, `forkImageFromBranch`, `diffBranches`, and `mergeBranches` in `src/graph/branches.js`, proven in `test/branches-working-frontier.test.js`);
- [x] revision-aware reads (`reconstructImageRecordsAtFrontier` and `diffProjectAtFrontiers` in `src/graph/diff.js` and `src/project/diff.js`, proven in `test/image-project-diff.test.js`);
- [x] indexed graph reachability and derivation lookup (`buildImageGraphIndex`, `computeReachableImageClosure`, `findOutgoingReferences`, `findIncomingReferences`, `findDerivedArtifacts`, `findArtifactSources`, `findArtifactDependents`, and `findArtifactsByLogicalPath` in `src/graph/reachability.js`, proven in `test/graph-reachability-gc.test.js`);
- [x] garbage-collection rules respecting history and pinned refs (`discoverDefaultImageRoots`, `planImageGarbageCollection`, `collectUnreachableImageRecords`, and `ImageService.publishRecordChangesAtFrontier` in `src/graph/reachability.js` and `src/image/graph-image-service.js`, proven in `test/graph-reachability-gc.test.js`);
- [x] object migration between immutable Shapes when real imported class evolution requires it (`src/object/migration.js`, `evolveSmalltalkClassShape` in `src/language/smalltalk-class-builder.js`, and Common Lisp `defstruct` / CLOS `defclass` shape evolution in `src/language/common-lisp.js`, proven in `test/shape-object-migration.test.js`);
- [x] initial application-image partitioning/index workload measurement (`PARTITION_BENCHMARK_REPORT_V1` and `evaluateImagePartitioningAndIndexing` in `src/graph/workload-benchmark.js`, proven on the full native M5 Life application image in `test/m5-project-closure-workload-benchmark.test.js`).

Already established: generic graph bundle export/import (ADR 0074), portable Project release materialization (ADR 0075) and durable managed Project installation/recovery (ADR 0076).

## 8. Projects and collaborative history semantics

Project remains image-level because it is useful without a graphical environment.

- [x] Project objects and relationships over ordinary image objects/refs;
- [x] first-class package/binary/component/runtime relationships;
- [x] manifest/lock/runtime-image artifacts as Project members;
- [x] mixed native/foreign implementation Projects and portable managed install/recovery;
- [x] use Projects/releases as the complete closure for the M5 imported application (`captureCurrentGraphProjectRelease` -> `installManagedProjectRelease` packaging M5 Life code, semantic export, Project notes, work items, and in-image test cases into one portable release closure, proven in `test/m5-project-closure-workload-benchmark.test.js`);
- [x] code + notes + tests + data + work items (`PROJECT_MEMBER_ROLES`, `classifyProjectMembers`, `createProjectNote`, `readProjectNote`, `createProjectWorkItem`, `readProjectWorkItem`, `updateProjectWorkItem`, `listProjectWorkItems`, `createProjectTestCase`, `runProjectTests`, and `authorizedRunProjectTests` in `src/project/conventions.js`, proven in `test/project-conventions-tests-work-items.test.js`);
- [x] nested/related Project and namespace conventions (`PROJECT_GRAPH_V1`, `addSubprojectMember`, `addRelatedProjectMember`, `addProjectNamespaceMember`, `resolveNestedProjectGraph`, and `authorizedResolveNestedProjectGraph` in `src/project/conventions.js`, proven in `test/project-conventions-tests-work-items.test.js`);
- [x] branch/working-frontier semantics (`src/graph/branches.js` and `src/project/branches.js`: `createBranch`, `advanceBranch`, `forkImageFromBranch`, `diffBranches`, `mergeBranches`, `diffProjectBranches`, `mergeProjectBranches`, and authorized branch seams, proven in `test/branches-working-frontier.test.js`);
- [x] object/Project diff representation (`src/graph/diff.js` and `src/project/diff.js`: `diffImageRecords`, `diffGraphBundles`, `diffProjectDescriptors`, `diffProjectReleases`, `authorizedDiffProjects`, and `diffProjectAtFrontiers`, proven in `test/image-project-diff.test.js`);
- [x] merge semantics and conflict data model (`src/graph/merge.js` and `src/project/merge.js`: `mergeImageRecords`, `mergeImageFrontiers`, `applyImageMerge`, `mergeProjectDescriptors`, `mergeProjectReleases`, `mergeProjectAtFrontiers`, and `authorizedMergeProjects`, proven in `test/image-project-merge.test.js`);
- [x] Git/file import/export as projection rather than canonical storage (`PROJECT_FILE_PROJECTION_V1`, `PROJECT_FILE_PROJECTION_MANIFEST_V1`, `PROJECT_FILE_PROJECTION_DIFF_V1`, `exportProjectFileProjection`, `importProjectFileProjection`, `diffProjectFileProjection`, `diffProjectAgainstFileProjection`, `writeProjectFileProjectionToDirectory`, `readProjectFileProjectionFromDirectory`, `authorizedExportProjectFileProjection`, and `authorizedImportProjectFileProjection` in `src/project/file-projection.js`, proven in `test/project-file-projection.test.js`);
- [x] multi-author conflict API/data, without prescribing UI (`MERGE_CONFLICT_KINDS`, `PROJECT_MERGE_CONFLICT_KINDS`, `MergeConflictError`, and structured conflict resolution in `src/graph/merge.js` and `src/project/merge.js`);

Project membership remains organization, not authority.

Lagrange Object Environment owns Project browsers, import/progress interaction, working-view/history/diff presentation, merge/conflict-resolution interaction, Git projection UX and multi-author activity/presence.

## 9. Generic versioning pressure

Project collaboration and imported-application evolution may expose generic primitives that should be reusable outside either concern:

- [x] graph/frontier diffs independent of one Project UI (`diffImageRecords`, `diffImageFrontiers`, and `diffGraphBundles` in `src/graph/diff.js`, proven in `test/image-project-diff.test.js`);
- [x] branch/working-frontier primitives useful to headless clients (`createBranch`, `getBranch`, `listBranches`, `advanceBranch`, `deleteBranch`, `forkImageFromFrontier`, `forkImageFromBranch`, `diffBranches`, `mergeBranches`, `authorizedCreateBranch`, `authorizedReadBranch`, `authorizedAdvanceBranch`, `authorizedDiffBranches`, `authorizedMergeBranches`, `diffProjectBranches`, `mergeProjectBranches`, and `authorizedDiffProjectBranches` in `src/graph/branches.js` and `src/project/branches.js`, proven in `test/branches-working-frontier.test.js`);
- [x] merge/conflict primitives that stay language/UI neutral (`mergeImageRecords`, `mergeImageFrontiers`, `applyImageMerge`, and `MERGE_CONFLICT_KINDS` in `src/graph/merge.js`, proven in `test/image-project-merge.test.js`);
- [x] Shape/class evolution primitives only when a real imported application requires them (`buildShapeSlotMigrationPlan`, `migrateObjectRecordToShape`, `planImageShapeMigration`, `migrateImageObjectsToShape` in `src/object/migration.js` and `evolveSmalltalkClassShape` in `src/language/smalltalk-class-builder.js`, proven in `test/shape-object-migration.test.js`).

Do not move semantic state into the UI merely because the first pressure came from a UI. Do not add a storage-level Project record kind merely because Project is image-level; ordinary objects/refs remain the default.

## Moved to Lagrange Object Environment

Human-facing concerns remain in the Lagrange Object Environment roadmap:

- drawing/input/rendering substrate and concrete GPU/surface providers;
- retained presentation/view composition;
- surfaces/windows/world/compositor policy;
- Perspectives and Session behavior;
- inspectors, browsers, editors, REPL and debugger UI;
- import commands/progress and provenance presentation;
- visual inspection/editing of native-imported classes/methods/objects;
- Project/history/diff/merge/conflict interaction;
- Git/file projection UX;
- invitations, multi-author activity and presence UX.

The Project data model, import semantics, native language/object semantics, Project history semantics, generic debugging/runtime metadata and headless projection services stay here.
