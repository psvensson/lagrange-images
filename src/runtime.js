import {createBackend} from './backend/create-backend.js';
import {getDefaultCryptoProvider, setDefaultCryptoProvider} from './support/default-crypto.js';
import {createNodeCryptoProvider} from './support/node-crypto-provider.js';
import {createSmalltalkTemporaryInitializer} from './language/smalltalk-kernel.js';
import {
  SMALLTALK_KERNEL_PRIMITIVE_V1,
  createSmalltalkKernelPrimitiveV1Executor,
} from './language/smalltalk-primitives.js';
import {
  CompilationService,
  createDefaultCodeCompilerRegistry,
  createDefaultCompilationGroupCompilerRegistry,
} from './compilation/index.js';
import {DispatchRegistry, InvocationService} from './dispatch/invocation-service.js';
import {ActivationExecutor, createDefaultCodeExecutorRegistry} from './execution/executor.js';
import {createAuthorityService} from './authority/index.js';
import {ComponentHostImportRegistry} from './callable/host-import-registry.js';
import {
  ForeignRuntimeDefinitionBindingRegistry,
  ForeignRuntimeDefinitionInstanceCache,
  ForeignRuntimeDefinitionService,
  ForeignRuntimeProviderRegistry,
  ForeignRuntimeService,
} from './foreign-runtime/index.js';
import {
  ImageService, RecordPublicationNotCommittedError, RecordPublicationOutcomeUnknownError,
} from './image/graph-image-service.js';
import {
  MethodDictionaryValidationCache,
  SYMMETRIC_SMALLTALK_ID,
  createDefaultLanguagePlatform,
  createSymmetricSmalltalkDispatcher,
} from './language/index.js';
import {ToolchainProviderRegistry, ToolchainService} from './toolchain/index.js';

// The Node composition root installs the Node reference crypto provider exactly once,
// at module load, so the pure synchronous semantic functions (typeFingerprint, version
// token, observation cursor) resolve it with zero wiring — preserving PR #161's Node
// ergonomics. A portable host instead calls setDefaultCryptoProvider(nativeProvider)
// itself; this install never overrides an already-installed (e.g. host) provider.
try {
  getDefaultCryptoProvider();
} catch {
  setDefaultCryptoProvider(createNodeCryptoProvider());
}

