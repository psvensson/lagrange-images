# ADR 0096: Durable native method source, category/provenance association, and Cuis post-load initializers

Status: implemented
Proven by: test/smalltalk-authorized-browse.test.js, test/smalltalk-builder-recovery.test.js, test/cuis-native-import.test.js, test/smalltalk-msgpack-authentic.test.js, test/native-method-source-portability.test.js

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


## Candidate amendment — retain a typed method declaration

The exact #386 failure (run 48322974843, node job 148370284368) reaches authorized
replacement of a serialized native Life method, then refuses because the Block
metadata carrying native role/selector/lane was intentionally excluded by ADR
0074. Existing raw retained source has no selector declaration; neither its
text nor an executable representation alone identifies a native method of a
particular selector. Do not repair by copying arbitrary metadata, treating
every executable Block as a native method, or changing the meaning of v0.

First proposed slice: the existing native class builder can explicitly author
a source-bearing definition with per-method `retainMethodDefinition: true`.
It uses the same direct semantic -> retained-source edge, with the distinct
representation `symmetric-smalltalk/method-source/v1` and canonical text JSON
`{selector,source,lane}` in that order (the earlier unpublished two-field
candidate was refined before publication). The flag implies retention on the from-source
path and requires source on the lower-level path. It is an opt-in immutable
revision identity, even for an initial definition; legacy base/revision
identities and source-v0 remain unchanged. Exact authored replay compares
the expected representation/content and existing complete native owner checks.
The source owner validates the typed text and optionally the expected selector
of the authorized browse position. No new graph record kind, release format,
compiler, trust or authority policy. Identical source at distinct selectors
must retain distinct declaration identities.

The original authoring/inspection candidate at 6b0adbdd passed all six checks
(run 48328390051; 2000 passes, 43 skips, zero failures). The next candidate
binds the lane explicitly, and composes the existing retained-source reader
and native replacement owner. A guarded no-named-lane replacement observes
only the exact previous immutable binding, admits the typed declaration
against selector and executable representation and, for WASM, the existing
function/module contract and selected semantic member. Local contradictory
role/selector/lane annotations still refuse; the optional typed-authoring
annotation cannot supply a missing declaration. Legacy metadata-free source-v0
still refuses. Source compilation forwards the new source transiently with the
observation; only the class builder chooses to persist it for a typed
replacement. Existing named-lane trusted authoring and legacy defaults remain
unchanged. The public authorized replacement seam gains no policy or grant.

Exact guarded replay over reminted typed revisions compares the admitted
declaration, semantic program, lane, and capture values/layout at that observed
position. Imported missing annotations are not used to re-create authoring
IDs. Legacy identity-based replay remains unchanged. This establishes
structural identity and compatibility under the trusted release-material
assumption, not a general executable re-derivation proof or authorization of
untrusted artifact graphs.

The added owner test transports real Blocks through the graph importer in
both lanes, binds them in trusted setup, checks malformed/wrong-selector/
wrong-lane/v0 declarations and incorrect WASM semantic member refusal, and
checks replay, changed source, actual execution and stale refusal. A separate
Life witness explicitly authors a typed successor of the original nextState
source, runs the original oracle, transfers it into independently bootstrapped
infrastructure through the guarded managed owner, and tests existing public
authorization, edited behavior, source retention, replay, stale-token refusal
and unchanged shared infrastructure. The two original Life tests keep their
legacy default. #386 retains its exact failing legacy receipt; a legacy release
is not retroactively made editable by inference.

This remains a draft pending exact-head proof and review; no shared-generation
pinning, public dependency admission, successor publication/recovery or real
Core Life proof is claimed. Bead lagrange-images-mr65; no Beads status change
claimed (remote push blocked).

### Cache-reuse and capture-identity correction

Exact head `68918e8ed005a2a39f65dcdba53b4585dc5ba3fd`, run 48331058910,
passed five integration lanes but failed two ordinary tests (2000 passes,
43 skips). Life exposed the distinction required by ADR 0012: a reused WASM
module retains its original compilation input, while the function wrapper
points at the current semantic artifact. The class owner validates the actual
selected member using the same built-in WASM input projection as the compiler
cache (language, representation and content), not an exact record-ID rule.
It still refuses foreign, missing or different input. No cache invalidation
or metadata-derived trust. The reminted replay fixture had also duplicated
captured primitives. Preserve exact capture equality: prebind the existing
capture closure for the replay proof and keep a separate copied-capture
negative control. The original failing receipts remain immutable. Neither
correction proves arbitrary executable-byte provenance.
