import test from 'node:test';
import assert from 'node:assert/strict';

import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {
  MEMORY_MAX,
  SETTLE_GATE,
  STOP_REASON,
  SUPERVISOR_EXIT,
  admitThroughReader,
  cgroupOf,
  checkLimits,
  createTelemetryChannel,
  emptyScope,
  expectedMemoryMaxBytes,
  exitCodeOf,
  gateUnits,
  judgeReading,
  judgeUnit,
  noteSources,
  parseScopeRecord,
  parseSettleArgs,
  parseSupervisorArgs,
  parseUnitShow,
  readScopeState,
  readThroughReader,
  runUnits,
  runUnitsWithGuardian,
  scopeStateText,
  settleRun,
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
function fakeScope({emptiesAfterKills = 1, unit = 'lab-images-0123456789ab.scope', left = 'populated'} = {}) {
  let kills = 0;
  let state = left;
  let exit;
  const exited = new Promise((resolveIt) => { exit = resolveIt; });
  return {
    unit,
    exited,
    exit: (code) => exit(code),
    kill() { kills += 1; if (kills >= emptiesAfterKills) state = 'empty'; return true; },
    state() { return state; },
    populated() { return state !== 'empty' && state !== 'gone'; },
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

function supervise({read, scope = fakeScope(), helpers = [], wallMs = 60_000, intervalMs = 5, emptyTimeoutMs = 2_000, readTimeoutMs = 1_000}) {
  const records = [];
  const run = superviseRun({read, expected: EXPECTED, scope, helpers, record: (fact) => records.push(fact), wallMs, intervalMs, emptyTimeoutMs, readTimeoutMs});
  return {run, scope, records};
}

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

test('emptying kills again while anything is left, and only an empty or gone scope counts as emptied', async () => {
  const scope = fakeScope({emptiesAfterKills: 3});
  const emptied = await emptyScope(scope, {timeoutMs: 2_000, pollMs: 2, killEveryMs: 5});
  assert.deepEqual([emptied.empty, emptied.state, emptied.kills], [true, 'empty', 3]);
  for (const left of ['populated', 'unknown']) {
    const stuck = {state: () => left, kill: () => true};
    const result = await emptyScope(stuck, {timeoutMs: 30, pollMs: 2});
    assert.deepEqual([result.empty, result.state], [false, left], `a scope that stays ${left} is not emptied`);
  }
  const gone = await emptyScope({state: () => 'gone', kill: () => assert.fail('a gone scope is not killed')}, {timeoutMs: 30, pollMs: 2});
  assert.deepEqual([gone.empty, gone.populatedAtStart, gone.kills], [true, false, 0]);
});

// adams-gamla: MemTotal 16055816 kB in 4096-byte pages, 4013954 pages.
const GAMLA = {totalBytes: 16055816 * 1024, pageSize: 4096};

test('the memory limit is resolved to the bytes the kernel shows, as systemd and the kernel round it', () => {
  // Measured on adams-gamla: MemoryMax=25% and 50% gave memory.max 4110286848 and 8220577792.
  assert.equal(expectedMemoryMaxBytes('25%', GAMLA), 4110286848);
  assert.equal(expectedMemoryMaxBytes('50%', GAMLA), 8220577792);
  assert.equal(expectedMemoryMaxBytes('100%', GAMLA), 4013954 * 4096);
  // Measured on adams-gamla: MemoryMax=256M gave memory.max 268435456.
  assert.equal(expectedMemoryMaxBytes('256M', GAMLA), 268435456);
  assert.equal(expectedMemoryMaxBytes('4G', GAMLA), 4 * 1024 ** 3);
  assert.equal(expectedMemoryMaxBytes('1T', GAMLA), 1024 ** 4);
  assert.equal(expectedMemoryMaxBytes('6000', GAMLA), 4096, 'bytes are kept in whole pages, rounded down');
  for (const spec of ['0', '0%', '101%', '256MB', '1.5G', 'infinity', '', '50%;rm', '-1', '007%']) {
    assert.throws(() => expectedMemoryMaxBytes(spec, GAMLA), /unusable memory limit/, spec);
    assert.equal(MEMORY_MAX.test(spec), false, `${spec} passes the argument check`);
  }
  assert.throws(() => expectedMemoryMaxBytes('50%', {totalBytes: 0, pageSize: 4096}), /physical memory/);
  assert.throws(() => expectedMemoryMaxBytes('256M', {totalBytes: GAMLA.totalBytes, pageSize: 3000}), /page size/);
});

test('the limits must be the ones the kernel applies, memory to the byte', () => {
  const limits = {cpuQuotaPercent: 200, memoryMax: '50%', tasksMax: 4096};
  assert.deepEqual(checkLimits({cpuMax: '200000 100000', memoryMax: '8220577792', pidsMax: '4096'}, limits, GAMLA), []);
  assert.deepEqual(checkLimits({cpuMax: 'max 100000', memoryMax: 'max', pidsMax: 'max'}, limits, GAMLA),
    ['cpu.max is max 100000', 'memory.max max is not 50% (8220577792 bytes)', 'pids.max max is not 4096']);
  assert.deepEqual(checkLimits({cpuMax: '100000 100000', memoryMax: '8220577792', pidsMax: '4096'}, limits, GAMLA), ['cpu.max 100000 100000 is not 200%']);
  assert.deepEqual(checkLimits({cpuMax: null, memoryMax: null, pidsMax: null}, limits, GAMLA).length, 3, 'unreadable limits are not in force');
  // A wrong limit that is still a number: 1 GiB in force where 256M was asked for.
  assert.deepEqual(checkLimits({cpuMax: '50000 100000', memoryMax: String(1024 ** 3), pidsMax: '64'}, {cpuQuotaPercent: 50, memoryMax: '256M', tasksMax: 64}, GAMLA),
    ['memory.max 1073741824 is not 256M (268435456 bytes)']);
  assert.deepEqual(checkLimits({cpuMax: '200000 100000', memoryMax: '8220573696', pidsMax: '4096'}, limits, GAMLA),
    ['memory.max 8220573696 is not 50% (8220577792 bytes)'], 'one page off is wrong');
  // A limit that cannot be resolved is never taken as in force.
  assert.deepEqual(checkLimits({cpuMax: '200000 100000', memoryMax: '268435456', pidsMax: '4096'}, {...limits, memoryMax: '256MB'}, GAMLA),
    ['unusable memory limit: 256MB']);
  assert.deepEqual(checkLimits({cpuMax: '200000 100000', memoryMax: '8220577792', pidsMax: '4096'}, limits, {totalBytes: null, pageSize: 4096}),
    ['unusable physical memory: null']);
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
  const base = ['--run-id', '0123456789ab', '--cpu-quota', '200', '--memory-max', '50%', '--tasks-max', '4096', '--wall-seconds', '1920',
    '--evidence', '.lab/runs/x.jsonl', '--page-size', '4096', '--scopes', '.lab/runs/x.scopes'];
  assert.deepEqual(parseSupervisorArgs(base), {runId: '0123456789ab', cpuQuotaPercent: 200, memoryMax: '50%', tasksMax: 4096, wallSeconds: 1920,
    evidence: '.lab/runs/x.jsonl', scopes: '.lab/runs/x.scopes', pageSize: 4096, sysRoot: null});
  assert.throws(() => parseSupervisorArgs(base.with(13, '4000')), /--page-size must be a power of two/);
  assert.throws(() => parseSupervisorArgs(base.slice(0, -2)), /--scopes is required/);
  assert.throws(() => parseSupervisorArgs(base.map((arg) => (arg === '50%' ? '256MB' : arg))), /--memory-max/);
  assert.equal(parseSupervisorArgs([...base, '--sys-root', '/tmp/sim']).sysRoot, '/tmp/sim');
  assert.throws(() => parseSupervisorArgs(base.map((arg) => (arg === '0123456789ab' ? 'ABC' : arg))), /--run-id/);
  assert.throws(() => parseSupervisorArgs(base.map((arg) => (arg === '50%' ? '50%;rm' : arg))), /--memory-max/);
  assert.throws(() => parseSupervisorArgs([...base.slice(0, 10), ...base.slice(12)]), /--evidence is required/);
  assert.throws(() => parseSupervisorArgs([...base, '--skip-thermal']), /unknown argument/);
});

test('a read that never answers stops the run at its deadline, and the hung reader\'s scope is emptied with the run\'s', async () => {
  let reads = 0;
  const hung = () => { reads += 1; return reads === 1 ? reading() : new Promise(() => {}); };
  const reader = fakeScope({unit: 'lab-images-0123456789ab-thermal.scope'});
  const {run, scope, records} = supervise({read: hung, helpers: [reader], readTimeoutMs: 60});
  const outcome = await run.done;
  assert.deepEqual([outcome.stop.reason, outcome.stop.detail], [STOP_REASON.TELEMETRY, 'no reading within 60 ms']);
  assert.equal(reads, 2, 'another read started while one was still out');
  assert.deepEqual(records.filter((fact) => fact.t === 'thermal').map(({state}) => state), ['ok', 'timeout']);
  assert.deepEqual([scope.state(), reader.state()], ['empty', 'empty'], 'the run\'s scope or the reader\'s was left populated');
  assert.deepEqual(Object.keys(outcome.scopes), [scope.unit, reader.unit]);
  assert.equal(exitCodeOf(outcome), SUPERVISOR_EXIT.STOPPED);
});

test('a helper scope that will not empty makes the run not empty', async () => {
  const reader = fakeScope({unit: 'lab-images-0123456789ab-thermal.scope', emptiesAfterKills: Infinity});
  const {run} = supervise({read: scripted(reading()), helpers: [reader], emptyTimeoutMs: 60});
  run.stop(STOP_REASON.SIGNAL, 'SIGTERM');
  const outcome = await run.done;
  assert.equal(outcome.empty, false);
  assert.equal(outcome.scopes[reader.unit].state, 'populated');
  assert.equal(exitCodeOf(outcome), SUPERVISOR_EXIT.NOT_EMPTY);
});

// A thermal reader that answers each request with the scripted messages, each after its delay.
function scriptedReader(answers) {
  const sent = [];
  const channel = createTelemetryChannel({send: (line) => {
    sent.push(line);
    for (const [delay, message] of answers[line] ?? []) setTimeout(() => channel.push(`${JSON.stringify(message)}\n`), delay);
  }});
  return {channel, sent};
}

test('admission goes through the reader, and a read or a wait of the owner\'s that overruns refuses it', async () => {
  const hot = reading({state: 'hold', reason: 'cpu 80C >= 75C', cpuCelsius: 80});
  const admitted = {t: 'admission', ok: true, outcome: 'headroom-ok', reading: reading()};
  const admit = (answers) => admitThroughReader(scriptedReader(answers).channel, {readTimeoutMs: 40});
  assert.deepEqual(await admit({admit: [[0, {t: 'read', reading: reading()}], [1, admitted]]}),
    {ok: true, outcome: 'headroom-ok', reading: reading(), expected: EXPECTED});
  // The owner waits out a hold: the wait is announced, and the deadline runs from it.
  assert.equal((await admit({admit: [[0, {t: 'read', reading: hot}], [1, {t: 'sleep', ms: 60}], [70, {t: 'read', reading: reading()}], [71, admitted]]})).ok, true);
  const hung = await admit({admit: []});
  assert.deepEqual([hung.ok, hung.outcome, hung.reason], [false, 'telemetry-timeout', 'no reading within 40 ms']);
  const overslept = await admit({admit: [[0, {t: 'read', reading: hot}], [1, {t: 'sleep', ms: 20}]]});
  assert.deepEqual([overslept.ok, overslept.outcome], [false, 'telemetry-timeout']);
  const stalled = await admit({admit: [[0, {t: 'read', reading: reading()}]]});
  assert.deepEqual([stalled.ok, stalled.reason], [false, 'no decision after a reading within 40 ms']);
  assert.deepEqual(await admit({admit: [[0, {t: 'error', message: 'cannot load the thermal owner'}]]}),
    {ok: false, outcome: 'telemetry-error', reason: 'cannot load the thermal owner', expected: {}});
  assert.equal((await admit({admit: [[0, {t: 'sleep', ms: -1}]]})).outcome, 'telemetry-error');
  assert.deepEqual(await admit({admit: [[0, {t: 'admission', ok: false, outcome: 'headroom-skipped', reading: {state: 'skipped'}}]]}),
    {ok: false, outcome: 'headroom-skipped', reading: {state: 'skipped'}, expected: {}});
});

const ZONE = 'thermal_zone:x86_pkg_temp';
const NO_NVME = {nvmeCelsius: null, nvmeSource: 'unmeasured'};
const NO_CPU = {cpuCelsius: null, cpuSource: 'unmeasured'};

test('every source the owner reported must keep answering from that source; a source answering for the first time is added', () => {
  assert.deepEqual(noteSources({}, reading()), {seen: EXPECTED, changed: null});
  assert.deepEqual(noteSources({}, reading(NO_NVME)), {seen: {cpu: CPU}, changed: null}, 'never seen stays absent');
  assert.deepEqual(noteSources({}, {state: 'unmeasurable', cpuCelsius: null, nvmeCelsius: null}), {seen: {}, changed: null});
  assert.deepEqual(noteSources({cpu: CPU}, reading()), {seen: EXPECTED, changed: null}, 'a source that appears is added');
  assert.deepEqual(noteSources(EXPECTED, reading({cpuCelsius: 81})), {seen: EXPECTED, changed: null}, 'a temperature may change');
  assert.equal(noteSources(EXPECTED, reading(NO_CPU)).changed, `cpu: no reading from ${CPU}`);
  assert.equal(noteSources(EXPECTED, reading(NO_NVME)).changed, `nvme: no reading from ${NVME}`);
  assert.equal(noteSources(EXPECTED, reading({cpuCelsius: 40, cpuSource: ZONE})).changed, `cpu: ${ZONE} answered instead of ${CPU}`);
  assert.equal(noteSources(EXPECTED, reading({cpuCelsius: Number.NaN})).changed, `cpu: no reading from ${CPU}`, 'an invalid value is no reading');
  assert.equal(noteSources(EXPECTED, null).changed, `cpu: no reading from ${CPU}`);
  const before = {cpu: CPU};
  noteSources(before, reading());
  assert.deepEqual(before, {cpu: CPU}, 'the seen sources passed in are not changed');
});

// The lab proof's admission cases A1-A6, as the reader reports them: each read of the owner, its
// waits, and its final answer. The owner's own answer is the same as the real owner's would be.
test('admission refuses at the first change of a reported source, on any read or the final one, and expects every source seen', async () => {
  const admit = (events) => admitThroughReader(scriptedReader({admit: events.map((message, index) => [index, message])}).channel, {readTimeoutMs: 1000});
  const hold = (overrides) => reading({state: 'hold', reason: 'hold', ...overrides});
  const read = (value) => ({t: 'read', reading: value});
  const wait = {t: 'sleep', ms: 5};
  const answer = (value) => ({t: 'admission', ok: true, outcome: 'headroom-ok', reading: value});
  // A1: CPU hot with NVMe, then the CPU is gone and the owner would admit on the NVMe alone.
  const a1 = await admit([read(hold({cpuCelsius: 80})), wait, read(reading(NO_CPU)), answer(reading(NO_CPU))]);
  assert.deepEqual([a1.ok, a1.outcome, a1.reason, a1.expected], [false, 'telemetry-changed', `cpu: no reading from ${CPU}`, EXPECTED]);
  // A2: NVMe hot with the CPU, then the NVMe is gone.
  const a2 = await admit([read(hold({nvmeCelsius: 79})), wait, read(reading(NO_NVME)), answer(reading(NO_NVME))]);
  assert.deepEqual([a2.ok, a2.outcome, a2.reason], [false, 'telemetry-changed', `nvme: no reading from ${NVME}`]);
  // A3: the hot package sensor is still there, but a cooler source the owner prefers answers instead.
  const zone = reading({cpuCelsius: 40, cpuSource: ZONE});
  const a3 = await admit([read(hold({cpuCelsius: 80})), wait, read(zone), answer(zone)]);
  assert.deepEqual([a3.ok, a3.outcome, a3.reason], [false, 'telemetry-changed', `cpu: ${ZONE} answered instead of ${CPU}`]);
  // A4: a cooldown on the same sources is admitted, expecting both.
  const a4 = await admit([read(hold({cpuCelsius: 80})), wait, read(reading()), answer(reading())]);
  assert.deepEqual([a4.ok, a4.outcome, a4.expected], [true, 'headroom-ok', EXPECTED]);
  // A5: a host with the CPU alone is admitted, expecting the CPU alone.
  const a5 = await admit([read(reading(NO_NVME)), answer(reading(NO_NVME))]);
  assert.deepEqual([a5.ok, a5.expected], [true, {cpu: CPU}]);
  // A6: an NVMe that appears during the hold and is gone by the final reading.
  const a6 = await admit([read(hold({cpuCelsius: 80, ...NO_NVME})), wait, read(hold({cpuCelsius: 80})), wait, read(reading(NO_NVME)), answer(reading(NO_NVME))]);
  assert.deepEqual([a6.ok, a6.outcome, a6.reason], [false, 'telemetry-changed', `nvme: no reading from ${NVME}`]);
  // An NVMe that appears and stays is expected.
  const stays = await admit([read(hold({cpuCelsius: 80, ...NO_NVME})), wait, read(reading()), answer(reading())]);
  assert.deepEqual([stays.ok, stays.expected], [true, EXPECTED]);
  // The final reading is checked too, even when no read reported it.
  const last = await admit([read(reading()), answer(reading(NO_NVME))]);
  assert.deepEqual([last.ok, last.outcome], [false, 'telemetry-changed']);
  // The change refuses at once: the owner's answer is not awaited.
  const early = await admit([read(hold({cpuCelsius: 80})), wait, read(reading(NO_CPU))]);
  assert.deepEqual([early.ok, early.outcome], [false, 'telemetry-changed']);
});

test('a reading through the reader, and the reader\'s lines split anywhere', async () => {
  const {channel} = scriptedReader({read: [[0, {t: 'reading', reading: reading({cpuCelsius: 61})}]]});
  assert.equal((await readThroughReader(channel)).cpuCelsius, 61);
  const failing = scriptedReader({read: [[0, {t: 'error', message: 'sensors exited 1'}]]});
  await assert.rejects(readThroughReader(failing.channel), /sensors exited 1/);
  const heard = [];
  const split = createTelemetryChannel({send: () => {}});
  split.listen((message) => heard.push(message));
  split.push('{"t":"rea');
  split.push('ding","reading":{"state":"ok"}}\nnot json\n');
  assert.deepEqual(heard[0], {t: 'reading', reading: {state: 'ok'}});
  assert.equal(heard[1].t, 'error');
});

test('a scope\'s state is read from its cgroup, and anything unreadable is unknown', () => {
  const root = mkdtempSync(join(tmpdir(), 'lab-scope-state-'));
  try {
    const scope = (name, events) => {
      mkdirSync(join(root, name));
      if (events !== null) writeFileSync(join(root, name, 'cgroup.events'), events);
      return join(root, name);
    };
    assert.equal(readScopeState(scope('a.scope', 'populated 1\nfrozen 0\n')), 'populated');
    assert.equal(readScopeState(scope('b.scope', 'populated 0\nfrozen 0\n')), 'empty');
    assert.equal(readScopeState(scope('c.scope', null)), 'unknown', 'a cgroup without its events file');
    assert.equal(readScopeState(scope('d.scope', 'frozen 0\n')), 'unknown', 'events without the populated key');
    mkdirSync(join(root, 'e.scope', 'cgroup.events'), {recursive: true});
    assert.equal(readScopeState(join(root, 'e.scope')), 'unknown', 'events that cannot be read');
    assert.equal(readScopeState(join(root, 'f.scope')), 'gone', 'absent from a parent that can be read');
    assert.equal(readScopeState(join(root, 'no-parent', 'g.scope')), 'unknown', 'a parent that cannot be read proves nothing');
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});

const RUN = '0123456789ab';
const [SUPERVISOR_UNIT, THERMAL_UNIT, RUN_UNIT] = runUnits(RUN);
const cgroupFor = (unit) => `/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}`;
const notFound = {ok: true, loadState: 'not-found', activeState: 'inactive', controlGroup: null};
const active = (unit) => ({ok: true, loadState: 'loaded', activeState: 'active', controlGroup: cgroupFor(unit)});

test('systemd\'s answer is read as it prints it', () => {
  // Measured on adams-gamla, for a unit that does not exist and for a running scope.
  assert.deepEqual(parseUnitShow('ControlGroup=\nLoadState=not-found\nActiveState=inactive\n'), notFound);
  assert.deepEqual(parseUnitShow(`ControlGroup=${cgroupFor(RUN_UNIT)}\nLoadState=loaded\nActiveState=active\n`), active(RUN_UNIT));
  assert.equal(parseUnitShow('LoadState=loaded\n').ok, false, 'an incomplete answer is no answer');
  assert.equal(parseUnitShow('').ok, false);
});

test('the release gate settles a unit only on evidence: no answer, or a cgroup it cannot read, keeps the machine held', () => {
  const judge = (answer, states = {}, recorded = null, unit = RUN_UNIT) => judgeUnit({unit, recorded, answer, stateOf: (path) => states[path] ?? 'unknown'});
  const path = cgroupFor(RUN_UNIT);
  assert.equal(judge(notFound).state, 'settled', 'a unit systemd does not have, with nothing recorded');
  assert.equal(judge({ok: true, loadState: 'loaded', activeState: 'inactive', controlGroup: null}).state, 'settled');
  assert.equal(judge(active(RUN_UNIT), {[path]: 'empty'}).state, 'settled');
  assert.equal(judge(active(RUN_UNIT), {[path]: 'gone'}).state, 'settled');
  const populated = judge(active(RUN_UNIT), {[path]: 'populated'});
  assert.deepEqual([populated.state, populated.kill], ['populated', [path]]);
  const unreadable = judge(active(RUN_UNIT), {[path]: 'unknown'});
  assert.deepEqual([unreadable.state, unreadable.kill], ['unknown', [path]], 'events that cannot be read');
  // A failed lookup is not absence, even when the recorded cgroup is empty.
  const silent = judge({ok: false, detail: 'systemctl exited 1'}, {[path]: 'empty'}, path);
  assert.deepEqual([silent.state, silent.kill], ['unknown', []]);
  assert.equal(judge({ok: false, detail: 'timed out'}).state, 'unknown', 'a failed lookup with nothing recorded');
  assert.equal(judge({ok: true, loadState: 'loaded', activeState: 'activating', controlGroup: null}).state, 'unknown');
  // The supervisor's record is checked too: systemd may have lost the unit while its cgroup still runs.
  const recorded = judge(notFound, {[path]: 'populated'}, path);
  assert.deepEqual([recorded.state, recorded.kill], ['populated', [path]]);
  // A cgroup that is not the unit's own is neither trusted nor killed.
  for (const odd of [cgroupFor(THERMAL_UNIT), `/user.slice/../${RUN_UNIT}`, `relative/${RUN_UNIT}`]) {
    const result = judge(notFound, {[odd]: 'empty'}, odd);
    assert.deepEqual([result.state, result.kill], ['unknown', []], odd);
  }
});

test('one pass of the release gate asks for the guardian\'s scope first, then the supervisor\'s, kills what is not settled, and settles only when every scope is', () => {
  const GUARDIAN_UNIT = `lab-images-${RUN}-guardian.scope`;
  const asked = [];
  const killed = [];
  const answers = {[GUARDIAN_UNIT]: notFound, [SUPERVISOR_UNIT]: notFound, [THERMAL_UNIT]: active(THERMAL_UNIT), [RUN_UNIT]: active(RUN_UNIT)};
  const states = {[cgroupFor(THERMAL_UNIT)]: 'empty', [cgroupFor(RUN_UNIT)]: 'populated'};
  const pass = () => settleRun({runId: RUN, gate: SETTLE_GATE.KEEPER, recorded: {[RUN_UNIT]: cgroupFor(RUN_UNIT)}, ask: (unit) => { asked.push(unit); return answers[unit]; },
    stateOf: (path) => states[path] ?? 'unknown', kill: (path) => killed.push(path)});
  const first = pass();
  assert.deepEqual(asked, [GUARDIAN_UNIT, SUPERVISOR_UNIT, THERMAL_UNIT, RUN_UNIT]);
  assert.deepEqual([first.settled, first.units.map(({state}) => state), killed], [false, ['settled', 'settled', 'settled', 'populated'], [cgroupFor(RUN_UNIT)]]);
  states[cgroupFor(RUN_UNIT)] = 'empty';
  assert.equal(pass().settled, true);
  answers[SUPERVISOR_UNIT] = {ok: false, detail: 'Failed to connect to bus'};
  assert.equal(pass().settled, false, 'a supervisor scope systemd cannot answer for proves nothing about the others');
});

test('the script\'s gate and the keeper\'s are one gate: each proves the guardian\'s scope first, then the supervisor\'s, and kills a guardian scope that is not settled', () => {
  const GUARDIAN_UNIT = `lab-images-${RUN}-guardian.scope`;
  assert.deepEqual(runUnitsWithGuardian(RUN), [GUARDIAN_UNIT, SUPERVISOR_UNIT, THERMAL_UNIT, RUN_UNIT]);
  assert.deepEqual(runUnits(RUN), [SUPERVISOR_UNIT, THERMAL_UNIT, RUN_UNIT]);
  const asked = [];
  const killed = [];
  const answers = {[GUARDIAN_UNIT]: notFound, [SUPERVISOR_UNIT]: notFound, [THERMAL_UNIT]: notFound, [RUN_UNIT]: notFound};
  const states = {[cgroupFor(GUARDIAN_UNIT)]: 'populated'};
  const pass = (gate) => settleRun({runId: RUN, gate, recorded: {[GUARDIAN_UNIT]: cgroupFor(GUARDIAN_UNIT)},
    ask: (unit) => { asked.push(unit); return answers[unit]; }, stateOf: (path) => states[path] ?? 'unknown', kill: (path) => killed.push(path)});
  const first = pass(SETTLE_GATE.SCRIPT);
  assert.deepEqual(asked, runUnitsWithGuardian(RUN));
  assert.deepEqual([first.settled, first.units[0].state, killed], [false, 'populated', [cgroupFor(GUARDIAN_UNIT)]],
    'a launch left in the guardian\'s scope is killed before the locks can go');
  states[cgroupFor(GUARDIAN_UNIT)] = 'gone';
  assert.equal(pass(SETTLE_GATE.SCRIPT).settled, true);
  states[cgroupFor(GUARDIAN_UNIT)] = 'populated';
  killed.length = 0;
  asked.length = 0;
  const keeper = pass(SETTLE_GATE.KEEPER);
  assert.deepEqual([keeper.settled, keeper.units[0].state, killed, asked], [false, 'populated', [cgroupFor(GUARDIAN_UNIT)], runUnitsWithGuardian(RUN)]);
  states[cgroupFor(GUARDIAN_UNIT)] = 'gone';
  assert.equal(pass(SETTLE_GATE.KEEPER).settled, true);
  for (const gate of ['controller', 'guardian']) assert.throws(() => pass(gate), /unknown release gate/, gate);
});

test('the release gate names who runs it, the script or the keeper; both prove all four scopes with the guardian\'s record, and nothing else is a gate', () => {
  assert.deepEqual(Object.values(SETTLE_GATE).sort(), ['keeper', 'script']);
  for (const gate of ['script', 'keeper']) assert.deepEqual(gateUnits(RUN, gate), runUnitsWithGuardian(RUN), gate);
  assert.throws(() => gateUnits(RUN, 'guardian'), /unknown release gate/, 'the guardian runs no gate');
  const base = ['--run-id', RUN, '--scopes', 's', '--evidence', 'e'];
  assert.deepEqual(parseSettleArgs(['--settle', '--gate', 'keeper', ...base, '--guardian', 'g']),
    {gate: 'keeper', runId: RUN, scopes: 's', evidence: 'e', guardian: 'g', report: false});
  assert.deepEqual(parseSettleArgs(['--settle', '--gate', 'script', ...base, '--guardian', 'g', '--report']),
    {gate: 'script', runId: RUN, scopes: 's', evidence: 'e', guardian: 'g', report: true});
  for (const argv of [base, ['--gate', 'controller', ...base, '--guardian', 'g'], ['--gate', 'script', ...base], ['--gate', 'keeper', ...base],
    ['--gate', 'guardian', ...base, '--guardian', 'g'], ['--gate', 'guardian', ...base],
    ['--gate', 'keeper', '--run-id', 'x', '--scopes', 's', '--evidence', 'e', '--guardian', 'g'], ['--gate', 'keeper', ...base, '--guardian', 'g', '--extra']]) {
    assert.equal(parseSettleArgs(['--settle', ...argv]), null, argv.join(' '));
  }
});

test('the scope record names each scope once it is verified', () => {
  const text = scopeStateText([{unit: SUPERVISOR_UNIT, cgroup: cgroupFor(SUPERVISOR_UNIT)}, {unit: RUN_UNIT, cgroup: null}]);
  assert.equal(text, `${SUPERVISOR_UNIT} ${cgroupFor(SUPERVISOR_UNIT)}\n${RUN_UNIT} -\n`);
  assert.deepEqual(parseScopeRecord(text), {ok: true, recorded: {[SUPERVISOR_UNIT]: cgroupFor(SUPERVISOR_UNIT)}});
  assert.equal(parseScopeRecord('lab-images-0123456789ab.scope /x y\n').ok, false);
  assert.equal(parseScopeRecord('other.scope /x\n').ok, false);
  assert.deepEqual(parseScopeRecord(`lab-images-${RUN}-guardian.scope /g/lab-images-${RUN}-guardian.scope\n`),
    {ok: true, recorded: {[`lab-images-${RUN}-guardian.scope`]: `/g/lab-images-${RUN}-guardian.scope`}});
});
