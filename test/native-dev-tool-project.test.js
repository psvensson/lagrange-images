// ADR 0101 section 2 / bead lagrange-images-wsjb, slice S2a: the first native development tool is
// an ordinary Images Project. It is authored from source, tested by its own native test cases,
// captured as a closed release, installed with guarded approval into an independent SQLite Image,
// and recovered after reopening. A host feeds it fixture observations shaped like the answers of
// the authorized host seams; every answer and Text below comes from installed native methods.
// Feeding it live observations of the Life application is a later slice.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import './ensure-node-crypto.test-helper.js';
import {
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  SMALLTALK_METHOD_READ_OPERATION,
  addProjectMember,
  authorizedDescribeSmalltalkClass,
  authorizedDescribeSmalltalkMethod,
  authorizedReadSmalltalkMethodForUpdate,
  authorizedReplaceSmalltalkMethod,
  booleanValue,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createProject,
  createRuntime,
  ensureInstallationShapes,
  forkImageFromFrontier,
  installManagedProjectReleaseAtFrontier,
  installSymmetricSmalltalkStandardImage,
  integerValue,
  objectRef,
  objectResource,
  readManagedProjectInstallation,
  readProjectDescriptor,
  runProjectTests,
  smalltalkMethodPositionResource,
  textValue,
} from '../src/runtime.js';
import {LIFE_METHOD_SCOPE, composeFreshRuntime, senderFor} from './support/life-m5-witness.js';
import {
  DEV_TOOL_CLASSES,
  DEV_TOOL_GLOBALS,
  DEV_TOOL_TEST_CASES,
  authorDevTool,
  declareDevToolTests,
  devToolClassKey,
  devToolTestKey,
  nativeInfrastructureRoots,
} from './support/native-dev-tool.js';

const AUTHOR = 'dev-tool-authoring';
const TARGET = 'dev-tool-consumer';
const CANDIDATE = 'dev-tool-candidate';
const PROJECT = 'native-dev-tool';

// Fixture observations of native Life, shaped like what the host seams answer.
const LIFE_PROJECT_NAME = 'Native Life release';
const LIFE_MEMBERS = [
  ['infra/kernel', 'code'], ['app/class/LifeArray', 'code'], ['app/class/LifeModel', 'code'], ['app/state/blinker', 'data'],
];
const LIFE_MODEL_SELECTORS = LIFE_METHOD_SCOPE
  .filter((id) => id.startsWith('cuis-method/Life/LifeModel/instance/'))
  .map((id) => id.split('/').at(-1));
const LIFE_CELLS_SOURCE = '[ ^ cells ]';

const SUMMARY_SOURCE = DEV_TOOL_CLASSES.DevTestSummary.methods.find(({selector}) => selector === 'summary').source;
const TEST_KEYS = DEV_TOOL_TEST_CASES.map(({testId}) => devToolTestKey(testId)).sort();

function forbidRecompilation(compilation) {
  const {compileArtifact, compileGroup} = compilation;
  compilation.compileArtifact = async () => { throw new Error('the installed tool must not recompile'); };
  compilation.compileGroup = async () => { throw new Error('the installed tool must not recompile a group'); };
  return () => Object.assign(compilation, {compileArtifact, compileGroup});
}

function testOutcomes(report) {
  return Object.fromEntries(report.results.map(({key, status}) => [key, status]));
}

async function expectAnswers(send, receiver, cases) {
  for (const [selector, args, expected] of cases) {
    assert.deepEqual(await send(receiver, selector, args), expected, selector);
  }
}

