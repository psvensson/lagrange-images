import {channel} from 'node:diagnostics_channel';
import {performance} from 'node:perf_hooks';
import {createBackend} from '../src/backend/index.js';
import {composeCoreFormation} from './real-lagrange-core-peer.js';
import {
  assertKernelResult,
  assertTransactionResult,
  proveCoreOutcomeControls,
  proveGuardedCreationIsRunAgain,
  proveKernel,
  proveOverlapIsNotRunAgain,
  proveTransaction,
} from './real-lagrange-backend-scenarios.js';
import {authorNativeLifeRelease, createApplicationWitness} from './real-lagrange-application-scenario.js';
import {createCoreObservation, readCoreObservationSettings} from './real-lagrange-core-observation.js';
import {loadSharedLifeFixture, proveSharedLife} from './real-lagrange-m6-scenario.js';
import {proveLostAnswerIsUnknown, proveOverlappingPublications} from './record-publication-overlap-scenario.js';
import {
  REAL_LAGRANGE_APPLICATION_BUDGETS,
  REAL_LAGRANGE_BUDGETS,
  REAL_LAGRANGE_REPORT_PREFIX,
  runRealLagrangeSuite,
} from './real-lagrange-suite.js';

const [dataDir, proof = 'transaction'] = process.argv.slice(2);
if (!dataDir) throw new TypeError('usage: real-lagrange-backend-process.js <data-dir> [warm|transaction|kernel|life|application]');
if (!['warm', 'transaction', 'kernel', 'life', 'application'].includes(proof)) throw new TypeError('unknown real Lagrange proof');
const mark = (stage, detail = {}) => {
  console.error(JSON.stringify({proof, stage, at: new Date().toISOString(), ...detail}));
  if (stage === 'phase') channel('lagrange-images.m6-stage/1').publish({
    stage: detail.phase, state: detail.state,
  });
};
// DIAGNOSTIC ONLY: the Core observation (fixtures/real-lagrange-core-observation.js), in the
// application mode and only when LAGRANGE_IMAGES_CORE_OBSERVATION_DIR is set; null otherwise.
const coreObservation = proof === 'application' ? createCoreObservation(readCoreObservationSettings()) : null;

// The application node joins last, as the third process of the one-host Core formation that
// real-lagrange-core-peer.js composes and observes ready. Its own startup and first DDL remain the
// unchanged adapter path: createBackend -> LagrangeBackend.start.
let formation = null;
async function startBackend() {
  formation = await composeCoreFormation({dataDir, applicationNodeId: '550e8400-e29b-41d4-a716-446655440036',
    ...(coreObservation ? {observation: coreObservation.formation} : {})});
  mark('topology', formation.topology);
  // The application node's Core start, join and first schema DDL, measured as one public
  // LagrangeBackend.start call: the outcome is recorded, never waited for or retried here.
  const joinStartedAt = performance.now();
  try {
    const backend = await createBackend({mode: 'lagrange', configuration: formation.applicationConfiguration});
    await backend.start();
    formation.topology.applicationJoin = {outcome: 'admitted', elapsedMs: performance.now() - joinStartedAt};
    mark('application-join', formation.topology.applicationJoin);
    return backend;
  } catch (error) {
    // Core's own error is written first: an evidence read or peer stop that then hangs until the
    // watchdog must not turn this product failure into a bare timeout.
    mark('application-join-failed', {elapsedMs: performance.now() - joinStartedAt,
      error: {name: error?.name, code: error?.code, message: String(error?.message).slice(0, 1000)}});
    mark('application-join-failed-evidence', await formation.observeAfterFailure());
    await stopAll(error, () => formation.stop());
  }
}

