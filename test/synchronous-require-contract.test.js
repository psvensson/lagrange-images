import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ActivationExecutor,
  AuthorityError,
  BLOCK_EXECUTE_OPERATION,
  COMMON_LISP_DEFINITION_KIND,
  COMMON_LISP_DEFINITION_READ_OPERATION,
  COMMON_LISP_DEFINITION_WRITE_OPERATION,
  COMMON_LISP_NAMESPACE_ID,
  COMMON_LISP_PROGRAM_EXECUTE_OPERATION,
  ComponentHostImportRegistry,
  ExecutedInspectionFailedError,
  FOREIGN_RUNTIME_CALL_OPERATION,
  ForeignRuntimeService,
  ForeignRuntimeProviderRegistry,
  IMAGE_HISTORY_READ_OPERATION,
  OBJECT_CREATE_OPERATION,
  OBJECT_EDGE_WRITE_OPERATION,
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  PROJECT_MEMBER_ROLES,
  PROJECT_TEST_EXECUTE_OPERATION,
  SMALLTALK_METHOD_READ_OPERATION,
  addProjectMember,
  assertSynchronousRequire,
  assertSynchronousRequireResult,
  authorizedAdvanceBranch,
  authorizedCreateBranch,
  authorizedDescribeCommonLispDefinition,
  authorizedDescribeCommonLispNamespace,
  authorizedDescribeSmalltalkClass,
  authorizedDescribeSmalltalkMethod,
  authorizedDiffBranches,
  authorizedDiffProjectBranches,
  authorizedDiffProjects,
  authorizedExportProjectFileProjection,
  authorizedImportCuisPackage,
  authorizedImportProjectFileProjection,
  authorizedInspectExecutionCondition,
  authorizedInstallCommonLispProgram,
  authorizedInstallCommonLispSystem,
  authorizedInstallCommonLispSystemFromArtifact,
  authorizedMergeBranches,
  authorizedMergeProjects,
  authorizedReadBranch,
  authorizedReadProject,
  authorizedReadProjectDescriptor,
  authorizedReadSmalltalkMethodForUpdate,
  authorizedRenameProject,
  authorizedReplaceCommonLispDefinition,
  authorizedReplaceSmalltalkMethod,
  authorizedResolveNestedProjectGraph,
  authorizedRunProjectTests,
  authorizedUpgradeManagedProjectRelease,
  booleanValue,
  branchObjectId,
  captureCurrentGraphProjectRelease,
  commonLispDefinitionResource,
  commonLispProgramResource,
  createAuthorityService,
  createBranch,
  createDeploymentProfile,
  createLagrangeRustHostBindings,
  createPreboundImageResourceProvider,
  createProject,
  createProjectTestCase,
  createRuntime,
  defineClass,
  defineMethodsFromSource,
  exportProjectFileProjection,
  foreignRuntimeCallResource,
  imageResource,
  installCallableInterface,
  installCallableInterfaceV2,
  installCommonLispProgram,
  installCommonLispRuntime,
  installCommonLispSystem,
  installForeignRuntimeBinding,
  installForeignRuntimeCallable,
  installImageCreationBatchBinding,
  installImageCreationBinding,
  installImageMutationBinding,
  installImageObjectReadBinding,
  installImageObservationBinding,
  installImageProjectionBinding,
  installImageVersionedProjectionBinding,
  installManagedProjectRelease,
  installSmalltalkKernel,
  installSymmetricSmalltalkBlock,
  installSymmetricSmalltalkStandardImage,
  installationHeadObjectId,
  integerValue,
  invokeRequireSynchronously,
  normalizeTypeDeclarations,
  objectRef,
  objectResource,
  objectVersionToken,
  packCompositeValue,
  projectObjectId,
  projectTestEntryResource,
  readProjectDescriptor,
  smalltalkClassObjectId,
  smalltalkMethodPositionResource,
  textValue,
  unpackCompositeValue,
} from '../src/runtime.js';
import {requireObjectsInCanonicalOrder} from '../src/project/object-demands.js';
import {
  SmalltalkMethodReplacementInputError,
} from '../src/language/smalltalk-authorized-method-replacement.js';
import {
  SmalltalkImportInputError,
} from '../src/language/smalltalk-authorized-import.js';
import {
  LAGRANGE_HOST_CALLABLE_DISPATCH_SPECIFIER,
  LAGRANGE_HOST_IMAGE_CREATE_SPECIFIER,
  LAGRANGE_HOST_IMAGE_MUTATE_SPECIFIER,
  LAGRANGE_HOST_IMAGE_OBSERVE_SPECIFIER,
  LAGRANGE_HOST_IMAGE_READ_SPECIFIER,
} from '../src/toolchain/rust-sdk.js';

// Witnesses for bead lagrange-images-kgip:
// Every authorized seam, callable binding, host-import provider, foreign-runtime transport, and
// ActivationExecutor must enforce the single synchronous, void-returning `require(demand)`
// admission contract owned by `src/authority/authority-service.js`:
//   - normal return of `undefined` admits;
//   - synchronous throw refuses;
//   - async functions, sync/async generator functions, and ANY non-`undefined` return value
//     (native Promise, generator, async generator, custom thenable, boolean/number/object/null)
//     are refused fail-closed with `TypeError` (or the seam's `TypeError` input subclass);
//   - arbitrary custom thenable `.then` methods are NEVER invoked;
//   - genuine native rejected Promises are marked handled so zero `unhandledRejection` events leak;
//   - positive controls: synchronous throwing `require` refuses with `AuthorityError`, and
//     synchronous void-returning `require` (`result === undefined`) admits.

const unhandledRejections = [];
const onUnhandledRejection = (reason) => {
  unhandledRejections.push(reason);
};
process.on('unhandledRejection', onUnhandledRejection);

test.after(async () => {
  await flushMacrotask();
  process.off('unhandledRejection', onUnhandledRejection);
  assert.equal(
    unhandledRejections.length,
    0,
    `expected zero unhandledRejection events, observed ${unhandledRejections.length}: ${unhandledRejections[0]}`,
  );
});

function flushMacrotask() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function assertNoUnhandledRejections(context = '') {
  await flushMacrotask();
  assert.equal(
    unhandledRejections.length,
    0,
    `${context}: expected zero unhandledRejection events, got ${unhandledRejections.length}: ${unhandledRejections[0]}`,
  );
}

// Functions rejected upfront by `assertSynchronousRequire` before invocation (even at 0 demands).
function upfrontRejectedRequireVariants() {
  return [
    {
      label: 'async function throwing AuthorityError',
      require: async (demand) => {
        throw new AuthorityError(`async denied: ${demand?.operation} on ${demand?.resource}`, demand ?? {});
      },
    },
    {
      label: 'sync generator function throwing AuthorityError',
      require: function* (demand) {
        throw new AuthorityError(`sync generator denied: ${demand?.operation} on ${demand?.resource}`, demand ?? {});
      },
    },
    {
      label: 'async generator function throwing AuthorityError',
      require: async function* (demand) {
        throw new AuthorityError(`async generator denied: ${demand?.operation} on ${demand?.resource}`, demand ?? {});
      },
    },
  ];
}

// Ordinary synchronous functions whose non-`undefined` return value is rejected by
// `assertSynchronousRequireResult`.
function resultRejectedRequireVariants() {
  return [
    {
      label: 'sync function returning rejected native Promise',
      require: (demand) => Promise.reject(
        new AuthorityError(`rejected promise: ${demand?.operation} on ${demand?.resource}`, demand ?? {}),
      ),
    },
    {
      label: 'sync function returning resolved native Promise',
      require: () => Promise.resolve(undefined),
    },
    {
      label: 'sync function returning custom thenable (then must never be invoked)',
      require: () => ({
        then() {
          throw new Error('custom thenable .then must never be invoked');
        },
      }),
    },
    {
      label: 'sync function returning sync generator object',
      require: (demand) => (function* () {
        throw new AuthorityError(`wrapped sync generator: ${demand?.operation}`, demand ?? {});
      })(),
    },
    {
      label: 'sync function returning async generator object',
      require: (demand) => (async function* () {
        throw new AuthorityError(`wrapped async generator: ${demand?.operation}`, demand ?? {});
      })(),
    },
    {
      label: 'sync function returning boolean true',
      require: () => true,
    },
    {
      label: 'sync function returning number 1',
      require: () => 1,
    },
    {
      label: 'sync function returning plain object',
      require: () => ({}),
    },
    {
      label: 'sync function returning null',
      require: () => null,
    },
  ];
}

function asyncRequireVariants() {
  return [
    ...upfrontRejectedRequireVariants(),
    ...resultRejectedRequireVariants(),
  ];
}

function twoArgThenableVariants() {
  return [
    {
      label: '2-arg async function',
      require: async (operation, resource) => {
        throw new AuthorityError(`async 2-arg denied: ${operation} on ${resource}`, {operation, resource});
      },
    },
    {
      label: '2-arg sync generator function',
      require: function* (operation, resource) {
        throw new AuthorityError(`gen 2-arg denied: ${operation} on ${resource}`, {operation, resource});
      },
    },
    {
      label: '2-arg sync function returning rejected Promise',
      require: (operation, resource) => Promise.reject(
        new AuthorityError(`rejected 2-arg: ${operation} on ${resource}`, {operation, resource}),
      ),
    },
    {
      label: '2-arg sync function returning resolved Promise',
      require: (_operation, _resource) => Promise.resolve(undefined),
    },
    {
      label: '2-arg sync function returning custom thenable',
      require: (_operation, _resource) => ({
        then() {
          throw new Error('custom 2-arg thenable .then must never be invoked');
        },
      }),
    },
    {
      label: '2-arg sync function returning generator object',
      require: (operation, resource) => (function* () {
        throw new AuthorityError(`wrapped gen 2-arg: ${operation} on ${resource}`, {operation, resource});
      })(),
    },
    {
      label: '2-arg sync function returning non-undefined primitive',
      require: (_operation, _resource) => true,
    },
  ];
}

