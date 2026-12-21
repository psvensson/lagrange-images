#!/usr/bin/env node
// The lab proof of the run supervisor (bead lagrange-images-idhw). It runs on a lab host, never in
// CI: it needs a systemd user manager, cgroup v2 with cgroup.kill, and a Lagrange thermal owner.
//
//   LAB_PROOF_OWNER=<path to the owner, as .mjs> node scripts/lab-supervisor-proof.mjs
//   LAB_PROOF_MUTANT=<name> ...      the same cases against a broken supervisor: they must fail
//
// Each case runs the real remote script (renderRemoteScript), the real supervisor, a real transient
// scope and the real owner's readThermalHeadroom. Two things are not real:
// - the driver is a harmless tree of sleeping processes;
// - the readings come from a simulated sysfs tree that the case writes.
// Nothing heats the machine. The machine lock the cases take lives in a temporary LAB_LOCK_DIR, so
// the proof itself runs under the host's real lock, taken by whoever starts it.
//
// The tree has:
// - a direct child;
// - a process in its own session that changed its working directory;
// - an orphan whose parent exited;
// - a loop that ignores SIGTERM and restarts its sleep whenever it dies.
// The tree closes any lock descriptor it inherited, so only the supervisor and the remote script
// can keep the machine held. Measured on adams-gamla, systemd-run passes it none: its `tree` fact
// lists none. Outside the scope, a sibling with the same command line, working
// directory and environment must survive every stop.

import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {renderRemoteScript} from './lab-suite.mjs';
import {SUPERVISOR_EXIT, unitName} from './lab-supervisor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_PATH = process.env.LAB_PROOF_OWNER;
const MUTANT = process.env.LAB_PROOF_MUTANT ?? null;
const CGROUP_ROOT = '/sys/fs/cgroup';

// Broken supervisors, each of which some case must catch. A mutant names exact text, which must
// occur once.
const MUTANTS = {
  // Stop by killing the driver alone. The release gate, which would kill the scope, is removed too,
  // so what is tested is the supervisor's own kill.
  'direct-child-kill': {
    supervisor: [["try { writeFileSync(join(dir, 'cgroup.kill'), '1'); return true; } catch (error) {",
      "try { process.kill(child.pid, 'SIGKILL'); return true; } catch (error) { if (error?.code === 'ESRCH') return false;"]],
    script: [['while [ -n "$SCOPE" ]', 'while false && [ -n "$SCOPE" ]']],
  },
  // Report the scope empty at once, and release without the gate.
  'release-before-empty': {
    supervisor: [['  const populatedAtStart = scope.populated();', '  const populatedAtStart = scope.populated();\n  if (populatedAtStart !== undefined) return {empty: true, populatedAtStart, kills: 0, waitedMs: 0};']],
    script: [['while [ -n "$SCOPE" ]', 'while false && [ -n "$SCOPE" ]']],
  },
  // Release without the gate: only a run whose supervisor was killed can tell.
  'no-release-gate': {
    supervisor: [],
    script: [['while [ -n "$SCOPE" ]', 'while false && [ -n "$SCOPE" ]']],
  },
  // Ignore a lost expected source.
  'no-telemetry-stop': {
    supervisor: [['  if (lost.length) return {reason: STOP_REASON.TELEMETRY', '  if (false) return {reason: STOP_REASON.TELEMETRY'],
      ["  if (reading?.state !== READING_OK) return", '  if (false) return']],
    script: [],
  },
};

function mutate(text, replacements) {
  let out = text;
  for (const [from, to] of replacements) {
    const count = out.split(from).length - 1;
    if (count !== 1) throw new Error(`mutant anchor occurs ${count} times: ${from}`);
    out = out.replace(from, to);
  }
  return out;
}

