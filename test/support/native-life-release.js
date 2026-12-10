// The native Life release helpers, as ONE shared path (ADR 0101). The witnesses in
// test/native-life-serialized-state.test.js, test/native-life-project-test.test.js,
// test/native-dev-tool-inspects-life.test.js and test/native-dev-tool-self-edit.test.js author,
// install, test and edit the SAME native Life release through these helpers; none of them
// re-spells them. They compose existing owners only:
// no second Life implementation, serializer or installer.
import assert from 'node:assert/strict';
import {
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  PROJECT_TEST_EXECUTE_OPERATION,
  SMALLTALK_METHOD_READ_OPERATION,
  SYMMETRIC_SMALLTALK_SOURCE_V0,
  addProjectMember,
  authorizedReadSmalltalkMethodForUpdate,
  authorizedReplaceSmalltalkMethod,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createProject,
  createProjectTestCase,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  integerValue,
  methodBlockRef,
  methodSource,
  objectRef,
  objectResource,
  projectObjectId,
  projectTestCaseObjectId,
  projectTestEntryResource,
  readProjectDescriptor,
  reconcileMethodsFromSource,
  smalltalkMethodPositionResource,
  textValue,
} from '../../src/runtime.js';
import {
  FROZEN_STATES,
  assertProviderAbsence,
  buildBlinkerModel,
  installRecoveredLife,
  nativeGlobalsFor,
  senderFor,
} from './life-m5-witness.js';
import {
  installGuardedNativeRelease,
  nativeGuardedApproval,
  nativeInfrastructureRoots,
  prepareGuardedTarget,
} from './native-guarded-install.js';

const SOURCE = 'life-native-authoring';
const TARGET = 'life-native-consumer';
const PROJECT = 'life-native-release-probe';
const CANDIDATE = 'life-native-candidate';

// Life's own globals. Every other global, the kernel and the slot primitives are infrastructure.
const LIFE_GLOBALS = Object.freeze(['LifeArray', 'LifeModel']);

function infrastructureRoots(images, imageId, standard) {
  return nativeInfrastructureRoots({images, imageId, standard, applicationGlobals: LIFE_GLOBALS});
}

async function authorRelease(fixture, {editableNextState = false} = {}) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const native = await installRecoveredLife({runtime, imageId: SOURCE, fixture, retainSource: true});
    assertProviderAbsence(runtime, 'native authoring');
    // Explicitly author a successor definition, not an installer repair or a
    // change to the original frozen release. The exact existing source is
    // recompiled only in the authoring image; its original oracle still runs.
    if (editableNextState) {
      const classRef = native.lifeModelClass;
      const selector = 'nextState';
      const original = await methodBlockRef({images, imageId: SOURCE, classRef, selector});
      const source = await methodSource({images, imageId: SOURCE, blockRef: original});
      await reconcileMethodsFromSource({
        images, compilation: runtime.compilation, imageId: SOURCE, classRef, lane: 'wasm',
        methods: [{selector, source, retainMethodDefinition: true}],
      });
    }
    const send = senderFor(runtime, SOURCE);
    const globals = await nativeGlobalsFor(images, SOURCE);
    const {model, stateString} = await buildBlinkerModel(send, native.lifeModelClass, globals);
    assert.equal(await stateString(), FROZEN_STATES[0]);
    await send(model, 'nextState');
    assert.equal(await stateString(), FROZEN_STATES[1], 'capture the non-initial live model');
    const infrastructure = await infrastructureRoots(images, SOURCE, native.standard);
    const roots = new Map([...infrastructure]);
    for (const {identity, classRef} of native.imported.classes) {
      roots.set(`app/class/${identity.split('/').at(-1)}`, classRef);
    }
    roots.set('app/state/blinker', model);
    await createProject({images, imageId: SOURCE, projectId: PROJECT, name: 'Native Life release'});
    for (const [key, target] of roots) {
      await addProjectMember({images, imageId: SOURCE, projectId: PROJECT, key,
        role: key === 'app/state/blinker' ? 'data' : 'code', target});
    }
    const descriptor = await readProjectDescriptor({images, imageId: SOURCE, projectId: PROJECT});
    const {release, material} = await captureCurrentGraphProjectRelease({
      images, projectImageId: SOURCE, projectId: PROJECT,
      profile: createDeploymentProfile({project: descriptor, profileId: 'native', members: [...roots.keys()]}),
    });
    assert.deepEqual(material.bundle.externals, {});
    for (const key of ['app/class/LifeArray', 'app/class/LifeModel', 'app/state/blinker']) {
      assert.ok(Object.hasOwn(material.bundle.roots, key), key);
    }
    const oldMethodRef = await methodBlockRef({
      images, imageId: SOURCE, classRef: native.lifeModelClass, selector: 'nextState',
    });
    const oldMethod = await images.getBlock(SOURCE, oldMethodRef.objectId);
    const executable = await images.getCodeArtifact(SOURCE, oldMethod.code.objectId);
    const semantic = await images.getCodeArtifact(SOURCE, executable.derivedFrom[0].objectId);
    const source = await images.getCodeArtifact(SOURCE, semantic.derivedFrom[0].objectId);
    let expectedSource = source.content.value;
    if (editableNextState) {
      assert.equal(source.representation, 'symmetric-smalltalk/method-source/v1');
      const declaration = JSON.parse(source.content.value);
      assert.equal(declaration.selector, 'nextState');
      assert.equal(declaration.lane, 'wasm');
      expectedSource = declaration.source;
    } else {
      assert.equal(source.representation, SYMMETRIC_SMALLTALK_SOURCE_V0);
    }
    assert.ok(expectedSource.length > 0);
    // The expected source text is a test oracle, not installation input.
    return {wire: JSON.stringify({release, material}), expectedSource};
  } finally {
    await runtime.close();
  }
}

