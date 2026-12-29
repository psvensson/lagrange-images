// The real lane's Core composition owner (fixtures/real-lagrange-core-peer.js), driven with a stub in
// place of the public package so its own processes, IPC, readiness records and cleanup run for real
// without starting Core. What Core answers is proven only by test/lagrange-backend-real.test.js.
import assert from 'node:assert/strict';
import test from 'node:test';
import {execFile} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {CORE_READINESS_FACTS} from '../fixtures/real-lagrange-core-peer.js';

const DRIVER = new URL('./support/core-peer-driver.js', import.meta.url).pathname;

function jsonLines(text) {
  return text.split('\n').flatMap((line) => {
    try {
      const value = JSON.parse(line);
      return value && typeof value === 'object' ? [value] : [];
    } catch {
      return [];
    }
  });
}

async function runDriver(scenario, mode, extraEnv = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'core-peer-stub-'));
  try {
    return await new Promise((resolve) => {
      execFile(process.execPath, [DRIVER, dataDir, scenario], {
        env: {...process.env, CORE_PEER_STUB_MODE: mode, ...extraEnv},
        timeout: 60_000,
        killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => resolve({
        code: error ? error.code : 0, signal: error?.signal ?? null,
        said: jsonLines(stdout), records: jsonLines(stderr), stderr,
      }));
    });
  } finally {
    await rm(dataDir, {recursive: true, force: true});
  }
}

const recordsOf = (run, type) => run.records.filter((record) => record.type === type);

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
  // An exited but not yet reaped peer is gone for this purpose.
  if (!existsSync('/proc')) return true;
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return false;
  }
}

async function assertGone(pids) {
  assert.ok(pids.length > 0 && pids.every(Number.isSafeInteger), 'peer pids observed');
  const deadline = Date.now() + 10_000;
  while (pids.some(alive) && Date.now() < deadline) await delay(50);
  assert.deepEqual(pids.filter(alive), [], 'no peer process survives');
}

test('a formed composition observes both peer facts, sets the join contact and stops both peers', async () => {
  const run = await runDriver('stop', 'ready');
  assert.equal(run.code, 0, run.stderr);
  const [formed, stopped] = run.said;
  const {topology} = formed;
  assert.equal(topology.processes, 3);
  assert.equal(topology.physicalHosts, 1);
  assert.deepEqual(topology.hostIdentity.declaredHostCount, 1);
  assert.equal(topology.hostIdentity.mode, 'os.hostname()');
  assert.deepEqual(topology.nodes.map(({role}) => role), ['seed', 'joiner', 'application']);
  assert.deepEqual(topology.readiness.facts.map(({fact}) => fact),
    [CORE_READINESS_FACTS.active, CORE_READINESS_FACTS.published]);
  assert.match(topology.seedNodeAddress, /^localhost:\d+$/);
  assert.equal(formed.seedNodeAddress, topology.seedNodeAddress, 'the application process joins the seed');
  assert.deepEqual(stopped, {stopped: true});
  assert.deepEqual(recordsOf(run, 'IMAGES_REAL_LAGRANGE_CORE_PEER_KILLED'), []);
  assert.deepEqual(recordsOf(run, 'IMAGES_REAL_LAGRANGE_CORE_PEER_EXITED'), []);
  await assertGone(formed.pids);
});

test('the setup watchdog ends an unmet formation as inconclusive, names the fact and kills both peers', async () => {
  const run = await runDriver('watchdog', 'never-active');
  assert.equal(run.code, 124, run.stderr);
  const [timeout] = recordsOf(run, 'IMAGES_REAL_LAGRANGE_PHASE_TIMEOUT');
  assert.equal(timeout.phase, 'setup');
  assert.equal(timeout.disposition, 'inconclusive');
  const [unmet] = recordsOf(run, 'IMAGES_REAL_LAGRANGE_CORE_READINESS_UNMET');
  assert.equal(unmet.fact, CORE_READINESS_FACTS.active);
  assert.deepEqual(unmet.metBefore, []);
  assert.ok(unmet.reads > 0 && unmet.last.holds === false);
  const killed = recordsOf(run, 'IMAGES_REAL_LAGRANGE_CORE_PEER_KILLED');
  assert.deepEqual(killed.map(({role}) => role).sort(), ['joiner', 'seed']);
  await assertGone(killed.map(({pid}) => pid));
});