function customAsyncAuthorityVariants() {
  return [
    {
      label: '{authority, authorityContext} with async authority.require',
      authority: {
        async require(_context, demand) {
          throw new AuthorityError(`async authority.require: ${demand?.operation}`, demand ?? {});
        },
      },
    },
    {
      label: '{authority, authorityContext} with generator authority.require',
      authority: {
        *require(_context, demand) {
          throw new AuthorityError(`generator authority.require: ${demand?.operation}`, demand ?? {});
        },
      },
    },
    {
      label: '{authority, authorityContext} returning rejected Promise',
      authority: {
        require(_context, demand) {
          return Promise.reject(new AuthorityError(`rejected authority.require: ${demand?.operation}`, demand ?? {}));
        },
      },
    },
    {
      label: '{authority, authorityContext} returning resolved Promise',
      authority: {
        require() {
          return Promise.resolve(undefined);
        },
      },
    },
    {
      label: '{authority, authorityContext} returning custom thenable',
      authority: {
        require() {
          return {
            then() {
              throw new Error('custom authority.require thenable .then must never be invoked');
            },
          };
        },
      },
    },
    {
      label: '{authority, authorityContext} returning non-undefined value',
      authority: {
        require() {
          return 1;
        },
      },
    },
  ];
}

function syncDeny(demand) {
  throw new AuthorityError(
    `denied: ${demand?.operation ?? 'unknown'} on ${demand?.resource ?? 'unknown'}`,
    demand && typeof demand === 'object' ? demand : {},
  );
}

function makeAllowRecorder() {
  const demands = [];
  // Strictly void-returning (`undefined`) per the synchronous admission contract.
  const require = (demand) => {
    demands.push(demand);
  };
  require.demands = demands;
  return require;
}

function countingImages(images) {
  const counts = {reads: 0, writes: 0};
  const readMethods = new Set([
    'getRecord', 'getObject', 'getShape', 'getBlock', 'getCodeArtifact',
    'getLexicalEnvironment', 'listRecords', 'history', 'frontier',
  ]);
  const writeMethods = new Set([
    'putObject', 'putShape', 'putBlock', 'putCodeArtifact', 'putLexicalEnvironment',
    'putObjects', 'createRecords', 'createRecordsAtFrontier', 'publishRecordChangesAtFrontier',
    'sweepRecords',
  ]);
  const proxy = new Proxy(images, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      if (readMethods.has(prop)) {
        return (...args) => {
          counts.reads += 1;
          return value.apply(target, args);
        };
      }
      if (writeMethods.has(prop)) {
        return (...args) => {
          counts.writes += 1;
          return value.apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
  return {images: proxy, counts};
}

// ============================================================================
// 1. Canonical owner unit tests (src/authority/authority-service.js)
// ============================================================================

test('owner contract: assertSynchronousRequire, assertSynchronousRequireResult, invokeRequireSynchronously', async () => {
  // Non-functions rejected
  for (const bad of [null, undefined, {}, 'fn', 42]) {
    assert.throws(() => assertSynchronousRequire(bad, 'unit'), TypeError);
    assert.throws(() => invokeRequireSynchronously(bad, {operation: 'a', resource: 'b'}, 'unit'), TypeError);
  }

  // AsyncFunction, GeneratorFunction, and AsyncGeneratorFunction rejected upfront without invocation
  let invoked = false;
  const asyncFn = async () => {
    invoked = true;
  };
  const syncGen = function* () {
    invoked = true;
    throw new AuthorityError('sync generator body');
  };
  const asyncGen = async function* () {
    invoked = true;
    throw new AuthorityError('async generator body');
  };
  for (const fn of [asyncFn, syncGen, asyncGen]) {
    assert.throws(() => assertSynchronousRequire(fn, 'unit'), TypeError);
    assert.throws(() => invokeRequireSynchronously(fn, {operation: 'a', resource: 'b'}, 'unit'), TypeError);
  }
  assert.equal(invoked, false, 'async and generator require callbacks must never be invoked');

  // Wrapped sync/async generators, Promises, thenables, and all non-undefined return shapes rejected
  for (const {label, require} of asyncRequireVariants()) {
    assert.throws(
      () => invokeRequireSynchronously(require, {operation: OBJECT_READ_OPERATION, resource: objectResource('img', 'o')}, 'unit'),
      TypeError,
      label,
    );
  }

  // Custom thenable `.then` MUST NEVER be invoked (neither read nor called)
  let thenInvoked = false;
  const customThenable = {
    then() {
      thenInvoked = true;
      return Promise.reject(new Error('trap'));
    },
  };
  assert.throws(() => assertSynchronousRequireResult(customThenable, 'unit'), TypeError);
  assert.equal(thenInvoked, false, 'custom thenable .then must never be invoked');

  let getterInvoked = false;
  const getterThenable = {
    get then() {
      getterInvoked = true;
      return () => {};
    },
  };
  assert.throws(() => assertSynchronousRequireResult(getterThenable, 'unit'), TypeError);
  assert.equal(getterInvoked, false, 'custom thenable .then getter must never be accessed');

  // Promise subclass and Promise with own `.then` or own `constructor` MUST NOT execute user code
  class SubPromise extends Promise {
    then(onFulfilled, onRejected) {
      thenInvoked = true;
      return super.then(onFulfilled, onRejected);
    }
  }
  const subPromise = new SubPromise((resolve) => resolve(undefined));
  assert.throws(() => assertSynchronousRequireResult(subPromise, 'unit'), TypeError);
  assert.equal(thenInvoked, false, 'Promise subclass .then must never be invoked');

  const patchedThen = Promise.resolve(undefined);
  Object.defineProperty(patchedThen, 'then', {
    value() {
      thenInvoked = true;
    },
  });
  assert.throws(() => assertSynchronousRequireResult(patchedThen, 'unit'), TypeError);
  assert.equal(thenInvoked, false, 'Promise with own .then must never have it invoked');

  const patchedCtor = Promise.resolve(undefined);
  let ctorAccessed = false;
  Object.defineProperty(patchedCtor, 'constructor', {
    get() {
      ctorAccessed = true;
      return Promise;
    },
  });
  assert.throws(() => assertSynchronousRequireResult(patchedCtor, 'unit'), TypeError);
  assert.equal(ctorAccessed, false, 'Promise with own constructor must never have it accessed');

  // All malformed non-undefined admission results rejected
  for (const invalidResult of [null, true, false, 0, 1, 42, 'ok', {}, [], () => {}, {then: 123}]) {
    assert.throws(() => assertSynchronousRequireResult(invalidResult, 'unit'), TypeError);
  }
  const accidentalPush = [];
  assert.throws(
    () => invokeRequireSynchronously((d) => accidentalPush.push(d), {operation: 'a', resource: 'b'}, 'unit'),
    TypeError,
    'returning Array.push count (non-undefined) must be refused',
  );

  // Custom ErrorClass option works for both upfront (async & generator) and result checks
  class CustomInputError extends TypeError {}
  assert.throws(() => assertSynchronousRequire(async () => {}, 'unit', {ErrorClass: CustomInputError}), CustomInputError);
  assert.throws(() => assertSynchronousRequire(function* () {}, 'unit', {ErrorClass: CustomInputError}), CustomInputError);
  assert.throws(() => assertSynchronousRequire(async function* () {}, 'unit', {ErrorClass: CustomInputError}), CustomInputError);
  assert.throws(
    () => invokeRequireSynchronously(() => Promise.resolve(), {operation: 'a', resource: 'b'}, 'unit', {ErrorClass: CustomInputError}),
    CustomInputError,
  );
  assert.throws(
    () => invokeRequireSynchronously(() => true, {operation: 'a', resource: 'b'}, 'unit', {ErrorClass: CustomInputError}),
    CustomInputError,
  );

  // Positive controls: synchronous throw propagates AuthorityError; void return (`undefined`) admits
  assert.throws(
    () => invokeRequireSynchronously(syncDeny, {operation: 'a', resource: 'b'}, 'unit'),
    AuthorityError,
  );
  const recorder = makeAllowRecorder();
  const ret = invokeRequireSynchronously(recorder, {operation: 'a', resource: 'b'}, 'unit');
  assert.equal(ret, undefined, 'invokeRequireSynchronously always returns undefined');
  assert.equal(recorder.demands.length, 1);
  assert.equal(assertSynchronousRequireResult(undefined, 'unit'), undefined);

  await assertNoUnhandledRejections('owner unit tests');
});

// ============================================================================
// 2. Execution seams: authorizedInspectExecutionCondition & ActivationExecutor
// ============================================================================

test('execution seam: authorizedInspectExecutionCondition enforces synchronous require pre-run and post-run', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: 'demo'});
    await installSymmetricSmalltalkStandardImage({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId: 'demo',
    });
    const block = await installSymmetricSmalltalkBlock({
      images: runtime.images,
      imageId: 'demo',
      source: '[ 42 ]',
      idPrefix: 'inspect-sync',
    });
    const activation = await runtime.invocations.prepareActivation({
      block: objectRef('demo', block.block.id),
      arguments: [],
    });
    const executionAuthority = runtime.authority.issue({principal: 'exec', grants: []});

    let executeCalls = 0;
    const trackedExecutor = {
      images: runtime.images,
      async execute(act, opts) {
        executeCalls += 1;
        return runtime.executor.execute(act, opts);
      },
    };

    for (const {label, require} of asyncRequireVariants()) {
      await assert.rejects(
        () => authorizedInspectExecutionCondition({
          images: runtime.images,
          executor: trackedExecutor,
          invocations: runtime.invocations,
          activation,
          authority: executionAuthority,
          require,
        }),
        TypeError,
        `authorizedInspectExecutionCondition must reject ${label}`,
      );
      assert.equal(executeCalls, 0, `executor must not run on ${label}`);
    }

    // Positive control 1: synchronous AuthorityError refusal
    await assert.rejects(
      () => authorizedInspectExecutionCondition({
        images: runtime.images,
        executor: trackedExecutor,
        invocations: runtime.invocations,
        activation,
        authority: executionAuthority,
        require: syncDeny,
      }),
      AuthorityError,
    );
    assert.equal(executeCalls, 0);

    // Positive control 2: synchronous valid require returning number succeeds
    const recorder = makeAllowRecorder();
    const report = await authorizedInspectExecutionCondition({
      images: runtime.images,
      executor: trackedExecutor,
      invocations: runtime.invocations,
      activation,
      authority: executionAuthority,
      require: recorder,
    });
    assert.equal(report.status, 'completed');
    assert.equal(executeCalls, 1);
    assert.ok(recorder.demands.some((d) => d.operation === BLOCK_EXECUTE_OPERATION));

    // Post-run phase: if require switches to returning a Promise on a restart-chain read AFTER
    // execution, ADR 0112 decision 8 requires ExecutedInspectionFailedError (report-failed),
    // never allowing the report through.
    const valueShape = await runtime.images.putShape('demo', {
      id: 'chain-value-shape',
      slots: [{id: 'value', name: 'value'}],
    });
    const nameShape = await runtime.images.putShape('demo', {
      id: 'chain-name-shape',
      slots: [{id: 'slot-name', name: 'name'}],
    });
    const listShape = await runtime.images.putShape('demo', {
      id: 'chain-list-shape',
      slots: [],
      indexed: 'values',
    });
    const restartTarget = await installSymmetricSmalltalkBlock({
      images: runtime.images,
      imageId: 'demo',
      source: '[ 7 ]',
      idPrefix: 'inspect-restart-target',
    });
    await runtime.images.putObject('demo', {
      id: 'chain-name',
      shape: objectRef('demo', nameShape.id),
      slots: {'slot-name': textValue('retry')},
    });
    await runtime.images.putObject('demo', {
      id: 'chain-pair',
      shape: objectRef('demo', listShape.id),
      slots: {},
      indexed: [objectRef('demo', 'chain-name'), objectRef('demo', restartTarget.block.id)],
    });
    await runtime.images.putObject('demo', {
      id: 'chain-cell',
      shape: objectRef('demo', listShape.id),
      slots: {},
      indexed: [objectRef('demo', 'chain-pair'), textValue('end')],
    });
    await runtime.images.putObject('demo', {
      id: 'restart-binding',
      shape: objectRef('demo', valueShape.id),
      slots: {value: objectRef('demo', 'chain-cell')},
    });
    const signalBlock = await installSymmetricSmalltalkBlock({
      images: runtime.images,
      imageId: 'demo',
      source: '[ [ Error new signal ] on: Error do: [ :ex | ex return: 5 ] ]',
      idPrefix: 'inspect-signal',
    });
    const signalActivation = await runtime.invocations.prepareActivation({
      block: objectRef('demo', signalBlock.block.id),
      arguments: [],
    });
    let seenExecute = false;
    await assert.rejects(
      () => authorizedInspectExecutionCondition({
        images: runtime.images,
        executor: runtime.executor,
        invocations: runtime.invocations,
        activation: signalActivation,
        authority: executionAuthority,
        restartBindingRef: objectRef('demo', 'restart-binding'),
        require: (demand) => {
          if (demand.operation === BLOCK_EXECUTE_OPERATION) {
            seenExecute = true;
            return undefined;
          }
          if (seenExecute) {
            return Promise.reject(new AuthorityError('late async denial', demand));
          }
          return undefined;
        },
      }),
      (err) => err instanceof ExecutedInspectionFailedError && err.reason === 'report-failed',
    );
  } finally {
    await runtime.close();
  }
  await assertNoUnhandledRejections('authorizedInspectExecutionCondition');
});