// The trusted local approval for a guarded first install of the Life release.
function guardedApproval({images, imageId, standard, release}) {
  return nativeGuardedApproval({images, imageId, standard, release, applicationGlobals: LIFE_GLOBALS});
}

// A fresh Image with the standard WASM image and the installation Shapes, then
// one guarded first install of the release. Answers the installation.
async function installGuardedRelease({images, compilation, imageId, release, material}) {
  const standard = await prepareGuardedTarget({images, compilation, imageId});
  return await installGuardedNativeRelease({images, imageId, standard, release, material, applicationGlobals: LIFE_GLOBALS});
}

// A working Project in `imageId` that names every installed member with the
// role the release gives it. `imageId` holds the installation itself or an
// Image fork of it, so each member has the same object id there.
async function createWorkingProject({images, imageId, projectId, name, release, installation}) {
  await createProject({images, imageId, projectId, name});
  const roles = new Map(release.members.map(({key, role}) => [key, role]));
  for (const {key, target} of installation.members) {
    await addProjectMember({images, imageId, projectId, key, role: roles.get(key),
      target: objectRef(imageId, target.objectId)});
  }
  return await readProjectDescriptor({images, imageId, projectId});
}

// Slice S1's native Project test of installed Life. The test builds its OWN model from the
// frozen 4x5 blinker fixture, steps it twice and renders the three generations. It names Array,
// Point and Text as globals. LifeModel is not a global in the installed Image, so the test
// object holds that class in `lifeModel`.
const LIFE_BLINKER_RUN_SOURCE = `[ | row pattern model |
  row := Array new: 3.
  row at: 1 put: 1.
  row at: 2 put: 1.
  row at: 3 put: 1.
  pattern := Array new: 1.
  pattern at: 1 put: row.
  model := lifeModel new.
  model shape: (Point x: 4 y: 5).
  model set: pattern at: (Point x: 2 y: 2).
  ^ Text streamContents: [ :stream |
    self render: model on: stream.
    model nextState.
    stream nextPutAll: ' '.
    self render: model on: stream.
    model nextState.
    stream nextPutAll: ' '.
    self render: model on: stream ] ]`;

