// ADR 0101 section 2 steps 3-5 / bead lagrange-images-wsjb, slice S3: the development tool's first
// real self-edit. The improvement comes from using the installed tool on real Life:
//
//   (1) the installed tool R1 inspects Life and summarizes Life's test and its own tests;
//   (2) on a Life candidate whose nextState raises, R1 reports the run exactly as it reports a
//       wrong answer: "failed". The runner's report knew the difference (a raised target has no
//       actual answer and carries its error); R1 had no way to hear it. That is the deficiency;
//   (3) an isolated working candidate: an Image fork of the running original;
//   (4) the tool inspects its own DevTestSummary>>summary and the host takes a version-aware
//       observation of it;
//   (5) three EXISTING DevTestSummary methods are replaced through the authorized seam, so an
//       outcome may be an error Text and the summary names errors apart from failures. Without an
//       error every answer is what R1 answers;
//   (6) the tool's six unchanged tests and one NEW test (summary-error) pass in the candidate;
//   (7) the running original, its observed position and Life were not touched;
//   (8) the candidate is captured as successor release R2 and installed, with Life, into a fresh
//       Image over SQLite, selected by exact releaseId from a local Library;
//   (9) closed, reopened and recovered, without recompiling;
//  (10) the recovered R2 carries the next development change on Life: a new population test, a
//       first attempt that raises (R2 names it as an error; R1 cannot), and the fix.
// Unchanged R1 is installed from its untouched material into another fresh Image and stays usable
// through the same external client: the known-good recovery path.
//
// Which operations are which. Authorized replacements (authorizedReplaceSmalltalkMethod, a reader
// and a separate writer, each granted exactly one class and the positions it edits): Life's
// nextState in both Life candidates, and DevTestSummary>>summary, >>passed and >>failedNames in the
// tool candidate. Trusted host operations, done by the external host without the authorized seams:
// guarded first installs, Image forks, working Projects built from installed members, release
// capture, the new test method DevToolTests>>testSummaryWithError (a NEW selector, through the
// class-builder owner) with its Project test case, and Life's test class and test cases.
//
// Trust. To run a Project's tests a principal holds exactly what ADR 0104 demands: the Project, each
// test case, and execution of each exact entry (a selector sent to a receiver). So each principal
// is issued after the tests it runs exist. Test code runs under an explicit execution authority
// with no grants, never under the principal's authority. That is admission control, not a sandbox:
// an admitted test's image-native effects are not bounded, so test execution here stays inside an
// explicitly trusted host and isolated candidates. The tool never holds authority over its own
// installation: every principal below is granted only what it uses, and the demands the seams made
// are asserted to equal the grants.
//
// Evidence label: host-mediated observation over local backends (mock for the development runtime,
// SQLite for the recovered one). Not self-hosting, not a managed service, not distributed. A first
// install of the successor in a fresh Image; no upgrade, activation or migration is claimed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import './ensure-node-crypto.test-helper.js';
import {
  AuthorityError,
  authorizedReadSmalltalkMethodForUpdate,
  authorizedReplaceSmalltalkMethod,
  authorizedRunProjectTests,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createLocalReleaseLibrary,
  createProjectTestCase,
  createRuntime,
  defineMethodsFromSource,
  forkImageFromFrontier,
  integerValue,
  objectRef,
  readManagedProjectInstallation,
  readProjectDescriptor,
  textValue,
  validateProjectReleaseMaterialForRelease,
} from '../src/runtime.js';
import {FROZEN_STATES, composeFreshRuntime, nativeGlobalsFor, readBlinkerState, senderFor} from './support/life-m5-witness.js';
import {
  LIFE_GLOBALS,
  authorRelease,
  createWorkingProject,
  declareLifeBlinkerTest,
  declareLifePopulationTest,
  editMethodAtPosition,
  lifeBlinkerTestGrants,
  lifePopulationTestGrants,
  methodPositionGrants,
  populationAnsweringSource,
  replaceOnce,
} from './support/native-life-release.js';
import {
  DEV_TOOL_CLASSES,
  DEV_TOOL_GLOBALS,
  DEV_TOOL_TEST_CASES,
  DEV_TOOL_TEST_KEYS,
  authorDevToolRelease,
  devToolClassesIn,
  devToolTestGrants,
  devToolTestKey,
  projectTestOutcomes,
} from './support/native-dev-tool.js';
import {forbidRecompilation, installGuardedNativeRelease, prepareGuardedTarget} from './support/native-guarded-install.js';
import {createDevToolClient} from './support/dev-tool-client.js';

const DEV = 'dev-tool-self-edit';
const LIFE_CANDIDATE = 'dev-tool-self-edit-life-candidate';
const TOOL_CANDIDATE = 'dev-tool-self-edit-tool-candidate';
const RECOVERED = 'dev-tool-self-edit-recovered';
const KNOWN_GOOD = 'dev-tool-self-edit-known-good';
const NEXT_CANDIDATE = 'dev-tool-self-edit-next-candidate';

