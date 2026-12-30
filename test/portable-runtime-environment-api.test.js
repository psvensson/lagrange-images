import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

import * as portable from '../src/portable-runtime.js';
import {installSmalltalkKernel, findSmalltalkKernel} from '../src/language/smalltalk-kernel.js';
import {
  classProvenance,
  defineClass,
  ensureClassFromDeclaration,
  methodProvenance,
  methodSource,
  smalltalkClassObjectId,
} from '../src/language/smalltalk-class-builder.js';
import {
  defineMethodsFromSource,
  instanceVariableBindings,
} from '../src/language/smalltalk-instance-variables.js';
import {installSymmetricSmalltalkStandardImage} from '../src/language/smalltalk-standard-image.js';
import {resolveGlobal} from '../src/language/smalltalk-globals.js';
import {importCuisNativePackage} from '../src/language/cuis-native-import.js';
import {installManagedProjectRelease} from '../src/project/managed-installation.js';
import {readManagedProjectInstallation} from '../src/project/installation-state.js';
import {authorizedImportCuisPackage} from '../src/language/smalltalk-authorized-import.js';
import {installCallableInterfaceV2} from '../src/callable/interface-v2-artifacts.js';
import {resolveCallableInterface} from '../src/callable/binding-artifacts.js';
import {installImageCreationBinding} from '../src/callable/image-creation-binding.js';
import {
  installImageMutationBinding,
  parseImageMutationBindingArtifact,
} from '../src/callable/image-mutation-binding.js';
import {installImageObjectReadBinding} from '../src/callable/image-object-read-binding.js';
import {installImageObservationBinding} from '../src/callable/image-observation-binding.js';
import {packCompositeValue, unpackCompositeValue} from '../src/callable/composite-codec.js';
import {
  normalizeTypeDeclarations,
  resolveDeclaredType,
} from '../src/callable/type-grammar.js';
import {objectRef, referencesOfValue, textValue} from '../src/value/scalars.js';
import {objectResource, parseObjectResource} from '../src/authority/object-resource.js';
import {objectVersionToken} from '../src/object/version-token.js';
import {
  SMALLTALK_METHOD_READ_OPERATION,
  smalltalkMethodPositionResource,
} from '../src/language/smalltalk-method-position-resource.js';
import {
  addProjectMember,
  authorizedReadProject,
  authorizedReadProjectDescriptor,
  authorizedRenameProject,
  createProject,
  projectObjectId,
} from '../src/project/working-state.js';
import {
  authorizedDescribeSmalltalkClass,
  authorizedDescribeSmalltalkMethod,
  authorizedReadSmalltalkMethodForUpdate,
} from '../src/language/smalltalk-browse.js';
import {
  authorizedReplaceSmalltalkMethod,
} from '../src/language/smalltalk-authorized-method-replacement.js';
import {collectStaticModuleClosure} from '../src/portable-artifact/module-closure.js';
import {createNodeSourceReader} from '../src/portable-artifact/node-source-reader.js';

// Public portable Object Environment composition seam (Bead 6sv).
//
// Each export is the identical function its semantic module owns. The portable
// root selects a bounded public surface; it neither wraps nor reimplements one.
const owned = Object.freeze({
  installSmalltalkKernel,
  findSmalltalkKernel,
  classProvenance,
  defineClass,
  methodProvenance,
  methodSource,
  smalltalkClassObjectId,
  installCallableInterfaceV2,
  resolveCallableInterface,
  installImageCreationBinding,
  installImageMutationBinding,
  parseImageMutationBindingArtifact,
  installImageObjectReadBinding,
  installImageObservationBinding,
  objectRef,
  textValue,
  referencesOfValue,
  objectResource,
  parseObjectResource,
  objectVersionToken,
  smalltalkMethodPositionResource,
  packCompositeValue,
  unpackCompositeValue,
  normalizeTypeDeclarations,
  resolveDeclaredType,
  authorizedReadProject,
  authorizedReadProjectDescriptor,
  authorizedRenameProject,
  createProject,
  addProjectMember,
  projectObjectId,
  authorizedDescribeSmalltalkClass,
  authorizedDescribeSmalltalkMethod,
  authorizedReadSmalltalkMethodForUpdate,
  authorizedReplaceSmalltalkMethod,
  // The install/import owners of the portable execution surface (bead lagrange-images-hygu).
  installSymmetricSmalltalkStandardImage,
  ensureClassFromDeclaration,
  defineMethodsFromSource,
  instanceVariableBindings,
  importCuisNativePackage,
  installManagedProjectRelease,
  readManagedProjectInstallation,
  resolveGlobal,
  // The authorized Cuis native import seam (ADR 0094).
  authorizedImportCuisPackage,
});

