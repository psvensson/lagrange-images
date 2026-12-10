// The first native development tool (bead lagrange-images-wsjb, ADR 0101 section 2).
//
// The tool is an ordinary Images Project. Its classes, its decisions and its own tests are
// native Symmetric Smalltalk, authored from source through the class-builder owner in the WASM
// lane. Every method keeps its typed declaration (`retainMethodDefinition`), so an installed copy
// stays readable and replaceable.
//
// Native code has no reflection or authority surface. A host client therefore reads Projects,
// classes, methods and test reports through the authorized host seams and hands each observation
// to the tool with ordinary message sends. The tool decides what is selected and counted, and it
// builds every summary and display Text. Nothing here computes an answer in JavaScript.
import assert from 'node:assert/strict';
import {
  OBJECT_READ_OPERATION,
  PROJECT_TEST_EXECUTE_OPERATION,
  addProjectMember,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createProject,
  createProjectTestCase,
  createRuntime,
  booleanValue,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  installSymmetricSmalltalkStandardImage,
  objectRef,
  objectResource,
  projectObjectId,
  projectTestEntryResource,
  publishSmalltalkClassGlobals,
  readProjectDescriptor,
  runProjectTests,
  textValue,
} from '../../src/runtime.js';
import {senderFor} from './life-m5-witness.js';
import {nativeInfrastructureRoots} from './native-guarded-install.js';

// A Project and its members, one observation at a time.
const DEV_PROJECT_VIEW = Object.freeze({
  instanceVariables: ['projectName', 'members'],
  methods: [
    {selector: 'initialize', source: '[ members := OrderedCollection new. ^ self ]'},
    {selector: 'projectName:', source: '[ :aText | projectName := aText. ^ self ]'},
    {selector: 'addMemberKey:role:', source: `[ :aKey :aRole |
      members add: (Association new key: aKey value: aRole).
      ^ self ]`},
    {selector: 'memberCount', source: '[ ^ members size ]'},
    {selector: 'keysForRole:', source: `[ :aRole |
      ^ (members select: [ :each | each value = aRole ]) collect: [ :each | each key ] ]`},
    {selector: 'countForRole:', source: '[ :aRole | ^ (self keysForRole: aRole) size ]'},
    // Roles in the order they were first observed.
    {selector: 'roles', source: `[ | roles |
      roles := OrderedCollection new.
      members do: [ :each | (roles includes: each value) ifFalse: [ roles add: each value ] ].
      ^ roles ]`},
    {selector: 'overview', source: `[ ^ Text streamContents: [ :stream | | separator |
      stream nextPutAll: 'Project '; nextPutAll: projectName; nextPutAll: ': '.
      members size printOn: stream base: 10.
      stream nextPutAll: ' members'.
      separator := '; '.
      self roles do: [ :role |
        stream nextPutAll: separator; nextPutAll: role; nextPutAll: ' '.
        (self countForRole: role) printOn: stream base: 10.
        separator := ', ' ] ] ]`},
  ],
});

// A class, its selectors, one selected method and that method's retained source.
// The tool refuses to attach source to a selector it was never told about.
const DEV_CLASS_VIEW = Object.freeze({
  instanceVariables: ['className', 'selectors', 'selected', 'found', 'source', 'sourceObserved'],
  methods: [
    {selector: 'initialize', source: `[
      selectors := OrderedCollection new.
      found := false.
      sourceObserved := false.
      ^ self ]`},
    {selector: 'className:', source: '[ :aText | className := aText. ^ self ]'},
    {selector: 'addSelector:', source: '[ :aText | selectors add: aText. ^ self ]'},
    {selector: 'selectorCount', source: '[ ^ selectors size ]'},
    {selector: 'select:', source: `[ :aText |
      selected := aText.
      found := selectors includes: aText.
      source := nil.
      sourceObserved := false.
      ^ found ]`},
    {selector: 'retainedSource:', source: `[ :aText |
      found ifFalse: [ ^ false ].
      source := aText.
      sourceObserved := true.
      ^ true ]`},
    {selector: 'noRetainedSource', source: `[
      found ifFalse: [ ^ false ].
      source := nil.
      sourceObserved := true.
      ^ true ]`},
    {selector: 'display', source: `[ ^ Text streamContents: [ :stream |
      stream nextPutAll: className.
      selected isNil
        ifTrue: [ stream nextPutAll: ': no selector selected' ]
        ifFalse: [
          stream nextPutAll: '>>'; nextPutAll: selected.
          found
            ifFalse: [ stream nextPutAll: ' is not a selector of '; nextPutAll: className ]
            ifTrue: [ sourceObserved
              ifFalse: [ stream nextPutAll: ' (source not observed)' ]
              ifTrue: [ source isNil
                ifTrue: [ stream nextPutAll: ' has no retained source' ]
                ifFalse: [ stream nextPutAll: '
'; nextPutAll: source ] ] ] ] ] ]`},
  ],
});

