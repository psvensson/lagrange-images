// Runtime composition stages (bead lagrange-images-2n9x).
//
// The ONE implementation of the composition stages that both composition roots run: the Node
// root (`createRuntime`, src/runtime.js) and the portable root (`createRuntimeCore`,
// src/portable-runtime.js). Before this module each root carried its own copy of these stages,
// so a new ImageService option, a change to override precedence or a change to how the
// MethodDictionary validation cache is shared could land in one root and silently not the other.
//
// INTERNAL. Neither root re-exports anything from here; the public surface is unchanged.
//
// PORTABLE. This module sits inside the portable root's static closure, so it imports only the
// narrow owner modules that root already used, never a broad barrel that also carries host
// providers, and never either composition root.
//
// WHAT STAYS IN EACH ROOT, explicitly: the backend selection default and backend start, the
// crypto-provider installation, the host services (foreign runtimes, toolchains, Component host
// imports), the base code-executor registry, the returned runtime surface and close()/shutdown.
//
// ORDER. Each root calls the stages in this order, inserting its own host-specific work between
// them where it always sat: composeImages, composeCompilation, composeDispatch, then the root
// builds its base executor registry, then composeExecution. Embedder overrides are registered
// before the language defaults, and a default is registered only when the embedder supplied
// none, so an override is a supported choice rather than a registration error.

import {ImageService} from './image/graph-image-service.js';
import {createAuthorityService} from './authority/authority-service.js';
import {DispatchRegistry, InvocationService} from './dispatch/invocation-service.js';
import {ActivationExecutor} from './execution/activation-executor.js';
import {
  CompilationService,
  createDefaultCodeCompilerRegistry,
  createDefaultCompilationGroupCompilerRegistry,
} from './compilation/index.js';
import {createDefaultLanguagePlatform} from './language/index.js';
import {SYMMETRIC_SMALLTALK_ID} from './language/symmetric-smalltalk.js';
import {createSymmetricSmalltalkDispatcher} from './language/symmetric-smalltalk-dispatcher.js';
import {MethodDictionaryValidationCache} from './language/smalltalk-lookup.js';
import {createSmalltalkTemporaryInitializer} from './language/smalltalk-kernel.js';
import {
  SMALLTALK_KERNEL_PRIMITIVE_V1,
  createSmalltalkKernelPrimitiveV1Executor,
} from './language/smalltalk-primitives.js';

// The Image service over the root's already-started backend, and the default language platform.
function composeImages(backend, options) {
  const images = new ImageService({
    backend,
    clock: options.clock,
    locator: options.locator,
    remoteResolution: options.remoteResolution,
    peers: options.peers,
  });
  const languages = createDefaultLanguagePlatform();
  return {images, languages};
}

// Image-native compilation: the default compiler registries plus the embedder's entries, and the
// compilation service over them. The compilation service is what turns semantic code into a
// `wasm-module/v2`, so it is what the standard image, Cuis import and the authorized
// method-replacement seam need in either root.
function composeCompilation(images, options) {
  const codeCompilers = createDefaultCodeCompilerRegistry();
  for (const entry of options.codeCompilers ?? []) {
    if (!Array.isArray(entry) || entry.length !== 3) {
      throw new TypeError('codeCompilers entries must be [sourceRepresentation, targetRepresentation, compiler]');
    }
    codeCompilers.register(entry[0], entry[1], entry[2]);
  }
  const groupCompilers = createDefaultCompilationGroupCompilerRegistry();
  for (const entry of options.groupCompilers ?? []) {
    if (!Array.isArray(entry) || entry.length !== 3) {
      throw new TypeError('groupCompilers entries must be [policyId, targetRepresentation, compiler]');
    }
    groupCompilers.register(entry[0], entry[1], entry[2]);
  }
  const compilation = new CompilationService({images, compilers: codeCompilers, groupCompilers});
  return {codeCompilers, groupCompilers, compilation};
}

// Dispatch: the embedder's dispatchers first, then the Symmetric Smalltalk dispatcher only if the
// embedder did not supply one, and the invocation service over them.
//
// ADR 0049 decision 5a. The returned stage result carries the runtime's ONE MethodDictionary
// validation cache to `composeExecution`, which hands the same instance to the kernel-primitive
// executor, so `super` sends and ordinary sends validate a MethodDictionary once per `_version`
// rather than once per `super` send. A root passes this result on whole and never names the cache.
function composeDispatch(images, options) {
  const smalltalkValidationCache = new MethodDictionaryValidationCache();
  const dispatchers = new DispatchRegistry();
  for (const [languageId, dispatcher] of Object.entries(options.dispatchers ?? {})) {
    dispatchers.register(languageId, dispatcher);
  }
  if (!dispatchers.has(SYMMETRIC_SMALLTALK_ID)) {
    dispatchers.register(
      SYMMETRIC_SMALLTALK_ID,
      createSymmetricSmalltalkDispatcher({validationCache: smalltalkValidationCache}),
    );
  }
  const invocations = new InvocationService({images, dispatchers});
  return {dispatchers, invocations, smalltalkValidationCache};
}

// Execution, over the base code-executor registry the root built (and already extended with any
// host-specific executors): the embedder's executor overrides, the language-owned
// kernel-primitive executor, the authority service and the activation executor.
function composeExecution({images, dispatch, codeExecutors, options}) {
  // ADR 0046 decision 2a. A language-owned executor is registered here, by composition, and never
  // inside the default execution registries: `src/language` already imports `src/execution`, so
  // registering it there would close a dependency cycle that the export-star barrel turns into an
  // import-time failure naming neither file. ADR 0044 decision 8's `temporaryInitializer` takes the
  // same route below: language-owned execution policy enters through composition, so execution
  // never depends on language.
  for (const [representation, executor] of Object.entries(options.codeExecutors ?? {})) {
    codeExecutors.register(representation, executor);
  }
  // Registered only if the embedder did not supply their own, the same way the Symmetric Smalltalk
  // dispatcher is registered in `composeDispatch`. Registering unconditionally would make an
  // explicit override a hard `ExecutorRegistrationError` from the root itself rather than a
  // supported choice.
  if (!codeExecutors.has(SMALLTALK_KERNEL_PRIMITIVE_V1)) {
    codeExecutors.register(
      SMALLTALK_KERNEL_PRIMITIVE_V1,
      createSmalltalkKernelPrimitiveV1Executor({
        // Object identity is runtime machinery rather than durable class semantics, so it is
        // injectable — a test has to be able to force a collision.
        ...(options.smalltalkObjectIds === undefined ? {} : {newObjectId: options.smalltalkObjectIds}),
        validationCache: dispatch.smalltalkValidationCache,
      }),
    );
  }
  // The authority service is a control-plane surface: the embedder may issue and revoke contexts
  // through `runtime.authority`, and executors never see it.
  const authority = options.authority ?? createAuthorityService();
  const executor = new ActivationExecutor({
    images,
    executors: codeExecutors,
    invocations: dispatch.invocations,
    authority,
    // ADR 0044 decision 8. The policy is the language's; the mechanism is the execution layer's.
    temporaryInitializer: createSmalltalkTemporaryInitializer(),
  });
  return {authority, executor};
}

export {composeCompilation, composeDispatch, composeExecution, composeImages};
