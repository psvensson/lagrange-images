# ADR 0096: Durable native method source, category/provenance association, and Cuis post-load initializers

Status: implemented
Proven by: test/smalltalk-authorized-browse.test.js, test/smalltalk-builder-recovery.test.js, test/cuis-native-import.test.js, test/smalltalk-msgpack-authentic.test.js, test/native-method-source-portability.test.js, test/smalltalk-replacement-lane.test.js, test/smalltalk-method-reconciliation.test.js, test/native-life-serialized-state.test.js

## Context

1. **Durable native method source and class/method category/provenance (`lagrange-images-jtz.1`).** Under ADR 0087 decision 6, `authorizedDescribeSmalltalkClass` and `authorizedDescribeSmalltalkMethod` reported `source: null` and `provenance: null` because `src/language/smalltalk-class-builder.js` persisted only `<methodId>:semantic` and the method Block without retaining `<methodId>:source` or normalized `{package, category, file}` provenance metadata. Meanwhile, ADR 0087 explicitly rejected walking `CodeArtifact.derivedFrom` inside `src/language/smalltalk-browse.js` (which would create a second `CodeArtifact` decoder), and ADR 0088 required unretained definitions and replacements to keep reporting `source: null` and `provenance: null`.
2. **Cuis post-load class initialization.** Real Cuis packages (such as YAXO `XMLTokenizer initialize!`) include top-level post-load class initialization chunks that initialize declared class variables after classes and methods are installed. Previously, callers importing such packages had to invoke `ClassName initialize` manually after `importCuisNativePackage`.

## Decision

1. **Class-builder-owned durable method source and class/method provenance (`<methodId>:source`, `methodSource`, `classProvenance`, `methodProvenance`).**
   - `defineMethods` and `reconcileMethods` in `src/language/smalltalk-class-builder.js` accept optional `source` text, `category` text, and `provenance` (`{package?, category?, file?}`) on each method descriptor. When `source` is provided (including via `retainSource: true` on `defineMethodsFromSource`, `reconcileMethodsFromSource`, `importCuisNativePackage`, or `authorizedImportCuisPackage`), `installMethods` persists a deterministic `<methodId>:source` `CodeArtifact` (`languageId: 'symmetric-smalltalk'`, `representation: 'symmetric-smalltalk/source-v0'`) before `<methodId>:semantic`, links `<methodId>:semantic`'s `derivedFrom` to `[objectRef(imageId, '<methodId>:source')]`, and includes `source` in revision identity (`methodRevisionId`) and convergence checks (`isSameInstalledMethod`).
   - `defineClass`, `ensureNamedClass`, `ensureClassFromDeclaration`, and `evolveSmalltalkClassShape` accept optional `provenance` (`{package?, category?, file?}`), persisting normalized `metadata.provenance` on the Class and Metaclass records and verifying it during idempotent rediscovery. Similarly, `installMethods` persists normalized `metadata.provenance` on the immutable method Block and includes it in `methodRevisionId` and `isSameInstalledMethod` (adding zero extra database records).
   - `src/language/smalltalk-class-builder.js` owns and exports `methodSource({images, imageId, blockRef, block?})`, `classProvenance({images, imageId, classRef, behavior?})`, and `methodProvenance({images, imageId, blockRef, block?})`, which return the retained source text or normalized `{package?, category?, file?}` provenance object, or `null` when absent.
   - `src/language/smalltalk-browse.js` calls `classProvenance` in `describeBehavior` and `methodSource` / `methodProvenance` in `authorizedMethodPosition` strictly after `object/read` on the Class/Metaclass (and `smalltalk-method/read` on the logical method position) have succeeded. It never walks `CodeArtifact.derivedFrom` or decodes executable representations itself.
   - Because `<methodId>:source` and `metadata.provenance` are keyed by the immutable revision Block (`blockRef.objectId`), an unretained method or an unretained replacement revision has neither `<revisionId>:source` nor `metadata.provenance` and truthfully reports `source: null` and `provenance: null` (never leaking stale source or category/provenance from an earlier revision).

