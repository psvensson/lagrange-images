import {createBackend} from './backend/create-backend.js';
import {getDefaultCryptoProvider, setDefaultCryptoProvider} from './support/default-crypto.js';
import {createNodeCryptoProvider} from './support/node-crypto-provider.js';
import {
  composeCompilation,
  composeDispatch,
  composeExecution,
  composeImages,
} from './runtime-composition.js';
import {createDefaultCodeExecutorRegistry} from './execution/executor.js';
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

// The stages this root shares with the portable root (images, compilation, dispatch, execution)
// come from `src/runtime-composition.js`, the one implementation of them (bead
// lagrange-images-2n9x). What is Node-specific stays here and explicit: the auto-selecting backend
// default, the toolchain, foreign-runtime and Component host-import services, the full default
// executor registry, and shutdown.
async function createRuntime(options = {}) {
  const backend = await createBackend(options.backend ?? {});
  await backend.start();
  const {images, languages} = composeImages(backend, options);
  const {codeCompilers, groupCompilers, compilation} = composeCompilation(images, options);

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

  // The dispatch stage result also carries the runtime's one MethodDictionary validation cache
  // (ADR 0049 decision 5a) on to `composeExecution`; this root never names it.
  const dispatch = composeDispatch(images, options);
  const {dispatchers, invocations} = dispatch;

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
  // Embedder executor overrides, then the language-owned kernel-primitive executor (ADR 0046
  // decision 2a) and the Smalltalk temporary initializer (ADR 0044 decision 8), the authority
  // service and the activation executor: the shared execution stage, after every executor this
  // root registers itself.
  const {authority, executor} = composeExecution({images, dispatch, codeExecutors, options});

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