test('execution seam: ActivationExecutor rejects custom authority service with async/thenable require', async () => {
  const realAuthority = createAuthorityService();
  const runtime = await createRuntime({backend: {mode: 'mock'}, authority: realAuthority});
  try {
    await runtime.images.createImage({id: 'demo'});
    const shape = await runtime.images.putShape('demo', {
      id: 'item-shape',
      slots: [{id: 'slot-name', name: 'name'}],
    });
    await runtime.images.putObject('demo', {
      id: 'item-1',
      shape: objectRef('demo', shape.id),
      slots: {'slot-name': textValue('secret')},
    });
    const iface = await installCallableInterfaceV2({
      images: runtime.images,
      imageId: 'demo',
      interfaceId: 'read-item',
      functionName: 'read-item',
      parameters: ['string'],
      result: 'item',
      types: normalizeTypeDeclarations({
        item: {kind: 'record', fields: [{name: 'name', type: 'string'}]},
      }),
    });
    const binding = await installImageProjectionBinding({
      images: runtime.images,
      callableInterface: objectRef('demo', iface.id),
      fields: [{name: 'name', slot: 'slot-name'}],
      bindingId: 'proj',
      blockId: 'proj-block',
    });
    const activation = await runtime.invocations.invokeBlock(
      objectRef('demo', binding.block.id),
      [textValue('item-1')],
    );
    const ctx = realAuthority.issue({
      principal: 'alice',
      grants: [{operation: OBJECT_READ_OPERATION, resource: objectResource('demo', 'item-1')}],
    });

    for (const {label, authority: badAuthority} of customAsyncAuthorityVariants()) {
      const exec = new ActivationExecutor({
        images: runtime.images,
        executors: runtime.codeExecutors,
        invocations: runtime.invocations,
        authority: badAuthority,
      });
      await assert.rejects(
        () => exec.execute(activation, {authority: ctx}),
        TypeError,
        `ActivationExecutor must reject ${label}`,
      );
    }

    // Positive controls
    const deniedCtx = realAuthority.issue({principal: 'bob', grants: []});
    await assert.rejects(
      () => runtime.executor.execute(activation, {authority: deniedCtx}),
      AuthorityError,
    );
    const ok = await runtime.executor.execute(activation, {authority: ctx});
    const unpacked = unpackCompositeValue(
      ok,
      'item',
      normalizeTypeDeclarations({item: {kind: 'record', fields: [{name: 'name', type: 'string'}]}}),
    );
    assert.deepEqual(unpacked, {name: 'secret'});
  } finally {
    await runtime.close();
  }
  await assertNoUnhandledRejections('ActivationExecutor');
});

// ============================================================================
// 3. Callable image bindings, host-import registry, resource provider & Rust SDK
// ============================================================================

