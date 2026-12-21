// The worker-side supervisor of one lab run (scripts/lab-suite.mjs; bead lagrange-images-idhw).
//
// The controller ships this file to each worker as `.lab/supervisor.mjs`. Beside it go:
// - the worker driver, `.lab/driver.mjs`;
// - the session framing, `.lab/lab-session.mjs`;
// - Lagrange's thermal owner (`scripts/checks/wait-for-thermal-headroom.js`), as
//   `.lab/thermal-owner.mjs`. The remote script (renderRemoteScript in lab-suite.mjs)
// takes the machine's lock and the checkout's lock, runs this program, and releases the locks only
// once the run's scope is empty, also when this program was itself killed. This program:
//
//  1. Asks the thermal owner for headroom, and refuses the run unless the owner answers
//     headroom-ok. The sources that answered are the run's expected telemetry.
//  2. Starts the driver in its own transient systemd user scope, `lab-images-<run id>.scope`. The
//     scope's CPU, memory and task limits bound the whole tree. Before the driver gets any input,
//     it checks that the kernel applies them.
//  3. Reads the owner once a second while the run lasts and records every reading. The run stops
//     at the first of:
//     - the owner's hold;
//     - a lost or invalid expected source;
//     - the wall limit;
//     - the loss of the controller (its input closed before the end command, or its output gone);
//     - a signal.
//  4. Stops by writing the scope's `cgroup.kill`. This kills every process in the scope, whatever
//     its session, process group, working directory or parent, and processes forked meanwhile
//     too. It then waits until the scope is empty. A run that ends on its own is emptied the same
//     way, so anything it left behind is killed.
//
// This program decides when to stop. When a machine is too hot is the owner's policy, never this
// file's. The first reason a run stopped is kept and never replaced. Every reading and event goes
// to the run's evidence file (`.lab/runs/<run id>.jsonl`) and to the controller as a LAB fact.

import {spawn} from 'node:child_process';
import {appendFileSync, readFileSync, writeFileSync} from 'node:fs';
import {constants} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

export const STOP_REASON = Object.freeze({
  THERMAL: 'thermal-hold',
  TELEMETRY: 'telemetry-lost',
  WALL: 'wall-limit',
  CONTROLLER: 'controller-lost',
  SIGNAL: 'signal',
});

export const SUPERVISOR_EXIT = Object.freeze({
  USAGE: 64,
  ADMISSION_REFUSED: 73,
  SCOPE_REFUSED: 74,
  STOPPED: 76,
  NOT_EMPTY: 77,
});

export const RUN_ID = /^[a-f0-9]{12}$/;
export const MEMORY_MAX = /^(?:\d{1,3}%|\d+[KMG]?)$/;
export const unitName = (runId) => `lab-images-${runId}.scope`;

// The owner's reading states (readThermalHeadroom in the thermal owner).
const READING_OK = 'ok';
const READING_HOLD = 'hold';
const PARTS = Object.freeze(['cpu', 'nvme']);

export const TIMERS = Object.freeze({
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle),
  now: () => Date.now(),
  sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
});

// The sources that answered at admission are the run's expected telemetry.
export function expectedTelemetry(reading) {
  const expected = {};
  for (const part of PARTS) {
    if (Number.isFinite(reading?.[`${part}Celsius`])) expected[part] = reading[`${part}Source`];
  }
  return expected;
}

// Whether one reading stops the run. The owner's hold stops it. So does a reading in which an
// expected source has no finite temperature, or in which another source answers for it: that
// source is lost. Nothing in a reading is skipped, and a read that throws is a lost reading.
export function judgeReading(reading, expected) {
  if (reading?.state === READING_HOLD) return {reason: STOP_REASON.THERMAL, detail: reading.reason ?? 'hold'};
  const lost = [];
  for (const [part, source] of Object.entries(expected)) {
    const celsius = reading?.[`${part}Celsius`];
    const answered = reading?.[`${part}Source`];
    if (!Number.isFinite(celsius)) lost.push(`${part}: no reading from ${source}`);
    else if (answered !== source) lost.push(`${part}: ${answered} answered instead of ${source}`);
  }
  if (lost.length) return {reason: STOP_REASON.TELEMETRY, detail: lost.join('; ')};
  if (reading?.state !== READING_OK) return {reason: STOP_REASON.TELEMETRY, detail: `reading state ${reading?.state ?? 'missing'}`};
  return null;
}