test('portable-runtime exposes the exact method-position authority operation', () => {
  assert.equal(portable.SMALLTALK_METHOD_READ_OPERATION, SMALLTALK_METHOD_READ_OPERATION);
});

test('portable-runtime exposes the exact Object Environment composition owner bindings', () => {
  for (const [name, owner] of Object.entries(owned)) {
    assert.equal(typeof portable[name], 'function', `required public export ${name}`);
    assert.equal(portable[name], owner, `${name} must be a re-export, never a wrapper`);
  }
});

// Both reviewed public roots must publish the SAME function, by identity. A consumer that reaches
// the seam through `src/runtime.js` and one that reaches it through `src/portable-runtime.js` must
// be calling the owner itself, not two wrappers that could drift.
test('both public roots publish the identical owner function', async () => {
  const runtime = await import('../src/runtime.js');
  for (const [name, owner] of Object.entries(owned)) {
    assert.equal(runtime[name], owner, `${name} must be the owner's own function through src/runtime.js`);
    assert.equal(runtime[name], portable[name], `${name} must be one function through both roots`);
  }
});

test('the bounded public seam does not broaden the portable static closure', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const repo = resolve(here, '..');
  const {modules, violations} = collectStaticModuleClosure({
    entry: 'src/portable-runtime.js',
    readSource: createNodeSourceReader(repo),
  });

  const paths = modules.map(({path}) => path);
  const projectPaths = paths.filter((path) => path.startsWith('src/project/'));

  // 109 after the two reviewed Project owner modules (#184); 110 after the wasm-module contract
  // owner (src/wasm/module-contract.js, ygi) — the ONE decoder/describer of the compiled-module
  // representation, reached from the compilation registry and the WASM producers already in the
  // closure. It imports only value/object/code/support modules (no node:*).
  // 111 after the wasm-function contract owner (src/wasm/function-contract.js, ADR 0082), the ONE
  // decoder/describer of the function representation, reached from the WASM producers already in
  // the closure. It imports only value/code modules and module-contract.js (no node:*).
  // 112 after the authorized native Smalltalk browsing seam (src/language/smalltalk-browse.js,
  // bead lagrange-images-jtz) — the ONE module is the seam itself: it composes owners the closure
  // already carried (kernel, class builder, lookup, object model, object-resource) and adds no
  // other dependency.
  // 113 after the native WriteStream library owner (src/language/smalltalk-write-stream.js, bead
  // lagrange-images-nv1.4) — an ordinary image-resident Smalltalk class the standard-image
  // installer, already in the closure, now composes. It adds exactly ONE module: it imports only
  // the class builder, the instance-variable method installer, the kernel finder and the value
  // model, every one of which the closure already carried, and no node:*.
  // 114 after the method-position token owner (src/language/smalltalk-method-position-token.js,
  // bead lagrange-images-qax) — the ONE module minting and parsing the opaque selector-position
  // token the writer-facing read answers. It imports only the authority resource namer and the
  // portable byte helpers, both already in the closure, and no node:*.
  // 115 after the authorized method-replacement seam
  // (src/language/smalltalk-authorized-method-replacement.js, bead lagrange-images-qax slice C2) —
  // the ONE module is the seam itself: it composes owners the closure already carried (the class
  // builder, the from-source compiler owner, the lookup helper, the token owner, the value model
  // and the authority resource namer) and adds no other dependency and no node:*.
  // 116 after the super-send facility (src/language/smalltalk-primitives-super.js, ADR 0089) — the
  // ONE module is the runtime half of `super`, reached from the kernel-primitive executor already in
  // the closure. It composes owners the closure already carried (the Behavior reader, the lookup
  // owner, the primitive-support guards and the value model), owns no walk of its own, and adds no
  // other dependency and no node:*.
  // 117 after the public logical method-position authority vocabulary
  // (src/language/smalltalk-method-position-resource.js, bead lagrange-images-31l) — one pure,
  // injective resource namer composed only from the value model and portable byte helpers already
  // in the closure, with no graph access and no node:*.
  // 119 after native Character semantics (src/language/smalltalk-character.js and
  // src/language/smalltalk-primitives-character.js, ADR 0090) — the image-resident Character
  // installer and its canonical interning/Text-indexing primitives. Both are reached through the
  // standard-image and kernel-primitive owners already used by the portable runtime; they add no
  // node:* dependency and no foreign-runtime/import adapter.
  // 120 after the ordinary native Set owner (smalltalk-set.js, 23y). It composes only
  // the existing class/method builders and Value model; no new host or foreign dependency.
  // 121 adds the ordinary ReadStream construction owner, using existing class/slot/global owners only.
  // 122 adds the native string equality owner (6lc5), composed only from existing Value,
  // kernel, class/method publication and Symbol modules; no new host or foreign dependency.
  // 126 after the four native value-model owners the M5 witness measured into existence
  // (bead lagrange-images-nfv1.3, seeded by the frozen nfv1.1
  // measurement): smalltalk-point.js, smalltalk-array2d.js, smalltalk-interval.js and
  // smalltalk-active-model.js — each an ordinary image-resident Smalltalk class composed only
  // from the class/slot/method owners the standard-image installer already carries, no new host
  // or foreign dependency and no node:*.
  // 138 after the portable execution surface (bead lagrange-images-hygu): the image-native WASM
  // function lane (src/wasm/function-executor.js with the executor.js, executor-v1.js,
  // resumable-executor.js, resumable-executor-v2.js, cell-access.js and module-cache.js it
  // composes — the instance pool was already carried), the Cuis native-import adapter
  // (src/language/cuis-native-import.js), and the managed release install/recovery owners
  // (src/project/managed-installation.js, installation-state.js and the graph release
  // materializer plus src/graph/bundle.js they compose). Twelve modules, each imported from its
  // owner and never through the wasm barrel; no node:* import and no Node-only global (the walker
  // now refuses `Buffer`/`process`/`__dirname`/`__filename` outside comments and strings).
  // 139 after the authorized Cuis native import seam (src/language/smalltalk-authorized-import.js,
  // ADR 0094) — ONE module composing the adapter, class builder, namespace and authority owners the
  // closure already carried; no new dependency and no node:*.
  // 140 after the in-image Common Lisp personality (src/language/common-lisp.js, ADR 0099) — ONE
  // module registered on createDefaultLanguagePlatform() and composed only from existing portable
  // language, code, value, object and ensure owners; no new host/foreign dependency and no node:*.
  // 143 after the M6.3 whole-image residency, placement and remote-resolution owners (ADR 0092):
  // src/image/storage-layout.js, src/graph/locator.js and src/graph/remote-resolution.js, composed
  // by src/image/graph-image-service.js with no node:* dependency and no host/foreign runtime.
  // 145 after the authorized in-image Common Lisp browsing seam and its logical definition-position
  // resource owner (src/language/common-lisp-browse.js and
  // src/language/common-lisp-definition-resource.js, bead lagrange-images-gn41), composed only from
  // existing portable language, value, authority and byte owners with no node:* dependency.
  // 147 after the language- and UI-neutral graph/frontier and Project structural diff owners
  // (src/graph/diff.js and src/project/diff.js, bead lagrange-images-oh35), composed only from
  // existing portable graph, project, authority and value owners with no node:* dependency.
  // 148 after the language-neutral immutable Shape object migration owner (src/object/migration.js,
  // bead lagrange-images-f0qq), composed only from existing portable object and value owners with
  // no node:* dependency.
  // 155 after the collaborative Project, branch, merge, reachability/GC and package-archive owners
  // (src/graph/merge.js, src/graph/branches.js, src/graph/reachability.js, src/project/merge.js,
  // src/project/branches.js, src/project/conventions.js and src/code/package-archive.js, bead
  // lagrange-images-1ebw), composed only from existing portable graph, project, code, object,
  // authority, value and support owners with no node:* dependency.
  // 156 after the language-neutral condition, restart and stack-frame introspection owner
  // (src/execution/debug-inspect.js, bead lagrange-images-b1ri), composed only from existing
  // portable execution, authority and value owners with no node:* dependency.
  // 157 after the WASM compilation-group optimization owner
  // (src/wasm/group-optimizations.js, bead lagrange-images-cddy), composed only from existing
  // portable WASM and value owners with no node:* dependency.
  // 158 after the built-in WASM semantic-input projection (src/compilation/wasm-semantic-input.js,
  // ADR 0012 / ADR 0096 amendment, bead lagrange-images-mr65) — ONE pure function with no import at
  // all, extracted from the compiler cache keys in src/compilation/index.js (already in the closure)
  // so the native class builder compares a reused module's compilation input with the SAME
  // projection the cache used instead of restating it.
  // 159 after the Project object-demand helper (src/project/object-demands.js, bead
  // lagrange-images-8cc6) — ONE pure function shared by the authorized Project diff and merge
  // seams already in the closure. It imports only the authority resource namer and the tuple set,
  // both already in the closure, and no node:*.
  // 160 after the runtime composition stages (src/runtime-composition.js, bead
  // lagrange-images-2n9x) — the ONE implementation of the images, compilation, dispatch and
  // execution stages that both composition roots run. It imports only owner modules the portable
  // root already imported directly (the root now reaches them through it), never a broad barrel
  // and never either root, and no node:*.
  assert.equal(modules.length, 160, 'the reviewed owner modules: two Project owners, the wasm-module and wasm-function contract owners, the native browsing seam, the native WriteStream library owner, the method-position resource and token owners, the authorized method-replacement seam, the super-send facility, native Character semantics, the native Set, ReadStream and string equality owners, the four native Point/Array2D/Interval/TextModel value-model owners, the portable execution surface (WASM function lane, Cuis import adapter, managed release install/recovery), the authorized Cuis native import seam, the in-image Common Lisp personality, the three M6.3 residency/locator/remote-resolution owners, the two Common Lisp browsing/definition-resource owners, the two graph/Project structural diff owners, the immutable Shape object migration owner, the seven collaborative branch/merge/reachability/Project-conventions/package-archive owners, the condition/stack introspection owner, the WASM compilation-group optimization owner, the built-in WASM semantic-input projection, the Project object-demand helper, and the runtime composition stages');
  assert.ok(paths.includes('src/runtime-composition.js'));
  assert.ok(!paths.includes('src/runtime.js'), 'the portable closure must never reach the Node composition root');
  assert.ok(paths.includes('src/project/object-demands.js'));
  assert.ok(paths.includes('src/compilation/wasm-semantic-input.js'));
  assert.ok(paths.includes('src/wasm/group-optimizations.js'));
  assert.ok(paths.includes('src/execution/debug-inspect.js'));
  assert.ok(paths.includes('src/object/migration.js'));
  assert.ok(paths.includes('src/graph/diff.js'));
  assert.ok(paths.includes('src/graph/merge.js'));
  assert.ok(paths.includes('src/graph/branches.js'));
  assert.ok(paths.includes('src/graph/reachability.js'));
  assert.ok(paths.includes('src/project/diff.js'));
  assert.ok(paths.includes('src/project/merge.js'));
  assert.ok(paths.includes('src/project/branches.js'));
  assert.ok(paths.includes('src/project/conventions.js'));
  assert.ok(paths.includes('src/code/package-archive.js'));
  assert.ok(paths.includes('src/image/storage-layout.js'));
  assert.ok(paths.includes('src/graph/locator.js'));
  assert.ok(paths.includes('src/graph/remote-resolution.js'));
  assert.ok(paths.includes('src/language/common-lisp.js'));
  assert.ok(paths.includes('src/language/common-lisp-browse.js'));
  assert.ok(paths.includes('src/language/common-lisp-definition-resource.js'));
  assert.ok(paths.includes('src/language/smalltalk-string-equality.js'));
  assert.ok(paths.includes('src/wasm/function-executor.js'));
  assert.ok(paths.includes('src/language/cuis-native-import.js'));
  assert.ok(paths.includes('src/project/managed-installation.js'));
  assert.ok(!paths.includes('src/wasm/index.js'), 'the wasm barrel (Node-dependent re-exports) must never enter the portable closure');
  assert.ok(!paths.includes('src/wasm/jco-component-runtime.js'));
  assert.ok(!paths.includes('src/wasm/foreign-callable-executor.js'));
  assert.ok(paths.includes('src/wasm/module-contract.js'));
  assert.ok(paths.includes('src/wasm/function-contract.js'));
  assert.ok(paths.includes('src/language/smalltalk-browse.js'));
  assert.ok(paths.includes('src/language/smalltalk-write-stream.js'));
  assert.ok(paths.includes('src/language/smalltalk-method-position-token.js'));
  assert.ok(paths.includes('src/language/smalltalk-method-position-resource.js'));
  assert.ok(paths.includes('src/language/smalltalk-authorized-method-replacement.js'));
  assert.ok(paths.includes('src/language/smalltalk-primitives-super.js'));
  assert.ok(paths.includes('src/language/smalltalk-character.js'));
  assert.ok(paths.includes('src/language/smalltalk-set.js'));
  assert.ok(paths.includes('src/language/smalltalk-read-stream.js'));
  assert.ok(paths.includes('src/language/smalltalk-primitives-character.js'));
  assert.ok(paths.includes('src/language/smalltalk-point.js'));
  assert.ok(paths.includes('src/language/smalltalk-array2d.js'));
  assert.ok(paths.includes('src/language/smalltalk-interval.js'));
  assert.ok(paths.includes('src/language/smalltalk-active-model.js'));
  // The Project modules the seam carries are the working-state, model, diff, merge, branches,
  // conventions and managed release install/recovery owners (installation-state,
  // managed-installation and the graph release materializer they compose), plus the object-demand
  // helper the diff and merge seams share. The broad Project barrel, the capture coordinator and
  // the unmanaged release installer stay out.
  assert.deepEqual(projectPaths, [
    'src/project/branches.js',
    'src/project/conventions.js',
    'src/project/diff.js',
    'src/project/graph-release-materialization.js',
    'src/project/installation-state.js',
    'src/project/managed-installation.js',
    'src/project/merge.js',
    'src/project/model.js',
    'src/project/object-demands.js',
    'src/project/working-state.js',
  ], 'the bounded seam carries the working-state, model, diff, merge, branches, conventions and managed-installation owners and the diff/merge object-demand helper, never the Project barrel, the capture coordinator or the unmanaged installer');
  assert.ok(!paths.includes('src/project/index.js'));
  assert.ok(!paths.includes('src/project/release-capture.js'));
  assert.ok(!paths.includes('src/project/release-installation.js'));
  assert.deepEqual(violations, [], 'the portable closure remains closed and Node-free');
});
