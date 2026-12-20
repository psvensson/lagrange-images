// The application witness of the real lane: native Life on the backend the lane forms, walked in
// the owner's order as separately timed phases. Each phase is one suite case, so a failure names
// it: `transaction` (the public backend round trip, the lane's own unchanged scenario),
// `target-image` (the target Image and its standard WASM image), `release-publication` (the
// guarded first install of the native Life release), `execution` (the installed model stepped and
// read back), `project-test` (Life's own native Project test, authored in the installed Image and
// run through the trusted runner) and `recovery` (a fresh Images runtime over the same running
// application node reads the installation back and runs Life without recompiling).
//
// Composition only: the release is authored, installed, tested and read through the shared
// native Life helpers (test/support/native-life-release.js, native-guarded-install.js,
// life-m5-witness.js) that the SQLite-backed witnesses use. No second Life implementation,
// installer, runner, retry or wait. Every Images runtime here attaches to the backend's running
// application node through the existing non-owning seam (`ownsRuntime: false`), so closing one
// closes its session and caches and never the node.
//
// Recovery scope: a closed and reopened Images runtime and session over the SAME running
// application node, whose Core process is never stopped. Core allows one embedded runtime per
// process lifetime (Core architecture/application-database-sessions.md:61-65 at 9a27240), and the
// peers are children of the application process, so an application-node process restart needs a
// different composition. This is not a Core process restart, failover, distributed recovery or a
// multi-host result.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {
  LagrangeBackend,
  createRuntime,
  exportGraphBundleWithSourceMap,
  integerValue,
  methodBlockRef,
  methodSource,
  readManagedProjectInstallationState,
  runProjectTests,
  textValue,
} from '../src/runtime.js';
import {FROZEN_STATES, assertProviderAbsence, nativeGlobalsFor, readBlinkerState, senderFor} from '../test/support/life-m5-witness.js';
import {LIFE_GLOBALS, TARGET, authorRelease, declareLifeBlinkerTest} from '../test/support/native-life-release.js';
import {forbidRecompilation, installGuardedNativeRelease, prepareGuardedTarget} from '../test/support/native-guarded-install.js';
import {proveTransaction} from './real-lagrange-backend-scenarios.js';

export const APPLICATION_PHASES = Object.freeze([
  'transaction', 'target-image', 'release-publication', 'execution', 'project-test', 'recovery',
]);

export const RECOVERY_SCOPE = 'closed and reopened Images runtime and session over the same running application ' +
  'node; no Core process stopped or restarted; not failover, distributed recovery or multi-host';

// The native Life release, authored on a mock runtime exactly as the SQLite-backed witnesses
// author it. It touches no Lagrange backend, so the caller runs it before forming Core.
export async function authorNativeLifeRelease() {
  const startedAt = performance.now();
  const fixture = JSON.parse(await readFile(new URL('../test/fixtures/life-m5-release.json', import.meta.url), 'utf8'));
  const authored = await authorRelease(fixture);
  const {release, material} = JSON.parse(authored.wire);
  return {release, material, expectedSource: authored.expectedSource, elapsedMs: performance.now() - startedAt};
}