// One generation, read through the model's own accessors exactly as readBlinkerState reads it.
const RENDER_SOURCE = `[ :model :stream | | cells |
  cells := model cells.
  stream nextPutAll: '|'.
  1 to: 4 do: [ :r |
    1 to: 5 do: [ :c |
      (cells at: (Point x: r y: c)) = 1
        ifTrue: [ stream nextPutAll: '1' ]
        ifFalse: [ stream nextPutAll: '0' ] ].
    stream nextPutAll: '|' ].
  ^ self ]`;

const LIFE_BLINKER_TEST_METHODS = [
  {selector: 'lifeModel:', source: '[ :aClass | lifeModel := aClass. ^ self ]'},
  {selector: 'render:on:', source: RENDER_SOURCE},
  {selector: 'run', source: LIFE_BLINKER_RUN_SOURCE},
].map((method) => ({...method, retainMethodDefinition: true}));

// Author the test class from source in `imageId` (WASM lane, typed declarations), hand the
// installed LifeModel class to a test object by an ordinary send, then declare that object as
// the one test of a working Project of the installation. The expected Value is explicit: a test
// case without one fails after a release install (bead lagrange-images-dcsi).
async function declareLifeBlinkerTest({runtime, imageId, projectId, release, installation}) {
  const {images, compilation} = runtime;
  const lifeModelMember = installation.members.find(({key}) => key === 'app/class/LifeModel');
  assert.ok(lifeModelMember, 'the installation names LifeModel');
  const lifeModel = objectRef(imageId, lifeModelMember.target.objectId);
  const {classRef: testClass} = await ensureClassFromDeclaration({
    images, imageId, name: 'LifeBlinkerTest', instanceVariables: ['lifeModel'],
  });
  await defineMethodsFromSource({images, compilation, imageId, classRef: testClass, lane: 'wasm',
    methods: LIFE_BLINKER_TEST_METHODS});
  const send = senderFor(runtime, imageId);
  const testObject = await send(testClass, 'new');
  assert.deepEqual(await send(testObject, 'lifeModel:', [lifeModel]), testObject);
  await createWorkingProject({images, imageId, projectId, name: 'Installed native Life', release, installation});
  const testCase = await createProjectTestCase({images, imageId, projectId, testId: 'life-blinker',
    name: 'LifeBlinkerTest>>run', target: testObject, selector: 'run', expected: textValue(FROZEN_STATES.join(' '))});
  return {testClass, testObject, testCase};
}

// The exact grants the authorized Project test runner demands to run the Life blinker test in
// `imageId`, in the order it demands them (ADR 0104): discover the Project, inspect the test case,
// execute its one entry (LifeBlinkerTest>>run sent to the test object). A fork keeps object ids,
// so the same ids name the forked copies.
function lifeBlinkerTestGrants(imageId, {projectId, testObject, testCase}) {
  return [
    {operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, projectObjectId(projectId))},
    {operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, testCase.testCaseRef.objectId)},
    {operation: PROJECT_TEST_EXECUTE_OPERATION, resource: projectTestEntryResource({kind: 'send',
      receiver: objectRef(imageId, testObject.objectId), languageId: 'symmetric-smalltalk', selector: 'run'})},
  ];
}

// A second Life test, for one real development change: after one step the
// blinker has three live cells, so `nextState` answering the live population
// answers 3. The test builds its own model from the same frozen fixture as `run`.
const LIFE_POPULATION_SOURCE = `[ | row pattern model |
  row := Array new: 3.
  row at: 1 put: 1.
  row at: 2 put: 1.
  row at: 3 put: 1.
  pattern := Array new: 1.
  pattern at: 1 put: row.
  model := lifeModel new.
  model shape: (Point x: 4 y: 5).
  model set: pattern at: (Point x: 2 y: 2).
  ^ model nextState ]`;

const LIFE_POPULATION_TEST_ID = 'life-population';