const r1Source = (selector) => DEV_TOOL_CLASSES.DevTestSummary.methods.find((method) => method.selector === selector).source;

// The self-edit. An outcome handed to record:passed: is true, false, or the Text of an execution
// error. `passed` counts only true; `failedNames` names every result that did not pass (as `failed`
// counts them); `summary` lists failures and errors apart, each error with its Text.
const R2_SOURCES = Object.freeze({
  summary: `[ ^ Text streamContents: [ :stream | | separator |
      self passed printOn: stream base: 10.
      stream nextPutAll: ' of '.
      self total printOn: stream base: 10.
      stream nextPutAll: ' passed'.
      separator := '; failed: '.
      results do: [ :each |
        (each value isString not and: [ each value not ]) ifTrue: [
          stream nextPutAll: separator; nextPutAll: each key.
          separator := ', ' ] ].
      separator := '; errors: '.
      results do: [ :each |
        each value isString ifTrue: [
          stream nextPutAll: separator; nextPutAll: each key; nextPutAll: ' ('; nextPutAll: each value; nextPutAll: ')'.
          separator := ', ' ] ] ] ]`,
  passed: '[ ^ (results select: [ :each | each value isString not and: [ each value ] ]) size ]',
  failedNames: `[
      ^ (results select: [ :each | each value isString or: [ each value not ] ]) collect: [ :each | each key ] ]`,
});

// The NEW tool test. The installed Image has no DevTestSummary global, so the method reaches the
// class through an explicit capture.
const SUMMARY_ERROR_TEST = Object.freeze({
  testId: 'summary-error',
  selector: 'testSummaryWithError',
  source: `[ | summary |
      summary := DevTestSummary new.
      summary record: 'one' passed: true.
      summary record: 'two' passed: false.
      summary record: 'three' passed: 'division failed'.
      ^ summary summary ]`,
  expected: textValue('1 of 3 passed; failed: two; errors: three (division failed)'),
});

// What the runner reports for nextState := [ ^ 1 // 0 ]: the unhandled ZeroDivide, named by its
// class and by the fresh id of the signalled condition (which differs on every run).
const zeroDivideIn = (imageId) => `unhandled Smalltalk condition: ${imageId}/smalltalk/class/ZeroDivide \\(${imageId}/[^()]+\\)`;
// What the runner reports for a population count whose accumulator was never initialized.
const nilPlusIn = (imageId) => `Symmetric Smalltalk message not understood: + sent to ${imageId}/smalltalk/nil`;

const isAuthorityError = (error) => error instanceof AuthorityError;
const grantKey = ({operation, resource}) => JSON.stringify([operation, resource]);
const membersOf = (installation) => Object.fromEntries(installation.members.map(({key, target}) => [key, target]));
const resultFor = (report, key) => report.results.find((result) => result.key === key);
const allPassed = (keys) => Object.fromEntries(keys.map((key) => [key, 'passed']));
const recordsOf = async (images, imageId) => new Map((await images.listRecords(imageId)).map((record) => [record.id, record]));

// One principal with exactly `grants`. Only the demands the authority granted are recorded.
function principal(runtime, name, grants) {
  const context = runtime.authority.issue({principal: name, grants});
  const demands = [];
  return {grants, demands, require: (demand) => {
    runtime.authority.require(context, demand);
    demands.push(demand);
  }};
}

function assertDemandedExactly({grants, demands}, label) {
  assert.deepEqual(new Set(demands.map(grantKey)), new Set(grants.map(grantKey)), `${label}: demanded exactly what was granted`);
}

function assertExactEdit(edit, label) {
  assert.deepEqual(edit.outcome, {replaced: true});
  assertDemandedExactly({grants: edit.grants.reader, demands: edit.demands.reader}, `${label} reader`);
  assertDemandedExactly({grants: edit.grants.writer, demands: edit.demands.writer}, `${label} writer`);
}