2. **Explicit Cuis post-load class initializers (`extractCuisPackagePostLoadInitializers` and `postLoadInitializers`).**
   - `src/language/cuis-native-import.js` exports `extractCuisPackagePostLoadInitializers(packageName, pckSource)` to parse top-level post-load `<ClassName> initialize!` chunks from Cuis `.pck.st` chunk-format text into canonical `cuis-class/<packageName>/<ClassName>` identities while rejecting arbitrary DoIt expressions.
   - `planCuisNativeImport` and `importCuisNativePackage` (and `authorizedImportCuisPackage`) accept optional `postLoadInitializers` (on the manifest or options). Every entry must name an in-scope imported class (or `<ClassName> initialize`) that declares a covered class-side `initialize` method (`cuis-method/<pkg>/<Class>/class/initialize`); any other selector or expression is refused before the first native write with `CuisNativeImportError`.
   - Planned post-load initializers are ordered deterministically by package dependency topological order (`manifest.packages` `requires`) and class inheritance topological order (`plan.ordered`), and are dispatched as unary `initialize` sends to each resolved `classRef` after all classes, class-variable bindings, globals, and method groups have been installed.

## Consequences

- Callers that opt into `retainSource: true` (or supply `source` to `defineMethods` / `reconcileMethods`) get durable, restart-safe `symmetric-smalltalk/source-v0` method source visible through `authorizedDescribeSmalltalkMethod` and `authorizedReadSmalltalkMethodForUpdate` without turning `smalltalk-browse.js` into a `CodeArtifact` decoder.
- Existing callers and E1/E3 proofs that do not request `retainSource: true` continue to write zero extra artifacts and observe `source: null`.
- Cuis packages with `ClassName initialize!` post-load initializers can execute their class-side initializers deterministically as part of native import while arbitrary load-time DoIt expressions remain refused.

## Amendment — retained source after portable graph installation

PR #373 (run 48069167531, job 147487087571) established that both native lanes
retain the exact source artifact in a closed Project bundle, but the original
`methodSource` lookup returns null after installation because v1 remints IDs and
omits metadata. Keep the existing writer, revision identity and graph contract.
The class builder's source reader now follows only the local native executable's
direct semantic input (the neutral compiler's single input, or the WASM
function-contract owner's semantic/module/prototype layout) and that semantic
artifact's single direct retained-source edge. It requires the known native
language/representations and matching local record identities. A missing,
unsupported or ambiguous association returns null; no cross-Image, transitive
provenance, metadata or derived-ID lookup. The authorized browse seam still
checks class and logical-method authority before resolution and delegates to this
owner. No grant, retention default, replacement policy or generic format changes.
This amendment addresses source association only, not reminted native kernel,
Behavior/MethodDictionary, guarded replacement or complete Life portability.

## Amendment — typed native method declaration

PR #386 (head `9694ebbd4daf46442d0e14e76c6555be74b659c9`, run 48322974843, node job
148370284368) installed native Life from a closed release, read its retained source
through the authorized seam, executed the frozen oracle, and was then refused by
`installedMethodLane`: graph bundle v1 (ADR 0074) remints record identities and omits
descriptive metadata, and the native role, selector and lane of a method revision lived
only in Block metadata. Raw `symmetric-smalltalk/source-v0` text names no selector, and
neither it nor an executable representation alone identifies a native method of a
particular position. That witness is retained unchanged: a legacy release is not made
editable by inference, by restoring metadata, or by treating every executable Block as a
method.

Decision, all of it owned by the native class builder
(`src/language/smalltalk-class-builder.js`):

1. **Representation.** `symmetric-smalltalk/method-source/v1` is a retained-source
   artifact whose content is the text `JSON.stringify({selector, source, lane})`, in
   exactly that field order. There is one encoding per declaration: text that this owner
   would not have written for those three fields (an extra, duplicate or reordered field,
   a non-text selector or source, an unknown lane, insignificant whitespace) is not a
   declaration. It travels on the existing direct semantic -> retained-source edge. No
   new record kind, graph or release format, compiler, trust or authority policy.
2. **Authoring is an explicit per-method opt-in.** `retainMethodDefinition: true` on a
   method entry of `defineMethods`/`reconcileMethods` (which then requires `source`) or
   of `defineMethodsFromSource`/`reconcileMethodsFromSource` (where it implies
   retention). A typed definition always takes an immutable REVISION identity, including
   a first definition, and the representation is part of that identity's material, so
   legacy base identities, legacy revision identities and `source-v0` bytes are
   unchanged and an abandoned definition in one format never occupies the other's ids.
   A locally authored typed Block also records `metadata.methodDefinition`; that
   annotation is descriptive, cannot stand in for a declaration, and must agree with one.
3. **Reading.** `methodSource` answers the declared source for both representations and
   takes an optional `selector`: a typed declaration for another selector answers
   `null`. The browsing seam passes the selector of the position it authorized.