test('callable seams: all 7 image bindings enforce synchronous require with zero leaks or writes', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: 'demo'});
    await installSmalltalkKernel({images: runtime.images, imageId: 'demo'});
    const shape = await runtime.images.putShape('demo', {
      id: 'item-shape',
      slots: [{id: 'slot-name', name: 'name'}],
    });
    const cls = await defineClass({
      images: runtime.images,
      imageId: 'demo',
      name: 'Item',
      instanceShapeRef: objectRef('demo', shape.id),
    });
    const initial = await runtime.images.putObject('demo', {
      id: 'item-1',
      shape: objectRef('demo', shape.id),
      behavior: cls.classRef,
      slots: {'slot-name': textValue('original')},
    });
    const initialToken = objectVersionToken('demo', 'item-1', initial._version);

    const itemTypes = normalizeTypeDeclarations({
      item: {kind: 'record', fields: [{name: 'name', type: 'string'}]},
    });

    // 3a. image-projection-binding
    const projIface = await installCallableInterfaceV2({
      images: runtime.images, imageId: 'demo', interfaceId: 'proj-iface',
      functionName: 'read-item', parameters: ['string'], result: 'item', types: itemTypes,
    });
    const proj = await installImageProjectionBinding({
      images: runtime.images, callableInterface: objectRef('demo', projIface.id),
      fields: [{name: 'name', slot: 'slot-name'}], bindingId: 'proj-b', blockId: 'proj-blk',
    });

    // 3b. image-versioned-projection-binding
    const vprojTypes = normalizeTypeDeclarations({
      item: {kind: 'record', fields: [{name: 'name', type: 'string'}]},
      vitem: {kind: 'record', fields: [{name: 'version-token', type: 'string'}, {name: 'value', type: 'item'}]},
    });
    const vprojIface = await installCallableInterfaceV2({
      images: runtime.images, imageId: 'demo', interfaceId: 'vproj-iface',
      functionName: 'read-vitem', parameters: ['string'], result: 'vitem', types: vprojTypes,
    });
    const vproj = await installImageVersionedProjectionBinding({
      images: runtime.images, callableInterface: objectRef('demo', vprojIface.id),
      fields: [{name: 'name', slot: 'slot-name'}], bindingId: 'vproj-b', blockId: 'vproj-blk',
    });

    // 3c. image-object-read-binding
    const oreadTypes = normalizeTypeDeclarations({
      'slot-value': {kind: 'record', fields: [{name: 'value', type: 'string'}]},
      'slot-entry': {kind: 'record', fields: [{name: 'name', type: 'string'}, {name: 'value', type: 'slot-value'}]},
      'object-value': {kind: 'record', fields: [{name: 'slots', type: {kind: 'list', element: 'slot-entry'}}, {name: 'indexed', type: {kind: 'list', element: 'slot-value'}}]},
      'versioned-object': {kind: 'record', fields: [{name: 'version-token', type: 'string'}, {name: 'value', type: 'object-value'}]},
    });
    const oreadIface = await installCallableInterfaceV2({
      images: runtime.images, imageId: 'demo', interfaceId: 'oread-iface',
      functionName: 'read-object', parameters: ['string'], result: 'versioned-object', types: oreadTypes,
    });
    const oread = await installImageObjectReadBinding({
      images: runtime.images, callableInterface: objectRef('demo', oreadIface.id),
      bindingId: 'oread-b', blockId: 'oread-blk',
    });

    // 3d. image-observation-binding
    const obsTypes = normalizeTypeDeclarations({
      'obs-event': {kind: 'record', fields: [{name: 'object-id', type: 'string'}, {name: 'kind', type: 'string'}, {name: 'cursor', type: 'string'}]},
      'obs-page': {kind: 'record', fields: [{name: 'events', type: {kind: 'list', element: 'obs-event'}}, {name: 'cursor', type: 'string'}]},
    });
    const obsIface = await installCallableInterfaceV2({
      images: runtime.images, imageId: 'demo', interfaceId: 'obs-iface',
      functionName: 'observe', parameters: ['string'], result: 'obs-page', types: obsTypes,
    });
    const obs = await installImageObservationBinding({
      images: runtime.images, callableInterface: objectRef('demo', obsIface.id),
      bindingId: 'obs-b', blockId: 'obs-blk',
    });

    // 3e. image-mutation-binding
    const mutIface = await installCallableInterfaceV2({
      images: runtime.images, imageId: 'demo', interfaceId: 'mut-iface',
      functionName: 'write-item', parameters: ['string', 'string', 'item'], result: 'string', types: itemTypes,
    });
    const mut = await installImageMutationBinding({
      images: runtime.images, callableInterface: objectRef('demo', mutIface.id),
      fields: [{name: 'name', slot: 'slot-name'}], bindingId: 'mut-b', blockId: 'mut-blk',
    });

    // 3f. image-creation-binding
    const createIface = await installCallableInterfaceV2({
      images: runtime.images, imageId: 'demo', interfaceId: 'create-iface',
      functionName: 'create-item', parameters: ['string', 'item'], result: 'string', types: itemTypes,
    });
    const creator = await installImageCreationBinding({
      images: runtime.images, callableInterface: objectRef('demo', createIface.id),
      fields: [{name: 'name', slot: 'slot-name'}], bindingId: 'create-b', blockId: 'create-blk',
    });

    // 3g. image-creation-batch-binding
    const batchTypes = normalizeTypeDeclarations({
      member: {kind: 'record', fields: [{name: 'class', type: 'string'}, {name: 'name', type: 'string'}, {name: 'title', type: 'string'}]},
    });
    const batchIface = await installCallableInterfaceV2({
      images: runtime.images, imageId: 'demo', interfaceId: 'batch-iface',
      functionName: 'create-batch', parameters: [{kind: 'list', element: 'member'}], result: 'string', types: batchTypes,
    });
    const batch = await installImageCreationBatchBinding({
      images: runtime.images, callableInterface: objectRef('demo', batchIface.id),
      fields: {[cls.classRef.objectId]: [{name: 'title', slot: 'slot-name'}]},
      bindingId: 'batch-b', blockId: 'batch-blk',
    });

    async function invokeDirect(bindingObj, args, require, imagesOverride = runtime.images) {
      const code = bindingObj.bindingArtifact;
      const exec = runtime.codeExecutors.get(code.representation);
      const activation = await runtime.invocations.invokeBlock(objectRef('demo', bindingObj.block.id), args);
      return await exec.execute({activation, code}, {images: imagesOverride, require});
    }

    // Read bindings: projection, versioned-projection, object-read
    for (const [name, bindingObj] of [
      ['image-projection-binding', proj],
      ['image-versioned-projection-binding', vproj],
      ['image-object-read-binding', oread],
    ]) {
      for (const {label, require} of asyncRequireVariants()) {
        await assert.rejects(
          () => invokeDirect(bindingObj, [textValue('item-1')], require),
          TypeError,
          `${name} must reject ${label}`,
        );
      }
      await assert.rejects(
        () => invokeDirect(bindingObj, [textValue('item-1')], syncDeny),
        AuthorityError,
        `${name} sync deny`,
      );
      const rec = makeAllowRecorder();
      const res = await invokeDirect(bindingObj, [textValue('item-1')], rec);
      assert.ok(res, `${name} positive control`);
      assert.equal(rec.demands.length, 1);
    }

    // Observation binding: establish live cursor, mutate item-1 so there is a real candidate event!
    const liveCursorPage = unpackCompositeValue(
      await invokeDirect(obs, [textValue('')], makeAllowRecorder()),
      'obs-page',
      obsTypes,
    );
    // Live-follow with 0 candidates still rejects async / generator functions upfront!
    for (const {label, require} of upfrontRejectedRequireVariants()) {
      await assert.rejects(
        () => invokeDirect(obs, [textValue('')], require),
        TypeError,
        `observation binding must reject ${label} even with zero candidate events`,
      );
    }
    await runtime.images.putObject('demo', {
      id: 'item-1',
      shape: objectRef('demo', shape.id),
      behavior: cls.classRef,
      slots: {'slot-name': textValue('updated-for-obs')},
    }, {expectedVersion: initial._version});
    const afterObsVersion = (await runtime.images.getObject('demo', 'item-1'))._version;
    const afterObsToken = objectVersionToken('demo', 'item-1', afterObsVersion);

    // Every async/thenable require MUST abort the observation call with TypeError (NOT leak events!)
    for (const {label, require} of asyncRequireVariants()) {
      await assert.rejects(
        () => invokeDirect(obs, [textValue(liveCursorPage.cursor)], require),
        TypeError,
        `image-observation-binding must abort with TypeError on ${label} instead of leaking events`,
      );
    }
    // Positive control 1: sync AuthorityError filters event out (zero events visible)
    const deniedPage = unpackCompositeValue(
      await invokeDirect(obs, [textValue(liveCursorPage.cursor)], syncDeny),
      'obs-page',
      obsTypes,
    );
    assert.deepEqual(deniedPage.events, []);
    // Positive control 2: sync valid require observes the event
    const obsRec = makeAllowRecorder();
    const allowedPage = unpackCompositeValue(
      await invokeDirect(obs, [textValue(liveCursorPage.cursor)], obsRec),
      'obs-page',
      obsTypes,
    );
    assert.equal(allowedPage.events.length, 1);
    assert.equal(allowedPage.events[0]['object-id'], 'item-1');

    // Mutation binding: zero durable writes on async/thenable require
    const packedMutVal = packCompositeValue({name: 'mutated-by-bug'}, 'item', itemTypes);
    for (const {label, require} of asyncRequireVariants()) {
      await assert.rejects(
        () => invokeDirect(mut, [textValue('item-1'), textValue(afterObsToken), packedMutVal], require),
        TypeError,
        `image-mutation-binding must reject ${label}`,
      );
      const current = await runtime.images.getObject('demo', 'item-1');
      assert.equal(current.slots['slot-name'].value, 'updated-for-obs', `zero durable writes on ${label}`);
    }
    await assert.rejects(
      () => invokeDirect(mut, [textValue('item-1'), textValue(afterObsToken), packedMutVal], syncDeny),
      AuthorityError,
    );
    const mutOk = await invokeDirect(mut, [textValue('item-1'), textValue(afterObsToken), packedMutVal], makeAllowRecorder());
    assert.equal(mutOk.kind, 'text');
    assert.equal((await runtime.images.getObject('demo', 'item-1')).slots['slot-name'].value, 'mutated-by-bug');

    // Creation binding: zero durable writes on async/thenable require
    const packedCreateVal = packCompositeValue({name: 'created'}, 'item', itemTypes);
    const recordsBeforeCreate = (await runtime.images.listRecords('demo')).length;
    for (const {label, require} of asyncRequireVariants()) {
      await assert.rejects(
        () => invokeDirect(creator, [textValue(cls.classRef.objectId), packedCreateVal], require),
        TypeError,
        `image-creation-binding must reject ${label}`,
      );
      assert.equal((await runtime.images.listRecords('demo')).length, recordsBeforeCreate, `zero creates on ${label}`);
    }
    await assert.rejects(
      () => invokeDirect(creator, [textValue(cls.classRef.objectId), packedCreateVal], syncDeny),
      AuthorityError,
    );
    const createdTok = await invokeDirect(creator, [textValue(cls.classRef.objectId), packedCreateVal], makeAllowRecorder());
    assert.equal(createdTok.kind, 'text');

    // Creation batch binding: zero durable writes on async/thenable require
    const packedBatchVal = packCompositeValue(
      [{class: cls.classRef.objectId, name: 'm1', title: 'batched'}],
      {kind: 'list', element: 'member'},
      batchTypes,
    );
    const recordsBeforeBatch = (await runtime.images.listRecords('demo')).length;
    for (const {label, require} of asyncRequireVariants()) {
      await assert.rejects(
        () => invokeDirect(batch, [packedBatchVal], require),
        TypeError,
        `image-creation-batch-binding must reject ${label}`,
      );
      assert.equal((await runtime.images.listRecords('demo')).length, recordsBeforeBatch, `zero batch creates on ${label}`);
    }
    await assert.rejects(
      () => invokeDirect(batch, [packedBatchVal], syncDeny),
      AuthorityError,
    );
    const batchTok = await invokeDirect(batch, [packedBatchVal], makeAllowRecorder());
    assert.equal(batchTok.kind, 'text');
  } finally {
    await runtime.close();
  }
  await assertNoUnhandledRejections('callable image bindings');
});

