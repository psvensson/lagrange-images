import assert from 'node:assert/strict';
import test from 'node:test';
import './ensure-node-crypto.test-helper.js';

import {
  AuthorityError,
  COMMON_LISP_DEFINITION_KIND,
  COMMON_LISP_DEFINITION_WRITE_OPERATION,
  COMMON_LISP_NAMESPACE_ID,
  COMMON_LISP_PROGRAM_EXECUTE_OPERATION,
  CUIS_NATIVE_ROOT_OBJECT_IDENTITY,
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  PROJECT_MEMBER_ROLES,
  PROJECT_TEST_EXECUTE_OPERATION,
  addProjectMember,
  authorizedImportCuisPackage,
  authorizedInstallCommonLispProgram,
  authorizedInstallCommonLispSystem,
  authorizedInstallCommonLispSystemFromArtifact,
  authorizedReplaceCommonLispDefinition,
  authorizedRunProjectTests,
  commonLispDefinitionResource,
  commonLispVariableBindingId,
  createProject,
  createProjectTestCase,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  evaluateSymmetricSmalltalkBlock,
  importCuisNativePackage,
  installCommonLispProgram,
  installCommonLispSystem,
  installSymmetricSmalltalkBlock,
  installSymmetricSmalltalkStandardImage,
  invokeCapturedRestart,
  objectRef,
  objectResource,
  projectObjectId,
  projectTestCaseObjectId,
  projectTestEntryResource,
  publishSmalltalkClassGlobals,
  readCommonLispFunctionDefinition,
  textValue,
} from '../src/runtime.js';
import {records} from '../src/image/storage-layout.js';
import {CUIS_SEMANTIC_EXPORT_V2} from '../src/toolchain/opensmalltalk-cuis-toolchain-provider.js';

// Bead lagrange-images-uqvj. `InvocationService.prepareActivation` and `sendMessage`
// (src/dispatch/invocation-service.js) read a Block record, its code artifact and its lexical
// environment with no authority demand. They are trusted services. The question these tests answer
// by execution: can a caller that holds only a `require` reach them, through an authorized seam, for
// a Block it holds no read and no execute grant on?
//
// The rules asserted (domain rules, "General authority invariants"):
//
//   without read authority on a Block, its record and its code are not read;
//   without execution authority on a Block, it is not entered and its effect is absent;
//   write authority is not execution authority.
//
// Observation is at the backend: `runtime.backend` is patched in place, including the view handed
// to `backend.transaction`, so the reads the services make internally are seen. "The Block ran" is
// always a durable record change read back from the backend, never an in-memory flag.
//
// What is here:
//
//   characterisation (green)  the trusted services; the trusted restart invoker; the authorized
//                             Project test runner, whose execute permission is an explicit grant on
//                             the exact entry (ADR 0104);
//   witnesses (red on main)   the authorized Common Lisp install and replace seams, which demand
//                             write grants only and then run caller-supplied forms, and through them
//                             an existing function Block the caller holds nothing on;
//   positive controls (green) the same operations with every demand granted reach the Block.

// --- observation -------------------------------------------------------------------------------

function tapBackend(backend) {
  const log = [];
  const names = ['get', 'scan', 'put', 'transaction'];
  const originals = Object.fromEntries(names.map((name) => [name, backend[name].bind(backend)]));
  const owned = Object.fromEntries(names.map((name) => [name, Object.hasOwn(backend, name)]));
  const observed = (target) => ({
    get: async (collection, key) => {
      log.push({op: 'get', collection, key});
      return await target.get(collection, key);
    },
    scan: async (collection, options = {}) => {
      log.push({op: 'scan', collection, prefix: options?.prefix ?? ''});
      return await target.scan(collection, options);
    },
    put: async (collection, key, value, options = {}) => {
      log.push({op: 'put', collection, key});
      return await target.put(collection, key, value, options);
    },
  });
  Object.assign(backend, observed(originals));
  backend.transaction = async (work) => await originals.transaction(
    async (view) => await work({...view, ...observed(view)}),
  );
  return {
    log,
    restore() {
      for (const name of names) {
        if (owned[name]) backend[name] = originals[name];
        else delete backend[name];
      }
    },
  };
}