function compactReading(reading) {
  return {
    state: reading?.state ?? null, reason: reading?.reason ?? null,
    cpu: Number.isFinite(reading?.cpuCelsius) ? reading.cpuCelsius : null, cpuSource: reading?.cpuSource ?? null,
    nvme: Number.isFinite(reading?.nvmeCelsius) ? reading.nvmeCelsius : null, nvmeSource: reading?.nvmeSource ?? null,
  };
}

// Kills the scope until it is empty. The kill is written again while anything is left, once per
// `killEveryMs`. Answers whether the scope emptied within `timeoutMs`.
export async function emptyScope(scope, {timers = TIMERS, timeoutMs = 10_000, pollMs = 50, killEveryMs = 1000} = {}) {
  const started = timers.now();
  const populatedAtStart = scope.populated();
  let kills = 0;
  let lastKill = -Infinity;
  while (scope.populated()) {
    const now = timers.now();
    if (now - started >= timeoutMs) return {empty: false, populatedAtStart, kills, waitedMs: now - started};
    if (now - lastKill >= killEveryMs) {
      scope.kill();
      kills += 1;
      lastKill = now;
    }
    await timers.sleep(pollMs);
  }
  return {empty: true, populatedAtStart, kills, waitedMs: timers.now() - started};
}

// Supervises a run already started in `scope`. Answers {stop, done}. `stop(reason, detail)` stops the
// run, and only the first stop is kept. `done` resolves once the scope is empty, or once emptying it
// has failed, with the outcome.
export function superviseRun({read, expected, scope, record, wallMs, intervalMs = 1000, emptyTimeoutMs = 10_000, timers = TIMERS}) {
  if (!(Number.isFinite(wallMs) && wallMs > 0)) throw new TypeError('superviseRun needs a positive wall limit');
  let first = null;
  let finishing = null;
  let samples = 0;
  const peak = {cpu: null, nvme: null};
  let resolveDone;
  const done = new Promise((resolveIt) => { resolveDone = resolveIt; });
  let tick = null;
  let wall = null;
  const finish = (driverCode) => {
    if (finishing) return finishing;
    timers.clearInterval(tick);
    timers.clearTimeout(wall);
    finishing = emptyScope(scope, {timers, timeoutMs: emptyTimeoutMs}).then((emptied) => {
      record({t: 'emptied', ...emptied});
      const outcome = {driverCode, stop: first, samples, peak, ...emptied};
      resolveDone(outcome);
      return outcome;
    });
    return finishing;
  };
  const stop = (reason, detail, reading = null) => {
    if (!first) {
      first = {reason, detail, at: new Date(timers.now()).toISOString(), ...(reading ? {reading: compactReading(reading)} : {})};
      record({t: 'stopped', ...first});
    }
    return finish(null);
  };
  const sample = () => {
    if (finishing) return;
    let reading;
    try {
      reading = read();
    } catch (error) {
      reading = {state: 'error', reason: String(error?.message ?? error), cpuCelsius: null, nvmeCelsius: null};
    }
    samples += 1;
    const compact = compactReading(reading);
    for (const part of PARTS) {
      if (compact[part] !== null && (peak[part] === null || compact[part] > peak[part])) peak[part] = compact[part];
    }
    record({t: 'thermal', at: new Date(timers.now()).toISOString(), ...compact});
    const verdict = judgeReading(reading, expected);
    if (verdict) stop(verdict.reason, verdict.detail, reading);
  };
  tick = timers.setInterval(sample, intervalMs);
  wall = timers.setTimeout(() => stop(STOP_REASON.WALL, `the run passed its wall limit of ${Math.round(wallMs / 1000)} s`), wallMs);
  scope.exited.then((code) => finish(code));
  return {stop, done, get firstStop() { return first; }};
}

