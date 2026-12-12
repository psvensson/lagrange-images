// The application witness on real Lagrange: native Life published, executed, tested and recovered
// over the real lane's three-process Core formation (fixtures/real-lagrange-backend-process.js
// `application` mode). It runs in its own non-required CI job, lagrange-application-witness, so
// it adds no time or failure mode to the required lagrange-backend-integration lane. Its result is
// evidence for the application workload on that formation, not merge authority.
//
// Proof scope: source-checkout integration, three Core processes on one physical host. Not a
// physical multi-host result, not an installed package, not distributed recovery. The witness's
// own logic is proven without Core by test/real-lagrange-application.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {APPLICATION_PHASES} from '../fixtures/real-lagrange-application-scenario.js';
import {REAL_LAGRANGE_APPLICATION_BUDGETS, readRealLagrangeReport} from '../fixtures/real-lagrange-suite.js';

const executeFile = promisify(execFile);
const PROCESS_OUTPUT_LIMIT = 16 * 1024 * 1024;
const enabled = process.env.LAGRANGE_IMAGES_REAL_LAGRANGE === '1';
const processFixture = new URL('../fixtures/real-lagrange-backend-process.js', import.meta.url);

test('real Lagrange publishes, runs, tests and recovers installed native Life on the three-process formation', {
  skip: enabled ? false : 'set LAGRANGE_IMAGES_REAL_LAGRANGE=1 with lagrange-server installed',
  timeout: REAL_LAGRANGE_APPLICATION_BUDGETS.parent,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lagrange-images-application-'));
  try {
    const {stdout} = await executeFile(process.execPath, [processFixture.pathname, directory, 'application'], {
      env: {...process.env, LAGRANGE_BACKEND: 'lagrange'},
      maxBuffer: PROCESS_OUTPUT_LIMIT,
      timeout: REAL_LAGRANGE_APPLICATION_BUDGETS.child,
      killSignal: 'SIGKILL',
    });
    const report = readRealLagrangeReport(stdout, APPLICATION_PHASES);
    assert.equal(report.topology.processes, 3);
    assert.equal(report.topology.physicalHosts, 1);
    t.diagnostic(JSON.stringify(report));
  } catch (error) {
    const disposition = error.killed || error.code === 124 ? 'resource bound exhausted (inconclusive)' : 'proof failed';
    throw new Error(
      `Application witness child failed (${error.code ?? error.name}: ${error.message}); ` +
      `${disposition}; stdout:\n${error.stdout ?? ''}\nstderr:\n${error.stderr ?? ''}`,
      {cause: error},
    );
  } finally {
    // execFile settles only after the owned child's streams close.
    await rm(directory, {recursive: true, force: true});
  }
});

// One top-level job's text: from its two-space key to the next two-space line (a job key or the
// comment above one).
function jobText(workflow, name) {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  assert.ok(start >= 0, `workflow job ${name}`);
  const rest = workflow.slice(start + 1);
  const next = rest.search(/\n {2}\S/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

test('the application witness job forms the same pinned Core as the required lane and stays out of it', () => {
  const workflow = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8');
  const required = jobText(workflow, 'lagrange-backend-integration');
  const witness = jobText(workflow, 'lagrange-application-witness');
  const pin = (job) => job.match(/repository: psvensson\/lagrange\n\s+ref: ([0-9a-f]{40})\n/)?.[1];
  assert.match(pin(required), /^[0-9a-f]{40}$/);
  assert.equal(pin(witness), pin(required), 'both jobs form the same exact Core source');
  assert.match(witness, /\n {4}continue-on-error: true\n/, 'the witness job is a non-required diagnostic');
  assert.match(witness, /run: node --test test\/lagrange-application-real\.test\.js\n/);
  assert.doesNotMatch(required, /lagrange-application-real/, 'the required lane does not run the witness');
  assert.match(required, /run: node --test test\/lagrange-backend-real\.test\.js\n/);
});
