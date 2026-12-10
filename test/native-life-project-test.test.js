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
  createRuntime,
  defineMethodsFromSource,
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
  LIFE_BLINKER_RUN_SOURCE,
  TARGET,
  authorRelease,
  declareLifeBlinkerTest,
  editMethodAtPosition,
  installGuardedRelease,
  lifeBlinkerTestGrants,
} from './support/native-life-release.js';

// The test class (LifeBlinkerTest) and its source live in test/support/native-life-release.js,
// so the development tool witness declares the SAME test.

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
    // The test object gets the installed LifeModel class through an ordinary send, and a working
    // Project of the installation declares it under the existing conventions (shared helper).
    const {testClass, testObject, testCase} = await declareLifeBlinkerTest({runtime, imageId: TARGET, projectId, release, installation});
    // The managed install publishes no application global: source cannot name LifeModel here.
    const authoring = {images, compilation, imageId: TARGET, classRef: testClass, lane: 'wasm'};
    const unchanged = await images.frontier(TARGET);
    await assert.rejects(defineMethodsFromSource({...authoring, methods: [{selector: 'probe', source: '[ ^ LifeModel ]'}]}),
      /unbound Symmetric Smalltalk name: LifeModel/);
    assert.equal(await images.frontier(TARGET), unchanged);
    const runMethod = await methodBlockRef({images, imageId: TARGET, classRef: testClass, selector: 'run'});
    assert.equal(await methodSource({images, imageId: TARGET, blockRef: runMethod, selector: 'run'}), LIFE_BLINKER_RUN_SOURCE);
    const runBlock = await images.getBlock(TARGET, runMethod.objectId);
    assert.equal((await images.getCodeArtifact(TARGET, runBlock.code.objectId)).representation, 'wasm-function/v2');
    const send = senderFor(runtime, TARGET);
    const expected = textValue(FROZEN_STATES.join(' '));
    assert.deepEqual(testCase.expected, expected);
    const projectResource = (imageId) => objectResource(imageId, projectObjectId(projectId));
    // ADR 0104: the test runs image-native code only, so its execution authority is an explicit,
    // issued context with no grants. It is required, and it is never the runner's own context.
    const lifeTestExecution = runtime.authority.issue({principal: 'life-test-execution', grants: []});
    const runAs = (context, imageId, demands = []) => authorizedRunProjectTests({runtime, imageId, projectId,
      executionAuthority: lifeTestExecution,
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
      authority: runtime.authority, authorityContext: stranger, executionAuthority: lifeTestExecution}),
    (error) => error instanceof AuthorityError && error.resource === projectResource(TARGET));
    assert.deepEqual(touched, [], 'the denied run read and wrote nothing');
    assert.equal(await images.frontier(TARGET), beforeDenied);

    // The live installed model, read through the frozen accessor oracle.
    const globals = await nativeGlobalsFor(images, TARGET);
    const pointAt = (x, y) => send(globals.get('Point'), 'x:y:', [integerValue(x), integerValue(y)]);
    const liveState = () => readBlinkerState(send, liveModel, pointAt);
    assert.equal(await liveState(), FROZEN_STATES[1], 'the released live state');
    const recordsBefore = new Map((await images.listRecords(TARGET)).map((record) => [record.id, record]));

    // ADR 0104: the Project grant discovers the test but neither inspects nor runs it. The run
    // passes the Project demand and is refused at the test-case demand, before the test case is
    // read, and nothing is written.
    const discoverOnly = runtime.authority.issue({principal: 'life-test-discoverer', grants: [
      {operation: OBJECT_READ_OPERATION, resource: projectResource(TARGET)},
    ]});
    const refusedDemands = [];
    const beforeRefused = await images.frontier(TARGET);
    await assert.rejects(runAs(discoverOnly, TARGET, refusedDemands), (error) => error instanceof AuthorityError);
    assert.deepEqual(refusedDemands, lifeBlinkerTestGrants(TARGET, {projectId, testObject, testCase}).slice(0, 2));
    assert.equal(await images.frontier(TARGET), beforeRefused);

    // The authorized run. The runner holds exactly the grants the seam demands, and the seam
    // demands exactly those, in order: discover the Project, inspect the test case, execute its
    // one entry. The test code itself runs with no host capabilities.
    const runnerGrants = lifeBlinkerTestGrants(TARGET, {projectId, testObject, testCase});
    const runner = runtime.authority.issue({principal: 'life-test-runner', grants: runnerGrants});
    const demands = [];
    const report = await runAs(runner, TARGET, demands);
    assert.deepEqual(demands, runnerGrants);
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
    // The fork runner holds the same three grants for the forked copies, and no grant in TARGET.
    const forkGrants = lifeBlinkerTestGrants(CANDIDATE, {projectId, testObject, testCase});
    const forkRunner = runtime.authority.issue({principal: 'life-fork-runner', grants: forkGrants});
    const forkDemands = [];
    const failed = await runAs(forkRunner, CANDIDATE, forkDemands);
    assert.deepEqual(forkDemands, forkGrants);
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