// The exit code of a supervised run.
export function exitCodeOf(outcome) {
  if (!outcome.empty) return SUPERVISOR_EXIT.NOT_EMPTY;
  if (outcome.stop) return SUPERVISOR_EXIT.STOPPED;
  return Number.isInteger(outcome.driverCode) ? outcome.driverCode : 1;
}

// Whether the limits the kernel applies to the scope are the ones asked for.
export function checkLimits(observed, limits) {
  const problems = [];
  const [quota, period] = String(observed.cpuMax ?? '').trim().split(/\s+/);
  if (quota === 'max' || !(Number(quota) > 0 && Number(period) > 0)) problems.push(`cpu.max is ${observed.cpuMax}`);
  else if (Math.round((Number(quota) / Number(period)) * 100) !== limits.cpuQuotaPercent) {
    problems.push(`cpu.max ${observed.cpuMax} is not ${limits.cpuQuotaPercent}%`);
  }
  if (!/^\d+$/.test(String(observed.memoryMax ?? '').trim())) problems.push(`memory.max is ${observed.memoryMax}`);
  if (Number(String(observed.pidsMax ?? '').trim()) !== limits.tasksMax) problems.push(`pids.max ${observed.pidsMax} is not ${limits.tasksMax}`);
  return problems;
}

function readText(path) {
  return readFileSync(path, 'utf8');
}

// The scope's cgroup directory, from a process's /proc/<pid>/cgroup (cgroup v2: `0::<path>`), when
// the process is in the named unit.
export function cgroupOf(procCgroupText, unit) {
  const line = procCgroupText.split('\n').find((entry) => entry.startsWith('0::'));
  const path = line?.slice(3).trim();
  return path && path.split('/').at(-1) === unit ? path : null;
}

// Starts `command args` in a transient systemd user scope named `unit` with the given limits. Answers
// {ok: true, scope} once the process has joined the scope and the kernel applies the limits, or
// {ok: false, reason} with nothing left running.
export async function startScope({unit, limits, command, args, cwd, env = process.env, cgroupRoot = '/sys/fs/cgroup',
  joinTimeoutMs = 10_000, timers = TIMERS}) {
  const child = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=${unit}`,
    '-p', `CPUQuota=${limits.cpuQuotaPercent}%`, '-p', `MemoryMax=${limits.memoryMax}`, '-p', `TasksMax=${limits.tasksMax}`,
    '--', command, ...args], {cwd, env, stdio: ['pipe', 'pipe', 'inherit']});
  let exitCode = null;
  let exitSignal = null;
  // A run killed by a signal exits as a shell reports it, 128 plus the signal's number.
  const exited = new Promise((done) => {
    child.on('error', () => { exitCode ??= 127; done(exitCode); });
    child.on('exit', (code, signal) => {
      exitSignal = signal;
      exitCode = code ?? 128 + (constants.signals[signal] ?? 0);
      done(exitCode);
    });
  });
  const started = timers.now();
  let path = null;
  while (!path) {
    if (exitCode !== null) return {ok: false, reason: `systemd-run exited ${exitCode} before ${unit} held the run`};
    try { path = cgroupOf(readText(`/proc/${child.pid}/cgroup`), unit); } catch { /* not yet, or gone */ }
    if (path) break;
    if (timers.now() - started >= joinTimeoutMs) {
      child.kill('SIGKILL');
      return {ok: false, reason: `${unit} did not hold the run within ${joinTimeoutMs} ms`};
    }
    await timers.sleep(20);
  }
  const dir = join(cgroupRoot, path);
  const scope = {
    unit, child, path, dir, exited,
    get exitSignal() { return exitSignal; },
    // cgroup.kill: SIGKILL to every process in the cgroup and its descendants, forks included.
    kill() {
      try { writeFileSync(join(dir, 'cgroup.kill'), '1'); return true; } catch (error) {
        if (error?.code === 'ENOENT') return false;
        throw error;
      }
    },
    // A scope that cannot be read is taken as populated: emptiness is never assumed.
    populated() {
      try { return !/^populated 0$/m.test(readText(join(dir, 'cgroup.events'))); } catch (error) {
        return error?.code !== 'ENOENT';
      }
    },
    observedLimits() {
      const value = (name) => { try { return readText(join(dir, name)).trim(); } catch { return null; } };
      return {cpuMax: value('cpu.max'), memoryMax: value('memory.max'), pidsMax: value('pids.max')};
    },
  };
  const problems = checkLimits(scope.observedLimits(), limits);
  if (problems.length) {
    await emptyScope(scope, {timers});
    return {ok: false, reason: `the scope's limits are not in force: ${problems.join('; ')}`, observed: scope.observedLimits()};
  }
  return {ok: true, scope};
}