// The application stops first, then the peers; every failure is reported, the first one rethrown.
async function stopAll(failure, ...steps) {
  const failures = failure ? [failure] : [];
  for (const step of steps) {
    try { await step(); } catch (error) { failures.push(error); }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Application and Core peers did not stop cleanly');
}

// Cold modes retain the original first-write/admission reproductions. The CI
// warm mode shares only the running backend, never installed image contents.
const lifeFixture = proof === 'life' ? await loadSharedLifeFixture() : null;
// The application witness authors its native Life release on a mock runtime. That work touches no
// backend, so it runs before any Core process starts and never competes with them for CPU.
const application = proof === 'application' ? createApplicationWitness(await authorNativeLifeRelease(),
  coreObservation ? {observeRuntime: coreObservation.observeRuntime, observeBackend: coreObservation.observeBackend}
    : undefined) : null;
if (application) mark('release-authored', application.facts.release);
if (coreObservation) mark('core-observation-enabled', coreObservation.settings);
let kernelSnapshot = null;
// ADR 0109: two mixed publications at one expected frontier in two transactions that are open at
// the same time on real Core, once colliding on a record and once disjoint (only the conditional
// append at the frontier can decide), each requiring that the loser is TOLD nothing was
// committed; then a committed publication whose answer is lost, which must stay unknown. They
// run inside the transaction phase, within that phase's budget, and their observations go into
// the report, which test/lagrange-backend-real.test.js reads: a report without them proved
// nothing.
let publicationOverlap = null;
let publicationOverlapDisjoint = null;
let publicationLostAnswer = null;
let coreOutcomeControls = null;
// ADR 0105: an overlap with another writer is not run again; a guarded creation that real Core
// aborted is, and commits once.
let overlapNotRunAgain = null;
let guardedCreationRunAgain = null;
const cases = {
  transaction: {name: 'transaction', timeoutMs: REAL_LAGRANGE_BUDGETS.transaction, run: async (backend) => {
    await proveTransaction(backend);
    coreOutcomeControls = await proveCoreOutcomeControls(backend);
    mark('core-outcome-controls', coreOutcomeControls);
    overlapNotRunAgain = await proveOverlapIsNotRunAgain(backend);
    mark('overlap-not-run-again', overlapNotRunAgain);
    guardedCreationRunAgain = await proveGuardedCreationIsRunAgain(backend);
    mark('guarded-creation-run-again', guardedCreationRunAgain);
    publicationOverlap = await proveOverlappingPublications(backend, {requireOverlap: true, requireConfirmedLoser: true});
    mark('publication-overlap', publicationOverlap);
    publicationOverlapDisjoint = await proveOverlappingPublications(backend, {
      disjoint: true, requireOverlap: true, requireConfirmedLoser: true,
    });
    mark('publication-overlap-disjoint', publicationOverlapDisjoint);
    publicationLostAnswer = await proveLostAnswerIsUnknown(backend);
    mark('publication-lost-answer', publicationLostAnswer);
    mark('transaction-retry-stats', backend.transactionRetryStats());
  }},
  kernel: {name: 'kernel', timeoutMs: REAL_LAGRANGE_BUDGETS.kernel, run: async (backend) => {
    kernelSnapshot = await proveKernel(backend, mark);
    if (proof === 'warm') {
      await assertTransactionResult(backend);
      await assertKernelResult(backend, kernelSnapshot);
    }
  }},
  life: {name: 'life', timeoutMs: REAL_LAGRANGE_BUDGETS.kernel, run: async (backend) => {
    await proveSharedLife(backend.runtime, lifeFixture, {
      ApplicationDatabaseError: backend.ApplicationDatabaseError,
      recoverApplicationCallbackError: backend.recoverApplicationCallbackError,
    });
  }},
};
const applicationScenarios = application ? application.scenarios(REAL_LAGRANGE_APPLICATION_BUDGETS) : null;
let report;
try {
  report = await runRealLagrangeSuite({
    start: startBackend,
    // An Images runtime the witness still holds closes its session first; the node stops after it.
    stop: (backend) => stopAll(null, ...(application ? [() => application.close()] : []),
      () => backend.stop(), () => formation.stop()),
    scenarios: application ? (coreObservation ? coreObservation.instrument(applicationScenarios,
      () => formation.applicationConfiguration.admin.websocketPort) : applicationScenarios)
      : (proof === 'warm' ? ['transaction', 'kernel'] : [proof]).map((name) => cases[name]),
    observe: (record) => mark('phase', record),
  });
} finally {
  // After cleanup, so every Core log file is complete. A failed run prints stderr, a passed one the report.
  if (coreObservation) mark('core-observation', coreObservation.publish());
}
console.log(REAL_LAGRANGE_REPORT_PREFIX + JSON.stringify({...report, topology: formation.topology,
  coreOutcomeControls, overlapNotRunAgain, guardedCreationRunAgain,
  publicationOverlap, publicationOverlapDisjoint, publicationLostAnswer,
  ...(application ? {application: application.facts} : {}),
  ...(coreObservation ? {coreObservation: coreObservation.publish()} : {})}));