// How this record was read, in order: a point read of its key ('get'), or a scan of its collection
// whose prefix covers it ('scan'). Empty means the record was not read at all.
function readsOf(log, ref) {
  const collection = records(ref.imageId);
  return log
    .filter((entry) => entry.collection === collection && (
      (entry.op === 'get' && entry.key === ref.objectId)
      || (entry.op === 'scan' && ref.objectId.startsWith(entry.prefix))
    ))
    .map((entry) => entry.op);
}

const pointRead = (log, ref) => readsOf(log, ref).includes('get');

const wasWritten = (log, ref) => log.some((entry) =>
  entry.op === 'put' && entry.collection === records(ref.imageId) && entry.key === ref.objectId);

// The backend tap, plus the Blocks `prepareActivation` was asked to prepare while `operation` ran.
// The method is patched on the runtime's own InvocationService instance, so preparations the
// executor makes for nested sends and applications are seen too. This is supplementary: it says
// WHICH service read the records the backend tap saw.
async function tapped(runtime, operation) {
  const tap = tapBackend(runtime.backend);
  const prepared = [];
  const invocations = runtime.invocations;
  const prepareActivation = invocations.prepareActivation;
  invocations.prepareActivation = async function observedPrepareActivation(input) {
    if (input?.block) prepared.push({imageId: input.block.imageId, objectId: input.block.objectId});
    return await prepareActivation.call(this, input);
  };
  try {
    const outcome = await operation().then(
      (value) => ({value, error: null}),
      (error) => ({value: null, error}),
    );
    return {...outcome, log: tap.log, prepared};
  } finally {
    delete invocations.prepareActivation;
    tap.restore();
  }
}

const wasPrepared = (prepared, ref) => prepared.some((entry) =>
  entry.imageId === ref.imageId && entry.objectId === ref.objectId);

const stored = (runtime, ref) => runtime.backend.get(records(ref.imageId), ref.objectId);

function demand(operation, ref) {
  return {operation, resource: objectResource(ref.imageId, ref.objectId)};
}

// A caller's `require`: checked by the runtime's authority owner against an issued context that
// holds exactly `grants`, and recording every demand the seam makes.
function restrictedCaller(runtime, grants) {
  const context = runtime.authority.issue({principal: 'principal:restricted', grants});
  const demands = [];
  return {
    demands,
    require: (wanted) => {
      demands.push({operation: wanted.operation, resource: wanted.resource});
      runtime.authority.require(context, wanted);
    },
  };
}

// The positive control's `require`: every demand is granted, whatever it is named. A control built
// this way keeps reaching the protected boundary when a repair adds a demand.
function fullyGrantedCaller() {
  const demands = [];
  return {
    demands,
    require: (wanted) => {
      demands.push({operation: wanted.operation, resource: wanted.resource});
    },
  };
}

const demandsNaming = (demands, ref) => demands.filter((entry) =>
  entry.resource === objectResource(ref.imageId, ref.objectId));

// --- Symmetric Smalltalk world: one effectful Block with a code artifact and an environment --------

const IMAGE = 'activation-authority';
const PROJECT = 'suite';
const LANG = 'symmetric-smalltalk';