test('the development tool improves itself from real use on Life, and the recovered successor carries the next change', {timeout: 600_000}, async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/life-m5-release.json', import.meta.url), 'utf8'));
  const authoredLife = await authorRelease(fixture, {editableNextState: true});
  const life = JSON.parse(authoredLife.wire);
  const lifeProjectId = life.release.projectId;
  const r1Wire = await authorDevToolRelease();
  const r1 = JSON.parse(r1Wire);
  const toolProjectId = r1.release.projectId;
  const summaryErrorKey = devToolTestKey(SUMMARY_ERROR_TEST.testId);
  const r2TestKeys = [...DEV_TOOL_TEST_KEYS, summaryErrorKey].sort();
  const diagnostic = {};

  let r2Wire;
  const development = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = development;

    // (1) The development Image: Life and tool R1 as guarded managed installations, Life's working
    // Project with its native test, and the tool's working Project with its own test members.
    const standard = await prepareGuardedTarget({images, compilation, imageId: DEV});
    const lifeInstallation = await installGuardedNativeRelease({images, imageId: DEV, standard,
      release: life.release, material: life.material, applicationGlobals: LIFE_GLOBALS});
    const toolInstallation = await installGuardedNativeRelease({images, imageId: DEV, standard,
      release: r1.release, material: r1.material, applicationGlobals: DEV_TOOL_GLOBALS});
    const devLifeTest = await declareLifeBlinkerTest({runtime: development, imageId: DEV, projectId: lifeProjectId,
      release: life.release, installation: lifeInstallation});
    await createWorkingProject({images, imageId: DEV, projectId: toolProjectId, name: 'Native development tool',
      release: r1.release, installation: toolInstallation});
    const lifeAt = membersOf(lifeInstallation);
    const tool = devToolClassesIn(toolInstallation);
    // Running Life's test in DEV or in an Image fork of it (a fork keeps object ids). Each test
    // grant list starts with its Project grant.
    const lifeTestIn = (imageId) => lifeBlinkerTestGrants(imageId, {projectId: lifeProjectId, ...devLifeTest});
    const developer = principal(development, 'developer', [
      ...lifeTestIn(DEV),
      ...await devToolTestGrants({images, imageId: DEV, projectId: toolProjectId, tests: DEV_TOOL_TEST_CASES}),
      ...lifeTestIn(LIFE_CANDIDATE),
      ...methodPositionGrants(DEV, tool.DevTestSummary, 'summary').reader,
    ]);
    // Test code runs image-native code only: an explicit execution authority with no grants.
    const testExecution = development.authority.issue({principal: 'dev-tool-test-execution', grants: []});
    const r1Client = createDevToolClient({runtime: development, toolImageId: DEV, tool, require: developer.require,
      testExecutionAuthority: testExecution});
    assert.deepEqual((await r1Client.inspectProject({imageId: DEV, projectId: lifeProjectId})).overview,
      textValue('Project Installed native Life: 40 members; code 38, data 1, test 1'));
    assert.deepEqual((await r1Client.runTests({imageId: DEV, projectId: lifeProjectId})).text, textValue('1 of 1 passed'));
    assert.deepEqual((await r1Client.runTests({imageId: DEV, projectId: toolProjectId})).text, textValue('6 of 6 passed'));
    const sendDev = senderFor(development, DEV);
    const devPoint = (await nativeGlobalsFor(images, DEV)).get('Point');
    const liveState = () => readBlinkerState(sendDev, lifeAt['app/state/blinker'],
      (x, y) => sendDev(devPoint, 'x:y:', [integerValue(x), integerValue(y)]));
    assert.equal(await liveState(), FROZEN_STATES[1], 'the released live state of the running Life');

    // (2) The deficiency, on a Life candidate (an Image fork). A wrong answer and a raised error
    // through the authorized nextState position; R1 calls both "failed".
    await forkImageFromFrontier({images, sourceImageId: DEV, targetImageId: LIFE_CANDIDATE});
    const editLife = (source, attempt) => editMethodAtPosition({runtime: development, imageId: LIFE_CANDIDATE,
      classRef: objectRef(LIFE_CANDIDATE, lifeAt['app/class/LifeModel'].objectId), selector: 'nextState', source,
      principals: {reader: `life-candidate-reader-${attempt}`, writer: `life-candidate-editor-${attempt}`}});
    const runLifeCandidate = () => authorizedRunProjectTests({runtime: development, imageId: LIFE_CANDIDATE,
      projectId: lifeProjectId, require: developer.require, executionAuthority: testExecution});
    assertExactEdit(await editLife('[ ^ self ]', 1), 'wrong-answer edit');
    const wrongAnswer = await r1Client.runTests({imageId: LIFE_CANDIDATE, projectId: lifeProjectId});
    assert.deepEqual(wrongAnswer.text, textValue('0 of 1 passed; failed: LifeBlinkerTest>>run'));
    const [answered] = (await runLifeCandidate()).results;
    assert.equal(answered.actual.kind, 'text', 'a wrong answer is an answer');
    assert.match(answered.error, /^expected /);
    assertExactEdit(await editLife('[ ^ 1 // 0 ]', 2), 'raising edit');
    const raised = await r1Client.runTests({imageId: LIFE_CANDIDATE, projectId: lifeProjectId});
    assert.deepEqual(raised.text, textValue('0 of 1 passed; failed: test/life-blinker'));
    assert.deepEqual(raised.allPassed, wrongAnswer.allPassed);
    const [raisedResult] = (await runLifeCandidate()).results;
    assert.deepEqual({status: raisedResult.status, actual: raisedResult.actual}, {status: 'failed', actual: null},
      'the report knows the target raised: there is no answer');
    assert.match(raisedResult.error, new RegExp(`^${zeroDivideIn(LIFE_CANDIDATE)}$`));
    Object.assign(diagnostic, {r1WrongAnswer: wrongAnswer.text.value, r1Raised: raised.text.value, raisedError: raisedResult.error});

    // (4, on the running original) The tool shows its own summary method, and the host takes a
    // version-aware observation of that position.
    const {view: selfView, selectorCount} = await r1Client.browseClass({imageId: DEV, classRef: tool.DevTestSummary});
    assert.deepEqual(selectorCount, integerValue(DEV_TOOL_CLASSES.DevTestSummary.methods.length));
    assert.deepEqual((await r1Client.showMethod({view: selfView, imageId: DEV, classRef: tool.DevTestSummary, selector: 'summary'})).display,
      textValue(`DevTestSummary>>summary\n${r1Source('summary')}`));
    const observeOriginal = () => authorizedReadSmalltalkMethodForUpdate({images, imageId: DEV,
      classRef: tool.DevTestSummary, selector: 'summary', require: developer.require});
    const observedOriginal = await observeOriginal();
    assert.equal(observedOriginal.descriptor.source, r1Source('summary'));
    assert.equal(typeof observedOriginal.versionToken, 'string');

    // (3) The isolated working candidate: an Image fork of the running original. From here on
    // nothing is sent to the original until (7) has checked it.
    const forkedAt = await images.frontier(DEV);
    await forkImageFromFrontier({images, sourceImageId: DEV, targetImageId: TOOL_CANDIDATE});
    const originalRecords = await recordsOf(images, DEV);
    const candidateTool = devToolClassesIn(toolInstallation, TOOL_CANDIDATE);

    // The NEW test first, by trusted host authoring: a new selector on the installed DevToolTests
    // through the class-builder owner, and a new Project test case with an explicit expected Value.
    await defineMethodsFromSource({images, compilation, imageId: TOOL_CANDIDATE, classRef: candidateTool.DevToolTests, lane: 'wasm',
      methods: [{selector: SUMMARY_ERROR_TEST.selector, source: SUMMARY_ERROR_TEST.source, retainMethodDefinition: true,
        captures: [{name: 'DevTestSummary', id: 'dev-tool-self-edit/DevTestSummary', value: candidateTool.DevTestSummary}]}]});
    await createProjectTestCase({images, imageId: TOOL_CANDIDATE, projectId: toolProjectId, testId: SUMMARY_ERROR_TEST.testId,
      name: SUMMARY_ERROR_TEST.testId, target: await senderFor(development, TOOL_CANDIDATE)(candidateTool.DevToolTests, 'new'),
      selector: SUMMARY_ERROR_TEST.selector, expected: SUMMARY_ERROR_TEST.expected, memberKey: summaryErrorKey});
    // The candidate's user, issued now that every test it runs exists: the seven tool tests here,
    // and Life's test here and in the Life candidate.
    const candidateUser = principal(development, 'tool-candidate-user', [
      ...await devToolTestGrants({images, imageId: TOOL_CANDIDATE, projectId: toolProjectId,
        tests: [...DEV_TOOL_TEST_CASES, SUMMARY_ERROR_TEST]}),
      ...lifeTestIn(TOOL_CANDIDATE), ...lifeTestIn(LIFE_CANDIDATE),
      ...methodPositionGrants(TOOL_CANDIDATE, candidateTool.DevTestSummary, 'summary').reader,
    ]);
    const candidateClient = (handOverErrors) => createDevToolClient({runtime: development, toolImageId: TOOL_CANDIDATE,
      tool: candidateTool, require: candidateUser.require, handOverErrors, testExecutionAuthority: testExecution});
    const runCandidateTools = () => authorizedRunProjectTests({runtime: development, imageId: TOOL_CANDIDATE,
      projectId: toolProjectId, require: candidateUser.require, executionAuthority: testExecution});
    // Falsifier: against R1's methods the new test raises, because R1 cannot hold an error outcome.
    assert.deepEqual((await candidateClient(false).runTests({imageId: TOOL_CANDIDATE, projectId: toolProjectId})).text,
      textValue('6 of 7 passed; failed: tool/test/summary-error'));
    const redReport = await runCandidateTools();
    assert.deepEqual(projectTestOutcomes(redReport), {...allPassed(r2TestKeys), [summaryErrorKey]: 'failed'});
    assert.equal(resultFor(redReport, summaryErrorKey).actual, null);
    // R1's `passed` selects with each outcome as the condition; an error Text is no Boolean.
    assert.equal(resultFor(redReport, summaryErrorKey).error, 'Symmetric Smalltalk message not understood: ifTrue: sent to a text Value');

    // (4, in the candidate) and (5): observe, then replace through the authorized seam. A reader
    // and a separate writer, each granted the one class and the positions edited.
    const positions = methodPositionGrants(TOOL_CANDIDATE, candidateTool.DevTestSummary, ...Object.keys(R2_SOURCES));
    const reader = principal(development, 'tool-candidate-reader', positions.reader);
    const editor = principal(development, 'tool-candidate-editor', positions.writer);
    const at = (selector) => ({images, imageId: TOOL_CANDIDATE, classRef: candidateTool.DevTestSummary, selector});
    const observe = (selector) => authorizedReadSmalltalkMethodForUpdate({...at(selector), require: reader.require});
    const observed = await observe('summary');
    assert.equal(observed.descriptor.source, observedOriginal.descriptor.source);
    const request = {...at('summary'), compilation, source: R2_SOURCES.summary, expectedVersionToken: observed.versionToken};
    const unedited = await images.frontier(TOOL_CANDIDATE);
    await assert.rejects(authorizedReplaceSmalltalkMethod({...request, require: reader.require}), isAuthorityError,
      'read authority and a version token are not write authority');
    assert.equal(await images.frontier(TOOL_CANDIDATE), unedited);
    assert.deepEqual(await observe('summary'), observed);
    assert.deepEqual(await authorizedReplaceSmalltalkMethod({...request, require: editor.require}), {replaced: true});
    const current = await observe('summary');
    assert.equal(current.descriptor.source, R2_SOURCES.summary);
    assert.notEqual(current.versionToken, observed.versionToken);
    const edited = await images.frontier(TOOL_CANDIDATE);
    await assert.rejects(authorizedReplaceSmalltalkMethod({...request, require: editor.require}),
      (error) => error.name === 'SmalltalkStaleMethodPositionError');
    assert.deepEqual(await authorizedReplaceSmalltalkMethod({...request, expectedVersionToken: current.versionToken,
      require: editor.require}), {replaced: true});
    assert.equal(await images.frontier(TOOL_CANDIDATE), edited, 'a stale token and an identical replay write nothing');
    for (const selector of ['passed', 'failedNames']) {
      const before = await observe(selector);
      assert.equal(before.descriptor.source, r1Source(selector));
      assert.deepEqual(await authorizedReplaceSmalltalkMethod({...at(selector), compilation, source: R2_SOURCES[selector],
        expectedVersionToken: before.versionToken, require: editor.require}), {replaced: true});
      assert.equal((await observe(selector)).descriptor.source, R2_SOURCES[selector]);
    }
    assertDemandedExactly(reader, 'the candidate reader');
    assertDemandedExactly(editor, 'the candidate editor');

    // (6) The six unchanged tests and the new one, all green in the candidate.
    const improvedClient = candidateClient(true);
    assert.deepEqual((await improvedClient.runTests({imageId: TOOL_CANDIDATE, projectId: toolProjectId})).text, textValue('7 of 7 passed'));
    const greenReport = await runCandidateTools();
    assert.deepEqual(projectTestOutcomes(greenReport), allPassed(r2TestKeys));
    for (const {testId, expected} of DEV_TOOL_TEST_CASES) {
      assert.deepEqual(resultFor(greenReport, devToolTestKey(testId)).expected, expected, `${testId} is unchanged`);
    }
    assert.deepEqual(resultFor(greenReport, summaryErrorKey).actual, SUMMARY_ERROR_TEST.expected);
    // The improvement on real Life: the raised test is named as an error, with what was raised.
    const improved = await improvedClient.runTests({imageId: LIFE_CANDIDATE, projectId: lifeProjectId});
    assert.match(improved.text.value, new RegExp(`^0 of 1 passed; errors: test/life-blinker \\(${zeroDivideIn(LIFE_CANDIDATE)}\\)$`));
    assert.deepEqual(improved.allPassed, raised.allPassed);
    diagnostic.r2Raised = improved.text.value;
    // R2 still accepts the Boolean-only hand-over, and then says what R1 says.
    assert.deepEqual((await candidateClient(false).runTests({imageId: LIFE_CANDIDATE, projectId: lifeProjectId})).text, raised.text);
    assert.deepEqual((await improvedClient.runTests({imageId: TOOL_CANDIDATE, projectId: lifeProjectId})).text, textValue('1 of 1 passed'));
    const {view: candidateView} = await improvedClient.browseClass({imageId: TOOL_CANDIDATE, classRef: candidateTool.DevTestSummary});
    assert.deepEqual((await improvedClient.showMethod({view: candidateView, imageId: TOOL_CANDIDATE,
      classRef: candidateTool.DevTestSummary, selector: 'summary'})).display, textValue(`DevTestSummary>>summary\n${R2_SOURCES.summary}`));
    assertDemandedExactly(candidateUser, 'the candidate tool user');

    // (7) The running original: not one record changed, its observed position did not move, and
    // tool R1 still works there, on Life and on its own tests, with R1's answers.
    assert.equal(await images.frontier(DEV), forkedAt, 'nothing done in the candidates wrote to the original');
    assert.deepEqual(await recordsOf(images, DEV), originalRecords);
    assert.deepEqual(await observeOriginal(), observedOriginal);
    assert.deepEqual((await r1Client.runTests({imageId: LIFE_CANDIDATE, projectId: lifeProjectId})).text, raised.text);
    assert.deepEqual((await r1Client.runTests({imageId: DEV, projectId: toolProjectId})).text, textValue('6 of 6 passed'));
    assert.deepEqual((await r1Client.runTests({imageId: DEV, projectId: lifeProjectId})).text, textValue('1 of 1 passed'));
    assert.equal(await liveState(), FROZEN_STATES[1], 'the running Life model is unchanged');
    assertDemandedExactly(developer, 'the developer');

    // (8) Capture the candidate's working Project as successor release R2.
    const descriptor = await readProjectDescriptor({images, imageId: TOOL_CANDIDATE, projectId: toolProjectId});
    const captured = await captureCurrentGraphProjectRelease({images, projectImageId: TOOL_CANDIDATE, projectId: toolProjectId,
      profile: createDeploymentProfile({project: descriptor, profileId: r1.release.profileId,
        members: descriptor.members.map(({key}) => key)})});
    assert.deepEqual(captured.material.bundle.externals, {}, 'R2 is closed');
    assert.equal(captured.release.projectId, toolProjectId);
    assert.notEqual(captured.release.releaseId, r1.release.releaseId);
    const roles = ({members}) => Object.fromEntries(members.map(({key, role}) => [key, role]));
    assert.deepEqual(roles(captured.release), {...roles(r1.release), [summaryErrorKey]: 'test'}, 'the new test travels in R2');
    r2Wire = JSON.stringify({release: captured.release, material: captured.material});
  } finally {
    await development.close();
  }
  assert.equal(JSON.stringify(r1), r1Wire, 'R1 is the same immutable material it was');
  validateProjectReleaseMaterialForRelease(r1);

  // Only release JSON crosses into a second runtime over SQLite. A local Library lists Life, R1 and
  // R2; each install is selected there by exact releaseId.
  const r2 = JSON.parse(r2Wire);
  const publisherId = 'trusted-local-fixture';
  const library = createLocalReleaseLibrary({
    publisherBindings: [{projectId: lifeProjectId, publisherId}, {projectId: toolProjectId, publisherId}],
    entries: [
      {projectId: lifeProjectId, releaseId: life.release.releaseId, publisherId, name: 'Native Life', category: 'simulation'},
      {projectId: toolProjectId, releaseId: r1.release.releaseId, publisherId, name: 'Native development tool', category: 'tool'},
      {projectId: toolProjectId, releaseId: r2.release.releaseId, publisherId, name: 'Native development tool, errors apart', category: 'tool'},
    ],
  });
  const selected = ({release, material}) => library.inspectRelease({projectId: release.projectId, releaseId: release.releaseId,
    release, material}).release;
  const installedIn = async (images, imageId) => Object.fromEntries((await library.read({images, targetImageId: imageId}))
    .entries.map(({releaseId, matchesInstalledRelease}) => [releaseId, matchesInstalledRelease]));
  // The Library's view of one Image: which listed release that Image holds.
  const holding = (...releaseIds) => Object.fromEntries([life, r1, r2].map(({release}) =>
    [release.releaseId, releaseIds.includes(release.releaseId)]));
  const directory = await mkdtemp(join(tmpdir(), 'native-dev-tool-self-edit-'));
  const filename = join(directory, 'recovered.sqlite');
  let runtime;
  try {
    runtime = await composeFreshRuntime(filename);
    let {images, compilation} = runtime;
    // Guarded first installs into independently bootstrapped Images, recompilation forbidden: Life
    // and R2 into one; the unchanged R1 material into another (the known-good recovery path).
    const installs = new Map();
    for (const [imageId, wires] of [[RECOVERED, [[life, LIFE_GLOBALS], [r2, DEV_TOOL_GLOBALS]]], [KNOWN_GOOD, [[r1, DEV_TOOL_GLOBALS]]]]) {
      const standard = await prepareGuardedTarget({images, compilation, imageId});
      assert.deepEqual(await installedIn(images, imageId), holding());
      const allowRecompilation = forbidRecompilation(compilation);
      for (const [wire, applicationGlobals] of wires) {
        installs.set(wire.release.releaseId, await installGuardedNativeRelease({images, imageId, standard,
          release: selected(wire), material: wire.material, applicationGlobals}));
      }
      allowRecompilation();
    }
    assert.deepEqual(await installedIn(images, RECOVERED), holding(life.release.releaseId, r2.release.releaseId));
    assert.deepEqual(await installedIn(images, KNOWN_GOOD), holding(r1.release.releaseId));

    // (9) Close, reopen and recover. The recovered tools run without recompiling.
    await runtime.close();
    runtime = null;
    runtime = await composeFreshRuntime(filename);
    ({images, compilation} = runtime);
    let allowRecompilation = forbidRecompilation(compilation);
    const recover = async (imageId, {release}) => {
      const recovered = await readManagedProjectInstallation({images, targetImageId: imageId, projectId: release.projectId});
      assert.deepEqual(recovered, installs.get(release.releaseId));
      return recovered;
    };
    const recoveredLife = await recover(RECOVERED, life);
    const recoveredR2 = await recover(RECOVERED, r2);
    const knownGoodR1 = await recover(KNOWN_GOOD, r1);
    assert.deepEqual(await installedIn(images, RECOVERED), holding(life.release.releaseId, r2.release.releaseId));
    assert.deepEqual(await installedIn(images, KNOWN_GOOD), holding(r1.release.releaseId));
    // An installation is not a working Project: the host names the installed members in one.
    await createWorkingProject({images, imageId: RECOVERED, projectId: toolProjectId, name: 'Native development tool',
      release: r2.release, installation: recoveredR2});
    await createWorkingProject({images, imageId: KNOWN_GOOD, projectId: toolProjectId, name: 'Native development tool',
      release: r1.release, installation: knownGoodR1});
    const recoveredTool = devToolClassesIn(recoveredR2);
    const lifeModel = membersOf(recoveredLife)['app/class/LifeModel'];
    const nextLifeModel = objectRef(NEXT_CANDIDATE, lifeModel.objectId);
    // Life's test in the recovered Image, by trusted host authoring (step 10 uses it). It is
    // declared before the principals are issued, because each is granted the exact entries it runs
    // (ADR 0104). It compiles LifeBlinkerTest, so the ban on recompilation is lifted for this step
    // alone; the recovered tools below still run under the ban.
    allowRecompilation();
    const lifeTest = await declareLifeBlinkerTest({runtime, imageId: RECOVERED, projectId: lifeProjectId,
      release: life.release, installation: recoveredLife});
    allowRecompilation = forbidRecompilation(compilation);
    const lifeTestIn = (imageId) => lifeBlinkerTestGrants(imageId, {projectId: lifeProjectId, ...lifeTest});
    const populationTestIn = (imageId) => lifePopulationTestGrants(imageId, {projectId: lifeProjectId, testObject: lifeTest.testObject});
    const maintainer = principal(runtime, 'recovered-developer', [
      ...await devToolTestGrants({images, imageId: RECOVERED, projectId: toolProjectId, tests: [...DEV_TOOL_TEST_CASES, SUMMARY_ERROR_TEST]}),
      ...lifeTestIn(RECOVERED), ...lifeTestIn(NEXT_CANDIDATE), ...populationTestIn(NEXT_CANDIDATE),
      ...methodPositionGrants(RECOVERED, recoveredTool.DevTestSummary, 'summary').reader,
      ...methodPositionGrants(RECOVERED, lifeModel, 'nextState').reader,
      ...methodPositionGrants(NEXT_CANDIDATE, nextLifeModel, 'nextState').reader,
    ]);
    const keeper = principal(runtime, 'known-good-keeper', [
      ...await devToolTestGrants({images, imageId: KNOWN_GOOD, projectId: toolProjectId, tests: DEV_TOOL_TEST_CASES}),
      ...lifeTestIn(NEXT_CANDIDATE), ...populationTestIn(NEXT_CANDIDATE),
    ]);
    const recoveredTestExecution = runtime.authority.issue({principal: 'recovered-test-execution', grants: []});
    // ONE external client for both releases. The host selected each release, so it chooses the
    // hand-over that release understands.
    const r2Client = createDevToolClient({runtime, toolImageId: RECOVERED, tool: recoveredTool, require: maintainer.require, handOverErrors: true,
      testExecutionAuthority: recoveredTestExecution});
    const r1Client = createDevToolClient({runtime, toolImageId: KNOWN_GOOD, tool: devToolClassesIn(knownGoodR1), require: keeper.require,
      testExecutionAuthority: recoveredTestExecution});
    assert.deepEqual((await r2Client.runTests({imageId: RECOVERED, projectId: toolProjectId})).text, textValue('7 of 7 passed'));
    assert.deepEqual((await r1Client.runTests({imageId: KNOWN_GOOD, projectId: toolProjectId})).text, textValue('6 of 6 passed'));
    const recoveredReport = await authorizedRunProjectTests({runtime, imageId: RECOVERED, projectId: toolProjectId, require: maintainer.require,
      executionAuthority: recoveredTestExecution});
    assert.deepEqual(projectTestOutcomes(recoveredReport), allPassed(r2TestKeys));
    assert.deepEqual(resultFor(recoveredReport, summaryErrorKey).expected, SUMMARY_ERROR_TEST.expected);
    const {view: recoveredSelf} = await r2Client.browseClass({imageId: RECOVERED, classRef: recoveredTool.DevTestSummary});
    assert.deepEqual((await r2Client.showMethod({view: recoveredSelf, imageId: RECOVERED, classRef: recoveredTool.DevTestSummary,
      selector: 'summary'})).display, textValue(`DevTestSummary>>summary\n${R2_SOURCES.summary}`));
    allowRecompilation();

    // (10) The next development change, on Life, carried by the recovered R2 (Life's test was
    // declared above).
    assert.deepEqual((await r2Client.inspectProject({imageId: RECOVERED, projectId: lifeProjectId})).overview,
      textValue('Project Installed native Life: 40 members; code 38, data 1, test 1'));
    const {view: lifeView} = await r2Client.browseClass({imageId: RECOVERED, classRef: lifeModel});
    const shown = await r2Client.showMethod({view: lifeView, imageId: RECOVERED, classRef: lifeModel, selector: 'nextState'});
    assert.deepEqual(shown.display, textValue(`LifeModel>>nextState\n${authoredLife.expectedSource}`));
    assert.deepEqual((await r2Client.runTests({imageId: RECOVERED, projectId: lifeProjectId})).text, textValue('1 of 1 passed'));

    // A candidate of the recovered Image, and a test of the change first (trusted host authoring).
    await forkImageFromFrontier({images, sourceImageId: RECOVERED, targetImageId: NEXT_CANDIDATE});
    await declareLifePopulationTest({runtime, imageId: NEXT_CANDIDATE, projectId: lifeProjectId,
      testClass: objectRef(NEXT_CANDIDATE, lifeTest.testClass.objectId), testObject: objectRef(NEXT_CANDIDATE, lifeTest.testObject.objectId)});
    const summaries = async () => [
      (await r2Client.runTests({imageId: NEXT_CANDIDATE, projectId: lifeProjectId})).text,
      (await r1Client.runTests({imageId: NEXT_CANDIDATE, projectId: lifeProjectId})).text,
    ];
    const failing = textValue('1 of 2 passed; failed: LifeBlinkerTest>>population');
    assert.deepEqual(await summaries(), [failing, failing], 'a wrong answer reads the same in R1 and R2');

    // Two authorized edits of nextState in the candidate. The first attempt never initializes its
    // count; R2 names both raised tests as errors with what was raised, R1 cannot.
    const fixed = populationAnsweringSource(authoredLife.expectedSource);
    const firstAttempt = replaceOnce(fixed, 'alive := 0.\n', '');
    const editNext = async (source, attempt) => {
      const recoveredAt = await images.frontier(RECOVERED);
      const edit = await editMethodAtPosition({runtime, imageId: NEXT_CANDIDATE, classRef: nextLifeModel, selector: 'nextState', source,
        principals: {reader: `next-reader-${attempt}`, writer: `next-editor-${attempt}`}});
      assertExactEdit(edit, `next edit ${attempt}`);
      assert.equal(await images.frontier(RECOVERED), recoveredAt, 'the candidate edit wrote nothing to the recovered Image');
      return edit;
    };
    assert.equal((await editNext(firstAttempt, 1)).observed.descriptor.source, authoredLife.expectedSource);
    const nilPlus = nilPlusIn(NEXT_CANDIDATE);
    const [r2Errors, r1Errors] = await summaries();
    Object.assign(diagnostic, {r2NextErrors: r2Errors.value, r1NextErrors: r1Errors.value});
    assert.deepEqual(r2Errors, textValue(`0 of 2 passed; errors: test/life-blinker (${nilPlus}), test/life-population (${nilPlus})`));
    assert.deepEqual(r1Errors, textValue('0 of 2 passed; failed: test/life-blinker, test/life-population'));
    const {view: nextView} = await r2Client.browseClass({imageId: NEXT_CANDIDATE, classRef: nextLifeModel});
    assert.deepEqual((await r2Client.showMethod({view: nextView, imageId: NEXT_CANDIDATE, classRef: nextLifeModel, selector: 'nextState'})).display,
      textValue(`LifeModel>>nextState\n${firstAttempt}`));
    assert.equal((await editNext(fixed, 2)).observed.descriptor.source, firstAttempt, 'the fix starts from the recovered first attempt');
    assert.deepEqual(await summaries(), [textValue('2 of 2 passed'), textValue('2 of 2 passed')]);

    // The recovered Image's Life is untouched, and both installations are still what was selected.
    assert.deepEqual((await r2Client.showMethod({view: lifeView, imageId: RECOVERED, classRef: lifeModel, selector: 'nextState'})).display,
      shown.display);
    assert.deepEqual((await r2Client.runTests({imageId: RECOVERED, projectId: lifeProjectId})).text, textValue('1 of 1 passed'));
    assert.deepEqual(await installedIn(images, RECOVERED), holding(life.release.releaseId, r2.release.releaseId));
    assertDemandedExactly(maintainer, 'the recovered developer');
    assertDemandedExactly(keeper, 'the known-good keeper');
    console.log(JSON.stringify({diagnostic: 'native-dev-tool-self-edit', r1ReleaseId: r1.release.releaseId,
      r2ReleaseId: r2.release.releaseId, ...diagnostic}));
  } finally {
    try {
      if (runtime) await runtime.close();
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  }
});
