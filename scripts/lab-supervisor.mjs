// The worker-side supervisor of one lab run (scripts/lab-suite.mjs; bead lagrange-images-idhw).
//
// The controller ships this file to each worker as `.lab/supervisor.mjs`. Beside it go:
// - the worker driver, `.lab/driver.mjs`;
// - the session framing, `.lab/lab-session.mjs`;
// - Lagrange's thermal owner (`scripts/checks/wait-for-thermal-headroom.js`), as
//   `.lab/thermal-owner.mjs`.
// The remote script (renderRemoteScript in lab-suite.mjs) takes the machine's lock and the
// checkout's lock. It starts the release keeper (scripts/lab-guardian.sh --keep), the second holder
// of both, in a scope and session of its own, and then the guardian, which holds neither and launches
// the run, in another. Once the script has proven both ready, the guardian starts this program in its
// own scope, `lab-images-<run id>-supervisor.scope`. This program:
//
//  1. Starts a thermal reader, this same file run with `--thermal-reader`, in its own scope,
//     `lab-images-<run id>-thermal.scope`. Every read of the owner happens there, never on this
//     program's own thread. The owner's reads are synchronous (`sensors -j`, sysfs), and one that
//     never returns must not be able to stop this program from stopping the run.
//  2. Asks the owner, through the reader, for headroom. It refuses the run unless the owner answers
//     headroom-ok. The deadline runs from the reader's last report: a read must answer within
//     READ_TIMEOUT_MS, and an announced wait of the owner's must end within its length plus that.
//     Every source the owner reports on any of its reads must keep answering from that source on
//     each later read; a change refuses the run at once. The sources seen are the run's expected
//     telemetry.
//  3. Starts the driver in its own scope, `lab-images-<run id>.scope`. The scope's CPU, memory and
//     task limits bound the whole tree. The kernel's values are compared with the ones asked for,
//     memory to the byte, before the driver gets any input.
//  4. Reads the owner once a second through the reader, and records every reading. The run stops at
//     the first of:
//     - the owner's hold;
//     - a lost or invalid expected source;
//     - a read that does not answer within READ_TIMEOUT_MS;
//     - the wall limit;
//     - the loss of the controller (its input closed before the end command, or its output gone);
//     - a signal.
//  5. Stops by writing each scope's `cgroup.kill`. This kills every process in it, whatever its
//     session, process group, working directory or parent, and processes forked meanwhile too. It
//     then waits until each scope is empty. A run that ends on its own is emptied the same way.
//
// It records each scope's verified cgroup in the run's scope record (`.lab/runs/<run id>.scopes`)
// before the scope gets any input. The release gate is this same file run with `--settle`. Once
// the guardian has left, the remote script runs the gate until it proves all four scopes of the run
// empty or gone, the guardian's first, and holds both locks until then. If the script is gone first,
// the keeper runs the same gate instead. Each names itself (`--gate script|keeper`), and every answer
// of the gate's carries that name. Which answer settles the run is the controller's rule (settlementOf
// in lab-suite.mjs). The gate asks systemd where each unit's cgroup is, and also reads the cgroups the
// records name.
// Anything it cannot read or that systemd does not answer is unknown, and an unknown scope keeps the
// machine held. The run's record reader is this same file run with `--record <path>`: the keeper
// decides on what one of the run's records says only through its answer (readRunRecord).
//
// This program decides when to stop. When a machine is too hot is the owner's policy, never this
// file's. The first reason a run stopped is kept and never replaced. Every reading and event goes
// to the run's evidence file (`.lab/runs/<run id>.jsonl`) and to the controller as a LAB fact.

import {spawn, spawnSync} from 'node:child_process';
import {appendFileSync, closeSync, constants as FS, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, writeFileSync, writeSync} from 'node:fs';
import {constants, totalmem} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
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

// The remote script's own exits around the keeper and the guardian (scripts/lab-guardian.sh): one of
// them did not prove itself ready, so nothing of the run started; the guardian left without its done
// record, and the script's gate stopped and settled the run; the keeper could not be proven still to
// hold both locks when the script released the run.
export const GUARDIAN_EXIT = Object.freeze({
  NOT_READY: 72,
  LOST: 78,
  KEEPER_LOST: 79,
});