// Test results, one at a time. An empty summary is not "all passed".
const DEV_TEST_SUMMARY = Object.freeze({
  instanceVariables: ['results'],
  methods: [
    {selector: 'initialize', source: '[ results := OrderedCollection new. ^ self ]'},
    {selector: 'record:passed:', source: `[ :aName :aBoolean |
      results add: (Association new key: aName value: aBoolean).
      ^ self ]`},
    {selector: 'total', source: '[ ^ results size ]'},
    {selector: 'passed', source: '[ ^ (results select: [ :each | each value ]) size ]'},
    {selector: 'failed', source: '[ ^ self total - self passed ]'},
    {selector: 'allPassed', source: '[ ^ results isEmpty not and: [ self failed = 0 ] ]'},
    {selector: 'failedNames', source: `[
      ^ (results select: [ :each | each value not ]) collect: [ :each | each key ] ]`},
    {selector: 'summary', source: `[ ^ Text streamContents: [ :stream | | separator |
      self passed printOn: stream base: 10.
      stream nextPutAll: ' of '.
      self total printOn: stream base: 10.
      stream nextPutAll: ' passed'.
      separator := '; failed: '.
      self failedNames do: [ :each |
        stream nextPutAll: separator; nextPutAll: each.
        separator := ', ' ] ] ]`},
  ],
});

// The tool's own tests. Each answers a Text or a Boolean that its Project test case expects.
const DEV_TOOL_TESTS = Object.freeze({
  instanceVariables: [],
  methods: [
    {selector: 'demoProject', source: `[ | view |
      view := DevProjectView new.
      view projectName: 'demo'.
      view addMemberKey: 'class/A' role: 'code'.
      view addMemberKey: 'state/a' role: 'data'.
      view addMemberKey: 'class/B' role: 'code'.
      ^ view ]`},
    {selector: 'demoClass', source: `[ | view |
      view := DevClassView new.
      view className: 'Demo'.
      view addSelector: 'answer'.
      view addSelector: 'other'.
      ^ view ]`},
    {selector: 'testProjectOverview', source: '[ ^ self demoProject overview ]'},
    {selector: 'testRoleKeys', source: `[ | view keys |
      view := self demoProject.
      keys := view keysForRole: 'code'.
      ^ (keys size = 2) and: [ (keys first = 'class/A') and: [ (keys last = 'class/B')
        and: [ ((view countForRole: 'note') = 0) and: [ view memberCount = 3 ] ] ] ] ]`},
    {selector: 'testClassDisplay', source: `[ | view |
      view := self demoClass.
      (view select: 'answer') ifFalse: [ ^ 'answer was not selected' ].
      view retainedSource: '[ ^ 42 ]'.
      ^ view display ]`},
    {selector: 'testMissingSelector', source: `[ | view |
      view := self demoClass.
      (view select: 'missing') ifTrue: [ ^ 'missing was selected' ].
      (view retainedSource: '[ ^ 0 ]') ifTrue: [ ^ 'source was attached' ].
      ^ view display ]`},
    {selector: 'testSummary', source: `[ | summary |
      summary := DevTestSummary new.
      summary record: 'one' passed: true.
      summary record: 'two' passed: false.
      summary record: 'three' passed: true.
      ^ summary summary ]`},
    {selector: 'testAllPassed', source: `[ | summary |
      summary := DevTestSummary new.
      summary allPassed ifTrue: [ ^ false ].
      summary record: 'one' passed: true.
      summary allPassed ifFalse: [ ^ false ].
      summary record: 'two' passed: false.
      ^ summary allPassed not and: [ summary failed = 1 ] ]`},
  ],
});