// The authoring Image: author the tool, run its own tests there, then capture the Project.
async function authorToolRelease() {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    await images.createImage({id: AUTHOR});
    const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId: AUTHOR, lane: 'wasm'});
    const classes = await authorDevTool({runtime, imageId: AUTHOR});
    await createProject({images, imageId: AUTHOR, projectId: PROJECT, name: 'Native development tool'});
    for (const [name, target] of classes) {
      await addProjectMember({images, imageId: AUTHOR, projectId: PROJECT, key: devToolClassKey(name), role: 'code', target});
    }
    await declareDevToolTests({runtime, imageId: AUTHOR, projectId: PROJECT, testsClass: classes.get('DevToolTests')});
    const report = await runProjectTests({runtime, imageId: AUTHOR, projectId: PROJECT});
    assert.deepEqual(testOutcomes(report), Object.fromEntries(TEST_KEYS.map((key) => [key, 'passed'])));

    const infrastructure = await nativeInfrastructureRoots({images, imageId: AUTHOR, standard, applicationGlobals: DEV_TOOL_GLOBALS});
    for (const [key, target] of infrastructure) {
      await addProjectMember({images, imageId: AUTHOR, projectId: PROJECT, key, role: 'code', target});
    }
    const descriptor = await readProjectDescriptor({images, imageId: AUTHOR, projectId: PROJECT});
    const {release, material} = await captureCurrentGraphProjectRelease({
      images, projectImageId: AUTHOR, projectId: PROJECT,
      profile: createDeploymentProfile({project: descriptor, profileId: 'native', members: descriptor.members.map(({key}) => key)}),
    });
    assert.deepEqual(material.bundle.externals, {});
    // The test cases and their receiver travel as ordinary release members.
    assert.deepEqual(release.members.filter(({role}) => role === 'test').map(({key}) => key).sort(), TEST_KEYS);
    return JSON.stringify({release, material});
  } finally {
    await runtime.close();
  }
}