// Author LifeBlinkerTest>>population in `imageId` (the class and test object
// come from declareLifeBlinkerTest, possibly through an Image fork) and declare
// it as a second test of the working Project, with an explicit expected Value.
async function declareLifePopulationTest({runtime, imageId, projectId, testClass, testObject}) {
  const {images, compilation} = runtime;
  await defineMethodsFromSource({images, compilation, imageId, classRef: testClass, lane: 'wasm',
    methods: [{selector: 'population', source: LIFE_POPULATION_SOURCE, retainMethodDefinition: true}]});
  return await createProjectTestCase({images, imageId, projectId, testId: LIFE_POPULATION_TEST_ID,
    name: 'LifeBlinkerTest>>population', target: testObject, selector: 'population', expected: integerValue(3)});
}

// The exact grants the authorized runner demands for the population test that
// declareLifePopulationTest declares in `imageId` (ADR 0104): inspect its test
// case and execute LifeBlinkerTest>>population sent to the test object. The
// Project grant is in lifeBlinkerTestGrants and is not repeated here.
function lifePopulationTestGrants(imageId, {projectId, testObject}) {
  return [
    {operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, projectTestCaseObjectId(projectId, LIFE_POPULATION_TEST_ID))},
    {operation: PROJECT_TEST_EXECUTE_OPERATION, resource: projectTestEntryResource({kind: 'send',
      receiver: objectRef(imageId, testObject.objectId), languageId: 'symmetric-smalltalk', selector: 'population'})},
  ];
}

function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `expected exactly one ${JSON.stringify(from)}`);
  return text.replace(from, to);
}

// The deliberate development change: nextState keeps computing the same next
// generation, and now answers the live population instead of the model.
function populationAnsweringSource(source) {
  assert.ok(source.endsWith('self\n]'));
  const counted = `${source.slice(0, -'self\n]'.length)}alive := 0.\n`
    + '(1 to: cells elements size) do: [ :i | alive := alive + (cells elements at: i) ].\n^ alive\n]';
  return replaceOnce(counted, '| future env sum |', '| future env sum alive |');
}

// The grants for native method positions of one class. Reading and replacing
// are kept apart: a reader observes the methods, a separate writer replaces them.
function methodPositionGrants(imageId, classRef, ...selectors) {
  assert.ok(selectors.length > 0, 'name at least one method position');
  return {
    reader: [
      {operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, classRef.objectId)},
      ...selectors.map((selector) => ({operation: SMALLTALK_METHOD_READ_OPERATION,
        resource: smalltalkMethodPositionResource(imageId, classRef, selector)})),
    ],
    writer: [{operation: OBJECT_WRITE_OPERATION, resource: objectResource(imageId, classRef.objectId)}],
  };
}

// One edit through the authorized method position: the reader observes the
// method and the writer replaces it from that observation. Answers the
// observation, the replacement outcome, the reader for later reads, and each
// principal's grants beside the demands the seams actually made of it.
async function editMethodAtPosition({runtime, imageId, classRef, selector, source, principals}) {
  const grants = methodPositionGrants(imageId, classRef, selector);
  const reader = runtime.authority.issue({principal: principals.reader, grants: grants.reader});
  const writer = runtime.authority.issue({principal: principals.writer, grants: grants.writer});
  const demands = {reader: [], writer: []};
  const requireAs = (context, made) => (demand) => {
    runtime.authority.require(context, demand);
    made.push(demand);
  };
  const position = {images: runtime.images, imageId, classRef, selector};
  const read = () => authorizedReadSmalltalkMethodForUpdate({...position, require: requireAs(reader, demands.reader)});
  const observed = await read();
  const outcome = await authorizedReplaceSmalltalkMethod({...position, compilation: runtime.compilation, source,
    expectedVersionToken: observed.versionToken, require: requireAs(writer, demands.writer)});
  return {observed, outcome, read, grants, demands};
}

export {
  CANDIDATE,
  LIFE_BLINKER_RUN_SOURCE,
  LIFE_GLOBALS,
  LIFE_POPULATION_SOURCE,
  TARGET,
  authorRelease,
  createWorkingProject,
  declareLifeBlinkerTest,
  declareLifePopulationTest,
  editMethodAtPosition,
  guardedApproval,
  infrastructureRoots,
  installGuardedRelease,
  lifeBlinkerTestGrants,
  lifePopulationTestGrants,
  methodPositionGrants,
  populationAnsweringSource,
  replaceOnce,
};
