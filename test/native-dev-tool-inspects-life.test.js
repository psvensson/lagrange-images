// ADR 0101 section 2 / bead lagrange-images-wsjb, slice S2b. The INSTALLED development tool does
// real development work on the INSTALLED native Life application: it inspects Life's Project,
// counts the selectors of LifeModel, shows the retained source of a selected method, refuses a
// selector LifeModel does not have, and runs and summarizes Life's existing native test.
//
// Native code has no reflection or authority surface, so a small headless client
// (test/support/dev-tool-client.js) calls the existing authorized host seams for one principal
// and hands each observation to the tool by ordinary sends. Every count and Text asserted below
// is the answer of an installed native tool method; the expected Texts are literal and in
// formats only the tool's source defines. That the answers come from the tool's methods and not
// from the host is S2a's fork proof (test/native-dev-tool-project.test.js); it is not repeated.
//
// Evidence label: host-mediated observation over local backends. Not self-hosting, and not a
// managed service. No close and reopen here: S2a and test/native-life-serialized-state.test.js
// already recover each installation after a reopen.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import './ensure-node-crypto.test-helper.js';
import {
  AuthorityError,
  OBJECT_READ_OPERATION,
  SMALLTALK_METHOD_READ_OPERATION,
  booleanValue,
  createRuntime,
  forkImageFromFrontier,
  integerValue,
  objectRef,
  objectResource,
  projectObjectId,
  readManagedProjectInstallation,
  readProjectDescriptor,
  textValue,
} from '../src/runtime.js';
import {LIFE_METHOD_SCOPE, senderFor} from './support/life-m5-witness.js';
import {
  LIFE_GLOBALS,
  authorRelease,
  declareLifeBlinkerTest,
  editMethodAtPosition,
  lifeBlinkerTestGrants,
  methodPositionGrants,
} from './support/native-life-release.js';
import {DEV_TOOL_GLOBALS, authorDevToolRelease, devToolClassKey} from './support/native-dev-tool.js';
import {installGuardedNativeRelease, prepareGuardedTarget} from './support/native-guarded-install.js';
import {createDevToolClient} from './support/dev-tool-client.js';

// ONE Image holds both managed installations: native Life and the development tool.
const IMAGE = 'dev-tool-life';
const CANDIDATE = 'dev-tool-life-candidate';
const SELECTOR = 'nextState';

const isAuthorityError = (error) => error instanceof AuthorityError;
const grantKey = ({operation, resource}) => JSON.stringify([operation, resource]);

