// The real lane's application witness (fixtures/real-lagrange-application-scenario.js), run here
// through the SAME suite runner, phase list and budgets as the `application` mode of
// fixtures/real-lagrange-backend-process.js. Only the backend differs: one LagrangeBackend over
// the file-free SQLite stand-in for a Lagrange application session, instead of the three-process
// Core formation. This proves the witness's own logic, phase order and report, not native
// Lagrange semantics; test/lagrange-application-real.test.js runs it on real Lagrange.
//
// The per-phase statement and transaction counts are measurement only: they describe the
// workload each phase puts on an application session, and they are what the phase budgets in
// fixtures/real-lagrange-suite.js were chosen against.
import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend} from '../src/backend/lagrange-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';
import {
  APPLICATION_PHASES,
  RECOVERY_SCOPE,
  authorNativeLifeRelease,
  createApplicationWitness,
} from '../fixtures/real-lagrange-application-scenario.js';
import {
  REAL_LAGRANGE_APPLICATION_BUDGETS,
  REAL_LAGRANGE_REPORT_PREFIX,
  readRealLagrangeReport,
  runRealLagrangeSuite,
} from '../fixtures/real-lagrange-suite.js';
import {FROZEN_STATES} from './support/life-m5-witness.js';

// Counts every statement and transaction any session of `server` issues.
function countingServer(server) {
  const counts = {statements: 0, transactions: 0};
  const open = server.openApplicationDatabase.bind(server);
  server.openApplicationDatabase = (options) => {
    const database = open(options);
    return Object.freeze({
      query(sql, params) {
        counts.statements++;
        return database.query(sql, params);
      },
      transaction(work) {
        counts.transactions++;
        return database.transaction((scoped) => work(Object.freeze({
          query(sql, params) {
            counts.statements++;
            return scoped.query(sql, params);
          },
        })));
      },
    });
  };
  return counts;
}

test('the application witness walks its phases in order over one SQL application session', {timeout: 600_000}, async (t) => {
  const authored = await authorNativeLifeRelease();
  const witness = createApplicationWitness(authored);
  const server = createSqliteApplicationRuntime();
  const counts = countingServer(server);
  const workload = {};
  let atStart = null;
  let owner = null;
  const report = await runRealLagrangeSuite({
    start: async () => {
      owner = new LagrangeBackend({runtime: server});
      await owner.start();
      return owner;
    },
    stop: async (backend) => {
      try {
        await witness.close();
      } finally {
        await backend.stop();
      }
    },
    scenarios: witness.scenarios(REAL_LAGRANGE_APPLICATION_BUDGETS),
    observe: ({phase, state}) => {
      if (state === 'started') atStart = {...counts};
      if (state === 'passed') {
        workload[phase] = {statements: counts.statements - atStart.statements,
          transactions: counts.transactions - atStart.transactions};
      }
    },
  });
  // The same strict report reader the real lane's parent uses.
  const checked = readRealLagrangeReport(`${REAL_LAGRANGE_REPORT_PREFIX}${JSON.stringify(report)}\n`, APPLICATION_PHASES);
  assert.deepEqual(checked.phases.map(({phase}) => phase), ['setup', ...APPLICATION_PHASES, 'cleanup']);
  assert.equal(owner.state, 'stopped', 'the suite stopped the one owning backend');

  const {release, evidence} = witness.facts;
  assert.match(release.releaseId, /^sha256:[0-9a-f]{64}$/);
  assert.ok(release.bundleRecords > 0);
  assert.deepEqual(Object.keys(evidence), APPLICATION_PHASES.slice(1), 'every application phase recorded its evidence');
  const publication = evidence['release-publication'];
  assert.equal(publication.approvedFrontier, evidence['target-image'].frontier, 'approved at the prepared target');
  assert.equal(publication.createdRecords + publication.reusedRecords, release.bundleRecords);
  assert.deepEqual(evidence.execution.states, [FROZEN_STATES[1], FROZEN_STATES[2], FROZEN_STATES[1]]);
  assert.deepEqual(evidence.recovery.states, evidence.execution.states);
  assert.deepEqual({total: evidence['project-test'].totalCount, passed: evidence['project-test'].passedCount}, {total: 1, passed: 1});
  assert.deepEqual({total: evidence.recovery.totalCount, passed: evidence.recovery.passedCount}, {total: 1, passed: 1});
  assert.equal(evidence.recovery.scope, RECOVERY_SCOPE);
  // Each application phase writes to the target Image; the frontier only grows.
  const frontiers = APPLICATION_PHASES.slice(1).map((phase) => evidence[phase].frontier);
  for (let index = 1; index < frontiers.length; index++) assert.ok(frontiers[index] > frontiers[index - 1], APPLICATION_PHASES[index + 1]);
  for (const phase of APPLICATION_PHASES) assert.ok(workload[phase].statements > 0, phase);
  t.diagnostic(JSON.stringify({phases: report.phases, workload, application: witness.facts}));
});
