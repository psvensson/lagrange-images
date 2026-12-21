import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STOP_REASON,
  SUPERVISOR_EXIT,
  cgroupOf,
  checkLimits,
  emptyScope,
  expectedTelemetry,
  exitCodeOf,
  judgeReading,
  parseSupervisorArgs,
  superviseRun,
  unitName,
} from '../scripts/lab-supervisor.mjs';

// The lab run supervisor's decisions (scripts/lab-supervisor.mjs, bead lagrange-images-idhw), with
// readings shaped as the thermal owner returns them and a scope that only counts kills. The real
// scope, cgroup.kill, the locks and the owner's sysfs reader are proved on a lab host by
// scripts/lab-supervisor-proof.mjs; these tests need neither systemd nor sensors.

const CPU = 'hwmon:coretemp:Package id 0';
const NVME = 'hwmon:nvme:Sensor 2';
const reading = (overrides = {}) => ({state: 'ok', reason: 'ok', cpuCelsius: 50, cpuSource: CPU, nvmeCelsius: 40, nvmeSource: NVME, ...overrides});
const EXPECTED = {cpu: CPU, nvme: NVME};

// A scope that empties after `emptiesAfterKills` kills, and whose run exits when `exit` is called.
function fakeScope({emptiesAfterKills = 1} = {}) {
  let kills = 0;
  let populated = true;
  let exit;
  const exited = new Promise((resolveIt) => { exit = resolveIt; });
  return {
    exited,
    exit: (code) => exit(code),
    kill() { kills += 1; if (kills >= emptiesAfterKills) populated = false; return true; },
    populated() { return populated; },
    get kills() { return kills; },
  };
}

// Answers the readings in order, then the last one again.
function scripted(...readings) {
  let at = 0;
  return () => {
    const next = readings[Math.min(at, readings.length - 1)];
    at += 1;
    if (next instanceof Error) throw next;
    return next;
  };
}

function supervise({read, scope = fakeScope(), wallMs = 60_000, intervalMs = 5, emptyTimeoutMs = 2_000}) {
  const records = [];
  const run = superviseRun({read, expected: EXPECTED, scope, record: (fact) => records.push(fact), wallMs, intervalMs, emptyTimeoutMs});
  return {run, scope, records};
}

test('the sources that answered at admission are the run\'s expected telemetry', () => {
  assert.deepEqual(expectedTelemetry(reading()), {cpu: CPU, nvme: NVME});
  assert.deepEqual(expectedTelemetry(reading({nvmeCelsius: null, nvmeSource: 'unmeasured'})), {cpu: CPU});
  assert.deepEqual(expectedTelemetry({state: 'unmeasurable', cpuCelsius: null, nvmeCelsius: null}), {});
});

test('a reading stops the run on the owner\'s hold, and on a lost, invalid or replaced expected source', () => {
  assert.equal(judgeReading(reading(), EXPECTED), null);
  assert.deepEqual(judgeReading(reading({state: 'hold', reason: 'cpu 80C >= 75C', cpuCelsius: 80}), EXPECTED),
    {reason: STOP_REASON.THERMAL, detail: 'cpu 80C >= 75C'});
  const lost = (overrides) => judgeReading(reading(overrides), EXPECTED);
  assert.deepEqual(lost({cpuCelsius: null}), {reason: STOP_REASON.TELEMETRY, detail: `cpu: no reading from ${CPU}`});
  assert.deepEqual(lost({nvmeCelsius: Number.NaN}), {reason: STOP_REASON.TELEMETRY, detail: `nvme: no reading from ${NVME}`});
  assert.deepEqual(lost({cpuSource: 'thermal_zone:thermal_zone:x86_pkg_temp'}),
    {reason: STOP_REASON.TELEMETRY, detail: `cpu: thermal_zone:thermal_zone:x86_pkg_temp answered instead of ${CPU}`});
  assert.equal(lost({state: 'unmeasurable', cpuCelsius: null, nvmeCelsius: null}).reason, STOP_REASON.TELEMETRY);
  assert.deepEqual(judgeReading(reading({state: 'skipped'}), EXPECTED), {reason: STOP_REASON.TELEMETRY, detail: 'reading state skipped'});
  assert.equal(judgeReading(undefined, EXPECTED).reason, STOP_REASON.TELEMETRY);
  // A source the run never had is not expected of it.
  assert.equal(judgeReading(reading({nvmeCelsius: null, nvmeSource: 'unmeasured'}), {cpu: CPU}), null);
});