async function createRuntime(options = {}) {
  const backend = await createBackend(options.backend ?? {});
  await backend.start();
  const images = new ImageService({
    backend,
    clock: options.clock,
    locator: options.locator,
    remoteResolution: options.remoteResolution,
    peers: options.peers,
  });
  const languages = createDefaultLanguagePlatform();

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

  const toolchainProviders = new ToolchainProviderRegistry();
  for (const entry of options.toolchainProviders ?? []) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new TypeError('toolchainProviders entries must be [providerId, provider]');
    }
    toolchainProviders.register(entry[0], entry[1]);
  }
  const toolchains = new ToolchainService({images, providers: toolchainProviders});

  const foreignRuntimeProviders = new ForeignRuntimeProviderRegistry();
  for (const entry of options.foreignRuntimeProviders ?? []) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new TypeError('foreignRuntimeProviders entries must be [providerId, provider]');
    }
    foreignRuntimeProviders.register(entry[0], entry[1]);
  }
  const foreignRuntimes = new ForeignRuntimeService({providers: foreignRuntimeProviders});
  const foreignRuntimeDefinitions = new ForeignRuntimeDefinitionService({images, runtimes: foreignRuntimes});
  const foreignRuntimeDefinitionBindings = new ForeignRuntimeDefinitionBindingRegistry();
  for (const entry of options.foreignRuntimeDefinitionBindings ?? []) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new TypeError(
        'foreignRuntimeDefinitionBindings entries must be [definitionRepresentation, providerId]',
      );
    }
    foreignRuntimeDefinitionBindings.register(entry[0], entry[1]);
  }
  const foreignRuntimeInstanceCache = new ForeignRuntimeDefinitionInstanceCache({
    definitions: foreignRuntimeDefinitions,
    bindings: foreignRuntimeDefinitionBindings,
  });

  // ADR 0049 decision 5a. Shared across the runtime's Symmetric Smalltalk dispatcher and its
  // kernel-primitive executor so `super` sends and ordinary sends validate a MethodDictionary
  // once per `_version` rather than once per `super` send.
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

  // Runtime-local: the durable binding says which host interfaces a program may import;
  // this says which implementation satisfies them in this deployment.
  const componentHostImports = options.componentHostImports instanceof ComponentHostImportRegistry
    ? options.componentHostImports
    : new ComponentHostImportRegistry(Object.entries(options.componentHostImports ?? {}));

  const codeExecutors = createDefaultCodeExecutorRegistry({
    wasmModuleCache: options.wasmModuleCache,
    wasmInstancePool: options.wasmInstancePool,
    foreignWasmModuleCache: options.foreignWasmModuleCache,
    foreignRuntimeDefinitions,
    foreignRuntimes,
    foreignRuntimeDefinitionBindings,
    foreignRuntimeInstanceCache,
    componentRuntime: options.componentRuntime,
    componentHostImports,
    // ADR 0062: the creation lane mints object identity, injectable through the same option the
    // Smalltalk allocation lane uses (a test has to be able to force a collision).
    creationObjectIds: options.smalltalkObjectIds,
  });
  // ADR 0046 decision 2a. A language-owned executor is registered here, by the composition root, and
  // never inside `createDefaultCodeExecutorRegistry` — `src/language` already imports
  // `src/execution`, so registering it there would close a dependency cycle that the `export *`
  // barrel turns into an import-time failure naming neither file. This is the same route ADR 0044
  // decision 8's `temporaryInitializer` takes just below: language-owned execution policy enters
  // through composition, so execution never depends on language.
  for (const [representation, executor] of Object.entries(options.codeExecutors ?? {})) {
    codeExecutors.register(representation, executor);
  }
  // Registered only if the embedder did not supply their own, the same way the Symmetric Smalltalk
  // dispatcher is registered above. Registering unconditionally would make an explicit override a
  // hard `ExecutorRegistrationError` from `createRuntime` itself rather than a supported choice.
  if (!codeExecutors.has(SMALLTALK_KERNEL_PRIMITIVE_V1)) {
    codeExecutors.register(
      SMALLTALK_KERNEL_PRIMITIVE_V1,
      createSmalltalkKernelPrimitiveV1Executor({
        // Object identity is runtime machinery rather than durable class semantics, so it is
        // injectable — a test has to be able to force a collision.
        ...(options.smalltalkObjectIds === undefined ? {} : {newObjectId: options.smalltalkObjectIds}),
        validationCache: smalltalkValidationCache,
      }),
    );
  }
  // The authority service is a control-plane surface: the embedder may issue and revoke
  // contexts through `runtime.authority`, and executors never see it.
  const authority = options.authority ?? createAuthorityService();
  const executor = new ActivationExecutor({
    images,
    executors: codeExecutors,
    invocations,
    authority,
    // ADR 0044 decision 8. The policy is the language's; the mechanism is the execution layer's.
    temporaryInitializer: createSmalltalkTemporaryInitializer(),
  });

  return {
    backend,
    images,
    languages,
    codeCompilers,
    groupCompilers,
    compilation,
    toolchainProviders,
    toolchains,
    foreignRuntimeProviders,
    foreignRuntimes,
    foreignRuntimeDefinitions,
    foreignRuntimeDefinitionBindings,
    foreignRuntimeInstanceCache,
    dispatchers,
    invocations,
    codeExecutors,
    componentHostImports,
    authority,
    executor,
    async close() {
      let runtimeError = null;
      try {
        await foreignRuntimes.close();
      } catch (error) {
        runtimeError = error;
      } finally {
        foreignRuntimeInstanceCache.clear();
      }
      try {
        await backend.stop();
      } catch (backendError) {
        if (runtimeError) throw new AggregateError([runtimeError, backendError], 'runtime shutdown failed');
        throw backendError;
      }
      if (runtimeError) throw runtimeError;
    },
  };
}

