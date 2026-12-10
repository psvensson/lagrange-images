import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import './ensure-node-crypto.test-helper.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

import {
  AuthorityError,
  LagrangeBackend,
  NEUTRAL_EXPRESSION_V0,
  OBJECT_READ_OPERATION,
  PROJECT_GRAPH_V1,
  PROJECT_MEMBER_ROLES,
  PROJECT_TEST_CASE_SHAPE_ID,
  PROJECT_TEST_REPORT_V1,
  addProjectMember,
  addProjectNamespaceMember,
  addRelatedProjectMember,
  addSubprojectMember,
  authorizedResolveNestedProjectGraph,
  authorizedRunProjectTests,
  booleanValue,
  canonicalizeValue,
  captureCurrentGraphProjectRelease,
  classifyProjectMembers,
  commonLispFunctionBindingId,
  createDeploymentProfile,
  createNamespace,
  createProject,
  createProjectNote,
  createProjectTestCase,
  createProjectWorkItem,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  evaluateSymmetricSmalltalkBlock,
  installCommonLispProgram,
  installCommonLispRuntime,
  installManagedProjectRelease,
  integerValue,
  isObjectRef,
  listProjectWorkItems,
  objectRef,
  objectResource,
  projectObjectId,
  projectTestCaseObjectId,
  publishSmalltalkClassGlobals,
  readProjectDescriptor,
  readProjectNote,
  readProjectWorkItem,
  resolveNestedProjectGraph,
  runProjectTests,
  textValue,
  updateProjectWorkItem,
} from '../src/runtime.js';

async function withRuntime(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

test('Project member conventions: code + notes + tests + data + work items with durable CRUD and classification', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'proj-conv-1';
    await runtime.images.createImage({id: imageId, name: 'Conventions Image'});
    await installCommonLispRuntime({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId,
      lane: 'neutral',
    });

    const ns = await createNamespace({
      images: runtime.images,
      imageId,
      namespaceId: 'ns-conv-1',
    });
    await createProject({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
      name: 'Alpha Project',
      version: '0.1.0',
      namespace: ns,
    });

    // 1. Add a code member and a data member
    const classInstalled = await ensureClassFromDeclaration({
      images: runtime.images,
      imageId,
      name: 'AlphaCalc',
      instanceVariables: ['base'],
    });
    await addProjectMember({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
      key: 'class/AlphaCalc',
      role: PROJECT_MEMBER_ROLES.CODE,
      target: classInstalled.classRef,
    });

    await runtime.images.putShape(imageId, {
      id: 'data-config-shape',
      slots: [{id: 'base', name: 'base'}],
    });
    await runtime.images.putObject(imageId, {
      id: 'data-config-1',
      shape: objectRef(imageId, 'data-config-shape'),
      behavior: null,
      slots: {base: integerValue(100n)},
    });
    const dataRef = objectRef(imageId, 'data-config-1');
    await addProjectMember({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
      key: 'data/config',
      role: PROJECT_MEMBER_ROLES.DATA,
      target: dataRef,
    });

    // 2. Create durable in-image Note
    const note = await createProjectNote({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
      noteId: 'arch-1',
      title: 'Architecture Decision',
      body: 'Keep state inside the image graph.',
      tags: ['architecture', 'persistence'],
    });
    assert.equal(note.noteId, 'arch-1');
    assert.deepEqual(note.tags, ['architecture', 'persistence']);

    const readBackNote = await readProjectNote({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
      noteId: 'arch-1',
    });
    assert.equal(readBackNote.title, 'Architecture Decision');
    assert.equal(readBackNote.body, 'Keep state inside the image graph.');
    assert.deepEqual(readBackNote.tags, ['architecture', 'persistence']);

    // 3. Create & update durable in-image Work Items linked to code/note/data targets
    const wi1 = await createProjectWorkItem({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
      workItemId: 'wi-101',
      title: 'Implement offset calculation',
      description: 'Add offset method to AlphaCalc',
      status: 'open',
      priority: 1,
      assignee: 'alice',
      relatedTargets: [classInstalled.classRef, note.target],
    });
    assert.equal(wi1.status, 'open');
    assert.equal(wi1.priority, 1);
    assert.equal(wi1.relatedTargets.length, 2);

    await createProjectWorkItem({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
      workItemId: 'wi-102',
      title: 'Verify data config defaults',
      status: 'in_progress',
      priority: 0,
      assignee: 'bob',
      relatedTargets: [dataRef],
    });

    const updatedWi1 = await updateProjectWorkItem({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
      workItemId: 'wi-101',
      status: 'completed',
      description: 'Completed and verified in image.',
    });
    assert.equal(updatedWi1.status, 'completed');
    assert.equal(updatedWi1.description, 'Completed and verified in image.');

    const allWorkItems = await listProjectWorkItems({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
    });
    // Sorted by priority ascending (wi-102 priority 0 before wi-101 priority 1)
    assert.deepEqual(
      allWorkItems.map((item) => item.workItemId),
      ['wi-102', 'wi-101'],
    );

    const completedItems = await listProjectWorkItems({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
      status: 'completed',
    });
    assert.deepEqual(
      completedItems.map((item) => item.workItemId),
      ['wi-101'],
    );

    // 4. Classify Project members by convention role
    const descriptor = await readProjectDescriptor({
      images: runtime.images,
      imageId,
      projectId: 'alpha',
    });
    const classified = classifyProjectMembers(descriptor);
    assert.equal(classified.code.length, 1);
    assert.equal(classified.data.length, 1);
    assert.equal(classified.notes.length, 1);
    assert.equal(classified.workItems.length, 2);
  });
});