const FAKE_DRIVER = `
import {spawn} from 'node:child_process';
import {closeSync, readFileSync, readdirSync, readlinkSync} from 'node:fs';
const emit = (fact) => process.stdout.write('LAB ' + JSON.stringify(fact) + '\\n');
// Close only what really is a lock file: the other descriptors are Node's own.
const inherited = [];
for (const fd of readdirSync('/proc/self/fd')) {
  let target = '';
  try { target = readlinkSync('/proc/self/fd/' + fd); } catch { continue; }
  if (/(machine\\.lock|\\.lab\\/lock)$/.test(target)) { closeSync(Number(fd)); inherited.push(target); }
}
const pidFile = process.cwd() + '/.lab/orphan.pid';
const tree = {
  direct: spawn('sleep', ['3001'], {stdio: 'ignore'}),
  session: spawn('setsid', ['sh', '-c', 'cd / && exec sleep 3002'], {stdio: 'ignore'}),
  orphanParent: spawn('sh', ['-c', 'sleep 3003 & echo $! > ' + pidFile + '; exit 0'], {stdio: 'ignore'}),
  respawner: spawn('sh', ['-c', 'trap "" TERM HUP INT; while :; do sleep 3004; done'], {stdio: 'ignore'}),
};
setTimeout(() => {
  const pids = {direct: tree.direct.pid, session: tree.session.pid, respawner: tree.respawner.pid,
    orphan: Number(readFileSync(pidFile, 'utf8').trim())};
  emit({t: 'tree', pids, inherited, driverPid: process.pid});
  emit({t: 'ready'});
}, 400);
let buffer = '';
let header = false;
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  if (!header) { const at = buffer.indexOf('\\n'); if (at === -1) return; header = true; buffer = buffer.slice(at + 1); }
  let at;
  while ((at = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    if (line.includes('"end":true')) process.exit(0);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

// A simulated sysfs tree the owner reads: a coretemp package sensor and an NVMe Sensor 2.
function writeSysfs(root, {cpu = '50000', nvme = '40000'} = {}) {
  const cpuDir = join(root, 'class/hwmon/hwmon0');
  const nvmeDir = join(root, 'class/hwmon/hwmon1');
  mkdirSync(cpuDir, {recursive: true});
  mkdirSync(nvmeDir, {recursive: true});
  writeFileSync(join(cpuDir, 'name'), 'coretemp\n');
  writeFileSync(join(cpuDir, 'temp1_label'), 'Package id 0\n');
  writeFileSync(join(nvmeDir, 'name'), 'nvme\n');
  writeFileSync(join(nvmeDir, 'temp2_label'), 'Sensor 2\n');
  setSensor(root, 'cpu', cpu);
  setSensor(root, 'nvme', nvme);
}

function setSensor(root, part, value) {
  const file = part === 'cpu' ? join(root, 'class/hwmon/hwmon0/temp1_input') : join(root, 'class/hwmon/hwmon1/temp2_input');
  if (value === null) { if (existsSync(file)) unlinkSync(file); } else writeFileSync(file, `${value}\n`);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const alive = (pid) => existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test(safeRead(`/proc/${pid}/status`));
function safeRead(path) { try { return readFileSync(path, 'utf8'); } catch { return ''; } }

// What `ps` says of these processes, for a failure message.
function described(pids) {
  return pids.length ? spawnSync('ps', ['-o', 'pid,ppid,pgid,sid,stat,lstart,args', '-p', pids.join(',')], {encoding: 'utf8'}).stdout : '';
}

// Every live process whose environment carries the token.
function tokenProcesses(token) {
  const found = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let environ;
    try { environ = readFileSync(`/proc/${entry}/environ`, 'latin1'); } catch { continue; }
    if (environ.split('\0').includes(`LAB_PROOF_TOKEN=${token}`) && alive(Number(entry))) found.push(Number(entry));
  }
  return found;
}

function scopeDir(unit) {
  const found = spawnSync('find', [join(CGROUP_ROOT, 'user.slice'), '-maxdepth', '6', '-type', 'd', '-name', unit, '-print', '-quit'], {encoding: 'utf8'}).stdout.trim();
  return found || null;
}

function populated(dir) {
  if (!dir || !existsSync(dir)) return false;
  return !/^populated 0$/m.test(safeRead(join(dir, 'cgroup.events')));
}

const lockFree = (lockDir) => spawnSync('flock', ['-n', join(lockDir, 'machine.lock'), 'true']).status === 0;

// One run of the remote script with the fake driver. Answers handles for the case to drive it.
async function startRun({wallSeconds = 120, sys = {}, holdMachine = false} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lab-idhw-proof-'));
  const lockDir = join(root, 'lock');
  const sysRoot = join(root, 'sys');
  const dir = join(root, 'w', 'lagrange-images');
  mkdirSync(lockDir, {recursive: true});
  writeSysfs(sysRoot, sys);
  const runId = randomBytes(6).toString('hex');
  const token = randomBytes(8).toString('hex');
  const mutant = MUTANT ? MUTANTS[MUTANT] : null;
  const supervisorSource = mutate(readFileSync(join(HERE, 'lab-supervisor.mjs'), 'utf8'), mutant?.supervisor ?? []);
  const script = mutate(renderRemoteScript({
    dir, nodeBinDir: dirname(process.execPath), driverSource: FAKE_DRIVER,
    sessionSource: readFileSync(join(HERE, 'lab-session.mjs'), 'utf8'), supervisorSource,
    thermalOwnerSource: readFileSync(OWNER_PATH, 'utf8'), runId,
    limits: {cpuQuotaPercent: 50, memoryMax: '256M', tasksMax: 64}, wallSeconds,
    holder: {agent: 'claude:idhw-proof', controller: 'proof', purpose: 'proof:supervisor', sha: 'proof', expectedMinutes: 1},
    lockWaitSeconds: 5, machineLockWaitSeconds: 2, thermalSimulation: {sysRoot},
  }), mutant?.script ?? []);
  let blocker = null;
  if (holdMachine) {
    blocker = spawn('flock', [join(lockDir, 'machine.lock'), 'sleep', '60'], {stdio: 'ignore'});
    for (let tries = 0; tries < 100 && lockFree(lockDir); tries += 1) await sleep(20);
  }
  const bash = spawn('bash', ['-c', script], {env: {...process.env, LAB_LOCK_DIR: lockDir, LAB_PROOF_TOKEN: token}, stdio: ['pipe', 'pipe', 'pipe']});
  const facts = [];
  let buffer = '';
  let stderr = '';
  const waiters = new Set();
  bash.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.startsWith('LAB ')) continue;
      try { facts.push(JSON.parse(line.slice(4))); } catch { continue; }
      for (const waiter of waiters) waiter();
    }
  });
  bash.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  bash.stdin.on('error', () => {});
  const exited = new Promise((done) => bash.on('exit', (code, signal) => done({code, signal})));
  let exitedYet = null;
  exited.then((result) => { exitedYet = result; for (const waiter of waiters) waiter(); });
  bash.stdin.write('TAR 0\n');
  const fact = (predicate, timeoutMs = 15_000) => new Promise((done, fail) => {
    const check = () => {
      const found = facts.find(predicate);
      if (found) { waiters.delete(check); clearTimeout(timer); done(found); }
      else if (exitedYet) { waiters.delete(check); clearTimeout(timer); fail(new Error(`the run exited (${JSON.stringify(exitedYet)}) before the fact; stderr: ${stderr}; facts: ${JSON.stringify(facts.map(({t, phase, reason}) => [t, phase, reason]))}`)); }
    };
    const timer = setTimeout(() => { waiters.delete(check); fail(new Error(`no such fact within ${timeoutMs} ms; facts: ${JSON.stringify(facts.map(({t, phase, reason}) => [t, phase, reason]))}`)); }, timeoutMs);
    waiters.add(check);
    check();
  });
  const unit = unitName(runId);
  let stopWatching = null;
  const cleanup = async () => {
    await stopWatching?.();
    const leftover = scopeDir(unit);
    if (leftover) { try { writeFileSync(join(leftover, 'cgroup.kill'), '1'); } catch { /* gone */ } }
    for (const pid of tokenProcesses(token)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    if (!exitedYet) bash.kill('SIGKILL');
    blocker?.kill('SIGKILL');
    await sleep(100);
    rmSync(root, {recursive: true, force: true});
  };
  return {root, lockDir, sysRoot, dir, runId, unit, token, bash, facts, fact, exited, cleanup, get stderr() { return stderr; },
    set stopWatching(stop) { stopWatching = stop; }};
}

// Starts the run and waits for its tree. Asserts the scope holds the whole tree, under the limits
// asked for, and that the machine is held.
async function startedTree(options) {
  const run = await startRun(options);
  try {
    const scope = await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'scope');
    const tree = await run.fact((fact) => fact.t === 'tree');
    const dir = scopeDir(run.unit);
    assert.ok(dir, 'the scope exists');
    assert.equal(join(CGROUP_ROOT, scope.cgroup), dir);
    assert.deepEqual(scope.observed, {cpuMax: '50000 100000', memoryMax: String(256 * 1024 * 1024), pidsMax: '64'}, 'the limits are in force');
    assert.deepEqual(Object.keys(scope.expected).sort(), ['cpu', 'nvme'], 'both simulated sensors are expected');
    for (const [name, pid] of Object.entries(tree.pids)) {
      assert.ok(alive(pid), `${name} is running`);
      assert.ok(safeRead(`/proc/${pid}/cgroup`).trim().endsWith(`/${run.unit}`), `${name} is in the scope`);
    }
    assert.equal(readlinkSync(`/proc/${tree.pids.session}/cwd`), '/', 'one process changed its working directory');
    const sessionOf = (pid) => safeRead(`/proc/${pid}/stat`).replace(/^.*\) /s, '').split(' ')[3];
    assert.notEqual(sessionOf(tree.pids.session), sessionOf(tree.driverPid), 'one process left the driver\'s session');
    assert.equal(lockFree(run.lockDir), false, 'the machine is held while the run runs');
    const sibling = spawn('sleep', ['3001'], {cwd: run.dir, env: {...process.env, LAB_PROOF_TOKEN: run.token}, stdio: 'ignore'});
    // The run itself, not a copy: a copy would drop its stderr getter and its watcher setter.
    return Object.assign(run, {tree, scope, sibling, scopeDirectory: dir});
  } catch (error) {
    await run.cleanup();
    throw error;
  }
}

// Watches the lock and the scope until the run exits: the machine must never be free while the
// scope holds a process.
function watchRelease(run, dir) {
  const samples = [];
  let watching = true;
  const loop = (async () => {
    while (watching) {
      samples.push({free: lockFree(run.lockDir), populated: populated(dir), at: Date.now()});
      await sleep(10);
    }
  })();
  const stop = async () => {
    watching = false;
    await loop;
    samples.push({free: lockFree(run.lockDir), populated: populated(dir), at: Date.now()});
    return samples;
  };
  // A case that fails before it reads the samples must not leave the loop running.
  run.stopWatching = stop;
  return stop;
}

// After a stop: the tree and anything it started are gone and stay gone, the sibling lives, the
// machine is free, and the evidence file kept every reading and the first stop.
async function assertStoppedClean(run, {samples, exit, code}) {
  assert.equal(exit.code, code, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
  assert.deepEqual(samples.filter((sample) => sample.free && sample.populated), [], 'the machine was free while the scope held a process');
  for (const [name, pid] of Object.entries(run.tree.pids)) assert.equal(alive(pid), false, `${name} survived the stop`);
  await sleep(2000);
  const left = tokenProcesses(run.token).filter((pid) => pid !== run.sibling.pid);
  assert.deepEqual(left, [], `a process of the tree survived or started again:\n${described(left)}`);
  assert.equal(alive(run.sibling.pid), true, 'the unrelated sibling with the same command line and cwd was killed');
  assert.equal(populated(scopeDir(run.unit)), false, 'the scope is empty');
  assert.equal(lockFree(run.lockDir), true, 'the machine is free after the run');
  run.sibling.kill('SIGKILL');
}

function evidenceOf(run) {
  return safeRead(join(run.dir, '.lab', 'runs', `${run.runId}.jsonl`)).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

if (!OWNER_PATH || !existsSync(OWNER_PATH)) throw new Error('set LAB_PROOF_OWNER to the thermal owner (wait-for-thermal-headroom.js copied as .mjs)');
if (MUTANT && !MUTANTS[MUTANT]) throw new Error(`unknown mutant ${MUTANT}; known: ${Object.keys(MUTANTS).join(', ')}`);

const CASE = {timeout: 60_000};

for (const [label, part, value, reason] of [
  ['the CPU package at 80 C (the owner holds at 75)', 'cpu', '80000', 'thermal-hold'],
  ['the NVMe Sensor 2 at 79 C (the owner holds at 78)', 'nvme', '79000', 'thermal-hold'],
  ['the CPU sensor removed mid-run', 'cpu', null, 'telemetry-lost'],
  ['garbage in the NVMe sensor mid-run', 'nvme', 'garbage', 'telemetry-lost'],
]) {
  test(`${label}: the supervisor stops the whole tree, keeps the machine until the scope is empty, and keeps the readings`, CASE, async (t) => {
    const run = await startedTree();
    try {
      t.diagnostic(`lock descriptors the tree inherited: ${JSON.stringify(run.tree.inherited)}`);
      const done = watchRelease(run, run.scopeDirectory);
      const changedAt = Date.now();
      setSensor(run.sysRoot, part, value);
      const stopped = await run.fact((fact) => fact.t === 'stopped');
      assert.equal(stopped.reason, reason, JSON.stringify(stopped));
      assert.ok(Date.now() - changedAt < 5_000, 'the stop came within five seconds');
      const exit = await run.exited;
      const samples = await done();
      await assertStoppedClean(run, {samples, exit, code: SUPERVISOR_EXIT.STOPPED});
      const evidence = evidenceOf(run);
      assert.equal(evidence.filter((fact) => fact.t === 'stopped').length, 1, 'one first stop');
      assert.deepEqual(evidence.find((fact) => fact.t === 'stopped'), {...stopped}, 'the evidence file keeps the stop the controller saw');
      assert.ok(evidence.filter((fact) => fact.t === 'thermal').length >= 1);
      assert.deepEqual(evidence.at(-1).phase, 'finished');
      assert.equal(evidence.at(-1).empty, true);
    } finally {
      await run.cleanup();
    }
  });
}

test('the wall limit stops the tree', CASE, async () => {
  const run = await startedTree({wallSeconds: 4});
  try {
    const done = watchRelease(run, run.scopeDirectory);
    const stopped = await run.fact((fact) => fact.t === 'stopped');
    assert.equal(stopped.reason, 'wall-limit');
    const exit = await run.exited;
    await assertStoppedClean(run, {samples: await done(), exit, code: SUPERVISOR_EXIT.STOPPED});
  } finally {
    await run.cleanup();
  }
});

test('the controller lost: input closed before the end command stops the tree', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run, run.scopeDirectory);
    run.bash.stdin.end();
    const stopped = await run.fact((fact) => fact.t === 'stopped');
    assert.equal(stopped.reason, 'controller-lost');
    const exit = await run.exited;
    await assertStoppedClean(run, {samples: await done(), exit, code: SUPERVISOR_EXIT.STOPPED});
  } finally {
    await run.cleanup();
  }
});

test('the controller lost: its output gone stops the tree', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run, run.scopeDirectory);
    run.bash.stdout.destroy();
    const exit = await run.exited;
    const samples = await done();
    const stopped = evidenceOf(run).find((fact) => fact.t === 'stopped');
    assert.equal(stopped?.reason, 'controller-lost');
    await assertStoppedClean(run, {samples, exit, code: SUPERVISOR_EXIT.STOPPED});
  } finally {
    await run.cleanup();
  }
});

test('a run that ends on its own leaves nothing behind: what it left in the scope is killed before the machine is free', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run, run.scopeDirectory);
    run.bash.stdin.write('{"end":true}\n');
    run.bash.stdin.end();
    const exit = await run.exited;
    const samples = await done();
    assert.equal(run.facts.some((fact) => fact.t === 'stopped'), false, 'an ordinary end is not a stop');
    const finished = run.facts.find((fact) => fact.t === 'supervision' && fact.phase === 'finished');
    assert.deepEqual([finished.driverCode, finished.driverSignal], [0, null],
      `the driver did not exit 0 by itself: ${JSON.stringify({finished, treeDriverPid: run.tree.driverPid, scopeDriverPid: run.scope.driverPid})}`);
    const emptied = run.facts.find((fact) => fact.t === 'emptied');
    assert.equal(emptied.populatedAtStart, true, 'the tree outlived its driver');
    assert.ok(emptied.kills >= 1);
    await assertStoppedClean(run, {samples, exit, code: 0});
  } finally {
    await run.cleanup();
  }
});

test('a killed supervisor: the remote script empties the scope before the machine is free', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run, run.scopeDirectory);
    const admission = run.facts.find((fact) => fact.t === 'supervision' && fact.phase === 'admission');
    process.kill(admission.pid, 'SIGKILL');
    const exit = await run.exited;
    await assertStoppedClean(run, {samples: await done(), exit, code: 137});
  } finally {
    await run.cleanup();
  }
});

test('no expected telemetry at admission: the run is refused before any scope or tree exists', CASE, async () => {
  const run = await startRun({sys: {cpu: null, nvme: null}});
  try {
    const refused = await run.fact((fact) => fact.t === 'refused' && /thermal admission refused/.test(fact.reason));
    assert.match(refused.reason, /headroom-unmeasurable/);
    const exit = await run.exited;
    assert.equal(exit.code, SUPERVISOR_EXIT.ADMISSION_REFUSED);
    assert.equal(scopeDir(run.unit), null);
    const left = tokenProcesses(run.token);
    assert.deepEqual(left, [], `processes of the refused run are still alive:\n${described(left)}`);
    assert.equal(lockFree(run.lockDir), true);
  } finally {
    await run.cleanup();
  }
});

test('a busy machine: the run is refused without touching it', CASE, async () => {
  const run = await startRun({holdMachine: true});
  try {
    const refused = await run.fact((fact) => fact.t === 'refused');
    assert.match(refused.reason, /machine busy/);
    const exit = await run.exited;
    assert.equal(exit.code, 98);
    assert.equal(existsSync(join(run.dir, '.lab')), false, 'the checkout was touched');
    assert.equal(scopeDir(run.unit), null);
  } finally {
    await run.cleanup();
  }
});