test('the owner\'s hold stops the run at once: the scope is emptied, every reading is kept, and it exits as stopped', async () => {
  const hot = reading({state: 'hold', reason: 'cpu 80C >= 75C', cpuCelsius: 80});
  const {run, scope, records} = supervise({read: scripted(reading(), reading({cpuCelsius: 60}), hot, reading())});
  const outcome = await run.done;
  assert.equal(outcome.stop.reason, STOP_REASON.THERMAL);
  assert.deepEqual(outcome.stop.reading, {state: 'hold', reason: 'cpu 80C >= 75C', cpu: 80, cpuSource: CPU, nvme: 40, nvmeSource: NVME});
  assert.equal(scope.populated(), false, 'done resolved before the scope was empty');
  assert.ok(scope.kills >= 1);
  assert.deepEqual(records.filter((fact) => fact.t === 'thermal').map(({cpu}) => cpu), [50, 60, 80], 'every reading up to the stop is recorded, and none after it');
  assert.deepEqual(records.map(({t}) => t), ['thermal', 'thermal', 'thermal', 'stopped', 'emptied']);
  assert.deepEqual([outcome.samples, outcome.peak], [3, {cpu: 80, nvme: 40}]);
  assert.equal(exitCodeOf(outcome), SUPERVISOR_EXIT.STOPPED);
});

test('the first lost reading stops the run; nothing is skipped and a read that throws is lost too', async () => {
  for (const [label, bad] of [['missing', reading({cpuCelsius: null})], ['garbage', reading({nvmeCelsius: Number.NaN})], ['throws', new Error('sensors timed out')]]) {
    const {run, records} = supervise({read: scripted(reading(), bad, reading())});
    const outcome = await run.done;
    assert.equal(outcome.stop.reason, STOP_REASON.TELEMETRY, label);
    assert.equal(outcome.samples, 2, `${label}: the run went on past a lost reading`);
    assert.equal(records.filter((fact) => fact.t === 'thermal').length, 2, `${label}: the lost reading was not recorded`);
  }
});

test('the first stop is kept: a later reason neither replaces it nor runs a second stop', async () => {
  const {run, records} = supervise({read: scripted(reading())});
  run.stop(STOP_REASON.CONTROLLER, 'the session input closed before its end command');
  run.stop(STOP_REASON.SIGNAL, 'SIGTERM');
  const outcome = await run.done;
  assert.equal(outcome.stop.reason, STOP_REASON.CONTROLLER);
  assert.equal(run.firstStop.reason, STOP_REASON.CONTROLLER);
  assert.equal(records.filter((fact) => fact.t === 'stopped').length, 1);
  assert.equal(records.filter((fact) => fact.t === 'emptied').length, 1);
});

test('the wall limit stops a run that is still going', async () => {
  const {run} = supervise({read: scripted(reading()), wallMs: 40});
  const outcome = await run.done;
  assert.equal(outcome.stop.reason, STOP_REASON.WALL);
  assert.equal(exitCodeOf(outcome), SUPERVISOR_EXIT.STOPPED);
});

test('a run that ends on its own is emptied too, and exits with the driver\'s code', async () => {
  const scope = fakeScope();
  const {run, records} = supervise({read: scripted(reading()), scope});
  scope.exit(0);
  const outcome = await run.done;
  assert.equal(outcome.stop, null);
  assert.equal(outcome.populatedAtStart, true, 'something the run left behind was still in the scope');
  assert.equal(scope.kills, 1, 'what the run left behind was not killed');
  assert.equal(outcome.empty, true);
  assert.equal(exitCodeOf(outcome), 0);
  assert.equal(records.filter((fact) => fact.t === 'stopped').length, 0);
});

