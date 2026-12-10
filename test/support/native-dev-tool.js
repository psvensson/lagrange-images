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
  createProjectTestCase,
  booleanValue,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  findSmalltalkGlobalNamespace,
  publishSmalltalkClassGlobals,
  textValue,
} from '../../src/runtime.js';
import {senderFor} from './life-m5-witness.js';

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

// Infrastructure roots of a native release: the kernel, the slot primitives and every global
// except the application's own. Selected by role, never by object contents or ids.
async function nativeInfrastructureRoots({images, imageId, standard, applicationGlobals}) {
  const namespace = await findSmalltalkGlobalNamespace({images, imageId});
  assert.ok(namespace, `${imageId} has a global namespace`);
  const application = new Set(applicationGlobals);
  const roots = new Map([
    ['infra/kernel', standard.kernel.ref],
    ...Object.entries(standard.protocols.instanceVariables).map(([name, ref]) => [`infra/primitive/${name}`, ref]),
  ]);
  for (const [name, ref] of namespace.entries) {
    if (!application.has(name)) roots.set(`infra/global/${name}`, ref);
  }
  return roots;
}

export {
  DEV_TOOL_CLASSES,
  DEV_TOOL_GLOBALS,
  DEV_TOOL_TEST_CASES,
  authorDevTool,
  declareDevToolTests,
  devToolClassKey,
  devToolTestKey,
  nativeInfrastructureRoots,
};