async function withSmalltalkWorld(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    await images.createImage({id: IMAGE, name: 'Activation authority'});
    await installSymmetricSmalltalkStandardImage({images, compilation, imageId: IMAGE, lane: 'neutral'});
    const {classRef} = await ensureClassFromDeclaration({
      images, imageId: IMAGE, name: 'Probe', instanceVariables: ['hits'],
    });
    await publishSmalltalkClassGlobals({images, imageId: IMAGE, names: ['Probe']});
    await defineMethodsFromSource({
      images,
      compilation,
      imageId: IMAGE,
      lane: 'neutral',
      classRef,
      // The effect: a durable write of the receiver's own instance variable.
      methods: [{selector: 'poke', source: '[ hits := 99. ^true ]'}],
    });
    const probe = await evaluateSymmetricSmalltalkBlock({runtime, imageId: IMAGE, source: '[ Probe new ]'});
    const environment = await images.putLexicalEnvironment(IMAGE, {
      id: 'witness/environment',
      bindings: {'witness:target': {name: 'target', value: probe}},
    });
    const installed = await installSymmetricSmalltalkBlock({
      images,
      compilation,
      imageId: IMAGE,
      id: 'witness/poke-target',
      source: '[ target poke ]',
      captures: {target: 'witness:target'},
      environment: objectRef(IMAGE, environment.id),
    });
    const block = objectRef(IMAGE, installed.block.id);
    const blockRecord = await images.getBlock(IMAGE, block.objectId);
    // The method the send `probe poke` resolves to, learned from a trusted dispatch before any tap.
    const dispatched = await runtime.invocations.sendMessage(
      {languageId: LANG, receiver: probe, message: textValue('poke'), arguments: []},
      {dispatchImage: IMAGE},
    );
    return await body({
      runtime,
      probe,
      block,
      code: blockRecord.code,
      environment: blockRecord.environment,
      method: dispatched.block,
      methodCode: dispatched.code,
      noGrants: runtime.authority.issue({principal: 'principal:execution', grants: []}),
    });
  } finally {
    await runtime.close();
  }
}

// --- 1. Characterisation: the trusted services ------------------------------------------------------

test('characterisation: invokeBlock/prepareActivation read the Block, its code artifact and its environment at the backend, take no authority and run nothing', async () => {
  await withSmalltalkWorld(async ({runtime, probe, block, code, environment}) => {
    assert.ok(environment, 'the fixture Block has a lexical environment');
    const before = await stored(runtime, probe);

    // No authority context and no `require` exist in this signature: (blockRef, arguments).
    const prepared = await tapped(runtime, () => runtime.invocations.invokeBlock(block, []));

    assert.equal(prepared.error, null);
    assert.deepEqual(
      {
        block: pointRead(prepared.log, block),
        code: pointRead(prepared.log, code),
        environment: pointRead(prepared.log, environment),
      },
      {block: true, code: true, environment: true},
      'preparation reads all three records',
    );
    assert.deepEqual(prepared.log.filter((entry) => entry.op === 'put'), [], 'preparation writes nothing');
    assert.deepEqual(await stored(runtime, probe), before, 'preparation does not enter the Block');
    assert.deepEqual(
      {block: prepared.value.block, code: prepared.value.code, environment: prepared.value.environment},
      {block, code, environment},
      'the activation names the code and the environment the Block record holds',
    );

    // Entering the Block is the executor's step. With no authority context it still runs: absent
    // authority means no HOST capabilities (ADR 0037), not "do not run".
    const executed = await tapped(runtime, () => runtime.executor.execute(prepared.value));
    assert.equal(executed.error, null);
    assert.ok(wasWritten(executed.log, probe), 'the Block ran: the probe was written');
    assert.notDeepEqual(await stored(runtime, probe), before);
  });
});

test('characterisation: sendMessage resolves a selector and reads the receiver, the method Block and its code at the backend, with no authority', async () => {
  await withSmalltalkWorld(async ({runtime, probe, method, methodCode}) => {
    const before = await stored(runtime, probe);

    const prepared = await tapped(runtime, () => runtime.invocations.sendMessage(
      {languageId: LANG, receiver: probe, message: textValue('poke'), arguments: []},
      {dispatchImage: IMAGE},
    ));

    assert.equal(prepared.error, null);
    assert.deepEqual(
      {
        receiver: pointRead(prepared.log, probe),
        method: pointRead(prepared.log, method),
        methodCode: pointRead(prepared.log, methodCode),
      },
      {receiver: true, method: true, methodCode: true},
    );
    assert.deepEqual(prepared.value.block, method);
    assert.deepEqual(prepared.log.filter((entry) => entry.op === 'put'), []);
    assert.deepEqual(await stored(runtime, probe), before, 'a prepared send has not run');
  });
});