export const RUN_ID = /^[a-f0-9]{12}$/;
// Bytes, K, M, G or T (powers of 1024, as systemd reads them), or a whole percentage of 1 to 100.
export const MEMORY_MAX = /^(?:(?:100|[1-9]\d?)%|[1-9]\d*[KMGT]?)$/;
export const unitName = (runId) => `lab-images-${runId}.scope`;
export const telemetryUnitName = (runId) => `lab-images-${runId}-thermal.scope`;
export const supervisorUnitName = (runId) => `lab-images-${runId}-supervisor.scope`;
// The guardian's scope (scripts/lab-guardian.sh): it holds no lock, and starts this program.
export const guardianUnitName = (runId) => `lab-images-${runId}-guardian.scope`;
// The release keeper's scope (scripts/lab-guardian.sh --keep): the second holder of both locks, outside
// every scope the gate proves, so that it can run the gate itself. Its limits are the reader's.
export const keeperUnitName = (runId) => `lab-images-${runId}-keeper.scope`;
// A run's scopes, in the order the release gate proves them settled. The guardian starts this
// program in the first. Every process of the other two starts there and moves into its own scope
// before anything else runs in it, so once the first is settled nothing can join the others.
export const runUnits = (runId) => [supervisorUnitName(runId), telemetryUnitName(runId), unitName(runId)];
// The same, with the guardian's scope first: every process of the run starts in the guardian's scope,
// so once it is settled nothing can start the supervisor's. These are the four scopes the release
// gate proves.
export const runUnitsWithGuardian = (runId) => [guardianUnitName(runId), ...runUnits(runId)];
// The release gate's two possible runners, each a holder of both locks outside all four scopes: the
// remote script, and the keeper once the script is gone. Both prove the same four scopes, in order.
export const SETTLE_GATE = Object.freeze({SCRIPT: 'script', KEEPER: 'keeper'});
export function gateUnits(runId, gate) {
  if (gate === SETTLE_GATE.SCRIPT || gate === SETTLE_GATE.KEEPER) return runUnitsWithGuardian(runId);
  throw new TypeError(`unknown release gate: ${gate}`);
}
export const SETTLE_EXIT = Object.freeze({SETTLED: 0, UNSETTLED: 1});
// The reader's scope: one node process and the owner's `sensors`.
export const TELEMETRY_LIMITS = Object.freeze({cpuQuotaPercent: 50, memoryMax: '256M', tasksMax: 32});
// The keeper's scope: a bash loop, its short-lived children and, when it runs the gate, one node process.
export const KEEPER_LIMITS = TELEMETRY_LIMITS;
export const READ_TIMEOUT_MS = 5000;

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

// The sources a run must keep seeing: every source the owner reported on any read of its admission,
// the final one included. A part that answered from one source and then from another, or answered
// and then did not, is a change; a part answering for the first time is added. Answers {seen,
// changed}, `changed` naming the first change or null. Only the source strings the owner reports are
// compared: thresholds and the hold stay the owner's.
export function noteSources(seen, reading) {
  const next = {...seen};
  for (const part of PARTS) {
    const source = reading?.[`${part}Source`];
    if (Number.isFinite(reading?.[`${part}Celsius`])) {
      if (next[part] !== undefined && next[part] !== source) return {seen: next, changed: `${part}: ${source} answered instead of ${next[part]}`};
      next[part] = source;
    } else if (next[part] !== undefined) {
      return {seen: next, changed: `${part}: no reading from ${next[part]}`};
    }
  }
  return {seen: next, changed: null};
}

// Whether one reading stops the run. The owner's hold stops it. So does a reading in which an
// expected source has no finite temperature, or in which another source answers for it: that
// source is lost. Nothing in a reading is skipped, and a read that fails is a lost reading.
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

// The memory.max the kernel shows for a MemoryMax= setting. systemd reads K, M, G and T as powers
// of 1024. It takes a percentage of the machine's physical memory in whole pages, rounding down,
// and the kernel keeps a limit in whole pages, rounding down. Measured on adams-gamla: 25% and 50%
// of 4013954 pages of 4096 bytes are 4110286848 and 8220577792.
export function expectedMemoryMaxBytes(spec, {totalBytes, pageSize}) {
  const match = /^(?:(\d+)%|(\d+)([KMGT]?))$/.exec(spec ?? '');
  if (!match || !MEMORY_MAX.test(spec)) throw new TypeError(`unusable memory limit: ${spec}`);
  if (!(Number.isSafeInteger(pageSize) && pageSize >= 1024 && (pageSize & (pageSize - 1)) === 0)) {
    throw new TypeError(`unusable page size: ${pageSize}`);
  }
  if (match[1] !== undefined) {
    if (!(Number.isSafeInteger(totalBytes) && totalBytes > 0)) throw new TypeError(`unusable physical memory: ${totalBytes}`);
    const pages = Math.floor(totalBytes / pageSize);
    return Math.floor((pages * Number(match[1]) * 100) / 10_000) * pageSize;
  }
  const bytes = Number(match[2]) * 1024 ** ' KMGT'.indexOf(match[3] || ' ');
  if (!Number.isSafeInteger(bytes)) throw new TypeError(`unusable memory limit: ${spec}`);
  return Math.floor(bytes / pageSize) * pageSize;
}

// Whether the limits the kernel applies to a scope are the ones asked for.
export function checkLimits(observed, limits, memoryBasis) {
  const problems = [];
  const [quota, period] = String(observed.cpuMax ?? '').trim().split(/\s+/);
  if (quota === 'max' || !(Number(quota) > 0 && Number(period) > 0)) problems.push(`cpu.max is ${observed.cpuMax}`);
  else if (Math.round((Number(quota) / Number(period)) * 100) !== limits.cpuQuotaPercent) {
    problems.push(`cpu.max ${observed.cpuMax} is not ${limits.cpuQuotaPercent}%`);
  }
  let memory = null;
  try { memory = expectedMemoryMaxBytes(limits.memoryMax, memoryBasis); } catch (error) { problems.push(error.message); }
  if (memory !== null && String(observed.memoryMax ?? '').trim() !== String(memory)) {
    problems.push(`memory.max ${observed.memoryMax} is not ${limits.memoryMax} (${memory} bytes)`);
  }
  if (Number(String(observed.pidsMax ?? '').trim()) !== limits.tasksMax) problems.push(`pids.max ${observed.pidsMax} is not ${limits.tasksMax}`);
  return problems;
}