const DEV_TOOL_CLASSES = Object.freeze({
  DevProjectView: DEV_PROJECT_VIEW,
  DevClassView: DEV_CLASS_VIEW,
  DevTestSummary: DEV_TEST_SUMMARY,
  DevToolTests: DEV_TOOL_TESTS,
});

const DEV_TOOL_GLOBALS = Object.freeze(Object.keys(DEV_TOOL_CLASSES));

// Expected answers are Values, never the runner's "no expectation" sentinel: that sentinel is
// a ref to a fixed object id, and a release remints every application record id.
const DEV_TOOL_TEST_CASES = Object.freeze([
  {testId: 'project-overview', selector: 'testProjectOverview',
    expected: textValue('Project demo: 3 members; code 2, data 1')},
  {testId: 'project-role-keys', selector: 'testRoleKeys', expected: booleanValue(true)},
  {testId: 'class-display', selector: 'testClassDisplay', expected: textValue('Demo>>answer\n[ ^ 42 ]')},
  {testId: 'class-missing-selector', selector: 'testMissingSelector',
    expected: textValue('Demo>>missing is not a selector of Demo')},
  {testId: 'summary-text', selector: 'testSummary', expected: textValue('2 of 3 passed; failed: two')},
  {testId: 'summary-all-passed', selector: 'testAllPassed', expected: booleanValue(true)},
].map(Object.freeze));

const devToolClassKey = (name) => `tool/class/${name}`;
const devToolTestKey = (testId) => `tool/test/${testId}`;

// The tool's installed classes, by name, as refs in `imageId`: the installation's own Image or
// an Image fork of it, where every member keeps its object id.
function devToolClassesIn(installation, imageId = installation.targetImageId) {
  const at = new Map(installation.members.map(({key, target}) => [key, target]));
  return Object.freeze(Object.fromEntries(Object.keys(DEV_TOOL_CLASSES).map((name) => {
    const target = at.get(devToolClassKey(name));
    assert.ok(target, `the installation names ${name}`);
    return [name, objectRef(imageId, target.objectId)];
  })));
}

// Author the tool's classes in an Image that already holds the standard image. Classes first,
// then their globals, then methods, because DevToolTests names the other three classes.
async function authorDevTool({runtime, imageId}) {
  const {images, compilation} = runtime;
  const classes = new Map();
  for (const [name, {instanceVariables}] of Object.entries(DEV_TOOL_CLASSES)) {
    const {classRef} = await ensureClassFromDeclaration({images, imageId, name, instanceVariables});
    classes.set(name, classRef);
  }
  await publishSmalltalkClassGlobals({images, imageId, names: [...DEV_TOOL_GLOBALS]});
  for (const [name, {methods}] of Object.entries(DEV_TOOL_CLASSES)) {
    await defineMethodsFromSource({
      images, compilation, imageId, classRef: classes.get(name), lane: 'wasm',
      methods: methods.map((method) => ({...method, retainMethodDefinition: true})),
    });
  }
  return classes;
}

// Declare the tool's tests as `test` members of a Project, all against one test receiver.
async function declareDevToolTests({runtime, imageId, projectId, testsClass}) {
  const receiver = await senderFor(runtime, imageId)(testsClass, 'new');
  for (const {testId, selector, expected} of DEV_TOOL_TEST_CASES) {
    await createProjectTestCase({
      images: runtime.images, imageId, projectId, testId, name: testId, target: receiver,
      selector, expected, memberKey: devToolTestKey(testId),
    });
  }
  return receiver;
}

// The slot in which a v2 Project test case declares its receiver (ADR 0103).
const TEST_CASE_V2_TARGET_SLOT = 'project-test-v2-target';