test('Nested / related Projects and namespace conventions resolve topological hierarchy and detect cycles safely', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'proj-graph-1';
    await runtime.images.createImage({id: imageId, name: 'Project Graph Image'});
    await installCommonLispRuntime({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId,
      lane: 'neutral',
    });

    const nsRoot = await createNamespace({
      images: runtime.images,
      imageId,
      namespaceId: 'ns-root',
    });
    const nsExtra = await createNamespace({
      images: runtime.images,
      imageId,
      namespaceId: 'ns-extra',
    });
    const nsChild = await createNamespace({
      images: runtime.images,
      imageId,
      namespaceId: 'ns-child',
    });

    await createProject({
      images: runtime.images,
      imageId,
      projectId: 'root-app',
      name: 'Root App',
      namespace: nsRoot,
    });
    await createProject({
      images: runtime.images,
      imageId,
      projectId: 'sub-core',
      name: 'Subproject Core',
      namespace: nsChild,
    });
    await createProject({
      images: runtime.images,
      imageId,
      projectId: 'related-tools',
      name: 'Related Tools',
    });

    await addProjectNamespaceMember({
      images: runtime.images,
      imageId,
      projectId: 'root-app',
      namespaceRef: nsExtra,
      name: 'ExtraNS',
    });
    await addSubprojectMember({
      images: runtime.images,
      imageId,
      projectId: 'root-app',
      subprojectId: 'sub-core',
    });
    await addRelatedProjectMember({
      images: runtime.images,
      imageId,
      projectId: 'root-app',
      relatedProjectId: 'related-tools',
    });
    // Create a cycle from sub-core back to root-app to prove cycle resistance
    await addSubprojectMember({
      images: runtime.images,
      imageId,
      projectId: 'sub-core',
      subprojectId: 'root-app',
    });

    const graph = await resolveNestedProjectGraph({
      images: runtime.images,
      imageId,
      projectId: 'root-app',
      includeRelated: true,
    });
    assert.equal(graph.format, PROJECT_GRAPH_V1);
    // Leaf projects appear before parent in post-order topological sort (sorted by member key)
    assert.deepEqual(
      graph.projects.map((p) => p.projectId),
      ['related-tools', 'sub-core', 'root-app'],
    );
    assert.equal(graph.subprojectEdges.length, 2);
    assert.equal(graph.relatedProjectEdges.length, 1);
    assert.equal(graph.namespaces.length, 3); // RootNS, ExtraNS, ChildNS
    assert.equal(graph.cycles.length, 1);
    assert.equal(graph.cycles[0].projectId, 'root-app');

    const withoutRelated = await resolveNestedProjectGraph({
      images: runtime.images,
      imageId,
      projectId: 'root-app',
      includeRelated: false,
    });
    assert.deepEqual(
      withoutRelated.projects.map((p) => p.projectId),
      ['sub-core', 'root-app'],
    );
  });
});

test('In-image polyglot Project test runner executes Smalltalk and Common Lisp tests across subprojects and isolates failures', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'proj-test-runner-1';
    await runtime.images.createImage({id: imageId, name: 'Test Runner Image'});
    const cl = await installCommonLispRuntime({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId,
      lane: 'neutral',
    });

    await createProject({
      images: runtime.images,
      imageId,
      projectId: 'parent-suite',
      name: 'Parent Suite',
    });
    await createProject({
      images: runtime.images,
      imageId,
      projectId: 'child-suite',
      name: 'Child Suite',
    });
    await addSubprojectMember({
      images: runtime.images,
      imageId,
      projectId: 'parent-suite',
      subprojectId: 'child-suite',
    });

    // 1. Install a Smalltalk class & receiver with passing and failing test selectors
    const {classRef: mathSuiteClassRef} = await ensureClassFromDeclaration({
      images: runtime.images,
      imageId,
      name: 'MathSuite',
      instanceVariables: ['seed'],
    });
    await defineMethodsFromSource({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId,
      lane: 'neutral',
      classRef: mathSuiteClassRef,
      methods: [
        {selector: 'seed:', source: '[ :v | seed := v. ^self ]'},
        {selector: 'testAdd', source: '[ ^seed + 8 ]'},
        {selector: 'testFalse', source: '[ ^false ]'},
      ],
    });
    await publishSmalltalkClassGlobals({
      images: runtime.images,
      imageId,
      names: ['MathSuite'],
    });

    const suiteReceiver = await evaluateSymmetricSmalltalkBlock({
      runtime,
      imageId,
      source: '[ | s | s := MathSuite new. s seed: 34. s ]',
    });

    // Register passing Smalltalk test case with expected value 42
    await createProjectTestCase({
      images: runtime.images,
      imageId,
      projectId: 'parent-suite',
      testId: 'st-add-42',
      name: 'Smalltalk seed + 8 equals 42',
      target: suiteReceiver,
      languageId: 'symmetric-smalltalk',
      selector: 'testAdd',
      expected: integerValue(42n),
    });

    // Register failing Smalltalk test case (returns false)
    await createProjectTestCase({
      images: runtime.images,
      imageId,
      projectId: 'parent-suite',
      testId: 'st-intentional-fail',
      name: 'Smalltalk boolean false failure',
      target: suiteReceiver,
      languageId: 'symmetric-smalltalk',
      selector: 'testFalse',
    });

    // Register throwing Smalltalk test case (unknown selector triggers runtime error)
    await createProjectTestCase({
      images: runtime.images,
      imageId,
      projectId: 'parent-suite',
      testId: 'st-throwing-selector',
      name: 'Smalltalk missing selector error',
      target: suiteReceiver,
      languageId: 'symmetric-smalltalk',
      selector: 'nonExistentSelector',
    });

    // 2. Define a Common Lisp function and register its binding as a test in `child-suite`
    await installCommonLispProgram({
      images: runtime.images,
      compilation: runtime.compilation,
      runtime,
      imageId,
      lane: 'neutral',
      source: '(defun verify-lisp-math () (= (* 6 7) 42))',
    });
    const clBindingRef = objectRef(imageId, commonLispFunctionBindingId('VERIFY-LISP-MATH'));

    await createProjectTestCase({
      images: runtime.images,
      imageId,
      projectId: 'child-suite',
      testId: 'cl-math-check',
      name: 'Common Lisp (* 6 7) == 42',
      target: clBindingRef,
      languageId: 'common-lisp',
      expected: cl.t,
    });

    // Run tests including subprojects: should run child-suite (1 pass) + parent-suite (1 pass, 2 fails)
    const report = await runProjectTests({
      runtime,
      imageId,
      projectId: 'parent-suite',
      includeSubprojects: true,
    });

    assert.equal(report.format, PROJECT_TEST_REPORT_V1);
    assert.equal(report.totalCount, 4);
    assert.equal(report.passedCount, 2);
    assert.equal(report.failedCount, 2);
    assert.equal(report.passed, false);

    const byKey = Object.fromEntries(report.results.map((r) => [r.key, r]));
    assert.equal(byKey['test/cl-math-check'].status, 'passed');
    assert.equal(byKey['test/st-add-42'].status, 'passed');
    assert.equal(byKey['test/st-intentional-fail'].status, 'failed');
    assert.match(byKey['test/st-intentional-fail'].error, /falsy outcome/);
    assert.equal(byKey['test/st-throwing-selector'].status, 'failed');
    assert.ok(byKey['test/st-throwing-selector'].error.length > 0);

    // Run filtered to only the passing tests -> report.passed === true
    const passingOnlyReport = await runProjectTests({
      runtime,
      imageId,
      projectId: 'parent-suite',
      includeSubprojects: true,
      filterKeys: ['test/cl-math-check', 'test/st-add-42'],
    });
    assert.equal(passingOnlyReport.passed, true);
    assert.equal(passingOnlyReport.totalCount, 2);
    assert.equal(passingOnlyReport.passedCount, 2);
    assert.equal(passingOnlyReport.failedCount, 0);
  });
});