test('characterisation: invokeCapturedRestart is a trusted invoker: it takes an execution authority but no require, and runs any Block ref', async () => {
  await withSmalltalkWorld(async ({runtime, probe, block, code, noGrants}) => {
    const before = await stored(runtime, probe);

    const invoked = await tapped(runtime, () => invokeCapturedRestart({
      executor: runtime.executor,
      invocations: runtime.invocations,
      restart: block,
      authority: noGrants,
    }));

    assert.equal(invoked.error, null);
    assert.ok(pointRead(invoked.log, block) && pointRead(invoked.log, code));
    assert.notDeepEqual(await stored(runtime, probe), before, 'the Block ran under a context with no grants');
  });
});

// --- 2. Characterisation: the authorized Project test runner (ADR 0104) -----------------------------
//
// The runner is the one authorized seam on main, besides the inspection seam, whose purpose is to
// run a Block or a send the caller named. It demands an explicit execute grant on the exact entry.
// It does not demand object/read on what the trusted dispatch and preparation then read.

async function withProjectTests(body) {
  await withSmalltalkWorld(async (world) => {
    const {runtime, probe, block} = world;
    const {images} = runtime;
    await createProject({images, imageId: IMAGE, projectId: PROJECT, name: 'Suite'});
    await createProjectTestCase({
      images,
      imageId: IMAGE,
      projectId: PROJECT,
      testId: 'send',
      name: 'send',
      target: probe,
      languageId: LANG,
      selector: 'poke',
      expected: null,
      memberKey: 'test/send',
    });
    await addProjectMember({
      images, imageId: IMAGE, projectId: PROJECT, key: 'test/block', role: PROJECT_MEMBER_ROLES.TEST, target: block,
    });
    const project = objectRef(IMAGE, projectObjectId(PROJECT));
    const testCase = objectRef(IMAGE, projectTestCaseObjectId(PROJECT, 'send'));
    const run = ({caller, filterKeys}) => authorizedRunProjectTests({
      runtime,
      imageId: IMAGE,
      projectId: PROJECT,
      filterKeys,
      require: caller.require,
      executionAuthority: world.noGrants,
    });
    await body({...world, project, testCase, run});
  });
}

const executeDemand = (entry) => ({
  operation: PROJECT_TEST_EXECUTE_OPERATION,
  resource: projectTestEntryResource(entry),
});

test('characterisation: a send entry runs under project-test/execute on the entry; the receiver, the method Block and its code are read with no object/read demand', async () => {
  await withProjectTests(async ({runtime, probe, method, methodCode, project, testCase, run}) => {
    const before = await stored(runtime, probe);
    const entry = {kind: 'send', receiver: probe, languageId: LANG, selector: 'poke'};
    const caller = restrictedCaller(runtime, [
      demand(OBJECT_READ_OPERATION, project),
      demand(OBJECT_READ_OPERATION, testCase),
      executeDemand(entry),
    ]);

    const ran = await tapped(runtime, () => run({caller, filterKeys: ['test/send']}));

    assert.equal(ran.error, null);
    assert.equal(ran.value.passed, true);
    assert.deepEqual(caller.demands, [
      demand(OBJECT_READ_OPERATION, project),
      demand(OBJECT_READ_OPERATION, testCase),
      executeDemand(entry),
    ], 'the whole demand set of the run');
    assert.deepEqual(
      {
        receiver: pointRead(ran.log, probe),
        method: pointRead(ran.log, method),
        methodCode: pointRead(ran.log, methodCode),
      },
      {receiver: true, method: true, methodCode: true},
      'read by the trusted dispatch and preparation, not demanded as object/read',
    );
    assert.notDeepEqual(await stored(runtime, probe), before, 'the method ran');
  });
});