test('a scope that will not empty is reported, and the run never claims to be released', async () => {
  const scope = fakeScope({emptiesAfterKills: Infinity});
  const {run} = supervise({read: scripted(reading({state: 'hold', reason: 'nvme 80C >= 78C', nvmeCelsius: 80})), scope, emptyTimeoutMs: 120});
  const outcome = await run.done;
  assert.equal(outcome.empty, false);
  assert.equal(scope.populated(), true);
  assert.equal(exitCodeOf(outcome), SUPERVISOR_EXIT.NOT_EMPTY);
});

test('emptying kills again while anything is left, and a scope that cannot be read counts as populated', async () => {
  const scope = fakeScope({emptiesAfterKills: 3});
  const emptied = await emptyScope(scope, {timeoutMs: 2_000, pollMs: 2, killEveryMs: 5});
  assert.deepEqual([emptied.empty, emptied.kills], [true, 3]);
  const unreadable = {populated: () => true, kill: () => true};
  assert.equal((await emptyScope(unreadable, {timeoutMs: 30, pollMs: 2})).empty, false);
});

test('the limits must be the ones the kernel applies', () => {
  const limits = {cpuQuotaPercent: 200, memoryMax: '50%', tasksMax: 4096};
  assert.deepEqual(checkLimits({cpuMax: '200000 100000', memoryMax: '8338411520', pidsMax: '4096'}, limits), []);
  assert.deepEqual(checkLimits({cpuMax: 'max 100000', memoryMax: 'max', pidsMax: 'max'}, limits),
    ['cpu.max is max 100000', 'memory.max is max', 'pids.max max is not 4096']);
  assert.deepEqual(checkLimits({cpuMax: '100000 100000', memoryMax: '1024', pidsMax: '4096'}, limits), ['cpu.max 100000 100000 is not 200%']);
  assert.deepEqual(checkLimits({cpuMax: null, memoryMax: null, pidsMax: null}, limits).length, 3, 'unreadable limits are not in force');
});

test('the run\'s cgroup is the named unit\'s, read from /proc', () => {
  const unit = unitName('0123456789ab');
  assert.equal(unit, 'lab-images-0123456789ab.scope');
  assert.equal(cgroupOf(`0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n`, unit),
    `/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}`);
  assert.equal(cgroupOf('0::/user.slice/user-1000.slice/session-4.scope\n', unit), null, 'not yet in the scope');
  assert.equal(cgroupOf(`0::/x/${unit}-other\n`, unit), null);
});

test('the supervisor takes only checked arguments', () => {
  const base = ['--run-id', '0123456789ab', '--cpu-quota', '200', '--memory-max', '50%', '--tasks-max', '4096', '--wall-seconds', '1920', '--evidence', '.lab/runs/x.jsonl'];
  assert.deepEqual(parseSupervisorArgs(base), {runId: '0123456789ab', cpuQuotaPercent: 200, memoryMax: '50%', tasksMax: 4096, wallSeconds: 1920, evidence: '.lab/runs/x.jsonl', sysRoot: null});
  assert.equal(parseSupervisorArgs([...base, '--sys-root', '/tmp/sim']).sysRoot, '/tmp/sim');
  assert.throws(() => parseSupervisorArgs(base.map((arg) => (arg === '0123456789ab' ? 'ABC' : arg))), /--run-id/);
  assert.throws(() => parseSupervisorArgs(base.map((arg) => (arg === '50%' ? '50%;rm' : arg))), /--memory-max/);
  assert.throws(() => parseSupervisorArgs(base.slice(0, -2)), /--evidence is required/);
  assert.throws(() => parseSupervisorArgs([...base, '--skip-thermal']), /unknown argument/);
});
