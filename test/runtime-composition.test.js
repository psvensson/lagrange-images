import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
// Importing the Node root installs the Node reference crypto provider at module load, which the
// portable root needs installed before it composes.
import {
  createAuthorityService,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  installSymmetricSmalltalkBlock,
  installSymmetricSmalltalkStandardImage,
  integerValue,
  objectRef,
} from '../src/runtime.js';
import {createPortableRuntime} from '../src/portable-runtime.js';
import {
  SMALLTALK_KERNEL_PRIMITIVE_V1,
  createSmalltalkKernelPrimitiveV1Executor,
} from '../src/language/smalltalk-primitives.js';
import {SYMMETRIC_SMALLTALK_ID} from '../src/language/symmetric-smalltalk.js';

// The composition stages both roots share (bead lagrange-images-2n9x).
//
// `src/runtime-composition.js` is the ONE implementation of the images, compilation, dispatch and
// execution stages. The Node root (`createRuntime`) and the portable root (`createPortableRuntime`,
// through `createRuntimeCore`) each call them in the same order and keep only their host-specific
// parts: backend default, host services, base executor registry and shutdown.
//
// Three proofs, each of which turns red if the roots diverge again:
//   STRUCTURAL   each root delegates to the stages and constructs none of what they own, and the
//                stage module constructs each of those things exactly once. Restoring either
//                root's own copy of a stage (as on main before this Bead) fails it.
//   DIFFERENTIAL identical embedder options through both roots give the same observable result:
//                which defaults exist, which overrides win, registration order, and how the stage
//                objects are wired to each other.
//   SHARED CACHE on BOTH roots, the ADR 0049 decision 5a / r81z property: an ordinary send and a
//                later `super` send validate a MethodDictionary once per `_version`, because the
//                dispatcher and the kernel-primitive executor hold one cache. A negative control in
//                each root (an embedder primitive executor with its own cache) shows that the
//                measurement does see a second cache.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const IMAGE = 'composition';

const ROOTS = [
  ['Node root', createRuntime],
  ['portable root', createPortableRuntime],
];

async function withComposed(create, options, body) {
  const runtime = await create({backend: {mode: 'mock'}, ...options});
  try {
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

// --- structural ---------------------------------------------------------------------------------

// What the stages own. A root that constructs any of these itself has its own copy of a stage.
const STAGE_OWNED = [
  'new ImageService(',
  'createDefaultLanguagePlatform(',
  'createDefaultCodeCompilerRegistry(',
  'createDefaultCompilationGroupCompilerRegistry(',
  'new CompilationService(',
  'new MethodDictionaryValidationCache(',
  'new DispatchRegistry(',
  'createSymmetricSmalltalkDispatcher(',
  'new InvocationService(',
  'createSmalltalkKernelPrimitiveV1Executor(',
  'createAuthorityService(',
  'new ActivationExecutor(',
  'createSmalltalkTemporaryInitializer(',
];
const STAGES = ['composeImages', 'composeCompilation', 'composeDispatch', 'composeExecution'];

async function codeOf(logicalPath) {
  const source = await readFile(join(ROOT, logicalPath), 'utf8');
  return source.split('\n').filter((line) => !line.trimStart().startsWith('//')).join('\n');
}

const occurrences = (code, needle) => code.split(needle).length - 1;

test('STRUCTURAL: both roots compose through the shared stages and own no copy of them', async () => {
  for (const root of ['src/runtime.js', 'src/portable-runtime.js']) {
    const code = await codeOf(root);
    const imported = code.match(/import \{([^}]*)\} from '\.\/runtime-composition\.js'/);
    assert.ok(imported, `${root} imports the shared stages`);
    for (const stage of STAGES) {
      assert.match(imported[1], new RegExp(`\\b${stage}\\b`), `${root} imports ${stage}`);
      assert.equal(occurrences(code, `${stage}(`), 1, `${root} runs ${stage} exactly once`);
    }
    // The order is part of the contract: compilation needs images, execution needs dispatch.
    const positions = STAGES.map((stage) => code.indexOf(`${stage}(`));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions, `${root} runs the stages in order`);
    for (const owned of STAGE_OWNED) {
      assert.equal(occurrences(code, owned), 0, `${root} must not construct ${owned.replace('(', '')} itself`);
    }
    assert.equal(occurrences(code, 'ValidationCache'), 0, `${root} must not name the shared validation cache`);
  }

  const stages = await codeOf('src/runtime-composition.js');
  for (const owned of STAGE_OWNED) {
    assert.equal(occurrences(stages, owned), 1, `the stage module constructs ${owned.replace('(', '')} exactly once`);
  }
});

// --- differential -------------------------------------------------------------------------------