test('characterisation: without the execute grant on a send entry, the receiver, the method Block and its code are not read and the method does not run', async () => {
  await withProjectTests(async ({runtime, probe, method, methodCode, project, testCase, run}) => {
    const before = await stored(runtime, probe);
    // Read grants on everything in sight, the method Block and its code included. No execute grant.
    const caller = restrictedCaller(runtime, [
      demand(OBJECT_READ_OPERATION, project),
      demand(OBJECT_READ_OPERATION, testCase),
      demand(OBJECT_READ_OPERATION, probe),
      demand(OBJECT_READ_OPERATION, method),
      demand(OBJECT_READ_OPERATION, methodCode),
    ]);

    const ran = await tapped(runtime, () => run({caller, filterKeys: ['test/send']}));

    assert.ok(ran.error instanceof AuthorityError);
    assert.equal(ran.error.operation, PROJECT_TEST_EXECUTE_OPERATION);
    assert.deepEqual(
      {
        receiver: readsOf(ran.log, probe),
        method: readsOf(ran.log, method),
        methodCode: readsOf(ran.log, methodCode),
      },
      {receiver: [], method: [], methodCode: []},
      'read authority did not become execution authority, and nothing past admission was read',
    );
    assert.deepEqual(await stored(runtime, probe), before, 'the method did not run');
  });
});

test('characterisation: a Block entry is inspected under object/read and run under project-test/execute; its code artifact and environment are read with no demand', async () => {
  await withProjectTests(async ({runtime, probe, block, code, environment, project, run}) => {
    const before = await stored(runtime, probe);
    const entry = {kind: 'block', block};
    const caller = restrictedCaller(runtime, [
      demand(OBJECT_READ_OPERATION, project),
      demand(OBJECT_READ_OPERATION, block),
      executeDemand(entry),
    ]);

    const ran = await tapped(runtime, () => run({caller, filterKeys: ['test/block']}));

    assert.equal(ran.error, null);
    assert.equal(ran.value.passed, true);
    assert.deepEqual(caller.demands, [
      demand(OBJECT_READ_OPERATION, project),
      demand(OBJECT_READ_OPERATION, block),
      executeDemand(entry),
    ], 'the whole demand set of the run');
    assert.deepEqual(
      {code: pointRead(ran.log, code), environment: pointRead(ran.log, environment)},
      {code: true, environment: true},
      'read by the trusted preparation, not demanded',
    );
    assert.notDeepEqual(await stored(runtime, probe), before, 'the Block ran');
  });
});

test('characterisation: without the execute grant on a Block entry, its code artifact and environment are not read and the Block does not run', async () => {
  await withProjectTests(async ({runtime, probe, block, code, environment, project, run}) => {
    const before = await stored(runtime, probe);
    const caller = restrictedCaller(runtime, [
      demand(OBJECT_READ_OPERATION, project),
      demand(OBJECT_READ_OPERATION, block),
      demand(OBJECT_READ_OPERATION, code),
      demand(OBJECT_READ_OPERATION, environment),
    ]);

    const ran = await tapped(runtime, () => run({caller, filterKeys: ['test/block']}));

    assert.ok(ran.error instanceof AuthorityError);
    assert.equal(ran.error.operation, PROJECT_TEST_EXECUTE_OPERATION);
    assert.deepEqual(
      {code: readsOf(ran.log, code), environment: readsOf(ran.log, environment)},
      {code: [], environment: []},
    );
    assert.deepEqual(await stored(runtime, probe), before, 'the Block did not run');
  });
});

// --- 2b. Characterisation: the authorized Cuis import seam cannot reach an initializer send ---------
//
// The trusted importer sends `initialize` to each class a manifest lists under
// `postLoadInitializers` (src/language/cuis-native-import.js). The authorized seam hands the importer
// no invocation service and no executor, so a manifest that asks for initializers is refused.

