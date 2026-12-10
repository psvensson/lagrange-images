// ADR 0101 / lagrange-images-wsjb, slice S1. Installed native Life gets one real native
// Project test under the existing Project test conventions. The test is an ordinary native
// class authored in the installed Image; the runner is the existing authorized Project test
// seam. The JavaScript oracle (FROZEN_STATES) stays the independent source of the expected
// value. No change under src/, no second Life implementation and no published global.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import './ensure-node-crypto.test-helper.js';
import {
  AuthorityError,
  OBJECT_READ_OPERATION,
  PROJECT_TEST_REPORT_V1,
  authorizedRunProjectTests,
  createProjectTestCase,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  forkImageFromFrontier,
  integerValue,
  methodBlockRef,
  methodSource,
  objectRef,
  objectResource,
  projectObjectId,
  textValue,
} from '../src/runtime.js';
import {
  FROZEN_STATES,
  assertProviderAbsence,
  nativeGlobalsFor,
  readBlinkerState,
  senderFor,
} from './support/life-m5-witness.js';
import {
  CANDIDATE,
  TARGET,
  authorRelease,
  createWorkingProject,
  editMethodAtPosition,
  installGuardedRelease,
} from './support/native-life-release.js';

// The test builds its OWN model from the frozen 4x5 blinker fixture, steps it twice and
// renders the three generations. It names Array, Point and Text as globals. LifeModel is
// not a global in the installed Image, so the test object holds that class in `lifeModel`.
const RUN_SOURCE = `[ | row pattern model |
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

const TEST_METHODS = [
  {selector: 'lifeModel:', source: '[ :aClass | lifeModel := aClass. ^ self ]'},
  {selector: 'render:on:', source: RENDER_SOURCE},
  {selector: 'run', source: RUN_SOURCE},
].map((method) => ({...method, retainMethodDefinition: true}));

test('installed native Life runs its own native Project test, and a broken nextState fails it', {timeout: 240_000}, async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/life-m5-release.json', import.meta.url), 'utf8'));
  const authored = await authorRelease(fixture, {editableNextState: true});
  const {release, material} = JSON.parse(authored.wire);
  const {projectId} = release;
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    assertProviderAbsence(runtime, 'installed native Life');
    const installation = await installGuardedRelease({images, compilation, imageId: TARGET, release, material});
    const installedRoots = Object.fromEntries(installation.members.map(({key, target}) => [key, target]));
    const lifeModel = installedRoots['app/class/LifeModel'];
    const liveModel = installedRoots['app/state/blinker'];

    // The test class, authored from source in the installed Image, WASM lane, typed declarations.
    const {classRef: testClass} = await ensureClassFromDeclaration({
      images, imageId: TARGET, name: 'LifeBlinkerTest', instanceVariables: ['lifeModel'],
    });
    const authoring = {images, compilation, imageId: TARGET, classRef: testClass, lane: 'wasm'};
    // The managed install publishes no application global: source cannot name LifeModel here.
    const unchanged = await images.frontier(TARGET);
    await assert.rejects(defineMethodsFromSource({...authoring, methods: [{selector: 'probe', source: '[ ^ LifeModel ]'}]}),
      /unbound Symmetric Smalltalk name: LifeModel/);
    assert.equal(await images.frontier(TARGET), unchanged);
    await defineMethodsFromSource({...authoring, methods: TEST_METHODS});
    const runMethod = await methodBlockRef({images, imageId: TARGET, classRef: testClass, selector: 'run'});
    assert.equal(await methodSource({images, imageId: TARGET, blockRef: runMethod, selector: 'run'}), RUN_SOURCE);
    const runBlock = await images.getBlock(TARGET, runMethod.objectId);
    assert.equal((await images.getCodeArtifact(TARGET, runBlock.code.objectId)).representation, 'wasm-function/v2');

    // The test object gets the installed LifeModel class through an ordinary send.
    const send = senderFor(runtime, TARGET);
    const testObject = await send(testClass, 'new');
    assert.deepEqual(await send(testObject, 'lifeModel:', [lifeModel]), testObject);

    // A working Project of the installation, with the test declared under the existing conventions.
    await createWorkingProject({images, imageId: TARGET, projectId, name: 'Installed native Life',
      release, installation});
    const expected = textValue(FROZEN_STATES.join(' '));
    const testCase = await createProjectTestCase({images, imageId: TARGET, projectId, testId: 'life-blinker',
      name: 'LifeBlinkerTest>>run', target: testObject, selector: 'run', expected});
    const projectResource = (imageId) => objectResource(imageId, projectObjectId(projectId));
    const runAs = (context, imageId, demands = []) => authorizedRunProjectTests({runtime, imageId, projectId,
      require: (demand) => {
        demands.push(demand);
        runtime.authority.require(context, demand);
      }});
    const summary = (imageId, passed) => ({format: PROJECT_TEST_REPORT_V1, projectId, imageId, passed,
      totalCount: 1, passedCount: passed ? 1 : 0, failedCount: passed ? 0 : 1});

    // A principal without the Project grant is refused before anything is read or written.
    const stranger = runtime.authority.issue({principal: 'life-test-stranger', grants: []});
    const touched = [];
    const watched = new Proxy(images, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== 'function') return value;
        return (...args) => {
          touched.push(property);
          return value.apply(target, args);
        };
      },
    });
    const beforeDenied = await images.frontier(TARGET);
    await assert.rejects(authorizedRunProjectTests({runtime, images: watched, imageId: TARGET, projectId,
      authority: runtime.authority, authorityContext: stranger}), (error) => error instanceof AuthorityError);
    assert.deepEqual(touched, [], 'the denied run read and wrote nothing');
    assert.equal(await images.frontier(TARGET), beforeDenied);

    // The live installed model, read through the frozen accessor oracle.
    const globals = await nativeGlobalsFor(images, TARGET);
    const pointAt = (x, y) => send(globals.get('Point'), 'x:y:', [integerValue(x), integerValue(y)]);
    const liveState = () => readBlinkerState(send, liveModel, pointAt);
    assert.equal(await liveState(), FROZEN_STATES[1], 'the released live state');
    const recordsBefore = new Map((await images.listRecords(TARGET)).map((record) => [record.id, record]));

    // The authorized run. The runner holds exactly the one grant the seam demands.
    const runner = runtime.authority.issue({principal: 'life-test-runner', grants: [
      {operation: OBJECT_READ_OPERATION, resource: projectResource(TARGET)},
    ]});
    const demands = [];
    const report = await runAs(runner, TARGET, demands);
    assert.deepEqual(demands, [{operation: OBJECT_READ_OPERATION, resource: projectResource(TARGET)}]);
    const passing = {projectId, imageId: TARGET, key: testCase.memberKey, name: 'LifeBlinkerTest>>run',
      status: 'passed', actual: expected, expected, error: null};
    assert.deepEqual(report, {...summary(TARGET, true), results: [passing]});

    // The run built its own model. The live model and every record that existed before are unchanged.
    assert.equal(await liveState(), FROZEN_STATES[1]);
    const recordsAfter = new Map((await images.listRecords(TARGET)).map((record) => [record.id, record]));
    for (const [id, record] of recordsBefore) assert.deepEqual(recordsAfter.get(id), record, id);

    // Falsifier: an Image fork whose nextState is replaced by a wrong method through the
    // authorized position. The SAME Project test runs there and fails with the wrong rendering.
    const forkedAt = await images.frontier(TARGET);
    await forkImageFromFrontier({images, sourceImageId: TARGET, targetImageId: CANDIDATE});
    const broken = '[ ^ self ]';
    const edit = await editMethodAtPosition({runtime, imageId: CANDIDATE, classRef: objectRef(CANDIDATE, lifeModel.objectId),
      selector: 'nextState', source: broken, principals: {reader: 'life-fork-reader', writer: 'life-fork-editor'}});
    assert.equal(edit.observed.descriptor.source, authored.expectedSource);
    assert.deepEqual(edit.outcome, {replaced: true});
    assert.equal((await edit.read()).descriptor.source, broken);
    const forkRunner = runtime.authority.issue({principal: 'life-fork-runner', grants: [
      {operation: OBJECT_READ_OPERATION, resource: projectResource(CANDIDATE)},
    ]});
    const failed = await runAs(forkRunner, CANDIDATE);
    const stuck = textValue([FROZEN_STATES[0], FROZEN_STATES[0], FROZEN_STATES[0]].join(' '));
    const [failure] = failed.results;
    assert.deepEqual({...failed, results: undefined}, {...summary(CANDIDATE, false), results: undefined});
    assert.deepEqual({...failure, error: undefined},
      {...passing, imageId: CANDIDATE, status: 'failed', actual: stuck, error: undefined});
    assert.notDeepEqual(failure.actual, failure.expected);
    assert.match(failure.error, /^expected /);

    // The fork did not reach the original, and the original's test still passes.
    assert.equal(await images.frontier(TARGET), forkedAt);
    assert.deepEqual(await runAs(runner, TARGET), report);
    assert.equal(await liveState(), FROZEN_STATES[1]);
    console.log(JSON.stringify({diagnostic: 'native-life-project-test', releaseId: release.releaseId,
      original: report.results[0].status, fork: failure.status}));
  } finally {
    await runtime.close();
  }
});