export function parseSupervisorArgs(argv) {
  const options = {runId: null, cpuQuotaPercent: null, memoryMax: null, tasksMax: null, wallSeconds: null, evidence: null, sysRoot: null};
  const integer = (text, name) => {
    if (!/^\d+$/.test(text ?? '') || Number(text) <= 0) throw new TypeError(`${name} must be a positive integer`);
    return Number(text);
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      index += 1;
      if (index >= argv.length) throw new TypeError(`${arg} needs a value`);
      return argv[index];
    };
    if (arg === '--run-id') options.runId = value();
    else if (arg === '--cpu-quota') options.cpuQuotaPercent = integer(value(), arg);
    else if (arg === '--memory-max') options.memoryMax = value();
    else if (arg === '--tasks-max') options.tasksMax = integer(value(), arg);
    else if (arg === '--wall-seconds') options.wallSeconds = integer(value(), arg);
    else if (arg === '--evidence') options.evidence = value();
    // Simulation only (the lab proof): read sysfs under this directory and no lm-sensors.
    else if (arg === '--sys-root') options.sysRoot = value();
    else throw new TypeError(`unknown argument: ${arg}`);
  }
  if (!RUN_ID.test(options.runId ?? '')) throw new TypeError('--run-id must be 12 lowercase hex digits');
  if (!MEMORY_MAX.test(options.memoryMax ?? '')) throw new TypeError('--memory-max must be bytes, K, M, G or a percentage');
  for (const [name, key] of [['--cpu-quota', 'cpuQuotaPercent'], ['--tasks-max', 'tasksMax'], ['--wall-seconds', 'wallSeconds'], ['--evidence', 'evidence']]) {
    if (options[key] === null) throw new TypeError(`${name} is required`);
  }
  return options;
}