// The application witness over one release. `scenarios(budgets)` answers the suite cases in phase
// order; each case receives the started backend the suite owns. `facts` is the report's
// application section; `close` closes a still-open Images runtime (never the backend).
// `observeRuntime` is the DIAGNOSTIC Core observation's pass-through session observer
// (fixtures/real-lagrange-core-observation.js); everywhere else it is the identity.
export function createApplicationWitness({release, material, expectedSource, elapsedMs},
  {observeRuntime = (runtime) => runtime, observeBackend = () => {}} = {}) {
  const {projectId, releaseId} = release;
  const bundleRecords = Object.keys(material.bundle.records).length;
  const infrastructureKeys = Object.keys(material.bundle.roots).filter((key) => key.startsWith('infra/')).sort();
  const facts = {
    release: {projectId, releaseId, contentIdentity: material.contentIdentity, bundleRecords, authoringMs: elapsedMs},
    evidence: {},
  };
  let runtime = null;
  let standard = null;
  let installation = null;
  let roots = null;
  let testCase = null;

  async function attach(backend, label) {
    const instance = new LagrangeBackend({
      runtime: observeRuntime(backend.runtime), ownsRuntime: false, namespace: backend.namespace,
      // Core v0.4.4's public error contract, as the lane's own Life mode wires it.
      ApplicationDatabaseError: backend.ApplicationDatabaseError ?? null,
      recoverApplicationCallbackError: backend.recoverApplicationCallbackError ?? null,
    });
    observeBackend(label, instance);
    const attached = await createRuntime({backend: {instance}});
    assertProviderAbsence(attached, label);
    return attached;
  }

  async function close() {
    const open = runtime;
    runtime = null;
    if (open) await open.close();
  }

  // The live installed model, stepped twice and read through the frozen accessor oracle.
  async function stepLiveModel(send) {
    const globals = await nativeGlobalsFor(runtime.images, TARGET);
    const pointAt = (x, y) => send(globals.get('Point'), 'x:y:', [integerValue(x), integerValue(y)]);
    const model = roots['app/state/blinker'];
    const states = [await readBlinkerState(send, model, pointAt)];
    for (let step = 0; step < 2; step++) {
      await send(model, 'nextState');
      states.push(await readBlinkerState(send, model, pointAt));
    }
    assert.deepEqual(states, [FROZEN_STATES[1], FROZEN_STATES[2], FROZEN_STATES[1]],
      'the released live state S1 steps to S2 and back to S1');
    return states;
  }

  async function runLifeTest(testCase) {
    const expected = textValue(FROZEN_STATES.join(' '));
    const report = await runProjectTests({runtime, imageId: TARGET, projectId});
    assert.equal(report.passed, true, `Life's native Project test: ${JSON.stringify(report.results)}`);
    assert.deepEqual(report.results.map(({key, status, actual, expected: wanted}) => ({key, status, actual, expected: wanted})),
      [{key: testCase.memberKey, status: 'passed', actual: expected, expected}]);
    return {totalCount: report.totalCount, passedCount: report.passedCount};
  }

  const record = (phase, detail) => {
    facts.evidence[phase] = detail;
  };

  const cases = {
    // The lane's unchanged public round trip, on this formation, before any application work.
    transaction: (backend) => proveTransaction(backend),

    async 'target-image'(backend) {
      runtime = await attach(backend, 'application runtime');
      const {images, compilation} = runtime;
      standard = await prepareGuardedTarget({images, compilation, imageId: TARGET});
      record('target-image', {imageId: TARGET, frontier: await images.frontier(TARGET)});
    },

    async 'release-publication'() {
      const {images, compilation} = runtime;
      const restore = forbidRecompilation(compilation);
      try {
        const approvedFrontier = await images.frontier(TARGET);
        installation = await installGuardedNativeRelease({images, imageId: TARGET, standard, release, material,
          applicationGlobals: LIFE_GLOBALS});
        const state = await readManagedProjectInstallationState({images, targetImageId: TARGET, projectId});
        assert.deepEqual(state.installation, installation, 'the installation reads back as published');
        assert.equal(state.installation.releaseId, releaseId);
        assert.deepEqual(state.provenance.reusedMemberKeys, infrastructureKeys);
        assert.equal(state.provenance.createdRecordCount + state.provenance.reusedRecordCount, bundleRecords);
        const frontier = await images.frontier(TARGET);
        assert.equal(frontier, approvedFrontier + state.provenance.createdRecordCount + installation.members.length + 2,
          'one guarded batch: created records, member records, snapshot and head');
        roots = Object.fromEntries(installation.members.map(({key, target}) => [key, target]));
        const installed = await exportGraphBundleWithSourceMap({images, roots});
        assert.equal(installed.contentIdentity, material.contentIdentity, 'the full native graph reads back exactly');
        record('release-publication', {approvedFrontier, frontier, members: installation.members.length,
          createdRecords: state.provenance.createdRecordCount, reusedRecords: state.provenance.reusedRecordCount});
      } finally {
        restore();
      }
    },

    async execution() {
      const restore = forbidRecompilation(runtime.compilation);
      try {
        const states = await stepLiveModel(senderFor(runtime, TARGET));
        record('execution', {states, frontier: await runtime.images.frontier(TARGET)});
      } finally {
        restore();
      }
    },

    // Authoring the test compiles it in the installed Image; the installed release is not
    // recompiled. The test builds its own model, so the live model stays at S1.
    async 'project-test'() {
      ({testCase} = await declareLifeBlinkerTest({runtime, imageId: TARGET, projectId, release, installation}));
      const report = await runLifeTest(testCase);
      record('project-test', {...report, frontier: await runtime.images.frontier(TARGET)});
    },

    async recovery(backend) {
      await close();
      runtime = await attach(backend, 'reopened application runtime');
      const {images, compilation} = runtime;
      // Nothing is restored: the reopened runtime is closed at the end of this phase.
      forbidRecompilation(compilation);
      const state = await readManagedProjectInstallationState({images, targetImageId: TARGET, projectId});
      assert.deepEqual(state.installation, installation, 'the reopened runtime recovers the installation');
      const lifeModel = roots['app/class/LifeModel'];
      const blockRef = await methodBlockRef({images, imageId: TARGET, classRef: lifeModel, selector: 'nextState'});
      assert.equal(await methodSource({images, imageId: TARGET, blockRef}), expectedSource,
        'the retained nextState source recovers');
      const states = await stepLiveModel(senderFor(runtime, TARGET));
      const report = await runLifeTest(testCase);
      record('recovery', {scope: RECOVERY_SCOPE, states, ...report, frontier: await images.frontier(TARGET)});
      await close();
    },
  };

  return {
    facts,
    close,
    scenarios(budgets) {
      return APPLICATION_PHASES.map((name) => ({name, timeoutMs: budgets[name], run: cases[name]}));
    },
  };
}