4. **Lane admission of an observed revision** (a guarded replacement that names no
   lane). A legacy revision keeps its original metadata guards. A typed revision is
   admitted from its declaration: it must decode, name the position's selector, agree
   with the Block annotation where one is present, and agree with the executable. For
   `neutral` the executable is the neutral representation of its direct semantic input.
   For `wasm` it is a `wasm-function/v2` whose module is a local Symmetric Smalltalk
   `wasm-module/v2`, and the member the function-contract owner selects must have been
   compiled from the function's semantic artifact or from one equal to it under the
   built-in WASM compilers' own cache-key input projection (language, representation,
   content; `src/compilation/wasm-semantic-input.js`). ADR 0012 lets one module serve
   content-equivalent inputs, so a record-identity rule would refuse every legitimate
   cache hit; a missing member, a member in another image, another language or other
   content is refused. Metadata-free `source-v0` material is refused as before.
5. **Retention on replacement is decided per observed revision.** When the observed
   revision is typed, the replacement is published as a typed revision carrying the
   supplied new source and the declared lane; a legacy observed revision in the same
   call still persists no source. The from-source owner forwards the new text
   transiently with a guarded entry; only the class builder decides to keep it.
6. **Exact guarded replay over reminted identities.** The authoring path recognizes an
   identical definition by its deterministic ids, which transported material no longer
   has. For an admitted typed observed revision, replay instead compares the declared
   selector, source and lane, the semantic representation and program, provenance, and
   the capture environment: none for a capture-free definition, otherwise a local,
   parentless environment whose annotation is absent or this owner's and whose bindings
   are equal. Captured values compare by identity, so material whose captured
   infrastructure was copied rather than bound to the installation's own is a different
   definition and is replaced by a new revision.
7. **Named-lane and unguarded authoring are unchanged.** There the typed declaration
   remains the author's per-revision choice: a replacement that names a lane, or carries
   no observation, publishes what its entry asks for and nothing is preserved implicitly.

Scope. This is a structural association over trusted release material. It is not proof
that executable bytes derive from the declared source, not admission of an untrusted
artifact graph or remote catalog, not shared-generation pinning, and not a migration of
existing legacy releases. Capturing, installing and recovering an edited successor
release is a separate witness (bead `lagrange-images-mr65`).

Evidence. Authoring and inspection: head `6b0adbdd96f665e07c8e76ca91625d5d0dc0fb68`, run
48328390051, six jobs green. First guarded-editing head
`68918e8ed005a2a39f65dcdba53b4585dc5ba3fd`, run 48331058910, failed two ordinary tests,
and both failures are kept as findings: the admission rule then required the module's
compilation input to BE the function's semantic record, which native Life's reused
module does not satisfy (item 4); and the replay fixture had copied the captured
primitives, which is correctly not an exact replay (item 6). Head
`70830025ea5ab3fa71401b5547f4e11d130cb6bf`, run 48341649069, then failed the portable
static-closure count, because the extracted projection module is a new member of that
reviewed closure.

Proof. `test/smalltalk-replacement-lane.test.js` transports real method Blocks through
the graph owner in both lanes and proves admission, each refusal, exact replay property
by property, a real module cache hit, member selection through the function table, a
second transport before and after an edit, and per-position retention.
`test/native-method-source-portability.test.js` proves the representation, its identity
and selector-bound reading through a managed release.
`test/smalltalk-builder-recovery.test.js` enumerates every write of a typed first
definition and proves the two formats do not occupy each other's identities;
`test/smalltalk-method-reconciliation.test.js` proves concurrent identical typed
declarations converge. `test/native-life-serialized-state.test.js` authors a typed
successor of Life's `nextState`, installs it through the guarded managed owner into
independently bootstrapped infrastructure, and reads, replaces and replays it through
the public authorized seams with the original oracle and shared infrastructure
unchanged.

Evidence, 2026-12-09 (bead `lagrange-images-mr65`). The last test in
`test/native-life-serialized-state.test.js` now covers successor capture and recovery.
It installs the editable Life release, runs it, and forks that Image as a candidate. It
replaces `nextState` in the candidate through the authorized seam, runs the frozen
oracle and a test of the new behavior, and checks that no record of the original Image
changed. It captures the candidate's live graph as a new Project release with the
existing release owner; the original release stays unchanged. The successor is selected
from a single trusted local Library and installed as a first install into a fresh Image
in a second runtime. After that runtime closes and reopens, the successor's source, live
state and behavior read back without recompilation. A second authorized edit that names
no lane then compiles to `wasm-function/v2` from the recovered declaration. Scope: the
development runtime uses the mock backend. The successor runtime uses the Lagrange
backend adapter over a local SQLite file on one host. This is not real distributed
Lagrange. No upgrade, activation or migration is exercised.