function readText(path) {
  return readFileSync(path, 'utf8');
}

// cgroup.kill: SIGKILL to every process in the cgroup and its descendants, forks included.
function killCgroup(dir) {
  try { writeFileSync(join(dir, 'cgroup.kill'), '1'); return true; } catch { return false; }
}

// What a scope's cgroup directory shows: `empty` or `gone` (the directory is absent from a
// readable parent, which systemd removes only once it is empty) are evidence that nothing of it
// runs. `populated` is not, and neither is `unknown`: anything that cannot be read is unknown.
export function readScopeState(dir) {
  let text;
  try {
    text = readText(join(dir, 'cgroup.events'));
  } catch (error) {
    if (error?.code !== 'ENOENT') return 'unknown';
    try { return readdirSync(dirname(dir)).includes(basename(dir)) ? 'unknown' : 'gone'; } catch { return 'unknown'; }
  }
  if (/^populated 0$/m.test(text)) return 'empty';
  if (/^populated 1$/m.test(text)) return 'populated';
  return 'unknown';
}

const SETTLED = new Set(['empty', 'gone']);

// Kills the scope until it is proven empty or gone. The kill is written again while anything may be
// left, once per `killEveryMs`. Answers whether the scope settled within `timeoutMs`, and how.
export async function emptyScope(scope, {timers = TIMERS, timeoutMs = 10_000, pollMs = 50, killEveryMs = 1000} = {}) {
  const started = timers.now();
  let state = scope.state();
  const populatedAtStart = !SETTLED.has(state);
  let kills = 0;
  let lastKill = -Infinity;
  while (!SETTLED.has(state)) {
    const now = timers.now();
    if (now - started >= timeoutMs) return {empty: false, state, populatedAtStart, kills, waitedMs: now - started};
    if (now - lastKill >= killEveryMs) {
      scope.kill();
      kills += 1;
      lastKill = now;
    }
    await timers.sleep(pollMs);
    state = scope.state();
  }
  return {empty: true, state, populatedAtStart, kills, waitedMs: timers.now() - started};
}