test('callable seams: ComponentHostImportRegistry, image-resource-provider, and Rust Host SDK enforce synchronous require', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: 'demo'});
    const shape = await runtime.images.putShape('demo', {
      id: 'item-shape',
      slots: [{id: 'slot-name', name: 'name'}],
    });
    const item = await runtime.images.putObject('demo', {
      id: 'item-1',
      shape: objectRef('demo', shape.id),
      slots: {'slot-name': textValue('hello')},
    });
    const itemToken = objectVersionToken('demo', 'item-1', item._version);

    // ComponentHostImportRegistry — with ZERO policies AND with active policy
    for (const policy of [{}, {allowedOperations: [OBJECT_READ_OPERATION]}]) {
      const registry = new ComponentHostImportRegistry();
      registry.register('demo:host/check', ({require}) => ({
        run() {
          require({operation: OBJECT_READ_OPERATION, resource: objectResource('demo', 'item-1')});
          return 'ok';
        },
      }), policy);

      // Async and generator functions rejected upfront at create()
      for (const {label, require} of upfrontRejectedRequireVariants()) {
        await assert.rejects(
          () => registry.create('demo:host/check', {require}),
          TypeError,
          `host-import-registry rejects ${label} upfront`,
        );
      }
      // Non-undefined returns rejected when provider invokes scoped require
      for (const {label, require} of resultRejectedRequireVariants()) {
        const impl = await registry.create('demo:host/check', {require});
        assert.throws(() => impl.run(), TypeError, `host-import-registry must reject ${label}`);
      }
      // Positive controls
      const deniedImpl = await registry.create('demo:host/check', {require: syncDeny});
      assert.throws(() => deniedImpl.run(), AuthorityError);
      const rec = makeAllowRecorder();
      const okImpl = await registry.create('demo:host/check', {require: rec});
      assert.equal(okImpl.run(), 'ok');
      assert.equal(rec.demands.length, 1);
    }

    // Prebound image resource provider
    const projIface = await installCallableInterfaceV2({
      images: runtime.images, imageId: 'demo', interfaceId: 'res-proj-iface',
      functionName: 'read-item', parameters: ['string'], result: 'item',
      types: normalizeTypeDeclarations({item: {kind: 'record', fields: [{name: 'name', type: 'string'}]}}),
    });
    const proj = await installImageProjectionBinding({
      images: runtime.images, callableInterface: objectRef('demo', projIface.id),
      fields: [{name: 'name', slot: 'slot-name'}], bindingId: 'res-proj-b', blockId: 'res-proj-blk',
    });
    const provider = createPreboundImageResourceProvider({
      images: runtime.images,
      projection: objectRef('demo', proj.bindingArtifact.id),
      objectId: 'item-1',
    });
    for (const {label, require} of upfrontRejectedRequireVariants()) {
      await assert.rejects(
        () => provider({require}),
        TypeError,
        `image-resource-provider rejects ${label} upfront`,
      );
    }
    for (const {label, require} of resultRejectedRequireVariants()) {
      const impl = await provider({require});
      assert.throws(() => impl.openItem(), TypeError, `openItem rejects ${label}`);
      const handle = new impl.Item();
      assert.throws(() => handle.snapshot(), TypeError, `snapshot rejects ${label}`);
      await assert.rejects(() => handle.snapshotAsync(), TypeError, `snapshotAsync rejects ${label}`);
      await assert.rejects(() => handle.refresh(), TypeError, `refresh rejects ${label}`);
    }
    const okRes = await provider({require: makeAllowRecorder()});
    const h = okRes.openItem();
    assert.deepEqual(h.snapshot(), {name: 'hello'});

    // Rust Host SDK bindings (all 5 host import specifiers / 6 require sites)
    const rustRegistry = createLagrangeRustHostBindings({
      images: runtime.images,
      imageId: 'demo',
      readableObjects: {item: 'item-1'},
      mutableObjects: {item: 'item-1'},
      creatableShapes: {item: {shapeId: 'item-shape'}},
      callableTargets: {
        ping: {blockRef: objectRef('demo', proj.block.id), invoke: async () => textValue('pong')},
      },
    });
    const sdkCalls = [
      [LAGRANGE_HOST_IMAGE_READ_SPECIFIER, (impl) => impl.readSlot('item', 'name')],
      [LAGRANGE_HOST_IMAGE_READ_SPECIFIER, (impl) => impl.readObjectVersion('item')],
      [LAGRANGE_HOST_IMAGE_MUTATE_SPECIFIER, (impl) => impl.writeSlot('item', 'name', 'bad', itemToken)],
      [LAGRANGE_HOST_IMAGE_CREATE_SPECIFIER, (impl) => impl.createInstance('item', {name: 'new'})],
      [LAGRANGE_HOST_IMAGE_OBSERVE_SPECIFIER, (impl) => impl.observe(['item'])],
      [LAGRANGE_HOST_CALLABLE_DISPATCH_SPECIFIER, (impl) => impl.invokeCallable('ping', [])],
    ];
    for (const [specifier, invoke] of sdkCalls) {
      for (const {label, require} of upfrontRejectedRequireVariants()) {
        await assert.rejects(
          () => rustRegistry.create(specifier, {require}),
          TypeError,
          `${specifier} rejects ${label} upfront`,
        );
      }
      for (const {label, require} of resultRejectedRequireVariants()) {
        const impl = await rustRegistry.create(specifier, {require});
        await assert.rejects(() => invoke(impl), TypeError, `${specifier} rejects ${label}`);
      }
      const deniedImpl = await rustRegistry.create(specifier, {require: syncDeny});
      await assert.rejects(() => invoke(deniedImpl), AuthorityError, `${specifier} sync deny`);
    }
    // Verify mutation did not happen
    assert.equal((await runtime.images.getObject('demo', 'item-1')).slots['slot-name'].value, 'hello');
  } finally {
    await runtime.close();
  }
  await assertNoUnhandledRejections('host-import-registry / resource-provider / rust-sdk');
});

// ============================================================================
// 4. Foreign runtime seams
// ============================================================================

