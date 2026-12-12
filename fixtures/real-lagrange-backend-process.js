import {channel} from 'node:diagnostics_channel';
import {performance} from 'node:perf_hooks';
import {createBackend} from '../src/backend/index.js';
import {composeCoreFormation} from './real-lagrange-core-peer.js';
import {assertKernelResult, assertTransactionResult, proveKernel, proveTransaction} from './real-lagrange-backend-scenarios.js';
import {loadSharedLifeFixture, proveSharedLife} from './real-lagrange-m6-scenario.js';
import {proveOverlappingPublications} from './record-publication-overlap-scenario.js';
import {
  REAL_LAGRANGE_BUDGETS,
  REAL_LAGRANGE_REPORT_PREFIX,
  runRealLagrangeSuite,
} from './real-lagrange-suite.js';

const [dataDir, proof = 'transaction'] = process.argv.slice(2);
if (!dataDir) throw new TypeError('usage: real-lagrange-backend-process.js <data-dir> [warm|transaction|kernel|life]');
if (!['warm', 'transaction', 'kernel', 'life'].includes(proof)) throw new TypeError('unknown real Lagrange proof');
const mark = (stage, detail = {}) => {
  console.error(JSON.stringify({proof, stage, at: new Date().toISOString(), ...detail}));
  if (stage === 'phase') channel('lagrange-images.m6-stage/1').publish({
    stage: detail.phase, state: detail.state,
  });
};

// The application node joins last, as the third process of the one-host Core formation that
// real-lagrange-core-peer.js composes and observes ready. Its own startup and first DDL remain the
// unchanged adapter path: createBackend -> LagrangeBackend.start.
let formation = null;
async function startBackend() {
  formation = await composeCoreFormation({dataDir, applicationNodeId: '550e8400-e29b-41d4-a716-446655440036'});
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
let kernelSnapshot = null;
// ADR 0109: two mixed publications at one expected frontier in two transactions that are open at
// the same time on real Core. It runs inside the transaction phase, within that phase's budget,
// and its observation goes into the report: a report without `publicationOverlap.overlapped ===
// true` did not prove it (test/lagrange-backend-real.test.js requires it).
let publicationOverlap = null;
const cases = {
  transaction: {name: 'transaction', timeoutMs: REAL_LAGRANGE_BUDGETS.transaction, run: async (backend) => {
    await proveTransaction(backend);
    publicationOverlap = await proveOverlappingPublications(backend, {requireOverlap: true});
    mark('publication-overlap', publicationOverlap);
  }},
  kernel: {name: 'kernel', timeoutMs: REAL_LAGRANGE_BUDGETS.kernel, run: async (backend) => {
    kernelSnapshot = await proveKernel(backend, mark);
    if (proof === 'warm') {
      await assertTransactionResult(backend);
      await assertKernelResult(backend, kernelSnapshot);
    }
  }},
  life: {name: 'life', timeoutMs: REAL_LAGRANGE_BUDGETS.kernel, run: async (backend) => {
    await proveSharedLife(backend.runtime, lifeFixture);
  }},
};
const report = await runRealLagrangeSuite({
  start: startBackend,
  stop: (backend) => stopAll(null, () => backend.stop(), () => formation.stop()),
  scenarios: (proof === 'warm' ? ['transaction', 'kernel'] : [proof]).map((name) => cases[name]),
  observe: (record) => mark('phase', record),
});
console.log(REAL_LAGRANGE_REPORT_PREFIX + JSON.stringify({...report, topology: formation.topology, publicationOverlap}));