const INITIALIZER_MANIFEST = Object.freeze({
  format: CUIS_SEMANTIC_EXPORT_V2,
  packages: [{name: 'Fixture', requires: ['Cuis-Base']}],
  classes: [{
    identity: 'cuis-class/Fixture/ZuluBase',
    package: 'Fixture',
    name: 'ZuluBase',
    superclassName: 'Object',
    superclass: CUIS_NATIVE_ROOT_OBJECT_IDENTITY,
    instanceVariables: [],
    classVariables: ['BaseSeed'],
  }],
  methods: [{
    identity: 'cuis-method/Fixture/ZuluBase/class/initialize',
    package: 'Fixture',
    class: 'cuis-class/Fixture/ZuluBase',
    side: 'class',
    selector: 'initialize',
    source: 'initialize\n\tBaseSeed := 40',
  }],
  postLoadInitializers: [{
    identity: 'cuis-initializer/Fixture/ZuluBase/initialize',
    package: 'Fixture',
    class: 'cuis-class/Fixture/ZuluBase',
    selector: 'initialize',
  }],
});

test('characterisation: authorizedImportCuisPackage refuses a manifest with postLoadInitializers before any write or preparation; the trusted importer runs them', async () => {
  await withSmalltalkWorld(async ({runtime}) => {
    const caller = fullyGrantedCaller();

    const authorized = await tapped(runtime, () => authorizedImportCuisPackage({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId: IMAGE,
      manifest: INITIALIZER_MANIFEST,
      require: caller.require,
    }));

    assert.match(String(authorized.error?.message), /invocations must be an invocation service/);
    assert.deepEqual(authorized.log.filter((entry) => entry.op === 'put'), [], 'nothing was written');
    assert.deepEqual(authorized.prepared, [], 'no activation was prepared');

    // Positive control: the same manifest through the trusted importer, which is given the services.
    const trusted = await tapped(runtime, () => importCuisNativePackage({
      images: runtime.images,
      compilation: runtime.compilation,
      invocations: runtime.invocations,
      executor: runtime.executor,
      imageId: IMAGE,
      manifest: INITIALIZER_MANIFEST,
    }));
    assert.equal(trusted.error, null);
    assert.equal(trusted.prepared.length > 0, true, 'the initializer send was prepared and run');
  });
});

// --- 3. Witnesses: the authorized Common Lisp install and replace seams -----------------------------
//
// `authorizedInstallCommonLispProgram`, `authorizedInstallCommonLispSystem`,
// `authorizedInstallCommonLispSystemFromArtifact` and `authorizedReplaceCommonLispDefinition`
// (src/language/common-lisp-browse.js) demand write grants (and, for a stored system, read grants on
// its artifacts), then hand the forms to the trusted installer. Given a runtime, the installer RUNS
// some of them while installing (src/language/common-lisp.js): a variable's value form, a struct or
// class slot's default form, and a system component's top-level expressions. It prepares each with
// `runtime.invocations.invokeBlock` and executes it with no authority context. Such a form can call
// any function already in the namespace, and the executor then prepares and enters that function's
// Block through the same trusted services.
//
// The world: a trusted host installed `ARM`, a function whose effect is a durable write of the
// variable `*STATE*`. The restricted caller holds exactly the grants the seam demands on main. It
// holds no grant of any kind on the ARM Block, on its code artifact or on `*STATE*`.

const CL_IMAGE = 'cl-activation-authority';
const SYSTEM_ASD = '(defsystem :witness-system :version "0.1.0" :serial t :components ((:file "probe")))';
const SYSTEM_FILES = Object.freeze({'probe.lisp': '(arm)'});