test('foreign-runtime seams: service, binding, and callable-executor enforce synchronous require', async () => {
  let providerCalls = 0;
  let lastContext = null;
  const provider = {
    identity: 'test-foreign/v0',
    async start() {
      return {handle: {}};
    },
    async call(_handle, request, context) {
      providerCalls += 1;
      lastContext = context;
      if (request.interface?.checkRequire && context.require) {
        context.require({
          operation: OBJECT_READ_OPERATION,
          resource: objectResource('demo', 'secret'),
        });
      }
      return textValue('ran');
    },
    async stop() {},
  };

  // 4a. ForeignRuntimeService.call direct
  const providers = new ForeignRuntimeProviderRegistry();
  providers.register('mock-fr', provider);
  const service = new ForeignRuntimeService({providers});
  const started = await service.start({providerId: 'mock-fr', definition: {}});
  try {
    // Async and generator require rejected upfront BEFORE provider.call
    for (const {label, require} of upfrontRejectedRequireVariants()) {
      await assert.rejects(
        () => service.call({
          runtimeId: started.runtimeId,
          interface: {checkRequire: true},
          require,
        }),
        TypeError,
        `ForeignRuntimeService.call rejects ${label} upfront`,
      );
    }
    assert.equal(providerCalls, 0);

    // Non-undefined returning require rejected inside provider.call's context.require
    for (const {label, require} of resultRejectedRequireVariants()) {
      await assert.rejects(
        () => service.call({
          runtimeId: started.runtimeId,
          interface: {checkRequire: true},
          require,
        }),
        TypeError,
        `ForeignRuntimeService.call rejects ${label}`,
      );
    }
    // Positive controls
    await assert.rejects(
      () => service.call({
        runtimeId: started.runtimeId,
        interface: {checkRequire: true},
        require: syncDeny,
      }),
      AuthorityError,
    );
    const rec = makeAllowRecorder();
    const ok = await service.call({
      runtimeId: started.runtimeId,
      interface: {checkRequire: true},
      require: rec,
    });
    assert.deepEqual(ok, textValue('ran'));
    assert.equal(rec.demands.length, 1);
    assert.ok(lastContext);
  } finally {
    await service.close();
  }

  // 4b. foreign-runtime-binding & foreign-runtime/callable-executor
  providerCalls = 0;
  const runtime = await createRuntime({
    backend: {mode: 'mock'},
    foreignRuntimeProviders: [['mock-fr', provider]],
    foreignRuntimeDefinitionBindings: [['test/fr-def-v0', 'mock-fr']],
  });
  try {
    await runtime.images.createImage({id: 'demo'});
    const def = await runtime.images.putCodeArtifact('demo', {
      id: 'fr-def',
      languageId: 'test',
      representation: 'test/fr-def-v0',
      content: textValue('{}'),
    });
    const iface = await installCallableInterface({
      images: runtime.images,
      imageId: 'demo',
      interfaceId: 'fr-iface',
      functionName: 'ping',
      parameters: [],
      result: 'string',
    });
    const frBinding = await installForeignRuntimeBinding({
      images: runtime.images,
      callableInterface: objectRef('demo', iface.id),
      runtimeDefinition: objectRef('demo', def.id),
      target: {op: 'ping'},
      bindingId: 'fr-bind',
      blockId: 'fr-bind-blk',
      bindingMetadata: {requireCallAuthority: true},
    });
    const frCallable = await installForeignRuntimeCallable({
      images: runtime.images,
      runtimeDefinition: objectRef('demo', def.id),
      interface: {op: 'ping'},
      argumentCount: 0,
      interfaceId: 'fr-call-iface',
      blockId: 'fr-call-blk',
      interfaceMetadata: {requireCallAuthority: true},
    });

    for (const [name, artifact, block] of [
      ['foreign-runtime-binding', frBinding.bindingArtifact, frBinding.block],
      ['foreign-runtime/callable-executor', frCallable.interfaceArtifact, frCallable.block],
    ]) {
      const exec = runtime.codeExecutors.get(artifact.representation);
      const act = await runtime.invocations.invokeBlock(objectRef('demo', block.id), []);
      const callsBefore = providerCalls;
      for (const {label, require} of asyncRequireVariants()) {
        await assert.rejects(
          () => exec.execute({activation: act, code: artifact}, {images: runtime.images, require}),
          TypeError,
          `${name} must reject ${label}`,
        );
        assert.equal(providerCalls, callsBefore, `${name} must not call provider on ${label}`);
      }
      await assert.rejects(
        () => exec.execute({activation: act, code: artifact}, {images: runtime.images, require: syncDeny}),
        AuthorityError,
      );
      const rec = makeAllowRecorder();
      const res = await exec.execute({activation: act, code: artifact}, {images: runtime.images, require: rec});
      assert.deepEqual(res, textValue('ran'));
      assert.equal(rec.demands.length, 1);
      assert.equal(rec.demands[0].operation, FOREIGN_RUNTIME_CALL_OPERATION);
    }
  } finally {
    await runtime.close();
  }
  await assertNoUnhandledRejections('foreign-runtime seams');
});

// ============================================================================
// 5. Language seams: Smalltalk & Common Lisp
// ============================================================================

test('language seams: Smalltalk browse, method replacement, and Cuis import enforce synchronous require', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: 'demo'});
    await installSymmetricSmalltalkStandardImage({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId: 'demo',
    });
    const cls = await defineClass({
      images: runtime.images,
      imageId: 'demo',
      name: 'Widget',
      superclassRef: objectRef('demo', smalltalkClassObjectId('Object')),
    });
    await defineMethodsFromSource({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId: 'demo',
      classRef: cls.classRef,
      methods: [{selector: 'answer', source: '[ ^ 42 ]'}],
    });
    const {versionToken} = await authorizedReadSmalltalkMethodForUpdate({
      images: runtime.images,
      imageId: 'demo',
      classRef: cls.classRef,
      selector: 'answer',
      require: makeAllowRecorder(),
    });

    // 5a. authorizedDescribeSmalltalkClass
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedDescribeSmalltalkClass({images, imageId: 'demo', classRef: cls.classRef, require}),
        TypeError,
        `authorizedDescribeSmalltalkClass rejects ${label}`,
      );
      assert.equal(counts.reads, 0, `zero reads on ${label}`);
    }
    await assert.rejects(
      () => authorizedDescribeSmalltalkClass({images: runtime.images, imageId: 'demo', classRef: cls.classRef, require: syncDeny}),
      AuthorityError,
    );
    const clsDesc = await authorizedDescribeSmalltalkClass({
      images: runtime.images, imageId: 'demo', classRef: cls.classRef, require: makeAllowRecorder(),
    });
    assert.equal(clsDesc.name, 'Widget');

    // 5b. authorizedDescribeSmalltalkMethod & authorizedReadSmalltalkMethodForUpdate
    for (const [name, fn] of [
      ['authorizedDescribeSmalltalkMethod', authorizedDescribeSmalltalkMethod],
      ['authorizedReadSmalltalkMethodForUpdate', authorizedReadSmalltalkMethodForUpdate],
    ]) {
      for (const {label, require} of asyncRequireVariants()) {
        const {images, counts} = countingImages(runtime.images);
        await assert.rejects(
          () => fn({images, imageId: 'demo', classRef: cls.classRef, selector: 'answer', require}),
          TypeError,
          `${name} rejects ${label}`,
        );
        assert.equal(counts.reads, 0, `${name} zero reads on ${label}`);
      }
      await assert.rejects(
        () => fn({images: runtime.images, imageId: 'demo', classRef: cls.classRef, selector: 'answer', require: syncDeny}),
        AuthorityError,
      );
      const ok = await fn({
        images: runtime.images, imageId: 'demo', classRef: cls.classRef, selector: 'answer', require: makeAllowRecorder(),
      });
      assert.ok(ok);
    }

    // 5c. authorizedReplaceSmalltalkMethod (throws SmalltalkMethodReplacementInputError, a TypeError subclass)
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedReplaceSmalltalkMethod({
          images,
          compilation: runtime.compilation,
          imageId: 'demo',
          classRef: cls.classRef,
          selector: 'answer',
          source: '[ ^ 99 ]',
          expectedVersionToken: versionToken,
          require,
        }),
        (err) => err instanceof TypeError && err instanceof SmalltalkMethodReplacementInputError,
        `authorizedReplaceSmalltalkMethod rejects ${label}`,
      );
      assert.equal(counts.reads, 0, `zero reads on ${label}`);
      assert.equal(counts.writes, 0, `zero writes on ${label}`);
    }
    await assert.rejects(
      () => authorizedReplaceSmalltalkMethod({
        images: runtime.images,
        compilation: runtime.compilation,
        imageId: 'demo',
        classRef: cls.classRef,
        selector: 'answer',
        source: '[ ^ 99 ]',
        expectedVersionToken: versionToken,
        require: syncDeny,
      }),
      AuthorityError,
    );
    const replaced = await authorizedReplaceSmalltalkMethod({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId: 'demo',
      classRef: cls.classRef,
      selector: 'answer',
      source: '[ ^ 99 ]',
      expectedVersionToken: versionToken,
      require: makeAllowRecorder(),
    });
    assert.deepEqual(replaced, {replaced: true});

    // 5d. authorizedImportCuisPackage (throws SmalltalkImportInputError, a TypeError subclass)
    const manifest = {
      format: 'smalltalk/cuis-semantic-export-v2',
      packages: [{name: 'TinyPkg', requires: ['Cuis-Base']}],
      classes: [{
        identity: 'cuis-class/TinyPkg/TinyThing',
        package: 'TinyPkg',
        name: 'TinyThing',
        superclassName: 'Object',
        superclass: 'cuis-class/Cuis-Base/Object',
        instanceVariables: ['x'],
        classVariables: [],
      }],
      methods: [],
    };
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedImportCuisPackage({
          images,
          compilation: runtime.compilation,
          imageId: 'demo',
          manifest,
          require,
        }),
        (err) => err instanceof TypeError && err instanceof SmalltalkImportInputError,
        `authorizedImportCuisPackage rejects ${label}`,
      );
      assert.equal(counts.reads, 0, `zero reads on ${label}`);
      assert.equal(counts.writes, 0, `zero writes on ${label}`);
    }
    await assert.rejects(
      () => authorizedImportCuisPackage({
        images: runtime.images,
        compilation: runtime.compilation,
        imageId: 'demo',
        manifest,
        require: syncDeny,
      }),
      AuthorityError,
    );
    const imported = await authorizedImportCuisPackage({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId: 'demo',
      manifest,
      require: makeAllowRecorder(),
    });
    assert.equal(imported.admitted.classes.length, 1);
  } finally {
    await runtime.close();
  }
  await assertNoUnhandledRejections('Smalltalk seams');
});