// What the shared stages decide, read back from a composed runtime. Root-specific parts (the base
// executor registry, host services) are deliberately left out; only the stage results and their
// wiring are compared.
function stageFingerprint(runtime) {
  return {
    languages: runtime.languages.list().map(({id}) => id),
    codeCompilers: runtime.codeCompilers.list(),
    groupCompilers: runtime.groupCompilers.list(),
    dispatcherOrder: [...runtime.dispatchers.dispatchers.keys()],
    kernelPrimitiveRegistered: runtime.codeExecutors.has(SMALLTALK_KERNEL_PRIMITIVE_V1),
    temporaryInitializer: typeof runtime.executor.temporaryInitializer,
    wiring: {
      imagesOverBackend: runtime.images.backend === runtime.backend,
      compilationOverImages: runtime.compilation.images === runtime.images,
      compilationOverCompilers: runtime.compilation.compilers === runtime.codeCompilers,
      compilationOverGroupCompilers: runtime.compilation.groupCompilers === runtime.groupCompilers,
      invocationsOverImages: runtime.invocations.images === runtime.images,
      invocationsOverDispatchers: runtime.invocations.dispatchers === runtime.dispatchers,
      executorOverImages: runtime.executor.images === runtime.images,
      executorOverExecutors: runtime.executor.executors === runtime.codeExecutors,
      executorOverInvocations: runtime.executor.invocations === runtime.invocations,
      executorOverAuthority: runtime.executor.authority === runtime.authority,
    },
  };
}

test('DIFFERENTIAL: with no embedder options both roots compose the same stages and defaults', async () => {
  const fingerprints = [];
  for (const [name, create] of ROOTS) {
    await withComposed(create, {}, async (runtime) => {
      const fingerprint = stageFingerprint(runtime);
      assert.deepEqual(fingerprint.dispatcherOrder, [SYMMETRIC_SMALLTALK_ID], `${name}: the default dispatcher`);
      assert.equal(fingerprint.kernelPrimitiveRegistered, true, `${name}: the default kernel primitive`);
      assert.equal(fingerprint.temporaryInitializer, 'function', `${name}: the Smalltalk temporary initializer`);
      assert.ok(Object.values(fingerprint.wiring).every(Boolean), `${name}: stage objects are wired to each other`);
      const order = [...runtime.codeExecutors.executors.keys()];
      assert.equal(order.at(-1), SMALLTALK_KERNEL_PRIMITIVE_V1, `${name}: the kernel primitive is registered last`);
      fingerprints.push(fingerprint);
    });
  }
  assert.deepEqual(fingerprints[1], fingerprints[0], 'both roots answer the same stage results');
});

test('DIFFERENTIAL: identical embedder options win, register and order identically through both roots', async () => {
  const fingerprints = [];
  for (const [name, create] of ROOTS) {
    const smalltalkDispatcher = {async resolveMessage() { return null; }};
    const otherDispatcher = {async resolveMessage() { return null; }};
    const kernelPrimitive = {async execute() { return integerValue(0); }};
    const extraExecutor = {async execute() { return integerValue(1); }};
    const compiler = {async compile() { return null; }};
    const groupCompiler = {async compile() { return null; }};
    const authority = createAuthorityService();
    const clock = () => new Date('2026-12-21T00:00:00.000Z');
    await withComposed(create, {
      clock,
      authority,
      dispatchers: {'test/other-language': otherDispatcher, [SYMMETRIC_SMALLTALK_ID]: smalltalkDispatcher},
      codeExecutors: {'test/extra-executable-v1': extraExecutor, [SMALLTALK_KERNEL_PRIMITIVE_V1]: kernelPrimitive},
      codeCompilers: [['test/source-v1', 'test/target-v1', compiler]],
      groupCompilers: [['test/group-policy-v1', 'test/target-v1', groupCompiler]],
    }, async (runtime) => {
      // Overrides are registered before the defaults, and a default only when none was supplied,
      // so an override is a supported choice rather than a registration error.
      assert.equal(runtime.dispatchers.get(SYMMETRIC_SMALLTALK_ID), smalltalkDispatcher, `${name}: dispatcher override wins`);
      assert.equal(runtime.dispatchers.get('test/other-language'), otherDispatcher, `${name}: extra dispatcher`);
      assert.equal(runtime.codeExecutors.get(SMALLTALK_KERNEL_PRIMITIVE_V1), kernelPrimitive, `${name}: primitive override wins`);
      assert.equal(runtime.codeExecutors.get('test/extra-executable-v1'), extraExecutor, `${name}: extra executor`);
      const order = [...runtime.codeExecutors.executors.keys()];
      assert.deepEqual(order.slice(-2), ['test/extra-executable-v1', SMALLTALK_KERNEL_PRIMITIVE_V1],
        `${name}: embedder executors follow every root-registered executor, in the embedder's order`);
      assert.equal(runtime.codeCompilers.get('test/source-v1', 'test/target-v1'), compiler, `${name}: compiler entry`);
      assert.equal(runtime.groupCompilers.get('test/group-policy-v1', 'test/target-v1'), groupCompiler, `${name}: group compiler entry`);
      assert.equal(runtime.authority, authority, `${name}: authority passthrough`);
      assert.equal(runtime.images.clock, clock, `${name}: the Image service clock`);
      const fingerprint = stageFingerprint(runtime);
      assert.deepEqual(fingerprint.dispatcherOrder, ['test/other-language', SYMMETRIC_SMALLTALK_ID], `${name}: dispatcher order`);
      assert.ok(Object.values(fingerprint.wiring).every(Boolean), `${name}: stage objects are wired to each other`);
      fingerprints.push(fingerprint);
    });
  }
  assert.deepEqual(fingerprints[1], fingerprints[0], 'both roots answer the same stage results');
});

