// Portable runtime composition root (bead lagrange-images-16q).
//
// ONE public composition root for the subset of lagrange-images a portable JS host
// (native or future WASM) needs to drive the Image/authority/dispatch/observation
// acceptance — WITHOUT a Node personality. Its complete STATIC transitive ESM
// closure contains no `node:crypto`, `node:buffer`, `node:child_process`,
// `node:readline`, `node:fs`, `node:path`, `node:os`, or process-dependent
// toolchain runner. A structural test (`test/portable-runtime.test.js`) walks this
// closure and fails on any forbidden `node:*` import.
//
// THIS IS WIRING/EXPORT SELECTION, NOT A SECOND IMPLEMENTATION. Every semantic
// subsystem is the same module the Node composition root (`src/runtime.js`) uses;
// this root simply (a) imports the narrow registry/service owners directly instead
// of the broad `foreign-runtime`/`toolchain`/`wasm` barrels that also export
// host-specific process/OCI providers, and (b) composes only the portable-relevant
// lanes (image create/read/mutate/observe, neutral expression, the image-native
// WASM function lane, image-native compilation, the Smalltalk kernel), leaving
// foreign-runtime/toolchain/WASM-component executors to the Node root that
// actually has those hosts.
//
// CRYPTO. A portable host MUST install its synchronous crypto provider via
// `setDefaultCryptoProvider(nativeProvider)` BEFORE calling `createPortableRuntime`
// (or before any semantic work needing UUID/SHA/AES). That configuration seam is
// re-exported from THIS root — the same function `support/default-crypto.js` owns,
// not a wrapper, second registry or host object — so a portable host composes the
// runtime entirely through this public entrypoint and never needs a private module
// path. Provider validation stays in `support/crypto-provider.js`; installation of
// the active provider stays in `support/default-crypto.js`. This module never
// imports the Node provider; the Node root installs it automatically instead.
//
// ENVIRONMENT COMPOSITION. A portable Object Environment needs the same public
// adapter-construction helpers that the Node root exposes, but must not import
// private `src/...` paths from a shipped artifact. The exact named re-exports
// below expose those existing owner functions through this one public root.
// They are identities, not wrappers: their language/callable/value/authority/
// object modules retain all semantics and validation.