test('language seams: Common Lisp browse, install, system, and replace enforce synchronous require', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: 'demo'});
    await installSmalltalkKernel({images: runtime.images, imageId: 'demo'});
    await installCommonLispRuntime({images: runtime.images, imageId: 'demo'});
    await installCommonLispProgram({
      images: runtime.images,
      imageId: 'demo',
      source: '(defun greet (x) x)',
    });
    const asdSource = '(defsystem "demo-sys" :version "1.0" :components ((:file "a")))';
    const files = {'a.lisp': '(defun sys-fn (x) x)'};
    const installedSys = await installCommonLispSystem({
      images: runtime.images,
      imageId: 'demo',
      asdSource,
      files,
    });

    // 5e. authorizedDescribeCommonLispNamespace
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedDescribeCommonLispNamespace({images, imageId: 'demo', require}),
        TypeError,
        `authorizedDescribeCommonLispNamespace rejects ${label}`,
      );
      assert.equal(counts.reads, 0);
    }
    await assert.rejects(
      () => authorizedDescribeCommonLispNamespace({images: runtime.images, imageId: 'demo', require: syncDeny}),
      AuthorityError,
    );
    const ns = await authorizedDescribeCommonLispNamespace({
      images: runtime.images, imageId: 'demo', require: makeAllowRecorder(),
    });
    assert.ok(ns.functions.includes('GREET'));

    // 5f. authorizedDescribeCommonLispDefinition
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedDescribeCommonLispDefinition({
          images, imageId: 'demo', kind: COMMON_LISP_DEFINITION_KIND.FUNCTION, name: 'greet', require,
        }),
        TypeError,
        `authorizedDescribeCommonLispDefinition rejects ${label}`,
      );
      assert.equal(counts.reads, 0);
    }
    await assert.rejects(
      () => authorizedDescribeCommonLispDefinition({
        images: runtime.images, imageId: 'demo', kind: COMMON_LISP_DEFINITION_KIND.FUNCTION, name: 'greet', require: syncDeny,
      }),
      AuthorityError,
    );
    const def = await authorizedDescribeCommonLispDefinition({
      images: runtime.images, imageId: 'demo', kind: COMMON_LISP_DEFINITION_KIND.FUNCTION, name: 'greet', require: makeAllowRecorder(),
    });
    assert.equal(def.name, 'GREET');

    // 5g. authorizedInstallCommonLispProgram
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedInstallCommonLispProgram({
          images, imageId: 'demo', source: '(defun added-fn (x) x)', require,
        }),
        TypeError,
        `authorizedInstallCommonLispProgram rejects ${label}`,
      );
      assert.equal(counts.writes, 0);
    }
    await assert.rejects(
      () => authorizedInstallCommonLispProgram({
        images: runtime.images, imageId: 'demo', source: '(defun added-fn (x) x)', require: syncDeny,
      }),
      AuthorityError,
    );
    const prog = await authorizedInstallCommonLispProgram({
      images: runtime.images, imageId: 'demo', source: '(defun added-fn (x) x)', require: makeAllowRecorder(),
    });
    assert.equal(prog.installed, true);

    // 5h. authorizedInstallCommonLispSystem & authorizedInstallCommonLispSystemFromArtifact
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedInstallCommonLispSystem({
          images, imageId: 'demo', asdSource, files, require,
        }),
        TypeError,
        `authorizedInstallCommonLispSystem rejects ${label}`,
      );
      assert.equal(counts.writes, 0);
      await assert.rejects(
        () => authorizedInstallCommonLispSystemFromArtifact({
          images, imageId: 'demo', systemArtifact: installedSys.artifact, require,
        }),
        TypeError,
        `authorizedInstallCommonLispSystemFromArtifact rejects ${label}`,
      );
      assert.equal(counts.writes, 0);
    }
    await assert.rejects(
      () => authorizedInstallCommonLispSystem({
        images: runtime.images, imageId: 'demo', asdSource, files, require: syncDeny,
      }),
      AuthorityError,
    );
    const sysOk = await authorizedInstallCommonLispSystem({
      images: runtime.images, imageId: 'demo', asdSource, files, require: makeAllowRecorder(),
    });
    assert.equal(sysOk.installed, true);
    const artOk = await authorizedInstallCommonLispSystemFromArtifact({
      images: runtime.images, imageId: 'demo', systemArtifact: installedSys.artifact, require: makeAllowRecorder(),
    });
    assert.equal(artOk.installed, true);

    // 5i. authorizedReplaceCommonLispDefinition
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedReplaceCommonLispDefinition({
          images, imageId: 'demo', kind: COMMON_LISP_DEFINITION_KIND.FUNCTION, name: 'greet',
          source: '(defun greet (x) (+ x 1))', require,
        }),
        TypeError,
        `authorizedReplaceCommonLispDefinition rejects ${label}`,
      );
      assert.equal(counts.writes, 0);
    }
    await assert.rejects(
      () => authorizedReplaceCommonLispDefinition({
        images: runtime.images, imageId: 'demo', kind: COMMON_LISP_DEFINITION_KIND.FUNCTION, name: 'greet',
        source: '(defun greet (x) (+ x 1))', require: syncDeny,
      }),
      AuthorityError,
    );
    const repOk = await authorizedReplaceCommonLispDefinition({
      images: runtime.images, imageId: 'demo', kind: COMMON_LISP_DEFINITION_KIND.FUNCTION, name: 'greet',
      source: '(defun greet (x) (+ x 1))', require: makeAllowRecorder(),
    });
    assert.equal(repOk.replaced, true);
  } finally {
    await runtime.close();
  }
  await assertNoUnhandledRejections('Common Lisp seams');
});

// ============================================================================
// 6. Project seams: object-demands, working-state, diff, merge, branches,
//    file-projection, conventions, managed-installation
// ============================================================================

test('project seams: object-demands, working-state, diff, merge enforce synchronous require', async () => {
  // 6a. requireObjectsInCanonicalOrder direct (including 0-identity upfront check!)
  for (const {label, require} of upfrontRejectedRequireVariants()) {
    assert.throws(
      () => requireObjectsInCanonicalOrder(require, OBJECT_READ_OPERATION, []),
      TypeError,
      `requireObjectsInCanonicalOrder must reject ${label} even on 0 identities`,
    );
  }
  for (const {label, require} of asyncRequireVariants()) {
    assert.throws(
      () => requireObjectsInCanonicalOrder(require, OBJECT_READ_OPERATION, [{imageId: 'img', objectId: 'o'}]),
      TypeError,
      `requireObjectsInCanonicalOrder rejects ${label}`,
    );
  }
  assert.throws(
    () => requireObjectsInCanonicalOrder(syncDeny, OBJECT_READ_OPERATION, [{imageId: 'img', objectId: 'o'}]),
    AuthorityError,
  );
  const directRec = makeAllowRecorder();
  requireObjectsInCanonicalOrder(directRec, OBJECT_READ_OPERATION, [{imageId: 'img', objectId: 'o'}]);
  assert.equal(directRec.demands.length, 1);

  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: 'demo'});
    await createProject({images: runtime.images, imageId: 'demo', projectId: 'p1', name: 'One'});
    await createProject({images: runtime.images, imageId: 'demo', projectId: 'p2', name: 'Two'});
    const {versionToken} = await authorizedReadProject({
      images: runtime.images, imageId: 'demo', projectId: 'p1', require: makeAllowRecorder(),
    });

    // 6b. authorizedReadProject & authorizedReadProjectDescriptor
    for (const [name, fn] of [
      ['authorizedReadProject', authorizedReadProject],
      ['authorizedReadProjectDescriptor', authorizedReadProjectDescriptor],
    ]) {
      for (const {label, require} of asyncRequireVariants()) {
        const {images, counts} = countingImages(runtime.images);
        await assert.rejects(
          () => fn({images, imageId: 'demo', projectId: 'p1', require}),
          TypeError,
          `${name} rejects ${label}`,
        );
        assert.equal(counts.reads, 0);
      }
      await assert.rejects(
        () => fn({images: runtime.images, imageId: 'demo', projectId: 'p1', require: syncDeny}),
        AuthorityError,
      );
      assert.ok(await fn({images: runtime.images, imageId: 'demo', projectId: 'p1', require: makeAllowRecorder()}));
    }

    // 6c. authorizedRenameProject
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedRenameProject({
          images, imageId: 'demo', projectId: 'p1', name: 'Hacked', expectedVersionToken: versionToken, require,
        }),
        TypeError,
        `authorizedRenameProject rejects ${label}`,
      );
      assert.equal(counts.writes, 0);
    }
    await assert.rejects(
      () => authorizedRenameProject({
        images: runtime.images, imageId: 'demo', projectId: 'p1', name: 'Hacked', expectedVersionToken: versionToken, require: syncDeny,
      }),
      AuthorityError,
    );
    const renamed = await authorizedRenameProject({
      images: runtime.images, imageId: 'demo', projectId: 'p1', name: 'Renamed', expectedVersionToken: versionToken, require: makeAllowRecorder(),
    });
    assert.ok(renamed.versionToken);

    // 6d. authorizedDiffProjects
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedDiffProjects({
          images, fromImageId: 'demo', fromProjectId: 'p1', toImageId: 'demo', toProjectId: 'p2', require,
        }),
        TypeError,
        `authorizedDiffProjects rejects ${label}`,
      );
      assert.equal(counts.reads, 0);
    }
    await assert.rejects(
      () => authorizedDiffProjects({
        images: runtime.images, fromImageId: 'demo', fromProjectId: 'p1', toImageId: 'demo', toProjectId: 'p2', require: syncDeny,
      }),
      AuthorityError,
    );
    assert.ok(await authorizedDiffProjects({
      images: runtime.images, fromImageId: 'demo', fromProjectId: 'p1', toImageId: 'demo', toProjectId: 'p2', require: makeAllowRecorder(),
    }));

    // 6e. authorizedMergeProjects
    for (const {label, require} of asyncRequireVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => authorizedMergeProjects({
          images, baseImageId: 'demo', baseProjectId: 'p1', leftProjectId: 'p1', rightProjectId: 'p2', require,
        }),
        TypeError,
        `authorizedMergeProjects rejects ${label}`,
      );
      assert.equal(counts.reads, 0);
    }
    await assert.rejects(
      () => authorizedMergeProjects({
        images: runtime.images, baseImageId: 'demo', baseProjectId: 'p1', leftProjectId: 'p1', rightProjectId: 'p2', require: syncDeny,
      }),
      AuthorityError,
    );
    assert.ok(await authorizedMergeProjects({
      images: runtime.images, baseImageId: 'demo', baseProjectId: 'p1', leftProjectId: 'p1', rightProjectId: 'p2', require: makeAllowRecorder(),
    }));
  } finally {
    await runtime.close();
  }
  await assertNoUnhandledRejections('project working-state / diff / merge');
});