// --- Test expectations across release, reopen and a second release (bead lagrange-images-dcsi, ADR 0103) ---
//
// A release remints every record id (ADR 0074). These tests author test cases in one
// Image and capture them as a closed graph release. They install it into a second Image and
// build a working Project there from the installed members. Then they close the durable
// runtime and reopen it. Last, they capture a release from the installed Image and install
// it into a third. The same tests run at each of these four moments.
//
// The no-expectation witness was red before ADR 0103. A v1 test case stored "no
// expectation" as a ref to a fixed-id marker. After install that ref named a reminted copy,
// and the copy looked exactly like the genuine expected ref to an empty object below. A v2
// test case states it in its own canonical Boolean slot, which a release keeps.

const EXPECT_AUTHOR = 'proj-test-expect-author';
const EXPECT_TARGET = 'proj-test-expect-target';
const EXPECT_SECOND = 'proj-test-expect-second';
const EXPECT_PROJECT = 'expect-suite';

// The durable v2 slot ids, pinned as fixed vectors. Stored and released records depend on
// them, so the test spells them out instead of reading a product constant.
const V2_SLOT = Object.freeze({
  testId: 'project-test-v2-test-id',
  name: 'project-test-v2-name',
  target: 'project-test-v2-target',
  languageId: 'project-test-v2-language-id',
  selector: 'project-test-v2-selector',
  hasExpected: 'project-test-v2-has-expected',
  expected: 'project-test-v2-expected',
});

// How the v1 writer stored a test case before ADR 0103. The product no longer writes v1,
// so the legacy fixture writes these records itself, exactly as that writer did.
const V1 = Object.freeze({
  shapeId: 'lagrange-project/test-case/v1',
  noneShapeId: 'lagrange-project/test-none-shape/v1',
  noneId: 'lagrange-project/test-none/v1',
  slot: Object.freeze({
    testId: 'project-test-id',
    name: 'project-test-name',
    target: 'project-test-target',
    languageId: 'project-test-language-id',
    selector: 'project-test-selector',
    expected: 'project-test-expected',
  }),
});

const sortedKeys = (object) => Object.keys(object).sort();
const V2_SLOT_IDS = Object.values(V2_SLOT).sort();
const V1_SLOT_IDS = Object.values(V1.slot).sort();

// A neutral Block that answers `body`, with its own lexical environment.
async function putAnswerBlock(images, name, body, bindings = {}) {
  const code = await images.putCodeArtifact(EXPECT_AUTHOR, {
    id: `${EXPECT_PROJECT}/${name}/code`,
    representation: NEUTRAL_EXPRESSION_V0,
    content: textValue(JSON.stringify({parameters: 0, body})),
  });
  const environment = await images.putLexicalEnvironment(EXPECT_AUTHOR, {
    id: `${EXPECT_PROJECT}/${name}/env`,
    bindings,
  });
  const block = await images.putBlock(EXPECT_AUTHOR, {
    id: `${EXPECT_PROJECT}/${name}/block`,
    code: objectRef(EXPECT_AUTHOR, code.id),
    environment: objectRef(EXPECT_AUTHOR, environment.id),
  });
  return objectRef(EXPECT_AUTHOR, block.id);
}

async function addTestMember(images, testId, objectId) {
  await addProjectMember({
    images,
    imageId: EXPECT_AUTHOR,
    projectId: EXPECT_PROJECT,
    key: `test/${testId}`,
    role: PROJECT_MEMBER_ROLES.TEST,
    target: objectRef(EXPECT_AUTHOR, objectId),
  });
}

// Writes a legacy v1 test case as the v1 writer did, including its fixed-id marker.
async function putLegacyV1TestCase(images, {testId, target, expected = null}) {
  if (!(await images.getShape(EXPECT_AUTHOR, V1.shapeId))) {
    await images.putShape(EXPECT_AUTHOR, {id: V1.noneShapeId, slots: []});
    await images.putObject(EXPECT_AUTHOR, {
      id: V1.noneId,
      shape: objectRef(EXPECT_AUTHOR, V1.noneShapeId),
      behavior: null,
      slots: {},
      metadata: {project: 'test-none'},
    });
    await images.putShape(EXPECT_AUTHOR, {
      id: V1.shapeId,
      slots: Object.entries(V1.slot).map(([name, id]) => ({id, name})),
    });
  }
  const id = projectTestCaseObjectId(EXPECT_PROJECT, testId);
  await images.putObject(EXPECT_AUTHOR, {
    id,
    shape: objectRef(EXPECT_AUTHOR, V1.shapeId),
    behavior: null,
    slots: {
      [V1.slot.testId]: textValue(testId),
      [V1.slot.name]: textValue(testId),
      [V1.slot.target]: target,
      [V1.slot.languageId]: textValue('lagrange-neutral'),
      [V1.slot.selector]: textValue(''),
      [V1.slot.expected]: expected ?? objectRef(EXPECT_AUTHOR, V1.noneId),
    },
    metadata: {project: 'test-case'},
  });
  await addTestMember(images, testId, id);
}

// The slots of a v2 declaration, for the records createProjectTestCase never writes.
function v2Slots({testId, target, hasExpected, expected}) {
  return {
    [V2_SLOT.testId]: textValue(testId),
    [V2_SLOT.name]: textValue(testId),
    [V2_SLOT.target]: target,
    [V2_SLOT.languageId]: textValue('lagrange-neutral'),
    [V2_SLOT.selector]: textValue(''),
    [V2_SLOT.hasExpected]: hasExpected,
    [V2_SLOT.expected]: expected,
  };
}

async function putRawTestCase(images, {testId, shapeId, slots}) {
  const id = projectTestCaseObjectId(EXPECT_PROJECT, testId);
  await images.putObject(EXPECT_AUTHOR, {
    id,
    shape: objectRef(EXPECT_AUTHOR, shapeId),
    behavior: null,
    slots,
    metadata: {project: 'test-case'},
  });
  await addTestMember(images, testId, id);
}

