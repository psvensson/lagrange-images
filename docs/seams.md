# Seam map

Where to attach code, and what each representation is called. This exists because the
names are not guessable: the scalar WASM installer is `installWasmScalarCallable`, not
`installWasmCallable`, and it takes `wasm:`, not `module:`.

`test/steering-docs.test.js` checks the executable-representation table below against the
default executor registry, so adding a representation without documenting it fails the
suite.

## Executable representations

A Block's `code` ref points at one of these. The executor registry dispatches on the
artifact's `representation`.

| Representation | Install with | Executed by |
| --- | --- | --- |
| `neutral-expression/v0` | — (built by language personalities) | `neutralExpressionV0Executor` |
| `neutral-expression/v1` | — (built by language personalities) | `neutralExpressionV1Executor`; adds temporaries, sequences and assignment |
| `neutral-expression/v2` | — (built by language personalities / `lagrange-code/v2`) | `neutralExpressionV2Executor`; adds direct callable Block application (`op: 'apply'`, ADR 0098) |
| `wasm-function/v2` | `installWasmBlockTree()` / `assembleWasmFunctionArtifact()` (ADR 0082: selection `{entry, closurePrototypes}` as content + one `module` dependency) | `createWasmFunctionV1Executor()` (chooses by the module's ABI) |
| `wasm-function/v1` | FROZEN (ADR 0082) — never produced; readable/executable in-image, does not survive release | `createWasmFunctionV1Executor()` |
| `wasm-callable-interface/v1` | `installWasmScalarCallable()` | `createWasmCallableInterfaceV1Executor()` |
| `foreign-runtime-callable-interface/v1` | `installForeignRuntimeCallable()` | `createForeignRuntimeCallableInterfaceV1Executor()` |
| `wasm-component-binding/v1` | `installWasmComponentBinding()` | `createWasmComponentBindingV1Executor()` |
| `wasm-component-binding/v2` | `installWasmComponentBindingV2()` | same executor; adds declared host imports |
| `foreign-runtime-binding/v1` | `installForeignRuntimeBinding()` | `createForeignRuntimeBindingV1Executor()` |
| `image-projection-binding/v1` | `installImageProjectionBinding()` | `createImageProjectionBindingV1Executor()` |
| `image-mutation-binding/v1` | `installImageMutationBinding()` | `createImageMutationBindingV1Executor()` |
| `image-creation-binding/v1` | `installImageCreationBinding()` | `createImageCreationBindingV1Executor()` |
| `image-creation-batch-binding/v1` | `installImageCreationBatchBinding()` | `createImageCreationBatchBindingV1Executor()` |
| `image-versioned-projection-binding/v1` | `installImageVersionedProjectionBinding()` | `createImageVersionedProjectionBindingV1Executor()` |
| `image-object-read-binding/v1` | `installImageObjectReadBinding()` | `createImageObjectReadBindingV1Executor()` |
| `image-observation-binding/v1` | `installImageObservationBinding()` | `createImageObservationBindingV1Executor()` |
| `smalltalk-kernel-primitive/v1` | `installSmalltalkBlockProtocol()` | Publishes validated language-loop targets for classless Block `whileTrue:` / `whileFalse:` and unary `whileFalse`. Unary false-loop routing uses the same primitive with no body; conditions still run through ordinary `value` sends, require canonical Booleans and answer image-local nil. Binary body validation and frame/authority rules remain unchanged; no compiler loop instruction or new primitive is added (ADR 0051). |
| `installSmalltalkAllocationProtocol()`, `installSmalltalkIndexedProtocol()` | `createSmalltalkKernelPrimitiveV1Executor()`, registered by `createRuntime()` |

The foreign-runtime executors are registered only when `createRuntime()` receives foreign
runtime definitions, runtimes and definition bindings together. The Component binding
executor is always registered, but needs a `componentRuntime` to execute anything.

`smalltalk-kernel-primitive/v1` is the one representation *not* registered by
`createDefaultCodeExecutorRegistry()`. It is language-owned, and `src/language` already imports
`src/execution`, so registering it there would close a dependency cycle. `createRuntime()` registers
it instead, the same way it supplies `createSmalltalkTemporaryInitializer()` — language-owned
execution policy enters through composition, and execution never depends on language (ADR 0046
decision 2a). "Registered" in the table above therefore means *registered by the assembled runtime*.
ADR 0047 extends this existing primitive family with `basic-new-sized`, `indexed-size`, `indexed-at`
and `indexed-at-put`; it does not add an executor representation or a dispatcher/compiler ABI.

## Interface representations

Neither executable nor an implementation. A binding depends on one of these through an
`interface` role edge; the interface never points back.

| Representation | Install with | Holds |
| --- | --- | --- |
| `callable-interface/v1` | `installCallableInterface()` | a callable shape whose every type maps directly to one canonical Value; **frozen** |
| `callable-interface/v2` | `installCallableInterfaceV2()` | the same, plus the composite type grammar: `list<T>` and named records |

`wasm-callable-interface/v1` and `foreign-runtime-callable-interface/v1` predate this and
each embed their own signature. They remain valid for callables already installed through
them; new work uses `callable-interface/v1` with a binding. See ADR 0034.

## Implementation representations

These are never a Block's `code`. They are pointed at through a `dependencies` edge from
an interface or definition artifact.

| Representation | What it holds |
| --- | --- |
| `wasm-binary/v1` | raw WASM bytes — the neutral byte owner for both imported (Cargo) output and compiled `wasm-module/v2` implementations; not directly executable |
| `wasm-component/v1` | a compiled WASM Component; says nothing about which interfaces it satisfies |
| `wasm-module/v2` | a compiled Lagrange Value-handle-ABI module: canonical-JSON executable contract as content + one `implementation` dependency to its `wasm-binary/v1` bytes (ADR 0081) |
| `wasm-module/v1` | FROZEN (ADR 0081): the same contract in stripped metadata with bytes as content; readable/executable in-image via the canonical accessor, never produced, does not survive release |
| `smalltalk/cuis-image-v1` | a Cuis image |
| `smalltalk/cuis-changes-v1`, `smalltalk/cuis-sources-v1` | Cuis support files |
| `smalltalk/cuis-package-v1` | a `.pck.st` package |
| `smalltalk/cuis-runtime-definition-v1` | durable description of a startable Cuis runtime |
| `rust/cargo-manifest-v1`, `rust/cargo-lock-v1`, `rust/source-v1` | explicit Cargo build inputs |
| `rust/cargo-config-v1`, `rust/cargo-vendor-file-v1` | explicit vendored dependency inputs |

## Semantic representations

| Representation | What it holds |
| --- | --- |
| `symmetric-smalltalk/source-v0` | language source text |
| `symmetric-smalltalk/method-source/v1` | a retained native method DECLARATION: the text `JSON.stringify({selector, source, lane})` in that field order (ADR 0096 amendment). Written only for a method authored with `retainMethodDefinition: true`; read only through the class builder (`methodSource`, lane admission) |
| `symmetric-smalltalk/syntax-v0` | parsed syntax |
| `common-lisp/source-v0` | in-image Common Lisp source text (ADR 0099) |
| `common-lisp/syntax-v0` | parsed Common Lisp S-expression AST (ADR 0099) |
| `common-lisp/macro-v0` | durable Common Lisp `defmacro` definition in `common-lisp/namespace/v1` (ADR 0099) |
| `common-lisp/struct-v0` | durable Common Lisp `defstruct` descriptor backed by `ensureClassFromDeclaration` (ADR 0099) |
| `common-lisp/signature-v0` | durable Common Lisp function lambda-list signature (`&optional`, `&rest`, `&key`) |
| `lagrange-code/v0` | language-neutral semantic code; **frozen** — a closed grammar, so new semantics get a new version |
| `lagrange-code/v1` | adds temporaries, statement sequences, assignment, and captures carrying a `snapshot`/`cell` mode; **frozen** |
| `lagrange-code/v2` | adds direct callable Block application (`{op: 'apply', callee, arguments}`, ADR 0098) |

The semantic representation is chosen per compilation unit from what the program needs, and
applies to the whole nested tree: `selectSemanticRepresentation()` returns `lagrange-code/v0`
unless the source declares a temporary, sequences more than one statement, or assigns. Source
needing none of that still compiles to exactly the `lagrange-code/v0` artifact it always did.
`lagrange-code/v1` runs on both lanes. `installWasmBlockTree()` dispatches on the root semantic
representation: v0 keeps the original installer untouched, v1 uses a sibling planner that emits the
`wasm-nested-block-tree/v1` group policy. There is no second "does this need mutable state?"
analysis at install time — the representation is the source of truth.

## Public Smalltalk tokenization

`tokenizeSymmetricSmalltalk(source)` is the same function through the Node root,
`./language`, and the portable artifact entry `src/portable-runtime.js`. The portable
root re-exports the existing lexical owner; it adds no parser, dialect or rendering rule.
Tokenization needs no runtime composition or crypto provider.

The frozen token array contains frozen `{type, value, start, end}` records and an `eof`
token. Spans index the original input string in UTF-16 code units, with an exclusive
`end`. Whitespace and comments are omitted; values may be cooked (for example radix
integers and escaped strings), so preserve original spelling with `source.slice(start,
end)`, not `token.value`. `assign` and `caret` distinguish `:=` and `^` from text inside
strings, comments or Character literals. `legacyAssign` remains a distinct Cuis token
that the native parser rejects. Tokens alone do not establish grammatical validity.

Nontext input throws `TypeError`. A lexical defect throws the existing
`SymmetricSmalltalkSyntaxError` with its UTF-16 `position`; the call returns no partial
stream. The portable entry does not export a new error class. Source displays and
clipboard behavior remain the Object Environment's responsibility; Unicode arrows are
not added to the accepted source syntax. Public identity/span/error and artifact-entry
proofs live in `test/portable-smalltalk-tokenizer.test.js` and the existing portable
artifact differential acceptance tests.

## Generic object layout

A Shape may declare `indexed: none | values`. Absence is the pre-ADR-0047 form and means `none`;
reading an old Shape or Object does not materialize a new field. An Object whose Shape declares
`values` carries an `indexed` array of canonical Values, possibly empty, and a Shape declaring
`none` forbids one. Named slots and the indexed part are both durable graph state: refs and pinned
refs in either place are graph edges and must be visited by `referencesOfRecord()`.

The indexed part is language-neutral and 0-based. It is not `interface-composite/v0`: composites are
ref-free transient boundary data, while indexed object state exists specifically to hold durable
Values including refs. The v1 projection field map remains named-slot-only. Projection
refuses an indexed object rather than returning a partial view. ADR 0064 opens the indexed part at
the *creation* lane: a binding may declare one indexed field, a ref-free `list` whose elements become
the initial indexed part, each ref element authorized by the existing per-target `object/edge-write`
grant. ADR 0065 opens it at the *mutation* lane: a binding may declare one indexed field, replacing
the indexed part under the same version-token CAS — appending leaf elements (`object/write` alone)
or ref elements (`+ per-target object/edge-write` on each added ref) and reordering, while element
removal stays deferred as edge removal and a shrunk list is refused. Indexed-aware *projection*
remains deferred.

## Symmetric Smalltalk kernel

The object graph ADR 0044 dispatches against. `installSmalltalkKernel({images, imageId})` creates it;
`findSmalltalkKernel({images, imageId})` finds it again from nothing but an image id, because refs
returned by the installer die with the process while the image survives.

| Identifier | Meaning |
| --- | --- |
| `smalltalk-kernel/v1` | both the kernel protocol tag and the well-known object id it lives at |
| `smalltalk/behavior-shape/v1` | the fixed Behavior shape: name, superclass, methods, instanceShape |
| `smalltalk/kernel-shape/v1` | the kernel object's shape: the singletons and the kernel classes |
| `smalltalk/array-instance-shape/v1` | `Array`'s zero-named-slot, indexed-Values instance layout |
| `smalltalk/symbol-shape/v1` | the Symbol one-slot (`symbol-spelling`) instance layout |

A behavior record means what its own shape says it means: a `smalltalk/behavior-shape/v1` object gets
ADR 0044 lookup, anything else is a legacy behavior and keeps selector-as-shape-name lookup.
Installing the kernel reinterprets nothing that already exists.

The same rule now applies to a Behavior's `methods` edge. A `smalltalk/method-dictionary-shape/v1`
object — local Shape, no `behavior`, one `tally` slot, and an indexed part of `hash, selector, method`
triples — gets ADR 0049 hashed lookup: one record read, no Shape fetch, and only the pure built-in
Text hash and equality, so lookup can never re-enter dispatch. Anything else keeps the ADR 0044
selector-as-shape-name path. Classes created now get the hashed form; existing ones change only
through `migrateMethodDictionary()`, which seals the legacy dictionary, builds the hashed one at a
deterministic per-Behavior id, and swaps the `methods` edge with one CAS.

Protocol arrives after identity, per lane, through builders rather than through the bootstrap:

| Installer | Installs |
| --- | --- |
| `defineClass()` | a class and its metaclass, wired by the ADR 0044 chain rule |
| `ensureEmptyMethodDictionaryAndBehavior(service, imageId, {behavior, nilRef})` | trusted installer seam for one fixed dictionary-then-Behavior pair; derives the dictionary identity/owner metadata, preserves valid legacy dictionaries, and returns a frozen `{dictionary, behavior}` envelope of durable records. Exact admission uses `ensureObjects`; only newly missing records are atomic together. Exported by the Node root and `./language`; the portable root export set is unchanged. The existing five-argument `ensureEmptyMethodDictionary` keeps its return and capability contract. |
| `ensureClassFromDeclaration()` | an instantiable class from locally declared instance-variable names; the native class owner assigns initial stable slot ids and composes the complete inherited Shape |
| `importCuisNativePackage()` | the ADR 0085 M1/M2 translation from one canonical Cuis v2 package graph to existing native owners: class declarations go to `ensureClassFromDeclaration`; when the image has the native global-namespace protocol, all scoped declared class names go through `publishSmalltalkClassGlobals` into the root before method compilation (Cuis image-global visibility, with ADR 0057 collision/replay semantics); full Cuis method definitions are header-translated and go to `reconcileMethodsFromSource` in the WASM lane. The adapter recognizes only a closed table of exact Cuis base-class identities, each declared for the position it is proved in (`Cuis-Base/Object` as a superclass, `Cuis-Base/Integer` as an instance-side method target), and owns no `CuisExport*`, VM handle, native identity, prior-source/revision state, durable importer state or compiler semantics |
| `defineMethods()` | add-only native methods from semantic `lagrange-code` programs, optionally with captures; exact replay converges and different current semantics are refused |
| `reconcileMethods()` | ADR 0086's explicit native method evolution: exact current semantics are write-free; changed semantics get immutable class-builder-owned revision identities and one expected-version MethodDictionary publication. A method entry may carry `expectedCurrent`, the binding the caller OBSERVED at that position, which the owner requires to still be current at plan time and at every retry boundary: a moved position is `SmalltalkStaleMethodPositionError` (checked BEFORE exact-replay convergence, so an external winner that happens to mean what the caller wanted is still stale), while an UNRELATED selector moving under the write rebases onto the fresh bindings and retries rather than reporting staleness or clobbering the winner. Exhausting the bounded rebase budget is `SmalltalkMethodDictionaryContentionError`, claimable only after that boundary has re-asserted the expectation too, so contention can never stand in for staleness; it does not claim an empty write, because the revision material is published before the final CAS. A guarded write is NOT idempotent under a lost acknowledgement: the position moved (the caller moved it), so re-attempting with the same observation is stale rather than the write-free replay ADR 0086 describes for an unguarded write — a fresh authorized read is how the caller learns its write landed. It also decides the EXECUTION LANE (bead `lagrange-images-it3`), from exactly three places: a NAMED lane is used as named; no lane and no observed revision is the unchanged `neutral` default; no lane and an OBSERVED revision is that revision's lane, read back from the `metadata.lane` this owner published on that Block and never from the current binding. The public E3 seam names no lane, so only the third case is reachable from a consumer. WASM stays WASM, neutral stays neutral, and there is no fallback either way — a replacement the observed lane cannot compile fails with the observed revision still current, because changing execution representation is a migration rather than part of replacing semantics. Lane also participates in identity, so an exact guarded replay stays write-free in the observed lane. An observation that is not a native method revision of this position (absent, not a method, another selector's method, or an unknown lane) and a guarded batch spanning two lanes are `SmalltalkMethodLaneError`; definition is untouched, because `expectedCurrent` is refused on the add-only path. Trusted internal semantics with no authority of its own |
| `installSmalltalkControlFlow()` | `ifTrue:`, `ifFalse:`, `ifTrue:ifFalse:`, `ifFalse:ifTrue:` on True and False (ADR 0045) |
| `installSmalltalkBlockProtocol()` | Publishes validated language-loop targets for classless Block `whileTrue:` / `whileFalse:` and unary `whileFalse`. Unary false-loop routing uses the same primitive with no body; conditions still run through ordinary `value` sends, require canonical Booleans and answer image-local nil. Binary body validation and frame/authority rules remain unchanged; no compiler loop instruction or new primitive is added (ADR 0051). |
| `installSmalltalkAllocationProtocol()` | the `class-of`/`basic-new` primitive Blocks, plus `Object >> class`, `Object >> initialize`, `Class >> basicNew` and `Class >> new` (ADR 0046) |
| `installSmalltalkEqualityProtocol()` | the `built-in-equals`/`built-in-hash` primitive Blocks, plus `Object >> =`, identity `Object >> ==`, its ordinary dynamically dispatched Boolean complement `Object >> ~~`, and `Object >> hash` (ADR 0048). `~~` is compiled Smalltalk source over `==` and `not`; there is no inequality primitive or compiler/importer rule. |
| `installSmalltalkDictionaryProtocol()` | the Dictionary/DictionaryTable Shapes, the six Dictionary primitive Blocks, the `Dictionary` class, and `initialize`, `size`, `includesKey:`, `at:`, `at:put:`, `keysAndValuesDo:` (ADR 0048; enumeration snapshots the pairs before the Block runs, re-sends neither `hash` nor `=`, and promises no iteration order) |
| `installSmalltalkInstanceVariableProtocol()` | the `instance-slot-read`/`instance-slot-write` primitive Blocks (ADR 0050), the `non-local-return` primitive Block (ADR 0055) and the `super-send` primitive Block (ADR 0089), the last two made available to `^` and to `super` by the class-scoped binder through the same reserved-capture seam |
| `installSmalltalkLibrary()` | `Association` and a minimal `OrderedCollection`, written in Smalltalk over the kernel protocols; adds no primitive |
| `migrateMethodDictionary()` | rewrites one Behavior's shape-backed method dictionary into the ADR 0049 hashed form |
| `installSmalltalkIndexedProtocol()` | `Array`, `Class >> basicNew:`, `Array class >> new:`, and `Array >> size`/`at:`/`at:put:` over four more `smalltalk-kernel-primitive/v1` Blocks (ADR 0047) |
| `installSmalltalkArrayEnumerationProtocol()` | Native Array `do:` and `atAllPut:` after Block/Integer protocol installation. Fill delegates every existing index to ordinary `at:put:`, preserves receiver identity and length, stores the supplied Value/ref, and answers the receiver even when empty. No bulk-write primitive. |
| Native Text scalar sequence (`smalltalk-character.js`) | `size` uses the same scalar interpretation as `at:`; `do:` is ordinary Smalltalk over those methods and Integer/Block iteration. Each callback receives the canonical Character, once per Unicode scalar in order; callback answers are ignored, failures propagate, and the receiver is returned. Empty text makes no callback. The pure language-local `text-size` primitive counts no bytes/code units and performs no callback. |
| the `$array` intrinsic (`symmetric-smalltalk-semantic.js` / `-compiler.js`) | literal Arrays allocate through `new:` sent to this intrinsic; nonempty forms then use ordered ordinary `at:put:` sends and one private temporary per literal in `lagrange-code/v1`. The empty `#()` form retains its single v0 send. The compiler names no class and bakes no image-local ref (installation binds the intrinsic to `smalltalk/class/Array`), exactly as `$symbol`/`$nil`. Element positions accept existing literal kinds, bare identifier Symbols, Boolean/nil literals and nested `#(...)` Arrays; executable expressions remain refused. Forced by unchanged YAXO `XMLTokenizer class>>initialize` (bead x4i). |
| `installSmalltalkSymbolProtocol()` | the Symbol Shape/class, `symbol-intern`/`perform-send`/`perform-send-with` primitives, `Symbol >> asString`, `Object >> perform:`/`perform:with:`, and ordinary Text `asSymbol` calling the same captured interner as literals. Exact spelling (including empty/Unicode Text) and canonical image-local identity stay with the existing interner. Conversion adds no primitive, parser syntax, hierarchy or cache. |
| `installSmalltalkStringTestingProtocol()` | Allocation/class-introspection owner installs ordinary Object `isString` false and Text/Symbol true after Symbol protocol exists. Character and other classes inherit the default; application subclasses may override through ordinary method lookup. No host kind switch, new primitive or class hierarchy. Base allocation prerequisites remain unchanged. |
| `installSmalltalkCharacterProtocol()` | the canonical image-local Character Shape/class and shared literal/Text-index/public `Character class>>codePoint:` interner (ADR 0090), plus ordinary `Character >> codePoint` over the existing scalar slot, `isAscii` (exactly scalars 0–127), uppercase-only `digitValue` (0–9/A–Z map to 0–35, all other scalars to -1), partial `asciiValue` (ASCII scalars only, canonical nil outside 0–127), and the exact pinned `isSeparator` (seven scalars) and `isDigit` (ASCII 48–57) classifications. `isLetter` matches all pinned Latin-1 scalars 0–255 and explicitly refuses wider classification via `isLetterOutsideLatin1`; it composes ordinary Integer ranges and Boolean branches. Classification composes `codePoint`, Integer equality and lazy Boolean `or:`; it adds no primitive, host Unicode rule, generic Array membership or second state/recovery owner. |
| `installSmalltalkCharacterRangeProtocol()` | Separate post-global Character `to:` constructor: fresh native Array of inclusive canonical Characters using ordinary Array allocation/indexed writes, Integer iteration and public `Character class>>codePoint:`. Equal bounds make one element, adjacent descending bounds make none, and wider descending bounds fail existing negative-size validation. Installed-method and public-global prerequisites are checked before publication; basic Character interning retains its smaller dependency surface. Proven in both lanes and at every interrupted installation write. |
| `installSmalltalkTextByteArrayProtocol()` | the byte-sequence primitive family (`text-utf8-bytes`, private `unicode-scalar-utf8-bytes`, `bytearray-utf8-text`, `bytearray-size`, `bytearray-at`, `array-to-bytearray`) plus `Text >> utf8Bytes`/`asString`/`isEmpty`, `ByteArray >> utf8Text`/`size`/`at:`, and `ByteArray class >> fromArray:`. The scalar encoder is captured only by WriteStream after ordinary `Character>>codePoint`; it publishes no Character conversion selector and keeps all UTF-8 production in this existing codec owner. `Text>>isEmpty` is the one ordinary result observation forced by ADR 0091's unchanged tokenizer and is implemented through existing equality with empty Text, not a size primitive. A *separate* family from ADR 0047 indexed primitives: Text/bytes Values are immutable Values dispatching through kernel classes, not indexed image objects. UTF-8 is the only codec; ByteArray remains immutable — no `at:put:`. |
| `installSmalltalkSubclassProtocol()` | the `subclasses-of` primitive Block, plus `Class >> subclasses` and `Class >> allSubclasses` written in Smalltalk over OrderedCollection; the per-class subclass registries themselves are maintained by `defineClass` |
| `installSmalltalkIntegerPrintingProtocol()` | native `Integer >> printOn:base:`, ordinary Integer protocol usable by any native code, added because a real imported consumer sends it (bead lagrange-images-nv1.6: the pinned upstream Cuis JSON package's `Integer>>jsonWriteOn:` is `^ self printOn: aWriteStream base: 10`). It writes to its ARGUMENT through ordinary message sends, as the real protocol does, so the stream it is handed decides what write protocol is required — measured to be exactly one `nextPutAll:` per print. Digits come from the `//` and `\\` this file already installs and the text from the existing `Array` -> `ByteArray class >> fromArray:` -> `ByteArray >> utf8Text` conversion: no new primitive, and no character or text semantics invented inside Integer. Base 10 is the only base a consumer backs and the only base the proof claims. The method DECLARES the domain it is correct on — 2 to 36 — and refuses anything else by sending a selector nothing implements: without that, `base: 1` never terminates (`value // 1` is `value` forever, and the executor imposes no step budget) and a negative base silently answers punctuation, because `48 + digit` for a negative digit is still a legal byte. Within the declared range the digit-to-byte step needs the ordinary letter branch, and one base-16 case is checked against real Cuis so that branch is not unproven. Installed after the global namespace because its source names `Array` and `ByteArray`; ownership stays in `smalltalk-integer.js`. |
| Native ReadStream `next` (`smalltalk-read-stream.js`) | Ordinary cursor/read-limit comparison answers `collection at: (position := position + 1)` while input remains, and canonical nil at EOF without a write. Text `at:` supplies canonical scalar Characters; the stream adds no decoder or host object mutation. Replaying installation preserves consumed input. Public cursor accessors, stream `peek` and `atEnd` are not implied. |
| `installSmalltalkReadStreamProtocol()` / `installSmalltalkTextReadStreamProtocol()` | Ordinary native ReadStream construction: class/instance `on:` allocates and initializes collection, zero position and scalar read limit; Text `readStream` names the published ReadStream global. Class/layout/initialization belong to `smalltalk-read-stream.js`; scalar Text size stays with the Character/Text owner. Standard-image composition publishes the class between the stages. No host stream, new primitive, public cursor or read protocol is implied. Proven in both lanes and after every interrupted installation write. |
| `installSmalltalkSetProtocol()` / `installSmalltalkArraySetConversion()` | Ordinary native Set class with private Dictionary membership and `initialize`, `add:`, `includes:`, `size`, `do:`. Dictionary remains authoritative for equality/hash deduplication; `add:` answers the supplied argument. Standard-image composition publishes Set between the two stages, so Array `asSet` compiles through the normal global binding and enumerates its source into a fresh Set without changing the Array. No host Set representation or primitive. |
| `installSmalltalkWriteStreamProtocol()` | an ordinary native `WriteStream`, published as an ordinary global, holding two instance variables (`collection`, and one private ordered accumulation), plus the native convenience method `Text class >> streamContents:` (ADR 0091). WriteStream has six selectors: `class >> on:`, instance `on:`, `nextPut:`, `nextPutAll:`, `contents` and `reset`. Reset clears the one private accumulation and returns the same stream, so subsequent writes cannot retain a stale suffix. Both writes append tagged entries to the same state and answer the stream, while `contents` remains the only result constructor; the private tag preserves the element/chunk distinction without separate channels. Text chunks use `Text>>utf8Bytes`; Character elements are retained semantically until `contents`, which sends ordinary `codePoint` and delegates scalar encoding to the private primitive at the existing Text/ByteArray codec owner. WriteStream knows no Character object id, slot, record or UTF-8 arithmetic. `Text class >> streamContents:` captures the installed WriteStream Class, constructs it on empty Text, evaluates its producer Block once, ignores the Block answer, and returns `contents`; it owns no accumulation or reconstruction. The pinned oracle proves the upstream UnicodeString operation and its Utf8EncodedWriteStream `nextPut:` have the same evaluation/result, exact self return, ordered ASCII/BMP/supplementary and mixed element/chunk semantics on the forcing path; native results are honestly canonical Text, not simulated UnicodeString objects. Empty/absent writes contribute nothing. `with:`, arbitrary positioning, reading a WriteStream, mutable String, arbitrary collection-element writes and the Cuis PositionableStream/Utf8EncodedWriteStream hierarchy remain absent. The Cuis adapter translates only the exact foreign receiver locator to `Text streamContents:` and owns none of this execution. |
| `installSmalltalkClassVariableSupport()` | the ClassVariableBinding Shape/class with `value`/`value:` methods; `declareClassVariables()` creates hierarchy-scoped bindings |
| `smalltalk-class-state.js` (`ensureClassStateCompanion()`, `classStateCompanionFor()`) | class-instance state: the per-class companion (`smalltalk/class-state/<ClassName>`) holding class-instance *values*, and the dynamic-self routing that resolves a class-side slot access to the dynamic class's companion |

Class-instance variables are the per-class counterpart of class variables. A metaclass instance
Shape declares the logical class-instance layout; a per-class companion object holds the values.
`defineClass()` ensures a companion whenever a class has a visible class-instance layout (its own
or inherited), preserving already-written values on rediscovery. A class-side method names a slot
by its *defining* metaclass but reads/writes the slot of its *dynamic* self class: the
`instance-slot-read`/`instance-slot-write` primitives keep their single operation, and physical
resolution routes a class object (whose slot is absent from the fixed Behavior shape) to the
dynamic class's companion. An explicitly supplied `metaclassInstanceShapeRef` obeys the same
complete inherited-slot-id rule as an ordinary instance Shape — a subclass may extend but must not
drop inherited class-instance slots.

A boolean Value dispatches by bridging to that image's `true`/`false` object, which becomes the
send's `effectiveReceiver` — the optional second key of a dispatch resolution. Every other immediate
Value still takes its class from its kind.

A class is instantiable when its `instanceShape` is a Shape ref; `nil` there means not instantiable,
and an empty Shape is a valid zero-slot layout. `defineClass()` still stores `nil` when no
`instanceShapeRef` is supplied, so no class written before ADR 0046 changes meaning.

`ensureClassFromDeclaration()` is the native declaration boundary added under ADR 0085 M1. Its
caller supplies ordered, locally declared instance-variable names, never Shape or slot ids. The
class builder derives each initial slot id from the defining native Class identity plus the declared
name, preserves the nearest complete inherited layout, and routes the completed immutable Shape and
Class/Metaclass through the existing admission owners. A later rename must preserve an existing slot
id through an explicit migration; changing a declaration name is not inferred to be a rename.

Class-hierarchy introspection keeps its state out of the fixed Behavior record. `defineClass()`
maintains a per-class durable subclass registry at `smalltalk/subclasses/<ClassName>` — an
ordinary image object with this image's Array instance Shape (zero named slots, indexed values),
no behavior (kernel representation, like a hashed MethodDictionary), holding direct-subclass refs
in its indexed part. Defining `C` under superclass `S` appends `C` to `S`'s registry idempotently
(CAS on the registry version) and ensures `C`'s own empty registry; only the class object's
superclass edge is registered, never a metaclass edge. The subclass-registry owner validates the
immutable record fields and unique local-ref membership after seed admission. A malformed occupant
is a `SmalltalkSubclassRegistryConflictError`, never normalized. If an append CAS loses, the owner
rereads once: an already-present requested membership converges, while a different winner is the
same domain conflict; there is no overwrite, raw backend conflict, or retry loop. A missing registry
reads as empty, which is also how kernel classes read: `installSmalltalkKernel` writes its class graph
directly and maintains no registries, so `Integer subclasses` answers empty. `subclassesOf` reads the
registry and answers an image Array
(arena-minted inside an execution, durable create-once outside one); `Class >> subclasses` wraps
it in an OrderedCollection and `Class >> allSubclasses` takes the transitive closure, both
ordinary Smalltalk installed after the library.

Nested Block publication is one implementation, in `smalltalk-nested-blocks.js`, shared by
`installSymmetricSmalltalkBlock()`, `defineMethods()` and `reconcileMethods()`. A method's nested identities derive from
its own deterministic method id plus the semantic block id, and every write is ensure-exact-or-create
— as are the WASM tree installers and `CompilationService` outputs, so a partial install converges on
an identical retry rather than colliding with its own earlier output. In the WASM lane a method with
nested Blocks is published by `installWasmBlockTree()`, which already plans a shared module and
already dispatches on v0 versus v1.

ADR 0050 adds no executable representation either. `compileSymmetricSmalltalkMethod()` and
`defineMethodsFromSource()` and `reconcileMethodsFromSource()` are class-scoped compilation entry points *beside*
`installSymmetricSmalltalkBlock()`, not above it: a Block still compiles with no class in sight, while
a method resolves its free names against the defining class's visible instance layout and carries the
stable slot **id** rather than the source name. Slot access rides two further
`smalltalk-kernel-primitive/v1` operations, and the primitive proves at execution that the target is
the activation's own `self` *and* that the slot is declared by the method's defining Behavior — the
two facts travelling from dispatch in a transient invocation envelope that reaches no record.

ADR 0089 adds no executable representation and no `lagrange-code` operation either. `super` is a
reserved pseudo-variable, never a Value, and `super <selector>` lowers to an ordinary send of one
further `smalltalk-kernel-primitive/v1` operation reached through the `$superSend` reserved capture —
the same seam `^` uses. It is the one VARIADIC primitive, because the message it forwards is: its
arguments are the selector Text plus the message's own, so unary, binary and keyword super sends are
one operation. The primitive reads the *same* transient invocation envelope the slot primitives read,
takes `superclass(frame.definingBehavior)` and hands it to `lookupSelector` — it owns no superclass
walk and decodes no MethodDictionary — then activates the resolved method through the invocation
owner's `prepareResolvedDispatch`, which is the one internal seam for "activate a method the language
already resolved, with the frame that lookup produced". The callee therefore owns a frame naming the
Behavior that ACTUALLY supplied the method, which is what makes a chained `super` walk the chain, and
class-side works over the derived metaclass hierarchy with no separate rule.

ADR 0048 adds no executable representation: the equality, hash and Dictionary operations are further
`smalltalk-kernel-primitive/v1` primitives reached the same way. A `Dictionary` keeps stable identity
and one `table` ref; a `DictionaryTable` is an internal graph object (no `behavior`) whose indexed
part holds `capacity * 3` bucket Values as `hash, key, value` triples. Published tables are immutable
by language contract — a mutation writes a whole new snapshot and compare-and-sets the single
`table` ref, so a reader sees one complete mapping or the other. General lookup really sends `hash`
and `=`, so user overrides work; the pure helpers in `smalltalk-equality.js` are what a later
Text-only MethodDictionary fast path would use instead. Instance Shapes
are complete inherited layouts: a subclass may add indexed storage, but once an ancestor declares
`indexed: values`, a concrete descendant may not drop it. `Array` is fixed-size: `basicNew` gives its
zero-length form, `basicNew:` establishes the length and fills every element with that image's `nil`.
The object model remains 0-based; ordinary Smalltalk `at:`/`at:put:` methods translate their 1-based
indices before invoking the language-owned primitives.

## Authorized native Smalltalk browsing

`src/language/smalltalk-browse.js` (ADR 0087) is the public read seam an inspector, class browser or headless
tool uses to describe a native Symmetric Smalltalk class or one of its methods. It is an Images
semantic API — origin-neutral native Smalltalk facts, not an Object Environment DTO and not a Cuis
API — and it is read-only.

| Identifier | Meaning |
| --- | --- |
| `smalltalk-class-description/v1` | `{format, class, name, side, superclass, classSide, layout, selectors, provenance}` |
| `smalltalk-method-description/v1` | `{format, class, side, selector, method, source, provenance}` |

`side` is `instance` or `class`, decided the way the kernel ties the metaclass knot
(`behavior(aMetaclass) == Metaclass`), never by an object-id spelling. `superclass` is `null` at the
root rather than the kernel `nil`. `classSide` is the metaclass of an instance-side class and `null`
for a Metaclass. `layout` is `null` for a Behavior that declares no instance layout at all and
`{instanceVariables, indexed}` otherwise — the complete native instance layout by NAME and in order,
never a slot id. `selectors` is the class's OWN protocol in canonical order; inherited protocol
belongs to the Behavior that declares it and is browsed there. `method` is the exact Block ref the
class's method dictionary binds.

The seam composes owners rather than decoding records: `readBehavior` and `findSmalltalkKernel` for
class identity and the kernel's `nil`/`Metaclass`, the class builder's `methodBindings` for
representation-neutral selector bindings, the instance Shape for layout, and
`authority/object-resource.js` for Class object authority plus
`smalltalk-method-position-resource.js` for the public logical-position operation/resource name.
Behavior slot ids,
MethodDictionary representation/buckets/tally/seal, backend `_version`, instance-Shape ids, a
method's code artifact or compiled WASM representation, Spur/Cuis object identity and the Cuis
import adapter's transient mappings all stay behind it.

Authority is two independent checks, and neither is inherited from the other:

```text
class browsing    object/read on the Class (or Metaclass) OBJECT
method browsing   that same class check, AND smalltalk-method/read on the exact
                  {imageId, Class/Metaclass, selector} logical position
```

A class's own MethodDictionary is covered by the class's single check — it is the Class's storage
representation, at an id derived from the Class, with no behavior edge of its own — for the same
reason a Project's member records are covered by the Project's read. Class authority therefore
yields selector NAMES and never the method behind one. The method-position resource is constructed
purely and injectively from the public locator, discloses no existence, and remains stable while an
immutable Block revision changes. It authorizes only the CURRENT method at that exact position
through this semantic seam. It does not authorize another selector/class/side/image, a superseded
revision, or direct generic reading of the returned Block. A `superclass`, `classSide` or `method` ref
in a description is still a locator; direct browsing needs that object's own grant, and nothing is
inferred from Project membership or graph reachability.

Class browsing validates input, requires Class `object/read`, then reads. Method browsing validates
input, requires Class `object/read`, requires exact logical-position `smalltalk-method/read`, and only
then resolves the selector or reads any graph record. A denied caller therefore cannot tell an
existing, missing or dangling method position, or which revision is current — all are
`AuthorityError`.

`source` and `provenance` are optional, and `null` is a truthful answer rather than a placeholder
(ADR 0096). `source` is the native source text the class builder retained with a method revision;
its `methodSource` reader follows that revision's explicit derivation edges.
`provenance` is normalized metadata retained on the Class/Metaclass record or on the method's
revision Block. Retention is opt-in, so a class or revision installed without it answers `null`, and
a replacement revision never reports an earlier revision's source or provenance.
`importCuisNativePackage` returns transient associations and writes no durable side table; it
retains source and provenance through the class builder only when asked. Cuis provenance is optional
metadata on a native result; a Cuis-imported class browses through this same seam with the same
result shape, and its origin selects no second lane.

## Authorized in-image Common Lisp browsing

`src/language/common-lisp-browse.js` (with logical-position vocabulary in
`src/language/common-lisp-definition-resource.js`, ADR 0087, ADR 0099, bead `lagrange-images-gn41`)
is the public read-only seam an inspector, browser, or headless tool uses to describe an in-image
Common Lisp namespace (`common-lisp/namespace/v1`) or one of its defined functions, macros,
`defstruct` types, or special variables.

| Identifier | Meaning |
| --- | --- |
| `common-lisp-namespace-description/v1` | `{format, namespace, functions, macros, structs, variables}` |
| `common-lisp-definition-description/v1` (`kind: 'function'`) | `{format, namespace, kind, name, function, signature, source}` |
| `common-lisp-definition-description/v1` (`kind: 'macro'`) | `{format, namespace, kind, name, lambdaList, source}` |
| `common-lisp-definition-description/v1` (`kind: 'struct'`) | `{format, namespace, kind, name, class, className, include, concName, constructor, predicate, copier, slots, localSlots}` |
| `common-lisp-definition-description/v1` (`kind: 'variable'`) | `{format, namespace, kind, name, value}` |

Authority follows the exact ADR 0087 two-step discipline:

```text
namespace browsing    object/read on the namespace OBJECT (common-lisp/namespace/v1)
definition browsing   that same namespace check, AND common-lisp-definition/read on the exact
                      {imageId, namespaceId, kind, canonicalName} logical position
```

Namespace authority yields the sorted canonical symbol names of `functions`, `macros`, `structs`,
and `variables` (filtering out internal compiler-generated `%`-prefixed helpers) and never reads the
`GlobalBinding`, `Block`, or `CodeArtifact` records behind them. Definition browsing validates pure
caller input, requires both grants before touching the graph (preserving the no-existence-oracle
guarantee across existing, missing, and dangling definitions), and delegates semantic resolution to
`src/language/common-lisp.js`. For a `struct` definition, the returned `class` `ObjectRef` is a
locator to the backing native Smalltalk class, which the caller can browse through
`authorizedDescribeSmalltalkClass` under that class's own grant.

The same module holds the authorized install and replace seams (ADR 0111): program, system,
stored system and replace. They accept only `common-lisp/namespace/v1`. The installer plans the
whole program before its first write, expanding every body while it plans, and each demand below
precedes the first write of the program, component or replacement it admits:

```text
every seam        object/read, then object/write, on the namespace object, before any read
install program   common-lisp-definition/write on every definition the install would overwrite or
                  take the calls of (a macro over a function, a function over a macro), in
                  canonical (kind, name) order; object/read on the Smalltalk class a new struct or
                  class would create, which must not exist
install system    common-lisp-definition/write on the system and on each dependency system
                  supplied with the call, then the program demands for each component before it
                  is installed; a system definition is read as data, and a reader macro in one is
                  refused
stored system     object/read on the system artifact and each component artifact and
                  common-lisp-definition/write on each system, then the program demands for each
                  component, on the text read from its artifact
replace           common-lisp-definition/write on the named position; the source must define
                  exactly that definition after package resolution
evaluation        common-lisp-program/execute on commonLispProgramResource(imageId, source), which
                  names the Image, the namespace and the SHA-256 of the exact program text (each
                  component's text for a system); asked before the first evaluation of the
                  program's code (a reader-macro handler, a macro or long-form defsetf body, an
                  init form, a slot default, a component top-level expression) and before any
                  write; implied by no read or write grant, and implying none. It authorizes that
                  text, with whatever installed macros it reaches; it is not a closure
                  authorization
no resource       a change to an existing reader macro, setf expander or package, a Smalltalk class
                  no struct or class owns, and a name whose binding is another spelling's are
                  refused under authority
apply             binds against the namespace the plan observed: a name the plan saw unbound is
                  created and never adopted, so a definition another writer makes after admission
                  is a conflict, not an overwrite. The apply is a sequence of conditional writes;
                  a conflict stops it and leaves what was written (ADR 0111 lists it)
```

## Authorized native Smalltalk method replacement

`src/language/smalltalk-authorized-method-replacement.js` (ADR 0088, bead lagrange-images-qax slice C2,
Object Environment E3, GitHub #218) is the public WRITE seam beside the ADR 0087 read seams. It advances ONE
EXISTING method at `{Class/Metaclass, selector}` to explicitly supplied new source, and nothing else:
no method addition, no removal, no class editing, no batch editing, no durable source, no
protocol/category, no Cuis provenance, no public compiler and no public reconciliation API.

```text
authorizedReplaceSmalltalkMethod({images, compilation, imageId, classRef, selector,
                                  source, expectedVersionToken, require})  ->  {replaced: true}
```

The workflow is the pair: `authorizedReadSmalltalkMethodForUpdate` answers
`{descriptor, versionToken}`, and that token is handed back here unchanged. Both are published on
`src/runtime.js` and `src/portable-runtime.js` as the exact owner functions. First reads and every
fresh reread use ADR 0087's same Class + stable logical-position read authority; they never predict
or pre-grant the current immutable Block revision.

Order is the contract, and each step exists to kill a specific failure:

```text
1  validate caller-owned shape           pure; cannot be an existence oracle
2  validate the token's scope            pure; a token for another position is REFUSED, never reinterpreted
3  require object/write on the Class     before ANY record is read
4  resolve the current binding           through the ONE current-binding reader (methodBlockRef)
5  admit the token against it            the caller's observation, never a fresh substitute
6  stale -> refuse                       BEFORE any compilation is invoked
7  reconcileMethodsFromSource(...)       with expectedCurrent = the caller's ORIGINAL observation
8  map only public semantic outcomes
```

Authority is ONE `object/write` on the declaring Class or Metaclass, because a replacement mutates
that Behavior's selector-BINDING state. It is deliberately NOT demanded on the previously bound
Block: that Block is immutable revision material (ADR 0086 decision 1) and is not what changes —
the binding stops pointing at it. Write is never inferred from a class `object/read`, a Block
`object/read`, possession of refs, Project membership, or possession of the token: **a version token
is an assumption about state and confers zero authority.** Authorization precedes existence
disclosure, so an implemented selector, an unimplemented one and a missing class are one
`AuthorityError` to a denied caller.

The seam owns no concurrency semantics. What "still current" means once a write is in flight, the
unrelated-selector CAS rebase, the bounded contention budget and immutable revision publication all
stay at the class builder (see the `reconcileMethods()` row above), reached by passing the caller's
observation through as `expectedCurrent`. The pre-compilation admission in step 5 is not a second
authority on staleness: the same observation is re-asserted by the owner at plan time and at every
rebase boundary, and the owner's verdict is final. Step 6 exists so that a stale caller receives the
stale verdict rather than a compiler diagnostic, and so that source already known to be inadmissible
is never compiled. The caller's token is never replaced by a fresh read — that substitution would
make a stale conflict unobservable, which is exactly what #218 asks this operation to prove it
cannot do. An ABSENT selector is stale rather than a fresh definition, the same rule the owner
applies, because E3 adds no method.

**No execution lane is published, and none is chosen here.** A `lane` parameter would publish a
compiler knob on a seam that exposes no compiler, and discovering the bound method's lane HERE would
mean decoding its Block's code artifact — the second-decoder path ADR 0087 rejected for the read
seam. So this seam does not know, and must not learn, how the method it replaces executes; a
structural proof keeps it free of any lane name, Block/CodeArtifact read or representation branch.

What happens to the lane is the class builder's decision (bead `lagrange-images-it3`, ADR 0088
decision 6 as amended): **E3 exposes no lane choice, and for a replacement guarded by an observed
native revision the native method evolution owner preserves that revision's execution lane.** WASM
stays WASM and neutral stays neutral. It is a rule about native methods rather than about imported
ones — a native method replacement preserves its existing native execution policy, whatever produced
it — and imported Cuis material is simply the first consumer to notice, because every Cuis-imported
method is installed in the WASM lane.

Replacing what a native method MEANS is never also a migration of how it RUNS, and there is no
fallback: if the observed lane cannot compile the replacement source, the replacement fails and the
observed revision stays current. The token already names the observed immutable binding, so the
Environment never has to know what a lane is. An observation that is not a native method revision of
this position — absent, not a method, a method of another selector, or recording no known lane — is
`SmalltalkMethodLaneError`, passed through unrestated because it already names only the caller's own
position.

`source` is explicitly supplied NEW source and is not persisted: ADR 0087's `source: null` remains a
truthful answer after a successful replacement, and #218 point 5 scopes E3 that way on purpose. The
receipt is frozen `{replaced: true}` and carries no Block ref, descriptor, replacement token or
source, because the consumer has committed to a fresh authorized reread as displayed truth (#218
point 4) — and a successful replacement legitimately rebinds to a FRESH Block identity. The receipt
says "the position now denotes the source you supplied", not "a record was written": source that
means exactly what is already bound is ADR 0086 exact replay against the state the caller observed,
so it is a write-free success with the same receipt and an unmoved binding.

The public taxonomy is discriminated by `error.name`, which is the only discriminator available to a
consumer reaching the seam through `src/portable-runtime.js` (these classes are internal):

| `error.name` | Meaning |
| --- | --- |
| `SmalltalkMethodReplacementInputError` | malformed caller-owned input; its own class because the native semantic compiler also rejects bad SOURCE with a bare `TypeError` |
| `SmalltalkMethodPositionTokenError` | malformed token, or one issued for another image/class/selector |
| `AuthorityError` | the caller's own `require` denied `object/write` |
| `SmalltalkMethodTargetError` | after authorization: no such native method position. Names only the caller's own position and forwards no owner diagnostic, because those name the class's MethodDictionary record |
| `SmalltalkStaleMethodPositionError` | the observed binding is no longer current (the class builder's own class, unchanged) |
| `SmalltalkMethodLaneError` | the observed revision records no usable execution lane, so the lane owner cannot preserve it |
| `SmalltalkMethodReplacementContentionError` | transient: the position is unchanged and was not advanced; retry from a fresh read. Covers BOTH an exhausted rebase budget and a dictionary sealed for migration, because the caller's response to either is the same and neither is a statement about the request. A position-scoped restatement of the owner's dictionary-scoped outcomes, which name the class's MethodDictionary record. It does not claim an empty write |
| anything else | the native compiler/source owner rejected the source. Only the class builder's own semantic refusals are restated; a host or transport failure of the binding read propagates as raised, because it is not a statement about this position |

No backend `VersionConflictError` escapes raw or as a `cause`, and no MethodDictionary ref,
representation or version, backend version, winning Block ref or replacement token appears in any
refusal. Current truth comes only from a fresh authorized read.

The module is deliberately NOT listed in `src/language/index.js`: that barrel is `export *` and
`src/runtime.js` re-exports it, so adding it there would publish the module's internal error classes
— and any helper a later change adds — on the package's `.` and `./language` surfaces. The one
public name is re-exported by name from both reviewed roots instead. See the barrel trap in
[the runbook](runbook.md#traps).

## Authorized Cuis native import

`src/language/smalltalk-authorized-import.js` (ADR 0094, Object Environment E4) is the public WRITE seam
for bringing a canonical `smalltalk/cuis-semantic-export-v2` manifest, or a caller-declared scope of
it, into an image:

```text
authorizedImportCuisPackage({images, compilation, imageId, manifest, scope, require,
                             signal, onProgress})  ->  {imported, admitted}
```

Order is the contract: validate caller-owned input and the adapter's pure plan (no read) -> demand
the set computed from that plan, in canonical order -> hand the import to the adapter with progress
and cancellation plumbing -> map the outcome. The demand set, as data:

| the import | demand |
| --- | --- |
| declares class `Name` | `object/create` on `smalltalk/class/Name` |
| names a mapped superclass (`Object`, `Array2D`, `TextModel`) | `object/write` on that Class object (its subclass registry is its storage representation) |
| installs an extension method on mapped `Integer` | `object/write` on `smalltalk/class/Integer` (ADR 0088's rule) |
| declares any class | `object/write` on `smalltalk-global-namespace/v1` (publication) |

Progress events are `{event: 'begin' | 'admitted', phase: 'class' | 'globals' | 'methods', identity,
methods?, totals}`; cancellation is checked before each declaration, before publication and before each
class's method group, never inside an owner's write. Outcomes by `error.name`:

| `error.name` | Meaning |
| --- | --- |
| `SmalltalkImportInputError` | malformed caller-owned input |
| `CuisNativeImportError` | the adapter refused the manifest/scope before the first native write; nothing admitted |
| `AuthorityError` | the caller's own `require` denied a demand; nothing read |
| `CuisNativeImportAbortedError` | cancelled between declarations; `admitted` and `reason` are exact |
| `SmalltalkImportRefusedError` | a native owner refused a covered declaration after earlier admissions; `phase`, `identity`, `admitted`, and the owner's refusal as `cause` |

Nothing rolls back; a corrected or repeated import converges (exact replay is write-free) and reports
the already-landed declarations as admitted again. Published by name from `src/runtime.js`, never
through the language barrel.

## Synchronous authority checks

Every authorized seam, callable image binding, host-import provider, foreign-runtime transport and
`ActivationExecutor` routes its `require` validation and invocation through the single owner in
`src/authority/authority-service.js` (`assertSynchronousRequire`, `assertSynchronousRequireResult`,
`invokeRequireSynchronously`, bead `lagrange-images-kgip`):

- `require` must be a synchronous, non-generator, void-returning function:
  - Normal return of `undefined` (`result === undefined`) means admitted.
  - A synchronous throw means refused.
  - Any other return value (`result !== undefined`) is invalid and refused synchronously (fail
    closed) with `TypeError` (or the seam's `TypeError` input-error subclass, such as
    `SmalltalkMethodReplacementInputError` or `SmalltalkImportInputError`).
- Non-functions and `AsyncFunction`, `GeneratorFunction`, and `AsyncGeneratorFunction` callbacks
  (checked via `Object.prototype.toString.call`) are rejected upfront even when a call has zero
  demands.
- Returning any non-`undefined` value — including a Promise, sync or async generator/iterator,
  custom thenable, boolean, number, or object — is refused. Strict void-returning compatibility is
  intentional: wrapper callbacks must use a block body (`(demand) => { log.push(demand); }`) rather
  than returning a truthy or numeric expression value.
- Rejection-suppression scope is bounded to unmodified genuine native `Promise` instances
  (`Object.getPrototypeOf(result) === Promise.prototype` with no own `then` or `constructor`),
  where `Promise.prototype.then.call(result, () => {}, () => {})` prevents `UnhandledPromiseRejection`.
  Arbitrary custom thenables or Promise subclasses are refused without ever invoking user-defined
  `.then` methods.

## ABI and contract identifiers

Not representations — these appear inside artifact content as an `abi` or contract tag.

| Identifier | Meaning |
| --- | --- |
| `wasm-scalar-call/v0` | frozen scalar foreign-WASM ABI: no imports, one scalar result |
| `lagrange-value-handle/v1` | adds synchronous `cell_get`/`cell_set` and snapshot-counted closure sites (ADR 0043) |
| `lagrange-value-handle-resumable/v2` | the same, with cells correct across suspension and resumption |
| `foreign-runtime-value-call/v0` | canonical-Value call into a live foreign runtime |
| `lagrange-value-handle/v0` | internal WASM Value-handle ABI |
| `lagrange-value-handle-resumable/v1` | resumable non-tail effect ABI |
| `lagrange-cuis-stdio/v1` | Cuis provider transport (boolean/integer/float64/text/bytes), below the interface layer; `/v0` was integer/boolean only |
| `cuis-runtime-definition/v0`, `cuis-build/v0` | artifact content contracts |
| `authority-grant/v0` | exact-match `{operation, resource}` grants; execution-time only, never durable |
| `object-resource/v0` | injective authority resource name for an object; build only via `objectResource()` |
| `project-materialize-resource/v0` | injective authority resource name for bounded Project creation (`project/materialize`, ADR 0110) over the closed durable record-kind vocabulary (`shape`, `object`, `code-artifact` with exact `representation`, `lexical-environment`, `block`); build only via `projectMaterializeResource()` |
| `smalltalk-method-position-resource/v0` | injective authority resource for one logical `{imageId, Class/Metaclass, selector}` position; build only via `smalltalkMethodPositionResource()` and use with `smalltalk-method/read` |
| `object-version/v0` | opaque object-scoped optimistic-concurrency token; build only via `objectVersionToken()` |
| `interface-composite/v0` | schema-directed envelope carrying one composite InterfaceValue as bytes; undecodable without the declared interface type. The Component lane unpacks it; the foreign-runtime lane carries the payload alone, with the host owning the header |

## Where things live

```text
src/authority/       transient execution authority; never durable, never a Value
src/value/           canonical Values; the smallest thing in the repo, keep it that way
src/object/          shapes, generic objects, refs
src/graph/           graph bundles, deterministic ensure, provisioning, object locator and remote resolution
src/image/           GraphImageService and canonical image storage-layout naming
src/code/            CodeArtifacts and representations
src/execution/       activation model, executor registry, block application
src/language/        Symmetric Smalltalk personality (parser, compiler, dispatch)
src/wasm/            both WASM lanes: internal Value-handle ABI and foreign callables
src/foreign-runtime/ long-lived foreign runtimes, providers, definitions, callables
src/toolchain/       external toolchain providers and deterministic reuse
src/backend/         storage seam: mock and Lagrange backends
src/runtime.js       composition root and the public export barrel
src/runtime-composition.js  the composition stages both roots run (internal)
```

The real Lagrange lane attaches at the same `src/backend/` seam: its application process
enters only through `createBackend` and `LagrangeBackend.start`. The Core peers it joins
(`fixtures/real-lagrange-core-peer.js`: a seed and a joiner on one host, observed ready through
Core's own node-activity and publication facts) are test composition, not a second runtime
path; see [the ownership map](ownership.md).

Adding a public name means adding it to a module that `src/runtime.js` re-exports with
`export *`. See the barrel trap in [the runbook](runbook.md#traps).