export * from './backend/index.js';
export * from './authority/index.js';
export * from './callable/index.js';
export * from './code/index.js';
export * from './compilation/index.js';
export * from './dispatch/invocation-service.js';
export * from './foreign-runtime/index.js';
export {
  ObjectLocator,
  PER_OBJECT_RESIDENCY,
  RELOCATED_RECORD_KIND,
  SWEPT_RECORD_KIND,
  WHOLE_IMAGE_RESIDENCY,
  backendForResidency,
} from './graph/locator.js';
export {
  FOREIGN_RUNTIME_PLACEMENT_RECEIPT_V1,
  PLACEMENT_RECOVERY_REPORT_V1,
  PlacementIdempotencyConflictError,
  PlacementPolicy,
  WASM_PLACEMENT_RECEIPT_V1,
} from './graph/placement.js';
export {RemoteRecordResolver} from './graph/remote-resolution.js';
export {
  GRAPH_BUNDLE_V1,
  contentIdentityForBundle,
  exportGraphBundle,
  exportGraphBundleWithSourceMap,
  extractSubBundleFromBundle,
  importGraphBundle,
  prepareGraphBundleImport,
} from './graph/bundle.js';
export {
  GRAPH_BUNDLE_DIFF_V1,
  IMAGE_RECORD_DIFF_V1,
  diffGraphBundles,
  diffImageFrontiers,
  diffImageRecords,
  normalizeRecordForDiff,
  reconstructImageRecordsAtFrontier,
} from './graph/diff.js';
export {
  IMAGE_RECORD_MERGE_V1,
  MERGE_CONFLICT_KINDS,
  MergeConflictError,
  applyImageMerge,
  mergeImageFrontiers,
  mergeImageRecords,
  rehomeRecordToImage,
} from './graph/merge.js';
export {
  IMAGE_GC_PLAN_V1,
  IMAGE_GC_RECEIPT_V1,
  IMAGE_GRAPH_INDEX_V1,
  IMAGE_REACHABILITY_CLOSURE_V1,
  buildImageGraphIndex,
  collectUnreachableImageRecords,
  computeReachableImageClosure,
  discoverDefaultImageRoots,
  findArtifactDependents,
  findArtifactSources,
  findArtifactsByLogicalPath,
  findDerivedArtifacts,
  findIncomingReferences,
  findOutgoingReferences,
  planImageGarbageCollection,
} from './graph/reachability.js';
export {
  BRANCH_HEAD_SHAPE_ID,
  BranchConflictError,
  BranchDivergenceError,
  IMAGE_BRANCH_DESCRIPTOR_V1,
  advanceBranch,
  branchObjectId,
  createBranch,
  deleteBranch,
  diffBranches,
  forkImageFromBranch,
  forkImageFromFrontier,
  getBranch,
  isBranchHeadRecord,
  listBranches,
  mergeBranches,
} from './graph/branches.js';
export {
  MUTABLE_DOMAIN_CLOSURE_V1,
  PARTITION_BENCHMARK_REPORT_V1,
  WORKLOAD_BENCHMARK_REPORT_V1,
  discoverMutableDomainClosure,
  evaluateImagePartitioningAndIndexing,
  measureComputeNearObjectWorkload,
} from './graph/workload-benchmark.js';
export {ImageService, RecordPublicationNotCommittedError, RecordPublicationOutcomeUnknownError};
export * from './execution/executor.js';
export * from './execution/model.js';
export * from './language/index.js';
export * from './language/cuis-native-import.js';
// The AUTHORIZED native Smalltalk method replacement seam (bead lagrange-images-qax, Object
// Environment E3). Exported BY NAME, and deliberately not through `src/language/index.js`: that
// barrel is `export *`, so listing the module there would publish its internal error classes on
// this root, on `src/index.js` and on the package's `./language` surface as well. See the barrel
// trap in docs/runbook.md.
export {authorizedReplaceSmalltalkMethod} from './language/smalltalk-authorized-method-replacement.js';
export {authorizedImportCuisPackage} from './language/smalltalk-authorized-import.js';
export * from './object/index.js';
export * from './project/index.js';
export * from './toolchain/index.js';
export * from './value/index.js';
export * from './wasm/index.js';
export {createRuntime};