// --- The frozen v1 runner (older-reader compatibility) ---
//
// A faithful extraction of how `executeSingleTestTarget` in src/project/conventions.js
// decided a test member before ADR 0103 (main at fc6dd95, its cases 1-4 in order). It is not
// product code. It stands for an older runtime that reads an Image this runtime wrote. Do not
// update it when the product changes.
function frozenV1Recognize(record) {
  if (
    record.kind === 'object'
    && (record.shape?.objectId === V1.shapeId || record.slots?.[V1.slot.target] !== undefined)
  ) {
    return 'v1 test case';
  }
  if (record.kind === 'block') return 'block';
  const bound = record.slots?.['global-binding-value'] ?? record.slots?.value;
  if (record.kind === 'object' && isObjectRef(bound)) return 'global binding';
  if (record.kind === 'object') return 'receiver';
  return 'unsupported';
}

async function frozenV1Decide(runtime, ref, languageId, defaultSelector) {
  const {images, invocations, executor} = runtime;
  const send = async (lang, receiver, selector) => executor.execute(await invocations.sendMessage(
    {languageId: lang, receiver, message: textValue(selector), arguments: []},
    {dispatchImage: receiver.imageId},
  ));
  const falsy = (value) => (value?.kind === 'boolean' && value.value === false)
    || (isObjectRef(value) && (value.objectId === 'smalltalk/false' || value.objectId === 'smalltalk/nil'));
  const same = (a, b) => JSON.stringify(canonicalizeValue(a)) === JSON.stringify(canonicalizeValue(b));
  const record = await images.getRecord(ref.imageId, ref.objectId);
  switch (frozenV1Recognize(record)) {
    case 'v1 test case': {
      const raw = record.slots[V1.slot.expected];
      const hasExpected = raw && !(isObjectRef(raw) && raw.objectId === V1.noneId);
      const lang = record.slots[V1.slot.languageId]?.value || languageId;
      const selector = record.slots[V1.slot.selector]?.value || '';
      const inner = record.slots[V1.slot.target];
      const actual = selector.length > 0
        ? await send(lang, inner, selector)
        : (await frozenV1Decide(runtime, inner, lang, defaultSelector)).actual;
      return {actual, passed: hasExpected ? same(actual, raw) : !falsy(actual)};
    }
    case 'block': {
      const actual = await executor.execute(await invocations.invokeBlock(ref, []));
      return {actual, passed: !falsy(actual)};
    }
    case 'global binding':
      return frozenV1Decide(runtime, record.slots?.['global-binding-value'] ?? record.slots?.value, languageId, defaultSelector);
    case 'receiver': {
      const actual = await send(languageId, ref, defaultSelector);
      return {actual, passed: !falsy(actual)};
    }
    default:
      throw new TypeError(`unsupported test target kind ${JSON.stringify(record.kind)} at ${ref.objectId}`);
  }
}

// The older runner's report status for one member, with its own runner defaults. Its
// `runProjectTests` reported any thrown member as failed.
async function frozenV1RunnerOutcome(runtime, ref) {
  const record = await runtime.images.getRecord(ref.imageId, ref.objectId);
  const recognizedAs = frozenV1Recognize(record);
  try {
    const {passed} = await frozenV1Decide(runtime, ref, 'symmetric-smalltalk', 'run');
    return {recognizedAs, status: passed ? 'passed' : 'failed', error: null};
  } catch (error) {
    return {recognizedAs, status: 'failed', error: error?.message ?? String(error)};
  }
}

// --- The expectation suite ---

// Declared through createProjectTestCase, so written as v2.
const DECLARED_KEYS = [
  'test/none-true', 'test/none-false', 'test/bool-false', 'test/bool-mismatch', 'test/bool',
  'test/int', 'test/int-mismatch', 'test/text', 'test/text-mismatch', 'test/ref',
  'test/ref-mismatch', 'test/self', 'test/self-mismatch', 'test/legacy-redeclared',
];
const LEGACY_KEYS = ['test/legacy-none-true', 'test/legacy-none-false', 'test/legacy-int', 'test/legacy-ref'];
const MALFORMED = Object.freeze({
  'test/malformed-has-expected-text': /hasExpected must be a canonical boolean Value/,
  'test/malformed-has-expected-integer': /hasExpected must be a canonical boolean Value/,
  'test/malformed-contradictory': /hasExpected is false, so expected must hold the filler Boolean false/,
  'test/malformed-filler-ref': /hasExpected is false, so expected must hold the filler Boolean false/,
  'test/malformed-missing-slot': /slot layout is not v2; missing: project-test-v2-has-expected; extra: -/,
  'test/malformed-mixed-layout': /slot layout is not v2; missing: -; extra: project-test-target/,
});