test('native development tool: authored, self-tested, released, installed, reopened and used', {timeout: 300_000}, async () => {
  const payload = JSON.parse(await authorToolRelease());
  const {projectId, releaseId} = payload.release;
  const directory = await mkdtemp(join(tmpdir(), 'native-dev-tool-'));
  const filename = join(directory, 'target.sqlite');
  let runtime;
  try {
    runtime = await composeFreshRuntime(filename);
    let {images, compilation} = runtime;
    await images.createImage({id: TARGET});
    const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId: TARGET, lane: 'wasm'});
    await ensureInstallationShapes({images, targetImageId: TARGET});
    const roots = await nativeInfrastructureRoots({images, imageId: TARGET, standard, applicationGlobals: DEV_TOOL_GLOBALS});
    const requiredRootKeys = [...roots.keys()].sort();
    assert.deepEqual(requiredRootKeys, Object.keys(payload.material.bundle.roots).filter((key) => key.startsWith('infra/')).sort());
    forbidRecompilation(compilation);
    const installed = await installManagedProjectReleaseAtFrontier({
      images, targetImageId: TARGET, release: payload.release, material: payload.material,
      approval: {projectId, releaseId, targetImageId: TARGET, expectedFrontier: await images.frontier(TARGET),
        requiredRootKeys, infrastructureRoots: Object.fromEntries(roots)},
    });

    await runtime.close();
    runtime = null;
    runtime = await composeFreshRuntime(filename);
    ({images, compilation} = runtime);
    const allowRecompilation = forbidRecompilation(compilation);
    const recovered = await readManagedProjectInstallation({images, targetImageId: TARGET, projectId});
    assert.deepEqual(recovered, installed);
    const at = Object.fromEntries(recovered.members.map(({key, target}) => [key, target]));
    const send = senderFor(runtime, TARGET);

    // The Project view, fed one member observation at a time.
    const project = await send(at[devToolClassKey('DevProjectView')], 'new');
    await send(project, 'projectName:', [textValue(LIFE_PROJECT_NAME)]);
    for (const [key, role] of LIFE_MEMBERS) await send(project, 'addMemberKey:role:', [textValue(key), textValue(role)]);
    await expectAnswers(send, project, [
      ['memberCount', [], integerValue(4)],
      ['countForRole:', [textValue('code')], integerValue(3)],
      ['countForRole:', [textValue('test')], integerValue(0)],
      ['overview', [], textValue(`Project ${LIFE_PROJECT_NAME}: 4 members; code 3, data 1`)],
    ]);
    await expectAnswers(send, await send(project, 'keysForRole:', [textValue('data')]), [
      ['size', [], integerValue(1)],
      ['first', [], textValue('app/state/blinker')],
    ]);

    // The class view. Selecting a selector that was never observed answers false, refuses
    // source, and says so in its display.
    const classView = await send(at[devToolClassKey('DevClassView')], 'new');
    await send(classView, 'className:', [textValue('LifeModel')]);
    for (const selector of LIFE_MODEL_SELECTORS) await send(classView, 'addSelector:', [textValue(selector)]);
    await expectAnswers(send, classView, [
      ['selectorCount', [], integerValue(LIFE_MODEL_SELECTORS.length)],
      ['display', [], textValue('LifeModel: no selector selected')],
      ['select:', [textValue('cells')], booleanValue(true)],
      ['display', [], textValue('LifeModel>>cells (source not observed)')],
      ['retainedSource:', [textValue(LIFE_CELLS_SOURCE)], booleanValue(true)],
      ['display', [], textValue(`LifeModel>>cells\n${LIFE_CELLS_SOURCE}`)],
      ['select:', [textValue('step')], booleanValue(false)],
      ['retainedSource:', [textValue(LIFE_CELLS_SOURCE)], booleanValue(false)],
      ['display', [], textValue('LifeModel>>step is not a selector of LifeModel')],
      ['select:', [textValue('nextState')], booleanValue(true)],
      ['noRetainedSource', [], booleanValue(true)],
      ['display', [], textValue('LifeModel>>nextState has no retained source')],
    ]);

    // The test summary. One failed result changes both the Text and allPassed.
    const summaryClass = at[devToolClassKey('DevTestSummary')];
    const lifeSummary = async (sender, classRef) => {
      const summary = await sender(classRef, 'new');
      for (const name of ['life/blinker-s0-s1', 'life/blinker-s1-s2']) {
        await sender(summary, 'record:passed:', [textValue(name), booleanValue(true)]);
      }
      return summary;
    };
    const summary = await lifeSummary(send, summaryClass);
    await expectAnswers(send, summary, [
      ['summary', [], textValue('2 of 2 passed')],
      ['allPassed', [], booleanValue(true)],
      ['record:passed:', [textValue('life/blinker'), booleanValue(false)], summary],
      ['summary', [], textValue('2 of 3 passed; failed: life/blinker')],
      ['allPassed', [], booleanValue(false)],
      ['total', [], integerValue(3)],
      ['passed', [], integerValue(2)],
      ['failed', [], integerValue(1)],
    ]);
    assert.deepEqual(await send(await send(summaryClass, 'new'), 'allPassed'), booleanValue(false), 'no results is not all passed');

    // The tool's own tests travelled in the release. A managed installation is not a working
    // Project, so the host names the installed members in one before running them.
    await assert.rejects(runProjectTests({runtime, imageId: TARGET, projectId}), /durable Project not found/);
    await createProject({images, imageId: TARGET, projectId, name: 'Installed development tool'});
    const roles = new Map(payload.release.members.map(({key, role}) => [key, role]));
    for (const {key, target} of recovered.members) {
      await addProjectMember({images, imageId: TARGET, projectId, key, role: roles.get(key), target});
    }
    const allPassed = Object.fromEntries(TEST_KEYS.map((key) => [key, 'passed']));
    assert.deepEqual(testOutcomes(await runProjectTests({runtime, imageId: TARGET, projectId})), allPassed);

    // The tool inspects itself: the host reads its own installed class and method through the
    // authorized seams and hands the observation to the tool.
    const selector = 'summary';
    const reader = runtime.authority.issue({principal: 'tool-reader', grants: [
      {operation: OBJECT_READ_OPERATION, resource: objectResource(TARGET, summaryClass.objectId)},
      {operation: SMALLTALK_METHOD_READ_OPERATION, resource: smalltalkMethodPositionResource(TARGET, summaryClass, selector)},
    ]});
    const readRequire = (demand) => runtime.authority.require(reader, demand);
    const position = {images, imageId: TARGET, classRef: summaryClass, selector};
    const described = await authorizedDescribeSmalltalkMethod({...position, require: readRequire});
    assert.equal(described.source, SUMMARY_SOURCE);
    const observed = await authorizedReadSmalltalkMethodForUpdate({...position, require: readRequire});
    assert.deepEqual(observed.descriptor, described);
    assert.equal(typeof observed.versionToken, 'string');
    const self = await send(at[devToolClassKey('DevClassView')], 'new');
    await send(self, 'className:', [textValue('DevTestSummary')]);
    const description = await authorizedDescribeSmalltalkClass({images, imageId: TARGET, classRef: summaryClass, require: readRequire});
    for (const each of description.selectors) await send(self, 'addSelector:', [textValue(each)]);
    await expectAnswers(send, self, [
      ['selectorCount', [], integerValue(DEV_TOOL_CLASSES.DevTestSummary.methods.length)],
      ['select:', [textValue(selector)], booleanValue(true)],
      ['retainedSource:', [textValue(described.source)], booleanValue(true)],
      ['display', [], textValue(`DevTestSummary>>summary\n${SUMMARY_SOURCE}`)],
    ]);

    // The answers come from the installed native methods: replace one in an Image fork and only
    // the fork answers differently, including to the tool's own test of that method.
    const originalFrontier = await images.frontier(TARGET);
    await forkImageFromFrontier({images, sourceImageId: TARGET, targetImageId: CANDIDATE});
    allowRecompilation();
    const candidateClass = objectRef(CANDIDATE, summaryClass.objectId);
    const candidatePosition = {images, imageId: CANDIDATE, classRef: candidateClass, selector};
    const editor = runtime.authority.issue({principal: 'tool-editor', grants: [
      {operation: OBJECT_READ_OPERATION, resource: objectResource(CANDIDATE, candidateClass.objectId)},
      {operation: SMALLTALK_METHOD_READ_OPERATION, resource: smalltalkMethodPositionResource(CANDIDATE, candidateClass, selector)},
      {operation: OBJECT_WRITE_OPERATION, resource: objectResource(CANDIDATE, candidateClass.objectId)},
    ]});
    const editRequire = (demand) => runtime.authority.require(editor, demand);
    const candidateObserved = await authorizedReadSmalltalkMethodForUpdate({...candidatePosition, require: editRequire});
    assert.equal(SUMMARY_SOURCE.split("' of '").length, 2);
    const editedSource = SUMMARY_SOURCE.replace("' of '", "'/'");
    assert.deepEqual(await authorizedReplaceSmalltalkMethod({...candidatePosition, compilation, source: editedSource,
      expectedVersionToken: candidateObserved.versionToken, require: editRequire}), {replaced: true});
    forbidRecompilation(compilation);
    const sendCandidate = senderFor(runtime, CANDIDATE);
    const candidateSummary = await lifeSummary(sendCandidate, candidateClass);
    await sendCandidate(candidateSummary, 'record:passed:', [textValue('life/blinker'), booleanValue(false)]);
    assert.deepEqual(await sendCandidate(candidateSummary, 'summary'), textValue('2/3 passed; failed: life/blinker'));
    const candidateReport = await runProjectTests({runtime, imageId: CANDIDATE, projectId});
    assert.deepEqual(testOutcomes(candidateReport), {...allPassed, [devToolTestKey('summary-text')]: 'failed'});
    assert.deepEqual(candidateReport.results.find(({key}) => key === devToolTestKey('summary-text')).actual,
      textValue('2/3 passed; failed: two'));

    assert.equal(await images.frontier(TARGET), originalFrontier, 'the fork edit wrote nothing to the original');
    assert.equal((await authorizedDescribeSmalltalkMethod({...position, require: readRequire})).source, SUMMARY_SOURCE);
    assert.deepEqual(await send(summary, 'summary'), textValue('2 of 3 passed; failed: life/blinker'));
    assert.deepEqual(testOutcomes(await runProjectTests({runtime, imageId: TARGET, projectId})), allPassed);
  } finally {
    try {
      if (runtime) await runtime.close();
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  }
});
