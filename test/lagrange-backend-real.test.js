import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {REAL_LAGRANGE_BUDGETS, readRealLagrangeReport} from '../fixtures/real-lagrange-suite.js';
import {assertPublicationProofs} from '../fixtures/record-publication-overlap-scenario.js';

const executeFile = promisify(execFile);
const PROCESS_OUTPUT_LIMIT = 16 * 1024 * 1024;
const enabled = process.env.LAGRANGE_IMAGES_REAL_LAGRANGE === '1';
const processFixture = new URL('../fixtures/real-lagrange-backend-process.js', import.meta.url);

test('warm real Lagrange commits atomic state/history, publishes exactly one of two overlapping publications (colliding and disjoint) and installs/reuses kernel and class pairs', {
  skip: enabled ? false : 'set LAGRANGE_IMAGES_REAL_LAGRANGE=1 with lagrange-server installed',
  timeout: REAL_LAGRANGE_BUDGETS.parent,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lagrange-images-warm-'));
  try {
    const {stdout} = await executeFile(process.execPath, [processFixture.pathname, directory, 'warm'], {
      env: {...process.env, LAGRANGE_BACKEND: 'lagrange'},
      maxBuffer: PROCESS_OUTPUT_LIMIT,
      timeout: REAL_LAGRANGE_BUDGETS.child,
      killSignal: 'SIGKILL',
    });
    const report = readRealLagrangeReport(stdout, ['transaction', 'kernel']);
    t.diagnostic(JSON.stringify(report));
    // ADR 0109. The publication proofs are part of the transaction phase. Their own assertions
    // (exactly one publication in the Image, whole; every answer consistent with what is stored)
    // ran in the child. Here the report must show that each ran and that none of its claims is
    // vacuous: the transactions overlapped, a completed one was held while an outside reader saw
    // the Image as it was, the loser was told that nothing was committed, and a lost answer
    // stayed unknown (assertPublicationProofs).
    assertPublicationProofs(report);
    assert.equal(
      report.coreOutcomeControls?.verified,
      true,
      `Core v0.4.4 outcome & negative-control checks did not run: ${JSON.stringify(report.coreOutcomeControls)}`,
    );
    // ADR 0105: Core refused a writer as retry-safe, and the adapter ran it again to one commit.
    assert.ok(
      report.transactionRetry?.verified === true && report.transactionRetry.reruns >= 1,
      `no retry-safe abort of real Core was run again: ${JSON.stringify(report.transactionRetry)}`,
    );
    assert.ok(
      report.transactionRetryWinner?.verified === true,
      `no proof that a put without a stated version is not run again over the winner: ${JSON.stringify(report.transactionRetryWinner)}`,
    );
    assert.ok(
      report.coreOutcomeControls.negativeControlsRejected >= 5,
      `expected all Core v0.4.4 negative controls to be rejected: ${JSON.stringify(report.coreOutcomeControls)}`,
    );
  } catch (error) {
    const disposition = error.killed || error.code === 124 ? 'resource bound exhausted (inconclusive)' : 'proof failed';
    throw new Error(
      `Warm Lagrange child failed (${error.code ?? error.name}: ${error.message}); ` +
      `${disposition}; stdout:\n${error.stdout ?? ''}\nstderr:\n${error.stderr ?? ''}`,
      {cause: error},
    );
  } finally {
    // execFile settles only after the owned child's streams close.
    await rm(directory, {recursive: true, force: true});
  }
});