test('a joiner that fails its public start fails the formation with its own output, and the seed is stopped', async () => {
  const run = await runDriver('formation-fails', 'joiner-start-fails');
  assert.equal(run.code, 0, run.stderr);
  const [{composeError}] = run.said;
  assert.match(composeError, /^Core joiner peer \(pid \d+\) exited before its public start\(\) resolved/);
  assert.match(composeError, /stub joiner start refused/);
  assert.equal(recordsOf(run, 'IMAGES_REAL_LAGRANGE_CORE_FORMATION_FAILED').length, 1);
  // The driver exited on its own: no live peer held its event loop, and none had to be killed.
  assert.deepEqual(recordsOf(run, 'IMAGES_REAL_LAGRANGE_CORE_PEER_KILLED'), []);
});

test('a seed lost while it is observed fails the formation naming the unmet fact', async () => {
  const run = await runDriver('formation-fails', 'seed-exits-on-read');
  assert.equal(run.code, 0, run.stderr);
  const [{composeError}] = run.said;
  assert.ok(composeError.startsWith(`Core readiness fact unmet: ${CORE_READINESS_FACTS.active}; `), composeError);
  assert.match(composeError, /Core seed peer \(pid \d+\) exited while it was observed \(code 3/);
  const [exited] = recordsOf(run, 'IMAGES_REAL_LAGRANGE_CORE_PEER_EXITED');
  assert.equal(exited.role, 'seed');
  assert.equal(exited.code, 3);
  assert.equal(recordsOf(run, 'IMAGES_REAL_LAGRANGE_CORE_FORMATION_FAILED').length, 1);
  assert.deepEqual(recordsOf(run, 'IMAGES_REAL_LAGRANGE_CORE_PEER_KILLED'), []);
});

test('a peer whose runtime does not stop cleanly fails cleanup with its own output', async () => {
  const run = await runDriver('cleanup-fails', 'stop-fails');
  assert.equal(run.code, 0, run.stderr);
  const [formed, {stopError}] = run.said;
  assert.match(stopError, /^Core joiner peer \(pid \d+\) did not stop cleanly/);
  assert.match(stopError, /stub joiner stop refused/);
  await assertGone(formed.pids);
});

// DIAGNOSTIC ONLY (fixtures/real-lagrange-core-observation.js): the observation input reaches each
// Core process as its own log file and level, and without it every node keeps the lane's 'error'
// and no Core log switch.
test('the diagnostic observation input reaches every Core process, and its absence changes nothing', async () => {
  const quiet = {CORE_PEER_STUB_RECORD_OBSERVATION: '1', LAGRANGE_LOG_FILE: '', LAGRANGE_DEBUG_LOGS: ''};
  const unobserved = await runDriver('unobserved', 'ready', quiet);
  assert.equal(unobserved.code, 0, unobserved.stderr);
  const unchanged = {level: 'error', logFile: '', debugLogs: ''};
  assert.deepEqual(unobserved.said[0], {seed: unchanged, joiner: unchanged, application: unchanged});
  const observed = await runDriver('observed', 'ready', quiet);
  assert.equal(observed.code, 0, observed.stderr);
  const expected = (role) => ({level: 'info', logFile: `/observed/core-${role}.log`, debugLogs: 'true'});
  assert.deepEqual(observed.said[0], {seed: expected('seed'), joiner: expected('joiner'),
    application: expected('application')});
});

test('peers do not outlive an application process that is killed outright', async () => {
  const run = await runDriver('orphan', 'ready');
  assert.equal(run.signal, 'SIGKILL', run.stderr);
  await assertGone(run.said[0].pids);
});