test('the installed development tool inspects installed native Life and summarizes its test', {timeout: 300_000}, async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/life-m5-release.json', import.meta.url), 'utf8'));
  const authored = await authorRelease(fixture, {editableNextState: true});
  const life = JSON.parse(authored.wire);
  const tool = JSON.parse(await authorDevToolRelease());
  const {projectId} = life.release;
  assert.notEqual(tool.release.projectId, projectId);
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;

    // Two guarded first installs into one Image, each approved at the Image's current frontier.
    const standard = await prepareGuardedTarget({images, compilation, imageId: IMAGE});
    const lifeInstallation = await installGuardedNativeRelease({images, imageId: IMAGE, standard,
      release: life.release, material: life.material, applicationGlobals: LIFE_GLOBALS});
    const toolInstallation = await installGuardedNativeRelease({images, imageId: IMAGE, standard,
      release: tool.release, material: tool.material, applicationGlobals: DEV_TOOL_GLOBALS});
    for (const installation of [lifeInstallation, toolInstallation]) {
      assert.deepEqual(await readManagedProjectInstallation({images, targetImageId: IMAGE,
        projectId: installation.projectId}), installation);
    }
    const toolAt = Object.fromEntries(toolInstallation.members.map(({key, target}) => [key, target]));
    const toolClasses = Object.fromEntries(['DevProjectView', 'DevClassView', 'DevTestSummary']
      .map((name) => [name, toolAt[devToolClassKey(name)]]));
    const lifeModel = lifeInstallation.members.find(({key}) => key === 'app/class/LifeModel').target;

    // Life's working Project and its native test, exactly as slice S1 declares them.
    const {testObject, testCase} = await declareLifeBlinkerTest({runtime, imageId: IMAGE, projectId,
      release: life.release, installation: lifeInstallation});

    // One principal with exactly the grants the seams demand: the Life Project object (reading it
    // demands it, and so does running its tests), the LifeModel class and its nextState position,
    // and what running Life's test demands besides the Project (ADR 0104): reading its test case
    // and executing its one entry, here and in the fork made below.
    const lifeProject = (imageId) => ({operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, projectObjectId(projectId))});
    const lifeTest = (imageId) => lifeBlinkerTestGrants(imageId, {projectId, testObject, testCase});
    assert.deepEqual(lifeTest(IMAGE)[0], lifeProject(IMAGE));
    const grants = [...lifeTest(IMAGE), ...methodPositionGrants(IMAGE, lifeModel, SELECTOR).reader, ...lifeTest(CANDIDATE)];
    // Life's test runs image-native code only, so its execution authority is an explicit, issued
    // context with no grants (ADR 0104). It is not the principal's authority.
    const lifeTestExecution = runtime.authority.issue({principal: 'life-test-execution', grants: []});
    const clientFor = (principal, granted, demands = []) => {
      const context = runtime.authority.issue({principal, grants: granted});
      return createDevToolClient({runtime, toolImageId: IMAGE, tool: toolClasses, testExecutionAuthority: lifeTestExecution,
        require: (demand) => {
          demands.push(demand);
          runtime.authority.require(context, demand);
        }});
    };
    const demands = [];
    const client = clientFor('dev-tool-user', grants, demands);
    const send = senderFor(runtime, IMAGE);

    // The overview of the REAL Life Project. The tool holds every member: its counts match the
    // roles of the descriptor this test reads on its own, outside the client.
    const {view: projectView, overview} = await client.inspectProject({imageId: IMAGE, projectId});
    assert.deepEqual(overview, textValue('Project Installed native Life: 40 members; code 38, data 1, test 1'));
    const descriptor = await readProjectDescriptor({images, imageId: IMAGE, projectId});
    assert.deepEqual(await send(projectView, 'memberCount'), integerValue(descriptor.members.length));
    for (const role of ['code', 'data', 'test']) {
      assert.deepEqual(await send(projectView, 'countForRole:', [textValue(role)]),
        integerValue(descriptor.members.filter((member) => member.role === role).length), role);
    }
    const testKeys = await send(projectView, 'keysForRole:', [textValue('test')]);
    assert.deepEqual(await send(testKeys, 'size'), integerValue(1));
    assert.deepEqual(await send(testKeys, 'first'), textValue('test/life-blinker'));

    // The real selectors of LifeModel, then the retained source of nextState: the source the
    // release authored, rendered by the tool.
    const {view: classView, selectorCount} = await client.browseClass({imageId: IMAGE, classRef: lifeModel});
    assert.deepEqual(selectorCount, integerValue(10));
    assert.equal(LIFE_METHOD_SCOPE.filter((id) => id.startsWith('cuis-method/Life/LifeModel/instance/')).length, 10);
    assert.deepEqual(await send(classView, 'display'), textValue('LifeModel: no selector selected'));
    const shown = await client.showMethod({view: classView, imageId: IMAGE, classRef: lifeModel, selector: SELECTOR});
    assert.deepEqual(shown.selected, booleanValue(true));
    assert.match(authored.expectedSource, /^\[/);
    assert.deepEqual(shown.display, textValue(`LifeModel>>nextState\n${authored.expectedSource}`));

    // A selector LifeModel does not have: the tool refuses it, and the host observes nothing.
    const demandedBeforeRefusal = demands.length;
    assert.deepEqual(await client.showMethod({view: classView, imageId: IMAGE, classRef: lifeModel, selector: 'step'}),
      {selected: booleanValue(false), display: textValue('LifeModel>>step is not a selector of LifeModel')});
    assert.equal(demands.length, demandedBeforeRefusal, 'a refused selection is not observed');

    // Life's existing native test, run by the authorized runner and summarized by the tool.
    const passing = await client.runTests({imageId: IMAGE, projectId});
    assert.deepEqual(passing.text, textValue('1 of 1 passed'));
    assert.deepEqual(passing.allPassed, booleanValue(true));

    // Falsifier (a): an Image fork whose nextState is replaced by a wrong method through the
    // authorized position. The SAME client and tool name the failing test; the original still
    // passes and still shows the authored source.
    const forkedAt = await images.frontier(IMAGE);
    await forkImageFromFrontier({images, sourceImageId: IMAGE, targetImageId: CANDIDATE});
    const edit = await editMethodAtPosition({runtime, imageId: CANDIDATE, classRef: objectRef(CANDIDATE, lifeModel.objectId),
      selector: SELECTOR, source: '[ ^ self ]', principals: {reader: 'dev-tool-fork-reader', writer: 'dev-tool-fork-editor'}});
    assert.equal(edit.observed.descriptor.source, authored.expectedSource);
    assert.deepEqual(edit.outcome, {replaced: true});
    assert.equal(await images.frontier(IMAGE), forkedAt, 'the fork edit wrote nothing to the original');
    const failing = await client.runTests({imageId: CANDIDATE, projectId});
    assert.deepEqual(failing.text, textValue('0 of 1 passed; failed: LifeBlinkerTest>>run'));
    assert.deepEqual(failing.allPassed, booleanValue(false));
    const original = await client.runTests({imageId: IMAGE, projectId});
    assert.deepEqual(original.text, textValue('1 of 1 passed'));
    assert.deepEqual((await client.showMethod({view: classView, imageId: IMAGE, classRef: lifeModel, selector: SELECTOR})).display,
      shown.display);

    // Falsifier (b): without the Project grant the client operation fails with AuthorityError
    // before the tool hears anything. No tool object is made or fed, so the Image frontier does
    // not move, and the tool objects made above answer exactly as before.
    const withoutProject = clientFor('dev-tool-no-project',
      grants.filter((grant) => grantKey(grant) !== grantKey(lifeProject(IMAGE))));
    const deniedAt = await images.frontier(IMAGE);
    await assert.rejects(withoutProject.inspectProject({imageId: IMAGE, projectId}), isAuthorityError);
    await assert.rejects(withoutProject.runTests({imageId: IMAGE, projectId}), isAuthorityError);
    assert.equal(await images.frontier(IMAGE), deniedAt);
    assert.deepEqual(await send(projectView, 'overview'), overview);
    assert.deepEqual(await send(passing.summary, 'summary'), textValue('1 of 1 passed'));
    assert.deepEqual(await send(failing.summary, 'summary'), textValue('0 of 1 passed; failed: LifeBlinkerTest>>run'));
    assert.deepEqual(await send(classView, 'display'), shown.display);

    // Without the method position grant, the tool keeps the selection it decided and receives
    // no source.
    const classOnly = clientFor('dev-tool-class-only',
      grants.filter(({operation}) => operation !== SMALLTALK_METHOD_READ_OPERATION));
    const {view: unobserved} = await classOnly.browseClass({imageId: IMAGE, classRef: lifeModel});
    await assert.rejects(classOnly.showMethod({view: unobserved, imageId: IMAGE, classRef: lifeModel, selector: SELECTOR}),
      isAuthorityError);
    assert.deepEqual(await send(unobserved, 'display'), textValue('LifeModel>>nextState (source not observed)'));

    // Every grant of the one principal was demanded, and nothing else was.
    assert.deepEqual(new Set(demands.map(grantKey)), new Set(grants.map(grantKey)));
    console.log(JSON.stringify({diagnostic: 'native-dev-tool-inspects-life', image: IMAGE,
      overview: overview.value, passing: passing.text.value, failing: failing.text.value}));
  } finally {
    await runtime.close();
  }
});