async function authorExpectationSuite(images) {
  await images.createImage({id: EXPECT_AUTHOR, name: 'Expectation author'});
  await createProject({images, imageId: EXPECT_AUTHOR, projectId: EXPECT_PROJECT, name: 'Expectations'});

  // A genuine expected ref. It is built exactly like the v1 no-expectation marker: an
  // empty Shape, no behavior, no slots. Only the user's intent tells them apart.
  await images.putShape(EXPECT_AUTHOR, {id: `${EXPECT_PROJECT}/marker-shape`, slots: []});
  await images.putObject(EXPECT_AUTHOR, {
    id: `${EXPECT_PROJECT}/marker`,
    shape: objectRef(EXPECT_AUTHOR, `${EXPECT_PROJECT}/marker-shape`),
    behavior: null,
    slots: {},
  });
  const marker = objectRef(EXPECT_AUTHOR, `${EXPECT_PROJECT}/marker`);

  const literal = (value) => ({op: 'literal', value});
  const answerTrue = await putAnswerBlock(images, 'answer-true', literal(booleanValue(true)));
  const answerFalse = await putAnswerBlock(images, 'answer-false', literal(booleanValue(false)));
  const answer42 = await putAnswerBlock(images, 'answer-42', literal(integerValue(42n)));
  const answerText = await putAnswerBlock(images, 'answer-text', literal(textValue('ok')));
  const answerMarker = await putAnswerBlock(
    images,
    'answer-marker',
    {op: 'binding', id: 'marker-binding'},
    {'marker-binding': {name: 'marker', value: marker}},
  );

  // A genuine expected ref to the test case itself. Its Block answers that same ref.
  const selfRef = objectRef(EXPECT_AUTHOR, projectTestCaseObjectId(EXPECT_PROJECT, 'self'));
  const selfMismatchRef = objectRef(EXPECT_AUTHOR, projectTestCaseObjectId(EXPECT_PROJECT, 'self-mismatch'));
  const answerSelf = objectRef(EXPECT_AUTHOR, `${EXPECT_PROJECT}/answer-self/block`);

  const cases = [
    {testId: 'none-true', target: answerTrue},
    {testId: 'none-false', target: answerFalse},
    {testId: 'bool-false', target: answerFalse, expected: booleanValue(false)},
    {testId: 'bool-mismatch', target: answerTrue, expected: booleanValue(false)},
    {testId: 'bool', target: answerTrue, expected: booleanValue(true)},
    {testId: 'int', target: answer42, expected: integerValue(42n)},
    {testId: 'int-mismatch', target: answer42, expected: integerValue(41n)},
    {testId: 'text', target: answerText, expected: textValue('ok')},
    {testId: 'text-mismatch', target: answerText, expected: textValue('no')},
    {testId: 'ref', target: answerMarker, expected: marker},
    {testId: 'ref-mismatch', target: answerTrue, expected: marker},
    {testId: 'self', target: answerSelf, expected: selfRef},
    {testId: 'self-mismatch', target: answerTrue, expected: selfMismatchRef},
  ];
  for (const {testId, target, expected} of cases) {
    // eslint-disable-next-line no-await-in-loop
    await createProjectTestCase({
      images,
      imageId: EXPECT_AUTHOR,
      projectId: EXPECT_PROJECT,
      testId,
      target,
      languageId: 'lagrange-neutral',
      ...(expected === undefined ? {} : {expected}),
    });
  }
  // The self test case exists, so its Block can bind a ref to it.
  assert.deepEqual(
    await putAnswerBlock(images, 'answer-self', {op: 'binding', id: 'self-binding'}, {
      'self-binding': {name: 'testCase', value: selfRef},
    }),
    answerSelf,
  );

  // Legacy v1 test cases, as the v1 writer stored them.
  await putLegacyV1TestCase(images, {testId: 'legacy-none-true', target: answerTrue});
  await putLegacyV1TestCase(images, {testId: 'legacy-none-false', target: answerFalse});
  await putLegacyV1TestCase(images, {testId: 'legacy-int', target: answer42, expected: integerValue(42n)});
  await putLegacyV1TestCase(images, {testId: 'legacy-ref', target: answerMarker, expected: marker});

  // A legacy test case re-declared from known authoring intent becomes v2.
  const redeclaredId = projectTestCaseObjectId(EXPECT_PROJECT, 'legacy-redeclared');
  await putLegacyV1TestCase(images, {testId: 'legacy-redeclared', target: answerTrue});
  const beforeRedeclare = await images.getRecord(EXPECT_AUTHOR, redeclaredId);
  await createProjectTestCase({
    images,
    imageId: EXPECT_AUTHOR,
    projectId: EXPECT_PROJECT,
    testId: 'legacy-redeclared',
    target: answerTrue,
    languageId: 'lagrange-neutral',
  });
  const afterRedeclare = await images.getRecord(EXPECT_AUTHOR, redeclaredId);

  // Declarations the test writes itself use their own Shape with the v2 slot ids. A v2
  // declaration is recognized by its slot layout, never by its Shape id, so a well-formed one
  // runs like any other.
  const v2ShapeSlots = Object.entries(V2_SLOT).map(([name, id]) => ({id, name}));
  const v2Shape = `${EXPECT_PROJECT}/v2-layout-shape`;
  await images.putShape(EXPECT_AUTHOR, {id: v2Shape, slots: v2ShapeSlots});
  await putRawTestCase(images, {
    testId: 'layout-only',
    shapeId: v2Shape,
    slots: v2Slots({testId: 'layout-only', target: answer42, hasExpected: booleanValue(true), expected: integerValue(42n)}),
  });

  // Malformed or contradictory v2 declarations. Each one would pass if the runner guessed.
  await putRawTestCase(images, {
    testId: 'malformed-has-expected-text',
    shapeId: v2Shape,
    slots: v2Slots({testId: 'malformed-has-expected-text', target: answerTrue, hasExpected: textValue('true'), expected: booleanValue(true)}),
  });
  await putRawTestCase(images, {
    testId: 'malformed-has-expected-integer',
    shapeId: v2Shape,
    slots: v2Slots({testId: 'malformed-has-expected-integer', target: answer42, hasExpected: integerValue(1n), expected: integerValue(42n)}),
  });
  await putRawTestCase(images, {
    testId: 'malformed-contradictory',
    shapeId: v2Shape,
    slots: v2Slots({testId: 'malformed-contradictory', target: answer42, hasExpected: booleanValue(false), expected: integerValue(42n)}),
  });
  await putRawTestCase(images, {
    testId: 'malformed-filler-ref',
    shapeId: v2Shape,
    slots: v2Slots({testId: 'malformed-filler-ref', target: answerTrue, hasExpected: booleanValue(false), expected: marker}),
  });
  await images.putShape(EXPECT_AUTHOR, {
    id: `${EXPECT_PROJECT}/v2-missing-has-expected-shape`,
    slots: v2ShapeSlots.filter(({id}) => id !== V2_SLOT.hasExpected),
  });
  const missingSlots = v2Slots({testId: 'malformed-missing-slot', target: answerTrue, hasExpected: booleanValue(false), expected: booleanValue(false)});
  delete missingSlots[V2_SLOT.hasExpected];
  await putRawTestCase(images, {
    testId: 'malformed-missing-slot',
    shapeId: `${EXPECT_PROJECT}/v2-missing-has-expected-shape`,
    slots: missingSlots,
  });
  await images.putShape(EXPECT_AUTHOR, {
    id: `${EXPECT_PROJECT}/v2-with-v1-target-shape`,
    slots: [...v2ShapeSlots, {id: V1.slot.target, name: 'v1Target'}],
  });
  await putRawTestCase(images, {
    testId: 'malformed-mixed-layout',
    shapeId: `${EXPECT_PROJECT}/v2-with-v1-target-shape`,
    slots: {
      ...v2Slots({testId: 'malformed-mixed-layout', target: answerTrue, hasExpected: booleanValue(false), expected: booleanValue(false)}),
      [V1.slot.target]: answerTrue,
    },
  });

  // The counterfactual behind the version-specific slot ids: the v2 encoding of "no
  // expectation" written over the v1 slot ids, on a Block that answers false. It is not a
  // Project member. Only the frozen v1 runner reads it.
  await images.putShape(EXPECT_AUTHOR, {
    id: `${EXPECT_PROJECT}/v2-on-v1-ids-shape`,
    slots: [...Object.entries(V1.slot).map(([name, id]) => ({id, name})), {id: V2_SLOT.hasExpected, name: 'hasExpected'}],
  });
  await images.putObject(EXPECT_AUTHOR, {
    id: `${EXPECT_PROJECT}/v2-on-v1-ids`,
    shape: objectRef(EXPECT_AUTHOR, `${EXPECT_PROJECT}/v2-on-v1-ids-shape`),
    behavior: null,
    slots: {
      [V1.slot.testId]: textValue('v2-on-v1-ids'),
      [V1.slot.name]: textValue('v2-on-v1-ids'),
      [V1.slot.target]: answerFalse,
      [V1.slot.languageId]: textValue('lagrange-neutral'),
      [V1.slot.selector]: textValue(''),
      [V2_SLOT.hasExpected]: booleanValue(false),
      [V1.slot.expected]: booleanValue(false),
    },
  });

  return {
    marker,
    beforeRedeclare,
    afterRedeclare,
    counterfactualRef: objectRef(EXPECT_AUTHOR, `${EXPECT_PROJECT}/v2-on-v1-ids`),
  };
}