async function withCommonLispWorld(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: CL_IMAGE, name: 'Common Lisp activation authority'});
    await installCommonLispProgram({
      runtime,
      imageId: CL_IMAGE,
      lane: 'neutral',
      // ARM changes *STATE* every time it runs, so each entry is a distinct durable write.
      source: `
        (defparameter *state* 0)
        (defparameter *knob* 1)
        (defun arm () (setq *state* (+ *state* 1)) 7)
      `,
    });
    const definition = await readCommonLispFunctionDefinition({
      images: runtime.images, imageId: CL_IMAGE, name: 'arm',
    });
    const arm = definition.blockRef;
    const armRecord = await runtime.images.getBlock(arm.imageId, arm.objectId);
    return await body({
      runtime,
      arm,
      armCode: armRecord.code,
      state: objectRef(CL_IMAGE, commonLispVariableBindingId('*state*')),
      namespace: objectRef(CL_IMAGE, COMMON_LISP_NAMESPACE_ID),
    });
  } finally {
    await runtime.close();
  }
}

const definitionWrite = (kind, name) => ({
  operation: COMMON_LISP_DEFINITION_WRITE_OPERATION,
  resource: commonLispDefinitionResource(CL_IMAGE, kind, name, {namespaceId: COMMON_LISP_NAMESPACE_ID}),
});

// Each path: optional trusted preparation, the restricted caller's whole set of grants, and the seam
// call itself. The set is every demand the seam makes for the call (ADR 0111: the namespace read and
// write, the definition written, the stored artifacts read, the backing class of a new struct or
// class read) except `common-lisp-program/execute` on the text, which is the grant the rule is about.
const namespaceAccess = (namespace) => [
  demand(OBJECT_READ_OPERATION, namespace),
  demand(OBJECT_WRITE_OPERATION, namespace),
];
const backingClassRead = (className) => demand(OBJECT_READ_OPERATION, objectRef(CL_IMAGE, `smalltalk/class/${className}`));
const COMMON_LISP_PATHS = [
  {
    name: 'authorizedInstallCommonLispProgram, a defvar value form',
    grants: ({namespace}) => namespaceAccess(namespace),
    call: ({runtime}, require) => authorizedInstallCommonLispProgram({
      runtime, imageId: CL_IMAGE, source: '(defvar *witness* (arm))', require,
    }),
  },
  {
    name: 'authorizedInstallCommonLispProgram, a defstruct slot default form',
    grants: ({namespace}) => [...namespaceAccess(namespace), backingClassRead('WitnessBox')],
    call: ({runtime}, require) => authorizedInstallCommonLispProgram({
      runtime, imageId: CL_IMAGE, source: '(defstruct witness-box (content (arm)))', require,
    }),
  },
  {
    name: 'authorizedInstallCommonLispProgram, a defclass slot initform',
    grants: ({namespace}) => [...namespaceAccess(namespace), backingClassRead('WitnessClass')],
    call: ({runtime}, require) => authorizedInstallCommonLispProgram({
      runtime, imageId: CL_IMAGE, source: '(defclass witness-class () ((content :initform (arm))))', require,
    }),
  },
  {
    name: 'authorizedReplaceCommonLispDefinition, a defparameter value form',
    grants: ({namespace}) => [
      ...namespaceAccess(namespace),
      definitionWrite(COMMON_LISP_DEFINITION_KIND.VARIABLE, '*knob*'),
    ],
    call: ({runtime}, require) => authorizedReplaceCommonLispDefinition({
      runtime,
      imageId: CL_IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.VARIABLE,
      name: '*knob*',
      source: '(defparameter *knob* (arm))',
      require,
    }),
  },
  {
    name: 'authorizedInstallCommonLispSystem, a component top-level expression',
    grants: ({namespace}) => [
      ...namespaceAccess(namespace),
      definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, 'witness-system'),
    ],
    call: ({runtime}, require) => authorizedInstallCommonLispSystem({
      runtime, imageId: CL_IMAGE, asdSource: SYSTEM_ASD, files: SYSTEM_FILES, require,
    }),
  },
  {
    // The forms are not the caller's here: a trusted host stored the system, and the caller names
    // its artifact. The trusted installation runs ARM once; the caller's installation is observed
    // after that.
    name: 'authorizedInstallCommonLispSystemFromArtifact, a stored component top-level expression',
    prepare: async ({runtime}) => {
      const system = await installCommonLispSystem({
        runtime, imageId: CL_IMAGE, lane: 'neutral', asdSource: SYSTEM_ASD, files: SYSTEM_FILES,
      });
      return {systemArtifact: system.artifact, componentArtifacts: Object.values(system.componentArtifacts)};
    },
    grants: ({namespace, systemArtifact, componentArtifacts}) => [
      ...namespaceAccess(namespace),
      demand(OBJECT_READ_OPERATION, systemArtifact),
      definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, 'witness-system'),
      ...componentArtifacts.map((artifact) => demand(OBJECT_READ_OPERATION, artifact)),
    ],
    call: ({runtime, systemArtifact}, require) => authorizedInstallCommonLispSystemFromArtifact({
      runtime, imageId: CL_IMAGE, systemArtifact, require,
    }),
  },
];