// The exact grants the authorized Project test runner demands to run the tool tests `tests`
// ({testId, selector}) of Project `projectId` in `imageId` (ADR 0104): discover the Project,
// inspect each test case, and execute each entry, its selector sent to the receiver its test case
// declares. A release remints the test cases and their receiver, so the host finds each test case
// through the Project's member and reads the receiver from that record. The selector comes from
// the declaration in `tests`, not from the record.
async function devToolTestGrants({images, imageId, projectId, tests}) {
  const {members} = await readProjectDescriptor({images, imageId, projectId});
  const targets = new Map(members.map(({key, target}) => [key, target]));
  const grants = [{operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, projectObjectId(projectId))}];
  for (const {testId, selector} of tests) {
    const testCase = targets.get(devToolTestKey(testId));
    assert.ok(testCase, `the Project names the test ${testId}`);
    const receiver = (await images.getObject(imageId, testCase.objectId))?.slots?.[TEST_CASE_V2_TARGET_SLOT];
    assert.equal(typeof receiver?.objectId, 'string', `the test case ${testId} declares a receiver`);
    grants.push(
      {operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, testCase.objectId)},
      {operation: PROJECT_TEST_EXECUTE_OPERATION, resource: projectTestEntryResource({kind: 'send',
        receiver: objectRef(imageId, receiver.objectId), languageId: 'symmetric-smalltalk', selector})},
    );
  }
  return grants;
}

const DEV_TOOL_AUTHOR = 'dev-tool-authoring';
const DEV_TOOL_PROJECT = 'native-dev-tool';
const DEV_TOOL_TEST_KEYS = Object.freeze(DEV_TOOL_TEST_CASES.map(({testId}) => devToolTestKey(testId)).sort());

// A Project test report as {member key: status}.
function projectTestOutcomes(report) {
  return Object.fromEntries(report.results.map(({key, status}) => [key, status]));
}

// The authoring Image: author the tool, run its own tests there, then capture the Project as a
// closed release. Answers the release and its material as one JSON wire string.
async function authorDevToolRelease() {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    await images.createImage({id: DEV_TOOL_AUTHOR});
    const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId: DEV_TOOL_AUTHOR, lane: 'wasm'});
    const classes = await authorDevTool({runtime, imageId: DEV_TOOL_AUTHOR});
    await createProject({images, imageId: DEV_TOOL_AUTHOR, projectId: DEV_TOOL_PROJECT, name: 'Native development tool'});
    for (const [name, target] of classes) {
      await addProjectMember({images, imageId: DEV_TOOL_AUTHOR, projectId: DEV_TOOL_PROJECT, key: devToolClassKey(name), role: 'code', target});
    }
    await declareDevToolTests({runtime, imageId: DEV_TOOL_AUTHOR, projectId: DEV_TOOL_PROJECT, testsClass: classes.get('DevToolTests')});
    const report = await runProjectTests({runtime, imageId: DEV_TOOL_AUTHOR, projectId: DEV_TOOL_PROJECT});
    assert.deepEqual(projectTestOutcomes(report), Object.fromEntries(DEV_TOOL_TEST_KEYS.map((key) => [key, 'passed'])));

    const infrastructure = await nativeInfrastructureRoots({images, imageId: DEV_TOOL_AUTHOR, standard, applicationGlobals: DEV_TOOL_GLOBALS});
    for (const [key, target] of infrastructure) {
      await addProjectMember({images, imageId: DEV_TOOL_AUTHOR, projectId: DEV_TOOL_PROJECT, key, role: 'code', target});
    }
    const descriptor = await readProjectDescriptor({images, imageId: DEV_TOOL_AUTHOR, projectId: DEV_TOOL_PROJECT});
    const {release, material} = await captureCurrentGraphProjectRelease({
      images, projectImageId: DEV_TOOL_AUTHOR, projectId: DEV_TOOL_PROJECT,
      profile: createDeploymentProfile({project: descriptor, profileId: 'native', members: descriptor.members.map(({key}) => key)}),
    });
    assert.deepEqual(material.bundle.externals, {});
    // The test cases and their receiver travel as ordinary release members.
    assert.deepEqual(release.members.filter(({role}) => role === 'test').map(({key}) => key).sort(), DEV_TOOL_TEST_KEYS);
    return JSON.stringify({release, material});
  } finally {
    await runtime.close();
  }
}

export {
  DEV_TOOL_CLASSES,
  DEV_TOOL_GLOBALS,
  DEV_TOOL_TEST_CASES,
  DEV_TOOL_TEST_KEYS,
  authorDevTool,
  authorDevToolRelease,
  declareDevToolTests,
  devToolClassKey,
  devToolClassesIn,
  devToolTestGrants,
  devToolTestKey,
  projectTestOutcomes,
};