import {getDefaultCryptoProvider, setDefaultCryptoProvider} from './support/default-crypto.js';
import {createBackend} from './backend/create-backend.js';
import {PUBLICATION_NON_COMMIT_SETTLEMENT} from './backend/backend-contract.js';
import {
  ImageService, RecordPublicationNotCommittedError, RecordPublicationOutcomeUnknownError,
} from './image/graph-image-service.js';
import {createAuthorityService} from './authority/authority-service.js';
import {DispatchRegistry, InvocationService} from './dispatch/invocation-service.js';
import {ActivationExecutor} from './execution/activation-executor.js';
import {
  ACTIVATION_STACK_REPORT_V1,
  AUTHORIZED_ACTIVATION_STACK_REPORT_V1,
  AUTHORIZED_CONDITION_INSPECTION_REPORT_V1,
  BLOCK_EXECUTE_OPERATION,
  CONDITION_INSPECTION_REPORT_V1,
  ExecutedInspectionFailedError,
  ExecutedInspectionRefusedError,
  authorizedInspectExecutionCondition,
  captureActivationStackReport,
  captureConditionAndStackReport,
  invokeCapturedRestart,
  listAvailableRestarts,
} from './execution/debug-inspect.js';
import {CodeExecutorRegistry} from './execution/executor-registry.js';
import {NEUTRAL_EXPRESSION_V0, neutralExpressionV0Executor} from './execution/neutral-expression-v0.js';
import {
  NEUTRAL_EXPRESSION_V1,
  NEUTRAL_EXPRESSION_V2,
  neutralExpressionV1Executor,
  neutralExpressionV2Executor,
} from './execution/neutral-expression-v1.js';
import {
  IMAGE_PROJECTION_BINDING_V1,
  createImageProjectionBindingV1Executor,
} from './callable/image-projection-binding.js';
import {
  IMAGE_MUTATION_BINDING_V1,
  createImageMutationBindingV1Executor,
  installImageMutationBinding,
  parseImageMutationBindingArtifact,
} from './callable/image-mutation-binding.js';
import {resolveCallableInterface} from './callable/binding-artifacts.js';
import {
  IMAGE_CREATION_BINDING_V1,
  createImageCreationBindingV1Executor,
  installImageCreationBinding,
} from './callable/image-creation-binding.js';
import {
  IMAGE_CREATION_BATCH_BINDING_V1,
  createImageCreationBatchBindingV1Executor,
} from './callable/image-creation-batch-binding.js';
import {
  IMAGE_VERSIONED_PROJECTION_BINDING_V1,
  createImageVersionedProjectionBindingV1Executor,
} from './callable/image-versioned-projection-binding.js';
import {
  IMAGE_OBJECT_READ_BINDING_V1,
  createImageObjectReadBindingV1Executor,
  installImageObjectReadBinding,
} from './callable/image-object-read-binding.js';
import {
  IMAGE_OBSERVATION_BINDING_V1,
  createImageObservationBindingV1Executor,
  installImageObservationBinding,
} from './callable/image-observation-binding.js';
import {
  SMALLTALK_KERNEL_PRIMITIVE_V1,
  createSmalltalkKernelPrimitiveV1Executor,
} from './language/smalltalk-primitives.js';
// The image-native compilation owner and the WASM function lane (bead lagrange-images-hygu). Both
// are imported from their owner modules, never from the `compilation`/`wasm` barrels: the wasm
// barrel also re-exports the foreign-callable, Component and jco modules, which need Node.
import {
  CompilationService,
  createDefaultCodeCompilerRegistry,
  createDefaultCompilationGroupCompilerRegistry,
} from './compilation/index.js';
import {WASM_FUNCTION_V1, WASM_FUNCTION_V2} from './code/wasm-artifacts.js';
import {createWasmFunctionV1Executor} from './wasm/function-executor.js';
import {
  WasmModuleBudgetExceededError,
  analyzeClosureEscape,
  analyzeLivePlanVariables,
  collectFreePlanVariables,
  optimizeNonEscapingClosures,
  partitionCompilationGroupByBudget,
  planIntraModuleDirectCalls,
} from './wasm/group-optimizations.js';
import {
  createSmalltalkTemporaryInitializer,
  findSmalltalkKernel,
  installSmalltalkKernel,
} from './language/smalltalk-kernel.js';
import {
  classProvenance,
  defineClass,
  definePolyglotMethodBridge,
  ensureClassFromDeclaration,
  methodProvenance,
  methodSource,
  polyglotMethodBridgeDescriptor,
  smalltalkClassObjectId,
} from './language/smalltalk-class-builder.js';
import {
  defineMethodsFromSource,
  instanceVariableBindings,
} from './language/smalltalk-instance-variables.js';
import {installSymmetricSmalltalkStandardImage} from './language/smalltalk-standard-image.js';
import {resolveGlobal} from './language/smalltalk-globals.js';
import {importCuisNativePackage} from './language/cuis-native-import.js';
import {
  installManagedProjectRelease,
  PROJECT_INSTALLATION_PROVENANCE_V1,
  upgradeManagedProjectRelease,
  authorizedUpgradeManagedProjectRelease,
} from './project/managed-installation.js';
import {
  installationHeadObjectId,
  readManagedProjectInstallation,
  readManagedProjectInstallationState,
  listManagedProjectInstallations,
} from './project/installation-state.js';
import {
  createDeploymentProfile,
  createProjectReleaseManifest,
  planProjectUpgrade,
  selectProjectMembers,
} from './project/model.js';
import {
  createProjectReleaseMaterial,
  materializeProjectGraphRelease,
} from './project/graph-release-materialization.js';
import {
  contentIdentityForBundle,
  exportGraphBundle,
  importGraphBundle,
} from './graph/bundle.js';
import {
  authorizedDescribeSmalltalkClass,
  authorizedDescribeSmalltalkMethod,
  authorizedReadSmalltalkMethodForUpdate,
} from './language/smalltalk-browse.js';
import {
  SMALLTALK_METHOD_READ_OPERATION,
  smalltalkMethodPositionResource,
} from './language/smalltalk-method-position-resource.js';
import {
  authorizedReplaceSmalltalkMethod,
} from './language/smalltalk-authorized-method-replacement.js';
import {authorizedImportCuisPackage} from './language/smalltalk-authorized-import.js';
import {
  createDefaultLanguagePlatform,
  installSymmetricSmalltalkBlock,
} from './language/index.js';
import {SYMMETRIC_SMALLTALK_ID} from './language/symmetric-smalltalk.js';
import {tokenizeSymmetricSmalltalk} from './language/symmetric-smalltalk-tokenizer.js';
import {createSymmetricSmalltalkDispatcher} from './language/symmetric-smalltalk-dispatcher.js';
import {MethodDictionaryValidationCache} from './language/smalltalk-lookup.js';
import {installCallableInterfaceV2} from './callable/interface-v2-artifacts.js';
import {packCompositeValue, unpackCompositeValue} from './callable/composite-codec.js';
import {
  normalizeTypeDeclarations,
  resolveDeclaredType,
} from './callable/type-grammar.js';
import {
  booleanValue,
  bytesValue,
  integerValue,
  objectRef,
  referencesOfValue,
  textValue,
} from './value/scalars.js';
import {imageResource, objectResource, parseImageResource, parseObjectResource} from './authority/object-resource.js';
import {objectVersionToken} from './object/version-token.js';
import {
  IMAGE_SHAPE_MIGRATION_PLAN_V1,
  IMAGE_SHAPE_MIGRATION_RECEIPT_V1,
  buildShapeSlotMigrationPlan,
  migrateImageObjectsToShape,
  migrateObjectRecordToShape,
  planImageShapeMigration,
} from './object/migration.js';
import {
  PROJECT_MATERIALIZE_OPERATION,
  PROJECT_MATERIALIZE_RECORD_KINDS,
  PROJECT_MATERIALIZE_RESOURCE_V0,
  parseProjectMaterializeResource,
  projectMaterializeResource,
} from './project/object-demands.js';
import {
  addProjectMember,
  authorizedReadProject,
  authorizedReadProjectDescriptor,
  authorizedRenameProject,
  createProject,
  projectObjectId,
} from './project/working-state.js';
import {
  diffGraphBundles,
  diffImageFrontiers,
  diffImageRecords,
  reconstructImageRecordsAtFrontier,
} from './graph/diff.js';
import {
  IMAGE_RECORD_MERGE_V1,
  MERGE_CONFLICT_KINDS,
  MergeConflictError,
  applyImageMerge,
  mergeImageFrontiers,
  mergeImageRecords,
  rehomeRecordToImage,
} from './graph/merge.js';
import {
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
import {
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
import {
  authorizedDiffProjects,
  diffProjectAtFrontiers,
  diffProjectDescriptors,
  diffProjectReleases,
} from './project/diff.js';
import {
  PROJECT_DESCRIPTOR_MERGE_V1,
  PROJECT_MERGE_CONFLICT_KINDS,
  PROJECT_RELEASE_MERGE_V1,
  authorizedMergeProjects,
  mergeProjectAtFrontiers,
  mergeProjectDescriptors,
  mergeProjectReleases,
} from './project/merge.js';
import {
  authorizedAdvanceBranch,
  authorizedCreateBranch,
  authorizedDiffBranches,
  authorizedDiffProjectBranches,
  authorizedMergeBranches,
  authorizedReadBranch,
  diffProjectBranches,
  mergeProjectBranches,
} from './project/branches.js';
import {
  PROJECT_GRAPH_V1,
  PROJECT_MEMBER_ROLES,
  PROJECT_NOTE_SHAPE_ID,
  PROJECT_TEST_CASE_SHAPE_ID,
  PROJECT_TEST_ENTRY_RESOURCE_V0,
  PROJECT_TEST_EXECUTE_OPERATION,
  PROJECT_TEST_REPORT_V1,
  PROJECT_WORK_ITEM_SHAPE_ID,
  WORK_ITEM_STATUSES,
  addProjectNamespaceMember,
  addRelatedProjectMember,
  addSubprojectMember,
  authorizedResolveNestedProjectGraph,
  authorizedRunProjectTests,
  classifyProjectMembers,
  createProjectNote,
  createProjectTestCase,
  createProjectWorkItem,
  listProjectWorkItems,
  projectNoteObjectId,
  projectTestCaseObjectId,
  projectTestEntryResource,
  projectWorkItemObjectId,
  readProjectNote,
  readProjectWorkItem,
  resolveNestedProjectGraph,
  runProjectTests,
  updateProjectWorkItem,
} from './project/conventions.js';
import {
  LAGRANGE_PACKAGE_ARCHIVE_V1,
  PACKAGE_ARCHIVE_IMPORT_RECEIPT_V1,
  PRECOMPILED_WASM_REUSE_RECEIPT_V1,
  createPackageArchiveManifest,
  importPackageArchive,
  parsePackageArchiveArtifact,
  putPackageArchiveArtifact,
  reusePrecompiledWasmArtifact,
} from './code/package-archive.js';

// The portable code-executor registry: neutral expression + the image lanes +
// (via composition) the Smalltalk kernel primitive. It deliberately omits the
// WASM-component and foreign-runtime executors, which require hosts a portable
// runtime does not have. This is the portable-relevant subset of
// `createDefaultCodeExecutorRegistry`, built from the same executor factories.
function createPortableCodeExecutorRegistry({
  creationObjectIds, observationCrypto, wasmModuleCache, wasmInstancePool,
} = {}) {
  const registry = new CodeExecutorRegistry();
  registry.register(NEUTRAL_EXPRESSION_V0, neutralExpressionV0Executor);
  registry.register(NEUTRAL_EXPRESSION_V1, neutralExpressionV1Executor);
  registry.register(NEUTRAL_EXPRESSION_V2, neutralExpressionV2Executor);
  // The image-native WASM lane: one executor for both durable function versions, dispatching on
  // the MODULE's ABI (ADR 0082), exactly as `createDefaultCodeExecutorRegistry` registers it. It
  // needs only the host's WebAssembly API. Every Cuis-imported method is installed in this lane,
  // so without it a portable host could browse an imported application but never run it.
  const wasmOptions = {};
  if (wasmModuleCache !== undefined) wasmOptions.moduleCache = wasmModuleCache;
  if (wasmInstancePool !== undefined) wasmOptions.instancePool = wasmInstancePool;
  const wasmFunctionExecutor = createWasmFunctionV1Executor(wasmOptions);
  registry.register(WASM_FUNCTION_V1, wasmFunctionExecutor);
  registry.register(WASM_FUNCTION_V2, wasmFunctionExecutor);
  registry.register(IMAGE_PROJECTION_BINDING_V1, createImageProjectionBindingV1Executor());
  registry.register(IMAGE_MUTATION_BINDING_V1, createImageMutationBindingV1Executor());
  // ADR 0062. The creation lane mints object identity; injectable through the same
  // option the Smalltalk allocation lane uses (a test has to be able to force a
  // collision).
  registry.register(
    IMAGE_CREATION_BINDING_V1,
    createImageCreationBindingV1Executor(
      creationObjectIds === undefined ? {} : {newObjectId: creationObjectIds},
    ),
  );
  registry.register(
    IMAGE_CREATION_BATCH_BINDING_V1,
    createImageCreationBatchBindingV1Executor(
      creationObjectIds === undefined ? {} : {newObjectId: creationObjectIds},
    ),
  );
  registry.register(
    IMAGE_VERSIONED_PROJECTION_BINDING_V1,
    createImageVersionedProjectionBindingV1Executor(),
  );
  registry.register(IMAGE_OBJECT_READ_BINDING_V1, createImageObjectReadBindingV1Executor());
  // ADR 0070. The observation cursor secret defaults to a random per-registry value;
  // inject one only to share cursors across installs.
  registry.register(
    IMAGE_OBSERVATION_BINDING_V1,
    createImageObservationBindingV1Executor(
      observationCrypto === undefined ? {} : {crypto: observationCrypto},
    ),
  );
  return registry;
}

// The shared runtime core: every language-neutral, portable semantic subsystem the
// Image/authority/dispatch/observation acceptance needs. BOTH composition roots use
// this single core — the portable root returns it directly; the Node root
// (`src/runtime.js`) calls it and then layers the Node-only foreign-runtime,
// toolchain and WASM-component services/executors on top. One implementation of
// each subsystem; no second Images runtime.
//
// `registerExtraCodeExecutors` is the seam the Node root uses to add host-specific
// executors (WASM-component, foreign-runtime) that a portable host does not have.
async function createRuntimeCore(options = {}, {registerExtraCodeExecutors} = {}) {
  const backend = await createBackend(options.backend ?? {mode: 'mock'});
  await backend.start();
  const images = new ImageService({
    backend,
    clock: options.clock,
    locator: options.locator,
    remoteResolution: options.remoteResolution,
    peers: options.peers,
  });
  const languages = createDefaultLanguagePlatform();

  // Image-native compilation: the same default registries and the same embedder options the Node
  // root honours. The compilation service is what turns semantic code into a `wasm-module/v2`, so
  // it is what the standard image, Cuis import and the authorized method-replacement seam need.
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

  const codeExecutors = createPortableCodeExecutorRegistry({
    creationObjectIds: options.smalltalkObjectIds,
    observationCrypto: options.observationCrypto,
    wasmModuleCache: options.wasmModuleCache,
    wasmInstancePool: options.wasmInstancePool,
  });
  // The Node root registers its WASM-component/foreign-runtime executors here,
  // BEFORE the embedder's overrides and the default Smalltalk kernel primitive.
  if (typeof registerExtraCodeExecutors === 'function') {
    registerExtraCodeExecutors(codeExecutors, options);
  }
  for (const [representation, executor] of Object.entries(options.codeExecutors ?? {})) {
    codeExecutors.register(representation, executor);
  }
  if (!codeExecutors.has(SMALLTALK_KERNEL_PRIMITIVE_V1)) {
    codeExecutors.register(
      SMALLTALK_KERNEL_PRIMITIVE_V1,
      createSmalltalkKernelPrimitiveV1Executor({
        ...(options.smalltalkObjectIds === undefined ? {} : {newObjectId: options.smalltalkObjectIds}),
        validationCache: smalltalkValidationCache,
      }),
    );
  }

  // The authority service is a control-plane surface: the embedder may issue and
  // revoke contexts through `runtime.authority`, and executors never see it.
  const authority = options.authority ?? createAuthorityService();
  const executor = new ActivationExecutor({
    images,
    executors: codeExecutors,
    invocations,
    authority,
    // ADR 0044 decision 8. The policy is the language's; the mechanism is the
    // execution layer's.
    temporaryInitializer: createSmalltalkTemporaryInitializer(),
  });

  return {
    backend,
    images,
    languages,
    codeCompilers,
    groupCompilers,
    compilation,
    dispatchers,
    invocations,
    codeExecutors,
    authority,
    executor,
  };
}

async function createPortableRuntime(options = {}) {
  // Fail fast with a clear message if the host forgot to install its crypto
  // provider — rather than a confusing error deep inside the first UUID/SHA call.
  getDefaultCryptoProvider();

  const core = await createRuntimeCore(options);
  return {
    ...core,
    async close() {
      await core.backend.stop();
    },
  };
}

export {
  createPortableRuntime,
  createPortableCodeExecutorRegistry,
  createRuntimeCore,
  // Re-export, NOT a re-implementation: the identical function owned by
  // `support/default-crypto.js`. The portable root owns exposing the configuration
  // seam a portable host needs to compose it; it owns no crypto semantics.
  setDefaultCryptoProvider,
  // Exact existing owner bindings needed to construct ImageClientAdapter in a
  // portable Object Environment. Public exposure does not move their semantics
  // into this composition root.
  installSmalltalkKernel,
  findSmalltalkKernel,
  classProvenance,
  defineClass,
  definePolyglotMethodBridge,
  methodProvenance,
  methodSource,
  polyglotMethodBridgeDescriptor,
  smalltalkClassObjectId,
  // Exact lexical owner: spans refer to the original source, never cooked values.
  tokenizeSymmetricSmalltalk,
  // The install/import owners a portable host needs to bring an application INTO an image and
  // run it (bead lagrange-images-hygu; the Object Environment's E4-E6 vertical): the standard
  // image, native class declaration and from-source method definition, the Cuis native-import
  // adapter, the managed Project release install and its recovery read, and global-name
  // resolution. Exact owner functions, re-exported by name from their owner modules.
  installSymmetricSmalltalkStandardImage,
  ensureClassFromDeclaration,
  defineMethodsFromSource,
  instanceVariableBindings,
  importCuisNativePackage,
  installManagedProjectRelease,
  PROJECT_INSTALLATION_PROVENANCE_V1,
  upgradeManagedProjectRelease,
  authorizedUpgradeManagedProjectRelease,
  installationHeadObjectId,
  readManagedProjectInstallation,
  readManagedProjectInstallationState,
  listManagedProjectInstallations,
  createDeploymentProfile,
  createProjectReleaseManifest,
  planProjectUpgrade,
  selectProjectMembers,
  createProjectReleaseMaterial,
  materializeProjectGraphRelease,
  contentIdentityForBundle,
  exportGraphBundle,
  importGraphBundle,
  resolveGlobal,
  installSymmetricSmalltalkBlock,
  installCallableInterfaceV2,
  installImageCreationBinding,
  installImageMutationBinding,
  parseImageMutationBindingArtifact,
  resolveCallableInterface,
  installImageObjectReadBinding,
  installImageObservationBinding,
  booleanValue,
  bytesValue,
  integerValue,
  objectRef,
  textValue,
  referencesOfValue,
  imageResource,
  objectResource,
  parseImageResource,
  parseObjectResource,
  objectVersionToken,
  IMAGE_SHAPE_MIGRATION_PLAN_V1,
  IMAGE_SHAPE_MIGRATION_RECEIPT_V1,
  buildShapeSlotMigrationPlan,
  migrateImageObjectsToShape,
  migrateObjectRecordToShape,
  planImageShapeMigration,
  SMALLTALK_METHOD_READ_OPERATION,
  smalltalkMethodPositionResource,
  packCompositeValue,
  unpackCompositeValue,
  normalizeTypeDeclarations,
  resolveDeclaredType,
  // The authorized Project reads (version-aware and descriptor-only) and the
  // authorized Project rename are the Object Environment's production seams.
  // The other three bindings are bounded host/control-plane setup helpers used
  // by the native acceptance composition. All six are exact owner-function
  // identities, never portable-runtime wrappers.
  authorizedReadProject,
  authorizedReadProjectDescriptor,
  authorizedRenameProject,
  createProject,
  addProjectMember,
  projectObjectId,
  PROJECT_MATERIALIZE_OPERATION,
  PROJECT_MATERIALIZE_RECORD_KINDS,
  PROJECT_MATERIALIZE_RESOURCE_V0,
  projectMaterializeResource,
  parseProjectMaterializeResource,
  // The authorized native Smalltalk browsing seam (bead lagrange-images-jtz): the Object
  // Environment's production read for a native class and for one of its methods. Exact owner
  // functions from src/language/smalltalk-browse.js, never portable-runtime wrappers.
  authorizedDescribeSmalltalkClass,
  authorizedDescribeSmalltalkMethod,
  authorizedReadSmalltalkMethodForUpdate,
  // The authorized native method REPLACEMENT seam (bead lagrange-images-qax, Object Environment
  // E3). The exact owner function from src/language/smalltalk-authorized-method-replacement.js;
  // that module's error classes stay internal and are distinguished by `error.name`.
  authorizedReplaceSmalltalkMethod,
  // The authorized Cuis native IMPORT seam (ADR 0094, Object Environment E4): the exact owner
  // function from src/language/smalltalk-authorized-import.js; its error classes stay internal.
  authorizedImportCuisPackage,
  // Language- and UI-neutral graph/frontier and Project structural diff seams (bead lagrange-images-oh35).
  diffImageRecords,
  diffImageFrontiers,
  diffGraphBundles,
  reconstructImageRecordsAtFrontier,
  diffProjectDescriptors,
  diffProjectReleases,
  authorizedDiffProjects,
  diffProjectAtFrontiers,
  // Collaborative branch, merge, reachability/GC, Project conventions, and package-archive owners
  // (bead lagrange-images-1ebw).
  IMAGE_RECORD_MERGE_V1,
  MERGE_CONFLICT_KINDS,
  MergeConflictError,
  applyImageMerge,
  mergeImageFrontiers,
  mergeImageRecords,
  rehomeRecordToImage,
  BRANCH_HEAD_SHAPE_ID,
  BranchConflictError,
  BranchDivergenceError,
  // What a merge's publication may fail with besides a conflict (ADR 0109): owned by the Image
  // service, raised to the callers of the merge functions below.
  PUBLICATION_NON_COMMIT_SETTLEMENT,
  RecordPublicationNotCommittedError,
  RecordPublicationOutcomeUnknownError,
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
  PROJECT_DESCRIPTOR_MERGE_V1,
  PROJECT_MERGE_CONFLICT_KINDS,
  PROJECT_RELEASE_MERGE_V1,
  authorizedMergeProjects,
  mergeProjectAtFrontiers,
  mergeProjectDescriptors,
  mergeProjectReleases,
  authorizedAdvanceBranch,
  authorizedCreateBranch,
  authorizedDiffBranches,
  authorizedDiffProjectBranches,
  authorizedMergeBranches,
  authorizedReadBranch,
  diffProjectBranches,
  mergeProjectBranches,
  PROJECT_GRAPH_V1,
  PROJECT_MEMBER_ROLES,
  PROJECT_NOTE_SHAPE_ID,
  PROJECT_TEST_CASE_SHAPE_ID,
  PROJECT_TEST_ENTRY_RESOURCE_V0,
  PROJECT_TEST_EXECUTE_OPERATION,
  PROJECT_TEST_REPORT_V1,
  PROJECT_WORK_ITEM_SHAPE_ID,
  WORK_ITEM_STATUSES,
  addProjectNamespaceMember,
  addRelatedProjectMember,
  addSubprojectMember,
  authorizedResolveNestedProjectGraph,
  authorizedRunProjectTests,
  classifyProjectMembers,
  createProjectNote,
  createProjectTestCase,
  createProjectWorkItem,
  listProjectWorkItems,
  projectNoteObjectId,
  projectTestCaseObjectId,
  projectTestEntryResource,
  projectWorkItemObjectId,
  readProjectNote,
  readProjectWorkItem,
  resolveNestedProjectGraph,
  runProjectTests,
  updateProjectWorkItem,
  LAGRANGE_PACKAGE_ARCHIVE_V1,
  PACKAGE_ARCHIVE_IMPORT_RECEIPT_V1,
  PRECOMPILED_WASM_REUSE_RECEIPT_V1,
  createPackageArchiveManifest,
  importPackageArchive,
  parsePackageArchiveArtifact,
  putPackageArchiveArtifact,
  reusePrecompiledWasmArtifact,
  ACTIVATION_STACK_REPORT_V1,
  AUTHORIZED_ACTIVATION_STACK_REPORT_V1,
  AUTHORIZED_CONDITION_INSPECTION_REPORT_V1,
  BLOCK_EXECUTE_OPERATION,
  CONDITION_INSPECTION_REPORT_V1,
  ExecutedInspectionFailedError,
  ExecutedInspectionRefusedError,
  authorizedInspectExecutionCondition,
  captureActivationStackReport,
  captureConditionAndStackReport,
  invokeCapturedRestart,
  listAvailableRestarts,
  WasmModuleBudgetExceededError,
  analyzeClosureEscape,
  analyzeLivePlanVariables,
  collectFreePlanVariables,
  optimizeNonEscapingClosures,
  partitionCompilationGroupByBudget,
  planIntraModuleDirectCalls,
};