async function withCommonLispPath(path, body) {
  await withCommonLispWorld(async (base) => {
    const world = {...base, ...(path.prepare ? await path.prepare(base) : {})};
    await body(world);
  });
}

// What the operation did to the existing function Block.
const reached = (ran, {arm, armCode, state}) => ({
  blockPrepared: wasPrepared(ran.prepared, arm),
  blockRecordRead: readsOf(ran.log, arm),
  codeArtifactRead: readsOf(ran.log, armCode),
  effectWritten: wasWritten(ran.log, state),
});

for (const path of COMMON_LISP_PATHS) {
  test(`positive control: ${path.name} reaches the existing function Block when every demand is granted`, async () => {
    await withCommonLispPath(path, async (world) => {
      const {runtime, state} = world;
      const before = await stored(runtime, state);
      const caller = fullyGrantedCaller();

      const ran = await tapped(runtime, () => path.call(world, caller.require));

      assert.equal(ran.error, null);
      const observed = reached(ran, world);
      assert.deepEqual(
        {
          blockPrepared: observed.blockPrepared,
          blockRecordRead: observed.blockRecordRead.includes('get'),
          codeArtifactRead: observed.codeArtifactRead.includes('get'),
          effectWritten: observed.effectWritten,
        },
        {blockPrepared: true, blockRecordRead: true, codeArtifactRead: true, effectWritten: true},
        'the operation prepares the Block, reads its record and its code, and enters it',
      );
      assert.notDeepEqual(await stored(runtime, state), before, 'the effect is durable');
    });
  });

  test(`witness: ${path.name} does not read or enter a function Block the caller holds no read and no execute grant on`, async () => {
    await withCommonLispPath(path, async (world) => {
      const {runtime, arm, armCode, state} = world;
      const before = await stored(runtime, state);
      const caller = restrictedCaller(runtime, path.grants(world));

      // Refusing the operation and completing it without running the form both satisfy the rule.
      const ran = await tapped(runtime, () => path.call(world, caller.require));

      assert.deepEqual(
        [
          ...demandsNaming(caller.demands, arm),
          ...demandsNaming(caller.demands, armCode),
          ...demandsNaming(caller.demands, state),
        ],
        [],
        'the caller was never asked for, and holds, nothing on the Block, its code or the effect target',
      );
      assert.deepEqual(
        reached(ran, world),
        {blockPrepared: false, blockRecordRead: [], codeArtifactRead: [], effectWritten: false},
        'write (and artifact read) grants are not read or execution authority on the Block '
        + `(demanded: ${JSON.stringify(caller.demands)}; `
        + `outcome: ${ran.error ? `${ran.error.name}: ${ran.error.message}` : 'completed'})`,
      );
      assert.deepEqual(await stored(runtime, state), before, 'the Block was not entered: its effect is absent');
      // The refusal is the one the rule is about: the caller holds every other grant the seam asks
      // for, and the demand it fails is the execution of the text.
      assert.deepEqual(
        {refused: ran.error?.name, on: caller.demands.at(-1)?.operation},
        {refused: 'AuthorityError', on: COMMON_LISP_PROGRAM_EXECUTE_OPERATION},
      );
    });
  });
}