async function main(argv) {
  const here = dirname(fileURLToPath(import.meta.url));
  let options;
  try { options = parseSupervisorArgs(argv); } catch (error) {
    process.stdout.write(`LAB ${JSON.stringify({t: 'error', reason: `supervisor: ${error.message}`})}\n`);
    return SUPERVISOR_EXIT.USAGE;
  }
  const {runId} = options;
  const unit = unitName(runId);
  let outputLost = false;
  let onOutputLost = () => {};
  process.stdout.on('error', () => {
    outputLost = true;
    onOutputLost();
  });
  const send = (line) => {
    if (outputLost) return;
    try { process.stdout.write(`${line}\n`); } catch { outputLost = true; onOutputLost(); }
  };
  const record = (fact) => {
    const line = JSON.stringify({...fact, runId});
    try { appendFileSync(options.evidence, `${line}\n`); } catch { /* the controller still has the fact */ }
    send(`LAB ${line}`);
  };
  // Both modules load before anything starts, so a missing one refuses the run before it begins.
  const owner = await import(pathToFileURL(join(here, 'thermal-owner.mjs')).href);
  const {createFrameReader} = await import(pathToFileURL(join(here, 'lab-session.mjs')).href);
  const sources = options.sysRoot ? {sensors: () => null, sysRoot: options.sysRoot} : {};
  const read = () => owner.readThermalHeadroom(sources);

  const admission = owner.waitForThermalHeadroom({read, log: (line) => record({t: 'supervision', phase: 'admission-wait', line})});
  record({t: 'supervision', phase: 'admission', unit, outcome: admission.outcome, reading: compactReading(admission.reading),
    simulated: Boolean(options.sysRoot), pid: process.pid});
  const expected = expectedTelemetry(admission.reading);
  if (admission.outcome !== owner.HEADROOM.OK || Object.keys(expected).length === 0) {
    record({t: 'refused', reason: `thermal admission refused: ${admission.outcome} (${admission.reading?.reason ?? 'no reading'})`});
    return SUPERVISOR_EXIT.ADMISSION_REFUSED;
  }

  const limits = {cpuQuotaPercent: options.cpuQuotaPercent, memoryMax: options.memoryMax, tasksMax: options.tasksMax};
  const started = await startScope({unit, limits, command: process.execPath, args: [join(here, 'driver.mjs')], cwd: process.cwd()});
  if (!started.ok) {
    record({t: 'refused', reason: `run scope refused: ${started.reason}`, ...(started.observed ? {observed: started.observed} : {})});
    return SUPERVISOR_EXIT.SCOPE_REFUSED;
  }
  const {scope} = started;
  record({t: 'supervision', phase: 'scope', unit, cgroup: scope.path, driverPid: scope.child.pid, limits, observed: scope.observedLimits(), expected});

  const run = superviseRun({read, expected, scope, record, wallMs: options.wallSeconds * 1000});
  onOutputLost = () => run.stop(STOP_REASON.CONTROLLER, 'the session output is gone');
  if (outputLost) onOutputLost();
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => run.stop(STOP_REASON.SIGNAL, signal));

  // The driver's facts go out line by line through this one writer.
  let pending = '';
  scope.child.stdout.on('data', (chunk) => {
    pending += chunk;
    let at;
    while ((at = pending.indexOf('\n')) !== -1) {
      send(pending.slice(0, at));
      pending = pending.slice(at + 1);
    }
  });
  // The session's input goes to the driver unchanged. A session whose input closes before its end
  // command has lost its controller.
  let endSeen = false;
  let unreadable = false;
  const observer = createFrameReader({
    onTarChunk: () => {}, onTarEnd: () => {},
    onLine: (line) => { try { if (JSON.parse(line)?.end === true) endSeen = true; } catch { /* the driver reports it */ } },
  });
  scope.child.stdin.on('error', () => {});
  process.stdin.on('data', (chunk) => {
    if (!unreadable) { try { observer.push(chunk); } catch { unreadable = true; } }
  });
  process.stdin.on('end', () => {
    if (!endSeen) run.stop(STOP_REASON.CONTROLLER, 'the session input closed before its end command');
  });
  process.stdin.pipe(scope.child.stdin);

  const outcome = await run.done;
  record({t: 'supervision', phase: 'finished', unit, driverCode: outcome.driverCode, driverSignal: scope.exitSignal,
    stop: outcome.stop, samples: outcome.samples, peak: outcome.peak, empty: outcome.empty, kills: outcome.kills,
    waitedMs: outcome.waitedMs});
  return exitCodeOf(outcome);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (error) => {
    try { process.stdout.write(`LAB ${JSON.stringify({t: 'error', reason: `supervisor: ${error?.message ?? error}`})}\n`); } catch { /* gone */ }
    process.exit(1);
  });
}