## Amendment (2026-12-13, bead `lagrange-images-nhwh`): authorized Cuis import does not accept or execute post-load initializers

Decision 2 above stated that "`planCuisNativeImport` and `importCuisNativePackage` (and
`authorizedImportCuisPackage`) accept optional `postLoadInitializers` (on the manifest or
options)." That parenthetical does not match the implemented authorized seam, and this
amendment reconciles ADR 0096 with actual behavior without introducing automatic
initializer execution.

Actual behavior on `main` (`src/language/smalltalk-authorized-import.js`,
`src/language/cuis-native-import.js`):

1. **Privileged adapter only.** `planCuisNativeImport` (`importPlan`) validates and orders
   optional `postLoadInitializers` (from `manifest.postLoadInitializers` or options, not
   both). `importCuisNativePackage` executes them only when its caller explicitly supplies
   both `invocations` (`sendMessage`) and `executor` (`execute`); if either is missing when
   `plan.postLoadInitializers.length > 0`, `importCuisNativePackage` refuses before reading
   the kernel or writing any record (`CuisNativeImportError`: `"invocations must be an
   invocation service when postLoadInitializers are present"` or `"executor must be an
   execution service when postLoadInitializers are present"`).
2. **Authorized seam does not accept or execute initializers.** `authorizedImportCuisPackage`
   (ADR 0094) accepts only `{images, compilation, imageId, manifest, scope, retainSource,
   retainProvenance, require, signal, onProgress}` and forwards only those arguments (with
   its progress tracker) to `importCuisNativePackage`. Its pure demand set
   (`importDemandsFor`) demands only `object/create` and `object/write` grants for the
   declared classes, mapped superclasses, mapped extension targets, and global namespace;
   it supplies neither `invocations` nor `executor` and never dispatches initializers:
   - A manifest with non-empty `postLoadInitializers` passes `planCuisNativeImport(manifest,
     scope)` and the create/write authority demands, and is then refused by
     `importCuisNativePackage` with `CuisNativeImportError` (`"invocations must be an
     invocation service when postLoadInitializers are present"`) before the first graph read
     or write (frontier unchanged). A manifest with `postLoadInitializers: []` plans zero
     initializers and executes nothing.
   - `postLoadInitializers`, `invocations`, and `executor` passed as options to
     `authorizedImportCuisPackage` are ignored by its parameter list and not forwarded: the
     import installs declared classes and class-side `initialize` methods without sending
     or executing any initializer.
3. **Suspected initializer bypass refuted within the tested seam.** Bead
   `lagrange-images-nhwh` audited whether create/write import grants could trigger
   post-load initializer execution through `authorizedImportCuisPackage`. That suspicion is
   refuted within the tested seam by executable witnesses in PR #420 (`d7fffd7`,
   `test/cuis-import-initializer-authority.test.js`, approved at `d7fffd7`): under
   create/write grants alone, neither manifest-declared nor option-supplied
   `postLoadInitializers` enters `initialize` or mutates own or pre-existing class
   variables; paired positive controls on `importCuisNativePackage` execute `initialize`
   and mutate class variables; and a falsification check temporarily forwarding
   `postLoadInitializers`, `invocations`, and `executor` through the seam turned 6 of 9
   tests red while keeping all 3 positive controls green.
4. **No automatic initializer execution on the authorized seam.** This amendment does not
   add automatic post-load initializer execution to `authorizedImportCuisPackage`. Any
   future change that admits post-load initializers through `authorizedImportCuisPackage`
   must require explicitly supplied execution authority — never inferred from
   `object/create` or `object/write` grants — demanded before any initializer executes.

Scope. This amendment reconciles ADR 0096 with existing behavior and records the
refutation within the tested `authorizedImportCuisPackage` seam (create/write grants,
manifest- and option-supplied `postLoadInitializers`, class-variable side effects on the
WASM lane). It makes no product-code changes, leaves `importCuisNativePackage` unchanged,
and does not establish host-capability denial inside an initializer or behavior on
non-WASM lanes.