// Captures the Project in `sourceImageId` as a closed release, installs it into a fresh
// `targetImageId`, and builds a working Project there from the installed members.
async function releaseExpectationSuite(images, sourceImageId, targetImageId) {
  await images.createImage({id: targetImageId, name: `Installed expectations ${targetImageId}`});
  const source = await readProjectDescriptor({images, imageId: sourceImageId, projectId: EXPECT_PROJECT});
  const profile = createDeploymentProfile({
    project: source,
    profileId: 'all-tests',
    members: source.members.map((member) => member.key),
  });
  const captured = await captureCurrentGraphProjectRelease({
    images,
    projectImageId: sourceImageId,
    projectId: EXPECT_PROJECT,
    profile,
  });
  const installation = await installManagedProjectRelease({
    images,
    targetImageId,
    release: captured.release,
    material: captured.material,
  });
  await createProject({images, imageId: targetImageId, projectId: EXPECT_PROJECT, name: 'Installed expectations'});
  const roleByKey = new Map(captured.release.members.map((member) => [member.key, member.role]));
  for (const member of installation.members) {
    // eslint-disable-next-line no-await-in-loop
    await addProjectMember({
      images,
      imageId: targetImageId,
      projectId: EXPECT_PROJECT,
      key: member.key,
      role: roleByKey.get(member.key),
      target: member.target,
    });
  }
}

// Everything one moment shows: the current runner's report, each member's stored record,
// and what the frozen v1 runner makes of it.
async function observeExpectationSuite(runtime, imageId, {authoring}) {
  const {images} = runtime;
  const descriptor = await readProjectDescriptor({images, imageId, projectId: EXPECT_PROJECT});
  const targets = Object.fromEntries(descriptor.members.map((member) => [member.key, member.target]));
  const report = await runProjectTests({runtime, imageId, projectId: EXPECT_PROJECT});
  const records = {};
  const frozen = {};
  for (const [key, target] of Object.entries(targets)) {
    // eslint-disable-next-line no-await-in-loop
    records[key] = await images.getRecord(target.imageId, target.objectId);
    // eslint-disable-next-line no-await-in-loop
    frozen[key] = await frozenV1RunnerOutcome(runtime, target);
  }
  return {
    imageId,
    authoring,
    targets,
    report,
    results: Object.fromEntries(report.results.map((result) => [result.key, result])),
    records,
    frozen,
  };
}