// What systemd answers of a unit, from `systemctl show` output: {ok: true, loadState, activeState,
// controlGroup}, or {ok: false, detail} when the answer is incomplete.
export function parseUnitShow(text) {
  const values = {};
  for (const line of String(text ?? '').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) values[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  if (!values.LoadState || !values.ActiveState || !('ControlGroup' in values)) return {ok: false, detail: 'incomplete systemctl answer'};
  return {ok: true, loadState: values.LoadState, activeState: values.ActiveState, controlGroup: values.ControlGroup || null};
}

function askSystemd(unit) {
  const result = spawnSync('systemctl', ['--user', 'show', '--property=LoadState', '--property=ActiveState', '--property=ControlGroup', '--', unit],
    {encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL'});
  if (result.error || result.status !== 0) {
    return {ok: false, detail: result.error?.message ?? `systemctl exited ${result.status}: ${String(result.stderr ?? '').trim().slice(0, 200)}`};
  }
  return parseUnitShow(result.stdout);
}

// A cgroup the gate may read and kill: a plain absolute path that ends in the unit's own name.
// Whether `path` can be `unit`'s own cgroup: the one rule for which cgroup the gate may judge and kill.
export const cgroupPathOf = (unit, path) => typeof path === 'string' && /^\/[A-Za-z0-9_.@\/-]+$/.test(path) && !path.split('/').includes('..')
  && path.split('/').at(-1) === unit;

// The release gate's judgement of one unit. Systemd says where the unit's cgroup is, or that the unit
// does not exist; the supervisor's record says where it verified it. Every cgroup either names must
// be empty or gone. A unit is `settled` only on that evidence. It is `populated` when one of its
// cgroups holds a process, and `unknown` when systemd did not answer, answered something else, or a
// cgroup could not be read. `kill` lists the cgroups to kill.
export function judgeUnit({unit, recorded = null, answer, stateOf}) {
  const notes = [];
  let unknown = false;
  const paths = [];
  if (!answer?.ok) {
    unknown = true;
    notes.push(`systemd did not answer: ${answer?.detail ?? 'no answer'}`);
  } else if (answer.controlGroup) {
    paths.push(answer.controlGroup);
  } else if (!(answer.loadState === 'not-found' || (answer.loadState === 'loaded' && ['inactive', 'failed'].includes(answer.activeState)))) {
    unknown = true;
    notes.push(`systemd shows ${answer.loadState}/${answer.activeState} and no cgroup`);
  }
  if (recorded && !paths.includes(recorded)) paths.push(recorded);
  const cgroups = {};
  let populated = false;
  for (const path of paths) {
    const state = cgroupPathOf(unit, path) ? stateOf(path) : 'unknown';
    cgroups[path] = state;
    if (state === 'populated') populated = true;
    else if (!SETTLED.has(state)) unknown = true;
  }
  return {unit, state: unknown ? 'unknown' : populated ? 'populated' : 'settled',
    systemd: answer?.ok ? {loadState: answer.loadState, activeState: answer.activeState, controlGroup: answer.controlGroup} : null,
    cgroups, notes, kill: paths.filter((path) => cgroupPathOf(unit, path) && !SETTLED.has(cgroups[path]))};
}

// One pass of one release gate (`gate`, a SETTLE_GATE) over the scopes it proves, in gateUnits order.
// Kills what is not settled. Answers {settled, units}: settled only when every unit is.
export function settleRun({runId, gate, recorded = {}, ask = askSystemd, stateOf, kill}) {
  const units = [];
  const order = gateUnits(runId, gate);
  for (const unit of order) units.push(judgeUnit({unit, recorded: recorded[unit] ?? null, answer: ask(unit), stateOf}));
  for (const each of units) for (const path of each.kill) kill(path);
  return {settled: units.every((each) => each.state === 'settled'), units};
}

// The supervisor's record of the run's scopes (scopeStateText): {ok: true, recorded: {unit: cgroup}},
// with nothing recorded when there is no file, or {ok: false, detail} when it cannot be read.
export function parseScopeRecord(text) {
  const recorded = {};
  for (const line of String(text).split('\n')) {
    if (!line) continue;
    const match = /^(lab-images-[a-f0-9]{12}(?:-thermal|-supervisor|-guardian)?\.scope) (\S+)$/.exec(line);
    if (!match) return {ok: false, detail: `unreadable scope record line: ${line.slice(0, 120)}`};
    if (match[2] !== '-') recorded[match[1]] = match[2];
  }
  return {ok: true, recorded};
}

// Supervises a run already started in `scope`; `helpers` are scopes that end with it (the thermal
// reader's). `read` answers a promise of the owner's reading. Answers {stop, done}. `stop(reason,
// detail)` stops the run, and only the first stop is kept. `done` resolves once every scope has
// settled, or once settling one has failed, with the outcome.
export function superviseRun({read, expected, scope, helpers = [], record, wallMs, readTimeoutMs = READ_TIMEOUT_MS,
  intervalMs = 1000, emptyTimeoutMs = 10_000, timers = TIMERS}) {
  if (!(Number.isFinite(wallMs) && wallMs > 0)) throw new TypeError('superviseRun needs a positive wall limit');
  let first = null;
  let finishing = null;
  let samples = 0;
  let inFlight = false;
  const peak = {cpu: null, nvme: null};
  let resolveDone;
  const done = new Promise((resolveIt) => { resolveDone = resolveIt; });
  let tick = null;
  let wall = null;
  const finish = (driverCode) => {
    if (finishing) return finishing;
    timers.clearInterval(tick);
    timers.clearTimeout(wall);
    const all = [scope, ...helpers];
    finishing = Promise.all(all.map((each) => emptyScope(each, {timers, timeoutMs: emptyTimeoutMs}))).then((results) => {
      const [own] = results;
      const scopes = Object.fromEntries(all.map((each, index) => [each.unit ?? `scope-${index}`, {state: results[index].state,
        kills: results[index].kills, waitedMs: results[index].waitedMs}]));
      const emptied = {empty: results.every((result) => result.empty), populatedAtStart: own.populatedAtStart, kills: own.kills,
        waitedMs: Math.max(...results.map((result) => result.waitedMs)), scopes};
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
  const judge = (reading) => {
    samples += 1;
    const compact = compactReading(reading);
    for (const part of PARTS) {
      if (compact[part] !== null && (peak[part] === null || compact[part] > peak[part])) peak[part] = compact[part];
    }
    record({t: 'thermal', at: new Date(timers.now()).toISOString(), ...compact});
    const verdict = judgeReading(reading, expected);
    if (verdict) stop(verdict.reason, verdict.detail, reading);
  };
  // One read at a time, each with its own deadline on this thread. A read that never answers is a
  // lost reading at its deadline, and the run stops then, whatever the read is doing.
  const sample = () => {
    if (finishing || inFlight) return;
    inFlight = true;
    const deadline = timers.setTimeout(() => {
      if (finishing) return;
      const detail = `no reading within ${readTimeoutMs} ms`;
      record({t: 'thermal', at: new Date(timers.now()).toISOString(), ...compactReading({state: 'timeout', reason: detail})});
      stop(STOP_REASON.TELEMETRY, detail);
    }, readTimeoutMs);
    Promise.resolve().then(read).then((reading) => reading, (error) => (
      {state: 'error', reason: String(error?.message ?? error), cpuCelsius: null, nvmeCelsius: null}
    )).then((reading) => {
      timers.clearTimeout(deadline);
      inFlight = false;
      if (!finishing) judge(reading);
    });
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

// The supervisor's side of the thermal reader: JSON lines from the reader go to whoever listens.
export function createTelemetryChannel({send}) {
  let buffer = '';
  let listener = null;
  return {
    push(chunk) {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let message;
        try { message = JSON.parse(line); } catch { message = {t: 'error', message: `unreadable reader line: ${line.slice(0, 200)}`}; }
        listener?.(message);
      }
    },
    listen(fn) { listener = fn; },
    send,
  };
}

// One reading through the reader. Its deadline is the caller's (superviseRun).
export function readThroughReader(channel) {
  return new Promise((resolveIt, rejectIt) => {
    channel.listen((message) => {
      if (message.t === 'reading') { channel.listen(null); resolveIt(message.reading); }
      else if (message.t === 'error') { channel.listen(null); rejectIt(new Error(message.message)); }
    });
    channel.send('read');
  });
}

// Admission through the reader. The owner may wait between its reads (a hold); the reader reports
// each read and each wait, and the deadline runs from the last report. A read must answer within
// `readTimeoutMs`, and an announced wait of `ms` must end within `ms + readTimeoutMs`. Every reading
// the reader reports, and the owner's final one, goes through noteSources: the first change of a
// source refuses at once (`telemetry-changed`), without waiting for the owner's answer. Answers
// {ok, outcome, reading?, reason?, expected}, `expected` being every source seen; it never throws.
export function admitThroughReader(channel, {readTimeoutMs = READ_TIMEOUT_MS, onEvent = () => {}, timers = TIMERS} = {}) {
  return new Promise((resolveIt) => {
    let timer = null;
    let settled = false;
    let seen = {};
    const finish = (result) => {
      if (settled) return;
      settled = true;
      timers.clearTimeout(timer);
      channel.listen(null);
      resolveIt({...result, expected: seen});
    };
    const arm = (ms, what) => {
      timers.clearTimeout(timer);
      timer = timers.setTimeout(() => finish({ok: false, outcome: 'telemetry-timeout', reason: `no ${what} within ${ms} ms`}), ms);
    };
    // Whether the reading keeps every source seen so far; a change ends admission.
    const kept = (reading) => {
      const noted = noteSources(seen, reading);
      seen = noted.seen;
      if (noted.changed) finish({ok: false, outcome: 'telemetry-changed', reason: noted.changed, reading});
      return !noted.changed;
    };
    channel.listen((message) => {
      onEvent(message);
      if (message.t === 'read') {
        if (kept(message.reading)) arm(readTimeoutMs, 'decision after a reading');
      } else if (message.t === 'sleep') {
        if (Number.isFinite(message.ms) && message.ms >= 0) arm(message.ms + readTimeoutMs, `reading after the owner's wait of ${message.ms} ms`);
        else finish({ok: false, outcome: 'telemetry-error', reason: `unusable wait: ${JSON.stringify(message.ms)}`});
      } else if (message.t === 'admission') {
        if (kept(message.reading)) finish({ok: message.ok === true, outcome: message.outcome, reading: message.reading});
      } else if (message.t === 'error') finish({ok: false, outcome: 'telemetry-error', reason: message.message});
    });
    arm(readTimeoutMs, 'reading');
    channel.send('admit');
  });
}

// The run's scope file: one line per scope, `<unit> <cgroup>`, or `<unit> -` before it is verified.
export function scopeStateText(entries) {
  return entries.map(({unit, cgroup}) => `${unit} ${cgroup ?? '-'}\n`).join('');
}

function writeScopeState(path, entries) {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, scopeStateText(entries));
  renameSync(temporary, path);
}

// The scope's cgroup directory, from a process's /proc/<pid>/cgroup (cgroup v2: `0::<path>`), when
// the process is in the named unit.
export function cgroupOf(procCgroupText, unit) {
  const line = procCgroupText.split('\n').find((entry) => entry.startsWith('0::'));
  const path = line?.slice(3).trim();
  return path && path.split('/').at(-1) === unit ? path : null;
}

// Starts `command args` in a transient systemd user scope named `unit` with the given limits.
// `onIntent` runs before anything is spawned. Answers {ok: true, scope} once the process has joined
// the scope and the kernel applies the limits, or {ok: false, reason} with the scope emptied.
export async function startScope({unit, limits, memoryBasis, command, args, cwd, env = process.env, cgroupRoot = '/sys/fs/cgroup',
  joinTimeoutMs = 10_000, timers = TIMERS, onIntent = () => {}}) {
  onIntent();
  const child = spawn('systemd-run', ['--user', '--scope', '--quiet', '--collect', `--unit=${unit}`,
    '-p', `CPUQuota=${limits.cpuQuotaPercent}%`, '-p', `MemoryMax=${limits.memoryMax}`, '-p', `TasksMax=${limits.tasksMax}`,
    '--', command, ...args], {cwd, env, stdio: ['pipe', 'pipe', 'inherit']});
  let exitCode = null;
  let exitSignal = null;
  // A process killed by a signal exits as a shell reports it, 128 plus the signal's number.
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
    if (exitCode !== null) return {ok: false, reason: `systemd-run exited ${exitCode} before ${unit} held the process`};
    try { path = cgroupOf(readText(`/proc/${child.pid}/cgroup`), unit); } catch { /* not yet, or gone */ }
    if (path) break;
    if (timers.now() - started >= joinTimeoutMs) {
      child.kill('SIGKILL');
      return {ok: false, reason: `${unit} did not hold the process within ${joinTimeoutMs} ms`};
    }
    await timers.sleep(20);
  }
  const dir = join(cgroupRoot, path);
  const scope = {
    unit, child, path, dir, exited,
    get exitSignal() { return exitSignal; },
    // cgroup.kill: SIGKILL to every process in the cgroup and its descendants, forks included.
    kill() { return killCgroup(dir); },
    state() { return readScopeState(dir); },
    observedLimits() {
      const value = (name) => { try { return readText(join(dir, name)).trim(); } catch { return null; } };
      return {cpuMax: value('cpu.max'), memoryMax: value('memory.max'), pidsMax: value('pids.max')};
    },
  };
  const problems = checkLimits(scope.observedLimits(), limits, memoryBasis);
  if (problems.length) {
    const emptied = await emptyScope(scope, {timers});
    return {ok: false, reason: `the scope's limits are not in force: ${problems.join('; ')}`, observed: scope.observedLimits(), emptied};
  }
  return {ok: true, scope};
}

export function parseSupervisorArgs(argv) {
  const options = {runId: null, cpuQuotaPercent: null, memoryMax: null, tasksMax: null, wallSeconds: null, evidence: null,
    scopes: null, pageSize: null, sysRoot: null};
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
    else if (arg === '--scopes') options.scopes = value();
    else if (arg === '--page-size') options.pageSize = integer(value(), arg);
    // Simulation only (the lab proof): read sysfs under this directory and no lm-sensors.
    else if (arg === '--sys-root') options.sysRoot = value();
    else throw new TypeError(`unknown argument: ${arg}`);
  }
  if (!RUN_ID.test(options.runId ?? '')) throw new TypeError('--run-id must be 12 lowercase hex digits');
  if (!MEMORY_MAX.test(options.memoryMax ?? '')) throw new TypeError('--memory-max must be bytes, K, M, G, T or a percentage of 1 to 100');
  for (const [name, key] of [['--cpu-quota', 'cpuQuotaPercent'], ['--tasks-max', 'tasksMax'], ['--wall-seconds', 'wallSeconds'],
    ['--evidence', 'evidence'], ['--scopes', 'scopes'], ['--page-size', 'pageSize']]) {
    if (options[key] === null) throw new TypeError(`${name} is required`);
  }
  if ((options.pageSize & (options.pageSize - 1)) !== 0 || options.pageSize < 1024) throw new TypeError('--page-size must be a power of two');
  return options;
}

// The thermal reader (`--thermal-reader`): answers `read` with one reading and `admit` with the
// owner's admission, reporting each read and each wait of the owner's as it happens. It writes
// synchronously, so a report is out before the owner's next blocking step.
async function runThermalReader(argv) {
  const here = dirname(fileURLToPath(import.meta.url));
  const out = (message) => writeSync(1, `${JSON.stringify(message)}\n`);
  const at = argv.indexOf('--sys-root');
  const sysRoot = at === -1 ? null : argv[at + 1];
  let owner;
  try { owner = await import(pathToFileURL(join(here, 'thermal-owner.mjs')).href); } catch (error) {
    out({t: 'error', message: `cannot load the thermal owner: ${error?.message ?? error}`});
    return 1;
  }
  const sources = sysRoot ? {sensors: () => null, sysRoot} : {};
  const read = () => owner.readThermalHeadroom(sources);
  const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const lines = createInterface({input: process.stdin});
  lines.on('line', (line) => {
    try {
      if (line === 'read') {
        out({t: 'reading', reading: read()});
      } else if (line === 'admit') {
        const result = owner.waitForThermalHeadroom({
          read: () => { const reading = read(); out({t: 'read', reading}); return reading; },
          sleep: (ms) => { out({t: 'sleep', ms}); sleepSync(ms); },
          log: (text) => out({t: 'log', line: text}),
        });
        out({t: 'admission', outcome: result.outcome, ok: result.outcome === owner.HEADROOM.OK, reading: result.reading});
      } else {
        out({t: 'error', message: `unknown request: ${line.slice(0, 40)}`});
      }
    } catch (error) {
      out({t: 'error', message: String(error?.message ?? error)});
    }
  });
  return new Promise((done) => lines.on('close', () => done(0)));
}

// The run's record reader (`--record <path>`; beads lagrange-images-1abv, lagrange-images-idhw, E3h):
// what one of the run's records says, decided on the error codes the system itself returns, never on a
// message, a listing or another program. One of three answers:
// - whole, with its line: the record opened without following a link, was read through to its end
//   in fewer than RECORD_LIMIT bytes with no read failing, and is one line of printable ASCII without
//   a space, with its line's end;
// - absent: its open failed with ENOENT, and its directory, found before the open, is the same
//   directory after it. The lookup reached that directory and found no such name there: the open
//   follows no link, so a link to nothing is not ENOENT, and a directory that cannot be searched
//   fails with EACCES;
// - unknown: anything else. Any other error of the open, of either look at the directory or of any
//   read; anything at or past the bound; any other byte.
// `fs` stands in for node:fs in the unit cases. (A FIFO at the path still blocks the open: bead
// lagrange-images-gvi6.)
export const RECORD_LIMIT = 256;
const UNKNOWN_RECORD = Object.freeze({state: 'unknown'});
export function readRunRecord(path, fs = {openSync, readSync, closeSync, statSync}) {
  const directory = dirname(path);
  let before;
  try { before = fs.statSync(directory); } catch { return UNKNOWN_RECORD; }
  if (!before.isDirectory()) return UNKNOWN_RECORD;
  let fd;
  try {
    fd = fs.openSync(path, FS.O_RDONLY | FS.O_NOFOLLOW);
  } catch (error) {
    if (error?.code !== 'ENOENT') return UNKNOWN_RECORD;
    let after;
    try { after = fs.statSync(directory); } catch { return UNKNOWN_RECORD; }
    return after.isDirectory() && after.dev === before.dev && after.ino === before.ino ? {state: 'absent'} : UNKNOWN_RECORD;
  }
  try {
    const bytes = Buffer.alloc(RECORD_LIMIT);
    let length = 0;
    for (;;) {
      const count = fs.readSync(fd, bytes, length, RECORD_LIMIT - length, null);
      if (count === 0) break;
      length += count;
      if (length >= RECORD_LIMIT) return UNKNOWN_RECORD;
    }
    if (length < 2 || bytes[length - 1] !== 0x0a) return UNKNOWN_RECORD;
    for (let at = 0; at < length - 1; at += 1) if (bytes[at] < 0x21 || bytes[at] > 0x7e) return UNKNOWN_RECORD;
    return {state: 'whole', line: bytes.toString('latin1', 0, length - 1)};
  } catch {
    return UNKNOWN_RECORD;
  } finally {
    try { fs.closeSync(fd); } catch { /* what was read stands */ }
  }
}
// The reader's answer, on its output: `whole <line>`, `absent` or `unknown`, each with its line's end,
// and exit 0. Whoever asks takes anything else for unknown.
function runRecordReader(argv) {
  if (argv.length !== 2 || !argv[1]) return SUPERVISOR_EXIT.USAGE;
  const answer = readRunRecord(argv[1]);
  writeSync(1, answer.state === 'whole' ? `whole ${answer.line}\n` : `${answer.state}\n`);
  return 0;
}

// The release gate (`--settle --gate script|keeper`): one pass of settleRun over the run's four
// scopes. Exits 0 only when every one is proven empty or gone, and records that as a `settled`
// fact. Otherwise it kills what it can and exits 1; with `--report` it records what it found as an
// `unsettled` fact. Each fact names its gate. The holder that runs the gate runs it until it
// exits 0, and holds both locks until then: the remote script, or the keeper once the script is gone,
// with `--guardian <record>`, the guardian's verified scope.
export function parseSettleArgs(argv) {
  const options = {gate: null, runId: null, scopes: null, evidence: null, guardian: null, report: false};
  const names = {'--gate': 'gate', '--run-id': 'runId', '--scopes': 'scopes', '--evidence': 'evidence', '--guardian': 'guardian'};
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--report') options.report = true;
    else if (names[arg] && index + 1 < argv.length) options[names[arg]] = argv[index += 1];
    else return null;
  }
  if (!Object.values(SETTLE_GATE).includes(options.gate) || !RUN_ID.test(options.runId ?? '') || !options.scopes || !options.evidence) return null;
  // Every gate proves the guardian's scope, as the script verified it.
  if (!options.guardian) return null;
  return options;
}

function runSettle(argv) {
  const options = parseSettleArgs(argv);
  if (!options) return SUPERVISOR_EXIT.USAGE;
  // The supervisor's record of its scopes and, with --guardian, the remote script's record of the
  // guardian's verified scope. A record that is absent names nothing; one that cannot be read is
  // unknown.
  const readRecord = (path) => {
    try { return parseScopeRecord(readText(path)); } catch (error) {
      return error?.code === 'ENOENT' ? {ok: true, recorded: {}} : {ok: false, detail: `cannot read the scope record ${path}: ${error?.code ?? error}`};
    }
  };
  const records = [readRecord(options.scopes), ...(options.guardian ? [readRecord(options.guardian)] : [])];
  const unreadable = records.find((each) => !each.ok);
  const record = unreadable ?? {ok: true, recorded: Object.assign({}, ...records.map((each) => each.recorded))};
  const result = settleRun({runId: options.runId, gate: options.gate, recorded: record.ok ? record.recorded : {},
    stateOf: (path) => readScopeState(join('/sys/fs/cgroup', path)), kill: (path) => killCgroup(join('/sys/fs/cgroup', path))});
  const settled = result.settled && record.ok;
  if (settled || options.report) {
    const line = JSON.stringify({t: settled ? 'settled' : 'unsettled', gate: options.gate, runId: options.runId, at: new Date().toISOString(),
      ...(record.ok ? {} : {record: record.detail}), units: result.units.map(({unit, state, systemd, cgroups, notes}) => ({unit, state, systemd, cgroups, notes}))});
    try { appendFileSync(options.evidence, `${line}\n`); } catch { /* the controller may still get the fact */ }
    // The session may be gone: a failed write never decides the gate.
    try { writeSync(1, `LAB ${line}\n`); } catch { /* gone */ }
  }
  return settled ? SETTLE_EXIT.SETTLED : SETTLE_EXIT.UNSETTLED;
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
  const telemetryUnit = telemetryUnitName(runId);
  const supervisorUnit = supervisorUnitName(runId);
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
  const refuse = async (code, fact, scopesToEmpty) => {
    for (const each of scopesToEmpty) record({t: 'emptied', unit: each.unit, ...(await emptyScope(each))});
    record({t: 'refused', ...fact});
    return code;
  };
  // Every process this program starts begins in its own scope, which the release gate proves first.
  let ownCgroup = null;
  try { ownCgroup = cgroupOf(readText('/proc/self/cgroup'), supervisorUnit); } catch { /* refused below */ }
  if (!ownCgroup) return refuse(SUPERVISOR_EXIT.SCOPE_REFUSED, {reason: `the supervisor does not run in ${supervisorUnit}`}, []);
  const bound = [{unit: supervisorUnit, cgroup: ownCgroup}];
  writeScopeState(options.scopes, bound);
  // Before the run starts, a signal ends admission; once it runs, a signal stops it.
  let runStop = null;
  let abortWith;
  const aborted = new Promise((resolveIt) => { abortWith = resolveIt; });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => (runStop ? runStop(STOP_REASON.SIGNAL, signal) : abortWith({reason: STOP_REASON.SIGNAL, detail: signal})));
  }
  const {createFrameReader} = await import(pathToFileURL(join(here, 'lab-session.mjs')).href);
  const memoryBasis = {totalBytes: totalmem(), pageSize: options.pageSize};

  // The thermal reader, in its own scope.
  const telemetryStart = await startScope({unit: telemetryUnit, limits: TELEMETRY_LIMITS, memoryBasis, command: process.execPath,
    args: [fileURLToPath(import.meta.url), '--thermal-reader', ...(options.sysRoot ? ['--sys-root', options.sysRoot] : [])],
    cwd: process.cwd(), onIntent: () => writeScopeState(options.scopes, [...bound, {unit: telemetryUnit, cgroup: null}])});
  if (!telemetryStart.ok) {
    return refuse(SUPERVISOR_EXIT.SCOPE_REFUSED, {reason: `thermal reader scope refused: ${telemetryStart.reason}`}, []);
  }
  const telemetry = telemetryStart.scope;
  bound.push({unit: telemetryUnit, cgroup: telemetry.path});
  writeScopeState(options.scopes, bound);
  telemetry.child.stdin.on('error', () => {});
  const channel = createTelemetryChannel({send: (line) => telemetry.child.stdin.write(`${line}\n`)});
  telemetry.child.stdout.on('data', (chunk) => channel.push(chunk));

  const admission = await Promise.race([
    admitThroughReader(channel, {onEvent: (message) => {
      if (message.t === 'log') record({t: 'supervision', phase: 'admission-wait', line: message.line});
    }}),
    aborted.then(({reason, detail}) => ({ok: false, outcome: reason, reason: detail})),
  ]);
  // The run's expected telemetry: every source the owner reported on any read of the admission.
  const expected = admission.expected ?? {};
  record({t: 'supervision', phase: 'admission', unit, outcome: admission.outcome, reading: compactReading(admission.reading),
    ...(admission.reason ? {reason: admission.reason} : {}), expected, simulated: Boolean(options.sysRoot), pid: process.pid,
    readerPid: telemetry.child.pid});
  if (!admission.ok || Object.keys(expected).length === 0) {
    return refuse(SUPERVISOR_EXIT.ADMISSION_REFUSED,
      {reason: `thermal admission refused: ${admission.outcome} (${admission.reason ?? admission.reading?.reason ?? 'no reading'})`}, [telemetry]);
  }

  const limits = {cpuQuotaPercent: options.cpuQuotaPercent, memoryMax: options.memoryMax, tasksMax: options.tasksMax};
  const started = await startScope({unit, limits, memoryBasis, command: process.execPath, args: [join(here, 'driver.mjs')], cwd: process.cwd(),
    onIntent: () => writeScopeState(options.scopes, [...bound, {unit, cgroup: null}])});
  if (!started.ok) {
    return refuse(SUPERVISOR_EXIT.SCOPE_REFUSED,
      {reason: `run scope refused: ${started.reason}`, ...(started.observed ? {observed: started.observed} : {})}, [telemetry]);
  }
  const {scope} = started;
  bound.push({unit, cgroup: scope.path});
  writeScopeState(options.scopes, bound);
  record({t: 'supervision', phase: 'scope', unit, cgroup: scope.path, telemetryCgroup: telemetry.path, supervisorCgroup: ownCgroup,
    driverPid: scope.child.pid, limits, observed: scope.observedLimits(), memoryBasis, expected});

  const run = superviseRun({read: () => readThroughReader(channel), expected, scope, helpers: [telemetry], record,
    wallMs: options.wallSeconds * 1000});
  runStop = run.stop;
  aborted.then(({reason, detail}) => run.stop(reason, detail));
  onOutputLost = () => run.stop(STOP_REASON.CONTROLLER, 'the session output is gone');
  if (outputLost) onOutputLost();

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
    waitedMs: outcome.waitedMs, scopes: outcome.scopes});
  return exitCodeOf(outcome);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv[0] === '--settle') {
    process.exit(runSettle(argv));
  } else if (argv[0] === '--record') {
    process.exit(runRecordReader(argv));
  } else {
    const entry = argv[0] === '--thermal-reader' ? runThermalReader(argv) : main(argv);
    entry.then((code) => process.exit(code), (error) => {
      try { process.stdout.write(`LAB ${JSON.stringify({t: 'error', reason: `supervisor: ${error?.message ?? error}`})}\n`); } catch { /* gone */ }
      process.exit(1);
    });
  }
}