// --- shared validation cache --------------------------------------------------------------------

const declare = (runtime, name, superclassRef = null) => ensureClassFromDeclaration({
  images: runtime.images, imageId: IMAGE, name, superclassRef, instanceVariables: [],
});

async function evaluate(runtime, id, source, args = []) {
  const installed = await installSymmetricSmalltalkBlock({images: runtime.images, imageId: IMAGE, id, source});
  const activation = await runtime.invocations.invokeBlock(objectRef(IMAGE, installed.block.id), args);
  return await runtime.executor.execute(activation, {dispatchImage: IMAGE});
}

// The r81z scenario (test/super-send.test.js), run against a composed runtime: how many times is
// Parent's MethodDictionary table read for validation, first by an ordinary send and then by two
// `super` sends that resolve through it?
async function measureMethodDictionaryValidation(runtime) {
  const scope = {images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, lane: 'neutral'};
  await runtime.images.createImage({id: IMAGE});
  await installSymmetricSmalltalkStandardImage(scope);
  const parent = await declare(runtime, 'CompositionParent');
  const child = await declare(runtime, 'CompositionChild', parent.classRef);
  await defineMethodsFromSource({...scope, classRef: parent.classRef, methods: [{selector: 'step', source: '[ ^ 41 ]'}]});
  await defineMethodsFromSource({...scope, classRef: child.classRef, methods: [{selector: 'step', source: '[ ^ super step + 1 ]'}]});
  const parentInstance = await evaluate(runtime, 'new-parent', '[ :k | k basicNew ]', [parent.classRef]);
  const childInstance = await evaluate(runtime, 'new-child', '[ :k | k basicNew ]', [child.classRef]);
  const parentMethodsId = `${parent.classRef.objectId}/methods`;

  let indexedReads = 0;
  const originalGetObject = runtime.images.getObject.bind(runtime.images);
  runtime.images.getObject = async (imageId, objectId) => {
    const record = await originalGetObject(imageId, objectId);
    if (!record || imageId !== IMAGE || objectId !== parentMethodsId) return record;
    return new Proxy(record, {
      get(target, prop, receiver) {
        if (prop === 'indexed') indexedReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
  };

  assert.deepEqual(await evaluate(runtime, 'ordinary-send', '[ :p | p step ]', [parentInstance]), integerValue(41));
  const ordinary = indexedReads;
  indexedReads = 0;
  assert.deepEqual(await evaluate(runtime, 'super-send-1', '[ :c | c step ]', [childInstance]), integerValue(42));
  assert.deepEqual(await evaluate(runtime, 'super-send-2', '[ :c | c step ]', [childInstance]), integerValue(42));
  return {ordinary, superSends: indexedReads};
}

for (const [name, create] of ROOTS) {
  test(`SHARED CACHE (${name}): the dispatcher and the kernel-primitive executor validate a MethodDictionary once per _version`, async () => {
    const reads = await withComposed(create, {}, measureMethodDictionaryValidation);
    assert.ok(reads.ordinary > 0, 'the ordinary send validates the MethodDictionary table');
    assert.equal(reads.superSends, 0, 'super sends reuse the validation the ordinary send cached');
  });

  test(`SHARED CACHE control (${name}): a primitive executor with its own cache re-validates, so the measurement sees a second cache`, async () => {
    const reads = await withComposed(create, {
      codeExecutors: {[SMALLTALK_KERNEL_PRIMITIVE_V1]: createSmalltalkKernelPrimitiveV1Executor()},
    }, measureMethodDictionaryValidation);
    assert.ok(reads.ordinary > 0, 'the ordinary send validates the MethodDictionary table');
    assert.ok(reads.superSends > 0, 'a primitive executor holding a different cache validates the table again');
  });
}