// The four moments on one durable sqlite-backed Images runtime: before installation, after
// installation, after closing and reopening the runtime, and after a second release cycle.
async function buildExpectationMoments() {
  const directory = await mkdtemp(join(tmpdir(), 'project-test-expectations-'));
  const filename = join(directory, 'images.sqlite');
  const open = () => createRuntime({
    backend: {instance: new LagrangeBackend({runtime: createSqliteApplicationRuntime(filename)})},
  });
  let runtime = null;
  try {
    runtime = await open();
    const authoring = await authorExpectationSuite(runtime.images);
    authoring.counterfactual = await frozenV1RunnerOutcome(runtime, authoring.counterfactualRef);
    const authored = await observeExpectationSuite(runtime, EXPECT_AUTHOR, {authoring: true});
    await releaseExpectationSuite(runtime.images, EXPECT_AUTHOR, EXPECT_TARGET);
    const installed = await observeExpectationSuite(runtime, EXPECT_TARGET, {authoring: false});

    await runtime.close();
    runtime = null;
    runtime = await open();
    const reopenedAuthored = await observeExpectationSuite(runtime, EXPECT_AUTHOR, {authoring: true});
    const reopenedInstalled = await observeExpectationSuite(runtime, EXPECT_TARGET, {authoring: false});

    await releaseExpectationSuite(runtime.images, EXPECT_TARGET, EXPECT_SECOND);
    const releasedAgain = await observeExpectationSuite(runtime, EXPECT_SECOND, {authoring: false});
    return {
      authoring,
      moments: {
        'before install': authored,
        'after install': installed,
        'after reopen (author)': reopenedAuthored,
        'after reopen (installed)': reopenedInstalled,
        'after a second release': releasedAgain,
      },
    };
  } finally {
    try {
      if (runtime) await runtime.close();
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  }
}

let expectationMoments = null;
// Built once and shared by the tests below; each test reads one aspect of the same run.
function expectationSuite() {
  expectationMoments ??= buildExpectationMoments();
  return expectationMoments;
}

test('Project test expectations: explicit Values and genuine expected refs decide the same way before install, after install, after reopen and after a second release', async () => {
  const {authoring, moments} = await expectationSuite();
  const decided = {
    'test/bool-false': ['passed', booleanValue(false)],
    'test/bool-mismatch': ['failed', booleanValue(false)],
    'test/bool': ['passed', booleanValue(true)],
    'test/int': ['passed', integerValue(42n)],
    'test/int-mismatch': ['failed', integerValue(41n)],
    'test/text': ['passed', textValue('ok')],
    'test/text-mismatch': ['failed', textValue('no')],
    // Written by the test on its own Shape: read as v2 by its slot layout alone.
    'test/layout-only': ['passed', integerValue(42n)],
  };
  for (const [moment, {imageId, authoring: isAuthor, targets, results}] of Object.entries(moments)) {
    for (const [key, [status, expected]] of Object.entries(decided)) {
      assert.equal(results[key].status, status, `${moment} ${key}: ${results[key].error}`);
      assert.deepEqual(results[key].expected, expected, `${moment} ${key} keeps its expectation`);
      if (status === 'failed') assert.match(results[key].error, /^expected /, `${moment} ${key}`);
    }

    // A genuine expected ref to an empty object is compared as a ref. After install the
    // expectation and the Block's answer both name the same reminted marker.
    assert.equal(results['test/ref'].status, 'passed', `${moment} ref: ${results['test/ref'].error}`);
    assert.equal(results['test/ref'].expected.imageId, imageId, `${moment} ref`);
    assert.deepEqual(results['test/ref'].actual, results['test/ref'].expected, `${moment} ref`);
    if (isAuthor) {
      assert.deepEqual(results['test/ref'].expected, authoring.marker, `${moment} ref`);
    } else {
      assert.notEqual(results['test/ref'].expected.objectId, authoring.marker.objectId, `${moment} ref is reminted`);
    }
    // Same shape as the v1 marker, still an expectation: a truthy answer that is not the
    // marker fails.
    assert.equal(results['test/ref-mismatch'].status, 'failed', `${moment} ref-mismatch`);
    assert.match(results['test/ref-mismatch'].error, /^expected /, `${moment} ref-mismatch`);
    assert.deepEqual(results['test/ref-mismatch'].expected, results['test/ref'].expected, `${moment} ref-mismatch`);

    // A genuine expected ref to the test case itself stays an expectation, and names the
    // test case as it is in this Image.
    assert.equal(results['test/self'].status, 'passed', `${moment} self: ${results['test/self'].error}`);
    assert.deepEqual(results['test/self'].expected, targets['test/self'], `${moment} self names itself`);
    assert.deepEqual(results['test/self'].actual, targets['test/self'], `${moment} self`);
    assert.equal(results['test/self-mismatch'].status, 'failed', `${moment} self-mismatch`);
    assert.match(results['test/self-mismatch'].error, /^expected /, `${moment} self-mismatch`);
    assert.deepEqual(results['test/self-mismatch'].expected, targets['test/self-mismatch'], `${moment} self-mismatch`);
  }
});

test('Project test without an expectation keeps the no-expectation rule after a managed release install, a reopen and a second release', async () => {
  const {moments} = await expectationSuite();
  for (const [moment, {results}] of Object.entries(moments)) {
    assert.equal(results['test/none-true'].status, 'passed', `${moment} none-true: ${results['test/none-true'].error}`);
    assert.equal(results['test/none-true'].expected, null, `${moment} none-true has no expectation`);
    assert.equal(results['test/none-false'].status, 'failed', `${moment} none-false`);
    assert.equal(results['test/none-false'].expected, null, `${moment} none-false has no expectation`);
    assert.match(results['test/none-false'].error, /falsy outcome/, `${moment} none-false`);
    // The same Block with an explicit expected false passes: an explicit false is not absence.
    assert.equal(results['test/bool-false'].status, 'passed', `${moment} bool-false: ${results['test/bool-false'].error}`);
    assert.deepEqual(results['test/bool-false'].actual, results['test/none-false'].actual, `${moment} same answer`);
  }
});

test('Project test case v2: the stored declaration states its expectation in a canonical Boolean slot at every moment', async () => {
  const {moments} = await expectationSuite();
  for (const [moment, {authoring: isAuthor, records}] of Object.entries(moments)) {
    for (const key of DECLARED_KEYS) {
      const record = records[key];
      assert.deepEqual(sortedKeys(record.slots), V2_SLOT_IDS, `${moment} ${key} has exactly the v2 slots`);
      assert.equal(Object.hasOwn(record, 'indexed'), false, `${moment} ${key} has no indexed part`);
      // A release remints the Shape. The declaration is recognized by its slots alone.
      if (isAuthor) {
        assert.equal(record.shape.objectId, PROJECT_TEST_CASE_SHAPE_ID, `${moment} ${key}`);
      } else {
        assert.notEqual(record.shape.objectId, PROJECT_TEST_CASE_SHAPE_ID, `${moment} ${key} Shape is reminted`);
      }
      const hasExpected = record.slots[V2_SLOT.hasExpected];
      const declaredWithout = ['test/none-true', 'test/none-false', 'test/legacy-redeclared'].includes(key);
      assert.deepEqual(hasExpected, booleanValue(!declaredWithout), `${moment} ${key} hasExpected`);
      if (declaredWithout) {
        assert.deepEqual(record.slots[V2_SLOT.expected], booleanValue(false), `${moment} ${key} holds the filler`);
      }
    }
    // Same Block, same stored expected Value. Apart from their own id and name, no
    // expectation and an expected false differ only in hasExpected.
    const none = records['test/none-false'].slots;
    const falseExpected = records['test/bool-false'].slots;
    const differing = V2_SLOT_IDS.filter(
      (slotId) => JSON.stringify(none[slotId]) !== JSON.stringify(falseExpected[slotId]),
    );
    assert.deepEqual(differing, [V2_SLOT.testId, V2_SLOT.hasExpected, V2_SLOT.name].sort(), moment);
  }
});

test('Project test case v2: malformed or contradictory declarations are refused, never guessed, at every moment', async () => {
  const {moments} = await expectationSuite();
  for (const [moment, {results}] of Object.entries(moments)) {
    for (const [key, reason] of Object.entries(MALFORMED)) {
      assert.equal(results[key].status, 'failed', `${moment} ${key}`);
      assert.match(results[key].error, /^malformed Project test case v2 at /, `${moment} ${key}`);
      assert.match(results[key].error, reason, `${moment} ${key}`);
      assert.equal(results[key].actual, null, `${moment} ${key} never ran its target`);
      assert.equal(results[key].expected, null, `${moment} ${key}`);
    }
  }
});

test('Project test case v1: legacy authored test cases keep their reading, installed ones are not reinterpreted, and a re-declaration writes v2', async () => {
  const {authoring, moments} = await expectationSuite();
  for (const [moment, {imageId, authoring: isAuthor, records, results}] of Object.entries(moments)) {
    for (const key of LEGACY_KEYS) {
      assert.deepEqual(sortedKeys(records[key].slots), V1_SLOT_IDS, `${moment} ${key} stays v1`);
    }
    assert.equal(results['test/legacy-int'].status, 'passed', `${moment} legacy-int: ${results['test/legacy-int'].error}`);
    assert.deepEqual(results['test/legacy-int'].expected, integerValue(42n), `${moment} legacy-int`);
    assert.equal(results['test/legacy-ref'].status, 'passed', `${moment} legacy-ref: ${results['test/legacy-ref'].error}`);
    assert.equal(results['test/legacy-ref'].expected.imageId, imageId, `${moment} legacy-ref`);
    if (isAuthor) {
      // The authoring Image still holds the fixed marker id: no expectation, as v1 decided.
      assert.equal(results['test/legacy-none-true'].status, 'passed', `${moment} legacy-none-true: ${results['test/legacy-none-true'].error}`);
      assert.equal(results['test/legacy-none-true'].expected, null, `${moment} legacy-none-true`);
      assert.equal(results['test/legacy-none-false'].status, 'failed', `${moment} legacy-none-false`);
      assert.match(results['test/legacy-none-false'].error, /falsy outcome/, `${moment} legacy-none-false`);
      assert.equal(results['test/legacy-none-false'].expected, null, `${moment} legacy-none-false`);
    } else {
      // After a release the marker is reminted. Its structure cannot say what was meant, so
      // it stays an ordinary expected ref: the known v1 limitation, not reinterpreted.
      for (const key of ['test/legacy-none-true', 'test/legacy-none-false']) {
        assert.equal(results[key].status, 'failed', `${moment} ${key}`);
        assert.match(results[key].error, /^expected \{"kind":"ref"/, `${moment} ${key}`);
        assert.equal(results[key].expected.imageId, imageId, `${moment} ${key}`);
        assert.notEqual(results[key].expected.objectId, V1.noneId, `${moment} ${key}`);
      }
    }
    // Re-declared from authoring intent before the release: v2, and right everywhere.
    assert.equal(results['test/legacy-redeclared'].status, 'passed', `${moment} legacy-redeclared: ${results['test/legacy-redeclared'].error}`);
    assert.equal(results['test/legacy-redeclared'].expected, null, `${moment} legacy-redeclared`);
  }
  assert.deepEqual(sortedKeys(authoring.beforeRedeclare.slots), V1_SLOT_IDS);
  assert.equal(authoring.beforeRedeclare.shape.objectId, V1.shapeId);
  assert.deepEqual(sortedKeys(authoring.afterRedeclare.slots), V2_SLOT_IDS);
  assert.equal(authoring.afterRedeclare.shape.objectId, PROJECT_TEST_CASE_SHAPE_ID);
  assert.equal(authoring.afterRedeclare.id, authoring.beforeRedeclare.id, 'the re-declaration keeps the test case identity');
});

test('Project test case v2: an older runner does not recognize a v2 declaration and cannot report it passed', async () => {
  const {authoring, moments} = await expectationSuite();
  for (const [moment, {authoring: isAuthor, frozen, results}] of Object.entries(moments)) {
    for (const key of [...DECLARED_KEYS, 'test/layout-only']) {
      assert.equal(frozen[key].recognizedAs, 'receiver', `${moment} ${key} is not a v1 test case to an older runner`);
      assert.equal(frozen[key].status, 'failed', `${moment} ${key}`);
      assert.match(frozen[key].error, /Symmetric Smalltalk receiver has no behavior/, `${moment} ${key}`);
    }
    // The frozen runner is faithful where it applies: on v1 records it agrees with today's
    // legacy reading.
    for (const key of LEGACY_KEYS) {
      assert.equal(frozen[key].recognizedAs, 'v1 test case', `${moment} ${key}`);
      assert.equal(frozen[key].status, results[key].status, `${moment} ${key}`);
    }
    if (isAuthor) assert.equal(frozen['test/legacy-none-true'].status, 'passed', moment);
  }
  // Why the v2 slot ids are version-specific: over the v1 ids, the v2 "no expectation"
  // filler would be read by an older runner as an expected false, and a Block that answers
  // false would be reported passed.
  assert.equal(authoring.counterfactual.recognizedAs, 'v1 test case');
  assert.equal(authoring.counterfactual.status, 'passed');
});

test('Authorized Project graph and test runner enforce no-existence-oracle authority ordering', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'proj-conv-auth-1';
    await runtime.images.createImage({id: imageId, name: 'Auth Conventions Image'});

    const emptyCtx = runtime.authority.issue({
      principal: 'principal:unprivileged',
      grants: [],
    });

    let readCalls = 0;
    const spyImages = new Proxy(runtime.images, {
      get(target, prop, receiver) {
        if (prop === 'getObject' || prop === 'getRecord') {
          return (...args) => {
            readCalls += 1;
            return target[prop](...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await assert.rejects(
      () =>
        authorizedResolveNestedProjectGraph({
          authority: runtime.authority,
          authorityContext: emptyCtx,
          images: spyImages,
          imageId,
          projectId: 'non-existent-project',
        }),
      (err) => err instanceof AuthorityError,
    );
    assert.equal(readCalls, 0, 'must not probe image store before authority check');

    await assert.rejects(
      () =>
        authorizedRunProjectTests({
          authority: runtime.authority,
          authorityContext: emptyCtx,
          // ADR 0104: required. Supplied, so the refusal below is the Project demand's.
          executionAuthority: emptyCtx,
          images: spyImages,
          invocations: runtime.invocations,
          executor: runtime.executor,
          imageId,
          projectId: 'non-existent-project',
        }),
      (err) => err instanceof AuthorityError && err.operation === OBJECT_READ_OPERATION,
    );
    assert.equal(readCalls, 0, 'must not probe image store before authority check');

    // Grant read on root project only, verify subproject read is also checked
    await createProject({
      images: runtime.images,
      imageId,
      projectId: 'root-p',
      name: 'Root P',
    });
    await createProject({
      images: runtime.images,
      imageId,
      projectId: 'secret-sub',
      name: 'Secret Sub',
    });
    await addSubprojectMember({
      images: runtime.images,
      imageId,
      projectId: 'root-p',
      subprojectId: 'secret-sub',
    });

    const rootOnlyCtx = runtime.authority.issue({
      principal: 'principal:partial-reader',
      grants: [
        {
          operation: OBJECT_READ_OPERATION,
          resource: objectResource(imageId, projectObjectId('root-p')),
        },
      ],
    });

    await assert.rejects(
      () =>
        authorizedResolveNestedProjectGraph({
          authority: runtime.authority,
          authorityContext: rootOnlyCtx,
          images: runtime.images,
          imageId,
          projectId: 'root-p',
        }),
      (err) => err instanceof AuthorityError,
    );
  });
});