test('project seams: branches, file-projection, conventions, and managed-installation enforce synchronous require', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: 'demo'});
    await installSmalltalkKernel({images: runtime.images, imageId: 'demo'});
    await createProject({images: runtime.images, imageId: 'demo', projectId: 'app', name: 'App'});
    const noteShape = await runtime.images.putShape('demo', {
      id: 'note-shape',
      slots: [{id: 'body', name: 'body'}],
    });
    await runtime.images.putObject('demo', {
      id: 'note-1',
      shape: objectRef('demo', noteShape.id),
      slots: {body: textValue('v1')},
    });
    await addProjectMember({
      images: runtime.images, imageId: 'demo', projectId: 'app',
      key: 'doc/note', role: 'data', target: objectRef('demo', 'note-1'),
    });
    await createBranch({images: runtime.images, imageId: 'demo', name: 'main'});
    await runtime.images.putObject('demo', {
      id: 'note-1',
      shape: objectRef('demo', noteShape.id),
      slots: {body: textValue('v2')},
    });
    await createBranch({images: runtime.images, imageId: 'demo', name: 'feat'});

    // 6f. Branch seams (1-arg + 2-arg variants)
    const branchOps = [
      ['authorizedCreateBranch', (images, require) => authorizedCreateBranch({images, imageId: 'demo', name: 'new-br', require})],
      ['authorizedReadBranch', (images, require) => authorizedReadBranch({images, imageId: 'demo', name: 'main', require})],
      ['authorizedAdvanceBranch', (images, require) => authorizedAdvanceBranch({images, imageId: 'demo', name: 'main', require})],
      ['authorizedDiffBranches', (images, require) => authorizedDiffBranches({images, imageId: 'demo', baseBranch: 'main', targetBranch: 'feat', require})],
      ['authorizedMergeBranches', (images, require) => authorizedMergeBranches({images, imageId: 'demo', sourceBranch: 'feat', targetBranch: 'main', apply: false, require})],
      ['authorizedDiffProjectBranches', (images, require) => authorizedDiffProjectBranches({images, imageId: 'demo', projectId: 'app', leftBranch: 'main', rightBranch: 'feat', require})],
    ];
    for (const [name, run] of branchOps) {
      for (const {label, require} of [...asyncRequireVariants(), ...twoArgThenableVariants()]) {
        const {images, counts} = countingImages(runtime.images);
        await assert.rejects(() => run(images, require), TypeError, `${name} rejects ${label}`);
        assert.equal(counts.writes, 0, `${name} zero writes on ${label}`);
      }
      await assert.rejects(() => run(runtime.images, syncDeny), AuthorityError, `${name} sync deny`);
      assert.ok(await run(runtime.images, makeAllowRecorder()), `${name} positive control`);
    }

    // 6g. File projection seams (1-arg, 2-arg, and {authority, authorityContext})
    const exported = await exportProjectFileProjection({images: runtime.images, imageId: 'demo', projectId: 'app'});
    const fpAuthCtx = runtime.authority.issue({principal: 'alice', grants: []});
    for (const [name, run] of [
      ['authorizedExportProjectFileProjection', (images, opts) => authorizedExportProjectFileProjection({images, imageId: 'demo', projectId: 'app', ...opts})],
      ['authorizedImportProjectFileProjection', (images, opts) => authorizedImportProjectFileProjection({images, imageId: 'demo', files: exported.files, ...opts})],
    ]) {
      for (const {label, require} of [...asyncRequireVariants(), ...twoArgThenableVariants()]) {
        const {images, counts} = countingImages(runtime.images);
        await assert.rejects(() => run(images, {require}), TypeError, `${name} rejects ${label}`);
        assert.equal(counts.writes, 0, `${name} zero writes on ${label}`);
      }
      for (const {label, authority} of customAsyncAuthorityVariants()) {
        const {images, counts} = countingImages(runtime.images);
        await assert.rejects(() => run(images, {authority, authorityContext: fpAuthCtx}), TypeError, `${name} rejects ${label}`);
        assert.equal(counts.writes, 0, `${name} zero writes on ${label}`);
      }
      await assert.rejects(() => run(runtime.images, {require: syncDeny}), AuthorityError, `${name} sync deny`);
      assert.ok(await run(runtime.images, {require: makeAllowRecorder()}), `${name} positive control`);
    }

    // 6h. Project conventions seams: authorizedResolveNestedProjectGraph & authorizedRunProjectTests
    const testBlock = await installSymmetricSmalltalkBlock({
      images: runtime.images, imageId: 'demo', source: '[ true ]', idPrefix: 'proj-test-blk',
    });
    await createProjectTestCase({
      images: runtime.images, imageId: 'demo', projectId: 'app', testId: 'smoke',
      target: objectRef('demo', testBlock.block.id), expected: booleanValue(true),
    });
    const execAuth = runtime.authority.issue({principal: 'test-exec', grants: []});
    for (const [name, run] of [
      [
        'authorizedResolveNestedProjectGraph',
        (images, opts) => authorizedResolveNestedProjectGraph({images, imageId: 'demo', projectId: 'app', ...opts}),
      ],
      [
        'authorizedRunProjectTests',
        (images, opts) => authorizedRunProjectTests({
          images,
          invocations: runtime.invocations,
          executor: runtime.executor,
          imageId: 'demo',
          projectId: 'app',
          executionAuthority: execAuth,
          ...opts,
        }),
      ],
    ]) {
      for (const {label, require} of [...asyncRequireVariants(), ...twoArgThenableVariants()]) {
        const {images, counts} = countingImages(runtime.images);
        await assert.rejects(() => run(images, {require}), TypeError, `${name} rejects ${label}`);
        assert.equal(counts.reads, 0, `${name} zero reads on ${label}`);
      }
      for (const {label, authority} of customAsyncAuthorityVariants()) {
        const {images, counts} = countingImages(runtime.images);
        await assert.rejects(() => run(images, {authority, authorityContext: fpAuthCtx}), TypeError, `${name} rejects ${label}`);
        assert.equal(counts.reads, 0, `${name} zero reads on ${label}`);
      }
      await assert.rejects(() => run(runtime.images, {require: syncDeny}), AuthorityError, `${name} sync deny`);
      const res = await run(runtime.images, {require: makeAllowRecorder()});
      assert.ok(res, `${name} positive control`);
    }

    // 6i. Managed installation upgrade seam (1-arg, 2-arg, and {authority, authorityContext})
    await runtime.images.createImage({id: 'dst'});
    const descriptor = await readProjectDescriptor({images: runtime.images, imageId: 'demo', projectId: 'app'});
    const captured = await captureCurrentGraphProjectRelease({
      images: runtime.images,
      projectImageId: 'demo',
      projectId: 'app',
      profile: createDeploymentProfile({project: descriptor, profileId: 'p', members: ['doc/note']}),
    });
    await installManagedProjectRelease({
      images: runtime.images,
      targetImageId: 'dst',
      release: captured.release,
      material: captured.material,
    });
    // Produce v2 release
    await runtime.images.putObject('demo', {
      id: 'note-1',
      shape: objectRef('demo', noteShape.id),
      slots: {body: textValue('v3')},
    });
    const capturedV2 = await captureCurrentGraphProjectRelease({
      images: runtime.images,
      projectImageId: 'demo',
      projectId: 'app',
      profile: createDeploymentProfile({project: descriptor, profileId: 'p', members: ['doc/note']}),
    });
    const runUpgrade = (images, opts) => authorizedUpgradeManagedProjectRelease({
      images,
      targetImageId: 'dst',
      release: capturedV2.release,
      material: capturedV2.material,
      ...opts,
    });
    for (const {label, require} of [...asyncRequireVariants(), ...twoArgThenableVariants()]) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(() => runUpgrade(images, {require}), TypeError, `authorizedUpgradeManagedProjectRelease rejects ${label}`);
      assert.equal(counts.writes, 0, `zero writes on ${label}`);
    }
    for (const {label, authority} of customAsyncAuthorityVariants()) {
      const {images, counts} = countingImages(runtime.images);
      await assert.rejects(
        () => runUpgrade(images, {authority, authorityContext: fpAuthCtx}),
        TypeError,
        `authorizedUpgradeManagedProjectRelease rejects ${label}`,
      );
      assert.equal(counts.writes, 0, `zero writes on ${label}`);
    }
    await assert.rejects(() => runUpgrade(runtime.images, {require: syncDeny}), AuthorityError);
    const upgraded = await runUpgrade(runtime.images, {require: makeAllowRecorder()});
    assert.equal(upgraded.installation.releaseId, capturedV2.release.releaseId);
  } finally {
    await runtime.close();
  }
  await assertNoUnhandledRejections('project branches / file-projection / conventions / managed-installation');
});
