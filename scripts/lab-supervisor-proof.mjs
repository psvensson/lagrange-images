#!/usr/bin/env node
// The lab proof of the run supervisor (bead lagrange-images-idhw). It runs on a lab host, never in
// CI: it needs a systemd user manager, cgroup v2 with cgroup.kill, and a Lagrange thermal owner.
//
//   LAB_PROOF_OWNER=<path to the owner, as .mjs> node scripts/lab-supervisor-proof.mjs
//   LAB_PROOF_MUTANT=<name> ...      the same cases against a broken supervisor: some must fail
//
// Each case runs the real remote script (renderRemoteScript), the real lock guardian
// (scripts/lab-guardian.sh), the real supervisor, its thermal reader, the release gate, real
// transient scopes and the real owner's readThermalHeadroom. What is not real:
// - the driver is a harmless tree of sleeping processes;
// - the readings come from a simulated sysfs tree that the case writes. A sensor file replaced by a
//   FIFO is a read that never returns;
// - some cases put a stand-in first on PATH: a `systemctl` that fails while a flag file exists, or
//   fails only to look up the guardian's unit, a `cat` that fails one read of the remote script's
//   start time by the guardian, a `systemd-run` that puts a different memory limit in force than the
//   one asked for, for the guardian's startup a `systemd-run` or `setsid` that is slow, fails, waits
//   until the script is gone, or does not give the guardian its own scope, session or lock
//   descriptors, and an `mv` that cannot rename onto one of the run's records;
// - a record that cannot be written is a read-only file in the place where it is first written, and
//   a holder record that cannot be renamed into place may also be a directory of that name;
// - one case gives the script its input from a FIFO whose writer is the proof alone, so that the
//   writer outlives the script, as sshd does. Elsewhere the proof's own pipe is the input, and Node
//   closes it when the script exits.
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
// lists none. Outside the scopes, a sibling with the same command line, working directory and
// environment must survive every stop.
//
// The proof judges a scope by its own reading: systemd's answer for the unit and the cgroup's
// `cgroup.events`. A cgroup it cannot read counts as populated. Every process that carries the
// case's token in its environment must be gone, whatever the scopes say.
//
// The guardian cases (G) kill one holder of the locks, the remote script or the guardian, and check
// with two independent contenders, one blocked in flock on each lock from before the fault, that
// neither lock is free until the release gate has said the run is settled, and that both are free
// promptly after. A contender records the time it got its lock and the state of the run's cgroups at
// that moment. The settlement each case waits for is the one that counts for its run: the script's
// gate's, over all four scopes, unless the script was gone and the guardian took the run over. Each
// case also checks that the controller's choice (settlementOf in lab-suite.mjs) is that answer.
//
// G10 and G10s fail one read of the live remote script's start time by the guardian, after go and as
// it starts: an unreadable script is not a gone one, so the guardian takes nothing over and the
// record stays the script's.
//
// The registration cases (R) make one record of the holders' fail to be written or renamed into
// place: the run is refused before anything of it starts, no go is ever written, and the locks go
// only as the gate allows.
//
// Run ids: random, or taken in order from LAB_PROOF_RUN_IDS (comma-separated, 12 hex digits each)
// when a containment wrapper must register each unit before it is launched.

import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, rmSync, unlinkSync, writeFileSync,
  writeSync} from 'node:fs';
import {tmpdir, totalmem} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

import * as suite from './lab-suite.mjs';
import {GUARDIAN_EXIT, READ_TIMEOUT_MS, SUPERVISOR_EXIT, cgroupPathOf, expectedMemoryMaxBytes, guardianUnitName, runUnitsWithGuardian, supervisorUnitName,
  telemetryUnitName, unitName} from './lab-supervisor.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OWNER_PATH = process.env.LAB_PROOF_OWNER;
const MUTANT = process.env.LAB_PROOF_MUTANT ?? null;
const CGROUP_ROOT = '/sys/fs/cgroup';
const PAGE_SIZE = Number(spawnSync('getconf', ['PAGESIZE'], {encoding: 'utf8'}).stdout.trim());
const LIMITS = Object.freeze({cpuQuotaPercent: 50, memoryMax: '192M', tasksMax: 64});

function which(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], {encoding: 'utf8'}).stdout.trim();
  if (!found.startsWith('/')) throw new Error(`no ${name} on this host`);
  return found;
}
const REAL = Object.freeze({systemctl: which('systemctl'), systemdRun: which('systemd-run'), setsid: which('setsid'), perl: which('perl'), mv: which('mv'),
  cat: which('cat')});

// Run ids handed out in order, or random.
const RUN_IDS = (process.env.LAB_PROOF_RUN_IDS ?? '').split(',').filter(Boolean);
if (!RUN_IDS.every((id) => /^[a-f0-9]{12}$/.test(id))) throw new Error('LAB_PROOF_RUN_IDS must be 12-hex-digit run ids, comma-separated');
function nextRunId() {
  if (!process.env.LAB_PROOF_RUN_IDS) return randomBytes(6).toString('hex');
  const id = RUN_IDS.shift();
  if (!id) throw new Error('LAB_PROOF_RUN_IDS is used up');
  return id;
}

// The release gate, disabled: the script's and the guardian's leave their loops at once.
const NO_GATE = {
  script: [['    "$NODE" .lab/supervisor.mjs --settle', '    true || "$NODE" .lab/supervisor.mjs --settle']],
  guardian: [['  "$NODE" .lab/supervisor.mjs --settle', '  true || "$NODE" .lab/supervisor.mjs --settle']],
};

// Broken supervisors, each of which some case must catch. A mutant names exact text, which must
// occur once.
const MUTANTS = {
  // Stop by killing the driver alone, without the gate, which would kill the scope.
  'direct-child-kill': {
    supervisor: [['    kill() { return killCgroup(dir); },', "    kill() { try { process.kill(child.pid, 'SIGKILL'); return true; } catch { return false; } },"]],
    ...NO_GATE,
  },
  // Report every scope empty at once, and release without the gate.
  'release-before-empty': {
    supervisor: [['  const populatedAtStart = !SETTLED.has(state);', "  const populatedAtStart = !SETTLED.has(state);\n  if (populatedAtStart !== undefined) return {empty: true, state: 'empty', populatedAtStart, kills: 0, waitedMs: 0};"]],
    ...NO_GATE,
  },
  // Release without the gate.
  'no-release-gate': {supervisor: [], ...NO_GATE},
  // Ignore a lost expected source.
  'no-telemetry-stop': {
    supervisor: [['  if (lost.length) return {reason: STOP_REASON.TELEMETRY', '  if (false) return {reason: STOP_REASON.TELEMETRY'],
      ['  if (reading?.state !== READING_OK) return', '  if (false) return']],
    script: [],
  },
  // Read the owner on the supervisor's own thread during the run, as the reviewed version did.
  'read-on-loop': {
    supervisor: [['  const run = superviseRun({read: () => readThroughReader(channel), expected,',
      "  const direct = await import(pathToFileURL(join(here, 'thermal-owner.mjs')).href);\n" +
      '  const run = superviseRun({read: () => direct.readThermalHeadroom(options.sysRoot ? {sensors: () => null, sysRoot: options.sysRoot} : {}), expected,']],
    script: [],
  },
  // Wait for a reading as long as it takes.
  'no-read-deadline': {
    supervisor: [['    }, readTimeoutMs);\n    Promise.resolve().then(read)', '    }, readTimeoutMs * 1000);\n    Promise.resolve().then(read)']],
    script: [],
  },
  // Wait for admission as long as it takes.
  'no-admission-deadline': {
    supervisor: [["      timer = timers.setTimeout(() => finish({ok: false, outcome: 'telemetry-timeout'", "      timer = null && timers.setTimeout(() => finish({ok: false, outcome: 'telemetry-timeout'"]],
    script: [],
  },
  // Take a unit systemd did not answer for as settled.
  'lookup-failure-is-absence': {
    supervisor: [['  if (!answer?.ok) {\n    unknown = true;', '  if (!answer?.ok) {\n    unknown = false;']],
    script: [],
  },
  // Take a cgroup whose events cannot be read as empty.
  'unknown-is-empty': {
    supervisor: [["    if (error?.code !== 'ENOENT') return 'unknown';", "    if (error?.code !== 'ENOENT') return 'empty';"]],
    script: [],
  },
  // Settle the run's own scope alone, as the reviewed gate did.
  'gate-run-scope-only': {
    supervisor: [['  const order = gateUnits(runId, gate);', '  const order = gateUnits(runId, gate).slice(-1);']],
    script: [],
  },
  // Take any number in memory.max as the limit asked for, as the reviewed check did.
  'memory-digits-only': {
    supervisor: [["  if (memory !== null && String(observed.memoryMax ?? '').trim() !== String(memory)) {",
      "  if (memory !== null && !/^\\d+$/.test(String(observed.memoryMax ?? '').trim())) {"]],
    script: [],
  },
  // Admission: judge the final reading alone, as the reviewed version did.
  'final-reading-only': {
    supervisor: [["        if (kept(message.reading)) arm(readTimeoutMs, 'decision after a reading');", "        arm(readTimeoutMs, 'decision after a reading');"]],
    script: [],
  },
  // Admission: a part that still answers is enough, whatever its source.
  'presence-only': {
    supervisor: [['      if (next[part] !== undefined && next[part] !== source) return', '      if (false) return']],
    script: [],
  },
  // The script is the only lasting holder: the guardian lets go of both locks once it may start.
  'shell-holds-only': {
    supervisor: [], script: [],
    guardian: [[`fact '"phase":"go"'`, `fact '"phase":"go"'\nexec 8>&- 9>&-`]],
  },
  // The guardian leaves without its gate.
  'guardian-skips-gate': {supervisor: [], script: [], guardian: NO_GATE.guardian},
  // The script leaves without its gate, also when the guardian was lost.
  'no-shell-gate': {supervisor: [], script: NO_GATE.script},
  // The guardian stays in the script's session, and readiness does not ask for its own.
  'guardian-in-shell-session': {
    supervisor: [],
    script: [['-- setsid bash .lab/guardian.sh', '-- bash .lab/guardian.sh']],
    guardian: [['  [ "$SID" = "$PID" ] || no', '  :'], ['  [ "$SID" != "$(proc_field "$SHELL_PID" 6)" ] || no', '  :']],
  },
  // Readiness takes the guardian's own word.
  'no-readiness-check': {
    supervisor: [], script: [],
    guardian: [['  alive_as "$PID" "$START" || no', '  echo "$START $(ready cgroup)"; exit 0\n  alive_as "$PID" "$START" || no']],
  },
  // The script's gate leaves the guardian's scope out.
  'gate-excludes-guardian': {
    supervisor: [['  if (gate === SETTLE_GATE.SCRIPT) return runUnitsWithGuardian(runId);', '  if (gate === SETTLE_GATE.SCRIPT) return runUnits(runId);']],
    script: [],
  },
  // A guardian that is not ready, or whose registration failed, is left to run.
  'no-fence': {supervisor: [], script: [['  kill -KILL "$GPID" 2>/dev/null\n', '']]},
  // The guardian never takes the holder record over.
  'no-takeover': {supervisor: [], script: [], guardian: [['  [ -z "$TOOK" ] || return 0\n  case $(script_state) in', '  return 0\n  case $(script_state) in']]},
  // The reviewed rule: a script whose start time cannot be read is gone, after go and as the guardian
  // starts, and the guardian takes the run over.
  'unknown-is-death': {
    supervisor: [], script: [],
    guardian: [['  echo unknown\n}', '  echo gone\n}'],
      ['  for _ in 1 2 3 4 5 6 7 8 9 10; do\n', '  for _ in 1; do\n'],
      [`fact '"phase":"left","reason":"cannot read the start time of the script that started it"'; exit 71`,
        `fact '"phase":"left","reason":"the script was gone before the guardian started"'; leave 71`]],
  },
  // Every gate's answer says it is the script's.
  'gate-misnamed': {supervisor: [['gate: options.gate, runId: options.runId', "gate: 'script', runId: options.runId"]], script: []},
  // The script goes on when a holder record could not be written, as the reviewed script did.
  'unchecked-holder-records': {
    supervisor: [],
    script: [[` || { emit '{"t":"error","reason":"cannot write the machine holder record"}'; exit 70; }`, ''],
      [` || { emit '{"t":"error","reason":"cannot write the run holder record"}'; exit 70; }`, '']],
  },
  // The script says go when the guardian's scope record, or the go itself, could not be written.
  'unchecked-guardian-records': {
    supervisor: [],
    script: [[" || refuse 'cannot write the guardian scope record'", ''], [" || refuse 'cannot write the go record'", '']],
  },
  // The guardian goes on when its readiness record could not be written, as the reviewed guardian did.
  'unchecked-readiness': {supervisor: [], script: [], guardian: [[`fact '"phase":"left","reason":"cannot write its readiness record"'; leave 71`, ':']]},
  // A record renamed onto a directory of its name moves into it.
  'rename-into-directory': {supervisor: [], script: [['mv -fT -- "$1" "$2"', 'mv -f -- "$1" "$2"']]},
  // A takeover is reported as recorded whether or not its record was renamed into place.
  'takeover-claimed': {
    supervisor: [], script: [],
    guardian: [['    if put "$LOCKDIR/.machine.holder.$ME.tmp" "$LOCKDIR/machine.holder.json" "$mine"; then',
      '    if put "$LOCKDIR/.machine.holder.$ME.tmp" "$LOCKDIR/machine.holder.json" "$mine" || :; then']],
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

const sensorFile = (root, part) => (part === 'cpu' ? join(root, 'class/hwmon/hwmon0/temp1_input') : join(root, 'class/hwmon/hwmon1/temp2_input'));

// A CPU package thermal zone, which the owner asks before the hwmon coretemp sensor.
function setZone(root, value) {
  const zone = join(root, 'class/thermal/thermal_zone0');
  mkdirSync(zone, {recursive: true});
  writeFileSync(join(zone, 'type'), 'x86_pkg_temp\n');
  writeFileSync(join(zone, 'temp'), `${value}\n`);
}

// `null` removes the sensor; 'fifo' makes it a FIFO nobody writes, whose read never returns.
function setSensor(root, part, value) {
  const file = sensorFile(root, part);
  if (existsSync(file)) unlinkSync(file);
  if (value === 'fifo') assert.equal(spawnSync('mkfifo', [file]).status, 0, 'mkfifo');
  else if (value !== null) writeFileSync(file, `${value}\n`);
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

// What systemd answers for a unit, through the real systemctl.
function unitState(unit) {
  const result = spawnSync(REAL.systemctl, ['--user', 'show', '--property=LoadState', '--property=ActiveState', '--property=ControlGroup', '--', unit],
    {encoding: 'utf8', timeout: 10_000});
  if (result.status !== 0) return {ok: false};
  const values = Object.fromEntries(result.stdout.split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return {ok: true, loadState: values.LoadState, activeState: values.ActiveState, controlGroup: values.ControlGroup || null};
}

// The proof's own reading of a cgroup: empty only when it reads `populated 0`, or the directory is
// gone. Anything it cannot read counts as populated.
function cgroupEmpty(path) {
  const dir = join(CGROUP_ROOT, path);
  const text = safeRead(join(dir, 'cgroup.events'));
  if (/^populated 0$/m.test(text)) return true;
  if (text) return false;
  return !existsSync(dir);
}

// The supervisor's record of its scopes and the script's record of the guardian's verified scope.
function scopeRecord(run) {
  const recorded = {};
  for (const name of [`${run.runId}.scopes`, `${run.runId}.guardian-scope`]) {
    for (const line of safeRead(join(run.dir, '.lab', 'runs', name)).split('\n')) {
      const [unit, cgroup] = line.split(' ');
      if (unit && cgroup && cgroup !== '-') recorded[unit] = cgroup;
    }
  }
  return recorded;
}

// The guardian's readiness record: {pid, start, sid, cgroup}, or null.
function guardianOf(run) {
  const text = safeRead(join(run.dir, '.lab', 'runs', `${run.runId}.guardian`));
  if (!text) return null;
  const fields = Object.fromEntries(text.trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return {pid: Number(fields.pid), start: fields.start, sid: Number(fields.sid), cgroup: fields.cgroup};
}

// The machine's holder record, parsed, or null when there is none.
function holderRecord(run) {
  const text = safeRead(join(run.lockDir, 'machine.holder.json'));
  return text ? JSON.parse(text) : null;
}

// Every scope of the run, the guardian's included, as systemd and the records name them, is empty or gone.
function runSettled(run) {
  const recorded = scopeRecord(run);
  for (const unit of [...runUnitsWithGuardian(run.runId), sessionUnitName(run.runId)]) {
    const state = unitState(unit);
    if (!state.ok) return false;
    if (!state.controlGroup && state.loadState !== 'not-found' && !['inactive', 'failed'].includes(state.activeState)) return false;
    for (const path of [state.controlGroup, recorded[unit]].filter(Boolean)) if (!cgroupEmpty(path)) return false;
  }
  return true;
}

const lockFree = (file) => spawnSync('flock', ['-n', file, 'true']).status === 0;
// The disposable scope a case may start the remote script in, to kill it as a whole.
const sessionUnitName = (runId) => `lab-images-${runId}-session.scope`;

// A stand-in for systemd-run that does `body` for one unit and is the real one for every other.
function unitStandIn(unit, body) {
  return `#!/bin/bash\nunit=\nfor a in "$@"; do case $a in --unit=*) unit=\${a#--unit=} ;; esac; done\n` +
    `if [ "$unit" = '${unit}' ]; then\n${body}\nfi\nexec '${REAL.systemdRun}' "$@"\n`;
}
// A stand-in for setsid that does `body` for the guardian (`setsid bash .lab/guardian.sh ...`) alone.
function guardianSetsid(body) {
  return `#!/bin/bash\nif [ "$2" = .lab/guardian.sh ]; then\n${body}\nfi\nexec '${REAL.setsid}' "$@"\n`;
}
// A stand-in for cat that fails one read of the remote script's /proc/<pid>/stat by the guardian
// (not by its --verify), while <root>/script-read-fails exists, and records that it did in
// <root>/script-read-failed. The remote script is the guardian's parent: its pid is the guardian's
// argument after the run id. Every other cat is the real one.
const scriptReadFails = (runId, root) => `#!/bin/bash
if [ "$#" = 1 ] && [ -e '${root}/script-read-fails' ]; then
  mapfile -d '' -t caller < "/proc/$PPID/cmdline" 2>/dev/null
  if [ "\${caller[1]:-}" = .lab/guardian.sh ] && [ "\${caller[2]:-}" != --verify ] && [ "$1" = "/proc/\${caller[3]:-none}/stat" ] &&
    rm -- '${root}/script-read-fails' 2>/dev/null; then
    date +%s%N > '${root}/script-read-failed'
    echo "cat: $1: cannot be read (proof)" >&2
    exit 1
  fi
fi
exec '${REAL.cat}' "$@"
`;
// A stand-in for systemctl whose `show` of the guardian's unit fails while <root>/guardian-lookup-fails
// exists. Only the script's release gate asks for that unit: the guardian's proves the other three.
const guardianLookupFails = (runId, root) => `#!/bin/bash
for a in "$@"; do last=$a; done
if [ -e '${root}/guardian-lookup-fails' ] && [ "\${2:-}" = show ] && [ "\${last:-}" = '${guardianUnitName(runId)}' ]; then
  echo 'Failed to get properties: no answer for the guardian unit (proof)' >&2
  exit 1
fi
exec '${REAL.systemctl}' "$@"
`;
// One process that waits, then becomes the real systemd-run: a launcher that is slow to start its scope.
const slowLaunch = (seconds) => `exec '${REAL.perl}' -e 'select(undef, undef, undef, ${seconds}); exec { $ARGV[0] } @ARGV' '${REAL.systemdRun}' "$@"`;

// An independent contender for a lock: its own flock process, outside every scope of the run and
// sharing no descriptor with it, blocked from now until it gets the lock. It records the time it
// got it and, at that moment, each named cgroup's state. Answers {pid, got} with `got` resolving to
// {at (ms), states}, or null if it gave up.
function contend(lock, paths, waitSeconds = 600) {
  const record = 'n=$(date +%s%N); out=$n; for p in "$@"; do e=/sys/fs/cgroup$p/cgroup.events; ' +
    'if [ -d /sys/fs/cgroup$p ]; then s=$(grep "^populated" "$e" 2>/dev/null | tr " " "="); [ -n "$s" ] || s=unreadable; else s=gone; fi; ' +
    'out="$out $s"; done; echo "$out"';
  const child = spawn('flock', ['-w', String(waitSeconds), lock, 'sh', '-c', record, 'sh', ...paths],
    {env: {PATH: process.env.PATH}, stdio: ['ignore', 'pipe', 'ignore']});
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  // 'close', not 'exit': the child's output may still be unread when it has exited.
  const got = new Promise((done) => child.on('close', (code) => {
    const [stamp, ...states] = out.trim().split(' ');
    done(code === 0 && stamp ? {at: Math.floor(Number(stamp) / 1e6), states: Object.fromEntries(paths.map((path, index) => [path, states[index]]))} : null);
  }));
  return {pid: child.pid, got, kill: () => { try { child.kill('SIGKILL'); } catch { /* gone */ } }};
}

// One run of the remote script with the fake driver. Answers handles for the case to drive it.
// `standIns` maps a command to a stand-in's text, or to a function of the run id and the case's root
// directory answering it. `failingRename` ({target: run id => file name, from: 'start' | 'flag'})
// makes `mv` fail to rename onto that file from the start, or while `run.renameFails` exists.
// `prepare` gets {root, dir, lockDir, runId} before the script starts. `input: 'independent'` gives
// the script a FIFO as its input, whose writer is this process alone.
async function startRun({wallSeconds = 120, sys = {}, holdMachine = false, limits = LIMITS, failingSystemctl = false, memoryInForce = null,
  standIns = {}, launch = 'plain', failingRename = null, prepare = null, input = 'pipe'} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lab-idhw-proof-'));
  const lockDir = join(root, 'lock');
  const sysRoot = join(root, 'sys');
  const dir = join(root, 'w', 'lagrange-images');
  const stand = join(root, 'bin');
  const systemctlFails = join(root, 'systemctl-fails');
  const renameFails = join(root, 'rename-fails');
  mkdirSync(lockDir, {recursive: true});
  mkdirSync(stand, {recursive: true});
  writeSysfs(sysRoot, sys);
  if (failingSystemctl === 'from-start') writeFileSync(systemctlFails, '');
  if (failingSystemctl) {
    writeFileSync(join(stand, 'systemctl'), `#!/bin/sh\n[ -e '${systemctlFails}' ] && { echo 'Failed to connect to bus (proof)' >&2; exit 1; }\nexec '${REAL.systemctl}' "$@"\n`);
    chmodSync(join(stand, 'systemctl'), 0o755);
  }
  if (memoryInForce) {
    writeFileSync(join(stand, 'systemd-run'), `#!/bin/bash\nargs=()\nfor a in "$@"; do [ "$a" = 'MemoryMax=${limits.memoryMax}' ] && a='MemoryMax=${memoryInForce}'; args+=("$a"); done\nexec '${REAL.systemdRun}' "\${args[@]}"\n`);
    chmodSync(join(stand, 'systemd-run'), 0o755);
  }
  const runId = nextRunId();
  for (const [name, text] of Object.entries(standIns)) {
    writeFileSync(join(stand, name), typeof text === 'function' ? text(runId, root) : text);
    chmodSync(join(stand, name), 0o755);
  }
  if (failingRename) {
    if (failingRename.from === 'start') writeFileSync(renameFails, '');
    writeFileSync(join(stand, 'mv'), `#!/bin/bash\nfor a in "$@"; do last=$a; done\nif [ -e '${renameFails}' ]; then\n` +
      `  case $last in */'${failingRename.target(runId)}') echo "mv: cannot move onto $last (proof)" >&2; exit 1 ;; esac\nfi\nexec '${REAL.mv}' "$@"\n`);
    chmodSync(join(stand, 'mv'), 0o755);
  }
  prepare?.({root, dir, lockDir, runId});
  const token = randomBytes(8).toString('hex');
  const mutant = MUTANT ? MUTANTS[MUTANT] : null;
  const supervisorSource = mutate(readFileSync(join(HERE, 'lab-supervisor.mjs'), 'utf8'), mutant?.supervisor ?? []);
  const guardianSource = mutate(readFileSync(join(HERE, 'lab-guardian.sh'), 'utf8'), mutant?.guardian ?? []);
  const script = mutate(suite.renderRemoteScript({
    dir, nodeBinDir: dirname(process.execPath), driverSource: FAKE_DRIVER,
    sessionSource: readFileSync(join(HERE, 'lab-session.mjs'), 'utf8'), supervisorSource, guardianSource,
    thermalOwnerSource: readFileSync(OWNER_PATH, 'utf8'), runId, limits, wallSeconds,
    holder: {agent: 'claude:idhw-proof', controller: 'proof', purpose: 'proof:supervisor', sha: 'proof', expectedMinutes: 1},
    lockWaitSeconds: 5, machineLockWaitSeconds: 2, thermalSimulation: {sysRoot},
  }), mutant?.script ?? []);
  let blocker = null;
  const machineLock = join(lockDir, 'machine.lock');
  if (holdMachine) {
    // In a process group of its own, killed as a whole: flock's sleep would outlive flock.
    blocker = spawn('flock', [machineLock, 'sleep', '60'], {stdio: 'ignore', detached: true});
    for (let tries = 0; tries < 100 && lockFree(machineLock); tries += 1) await sleep(20);
  }
  const env = {...process.env, LAB_LOCK_DIR: lockDir, LAB_PROOF_TOKEN: token, PATH: `${stand}:${process.env.PATH}`};
  // The script's input: this process's pipe, which Node closes when the script exits, or a FIFO whose
  // one writer is this process, which outlives the script as sshd's end of the session does. The FIFO
  // is opened for reading and writing first, so that neither of the two ends blocks as it opens; the
  // script gets the reading end alone, and this process keeps the writing end alone.
  let stdin = 'pipe';
  let inputFd = null;
  if (input === 'independent') {
    const fifo = join(root, 'input');
    assert.equal(spawnSync('mkfifo', [fifo]).status, 0, 'mkfifo');
    const both = openSync(fifo, 'r+');
    stdin = openSync(fifo, 'r');
    inputFd = openSync(fifo, 'w');
    closeSync(both);
  }
  // The remote script as ssh starts it, in its own process group and session, or in a scope of its
  // own. Each way its pid is the script's.
  const bash = launch === 'session-scope'
    ? spawn(REAL.systemdRun, ['--user', '--scope', '--quiet', '--collect', `--unit=${sessionUnitName(runId)}`, '--', 'bash', '-c', script], {env, stdio: [stdin, 'pipe', 'pipe']})
    : spawn('bash', ['-c', script], {env, stdio: [stdin, 'pipe', 'pipe'], detached: launch === 'detached'});
  if (typeof stdin === 'number') closeSync(stdin);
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
  bash.stdin?.on('error', () => {});
  bash.stdout.on('error', () => {});
  const exited = new Promise((done) => bash.on('exit', (code, signal) => done({code, signal})));
  let exitedYet = null;
  exited.then((result) => { exitedYet = result; for (const waiter of waiters) waiter(); });
  const write = (text) => (inputFd === null ? bash.stdin.write(text) : writeSync(inputFd, text));
  const endInput = () => {
    if (inputFd === null) bash.stdin.end();
    else { closeSync(inputFd); inputFd = null; }
  };
  write('TAR 0\n');
  const brief = () => JSON.stringify(facts.map(({t, phase, reason}) => [t, phase, reason]));
  const fact = (predicate, timeoutMs = 15_000) => new Promise((done, fail) => {
    const check = () => {
      const found = facts.find(predicate);
      if (found) { waiters.delete(check); clearTimeout(timer); done(found); }
      else if (exitedYet) { waiters.delete(check); clearTimeout(timer); fail(new Error(`the run exited (${JSON.stringify(exitedYet)}) before the fact; stderr: ${stderr}; facts: ${brief()}`)); }
    };
    const timer = setTimeout(() => { waiters.delete(check); fail(new Error(`no such fact within ${timeoutMs} ms; facts: ${brief()}`)); }, timeoutMs);
    waiters.add(check);
    check();
  });
  const within = (promise, ms, what) => {
    let timer;
    return Promise.race([promise, new Promise((_, fail) => {
      timer = setTimeout(() => fail(new Error(`${what} did not happen within ${ms} ms; facts: ${brief()}`)), ms);
    })]).finally(() => clearTimeout(timer));
  };
  let stopWatching = null;
  const contenders = [];
  const run = {root, lockDir, sysRoot, dir, runId, unit: unitName(runId), token, bash, facts, fact, exited, within, systemctlFails, renameFails,
    contenders, machineLock, checkoutLock: join(dir, '.lab', 'lock'), write,
    get stderr() { return stderr; }, get exitedYet() { return exitedYet; },
    set stopWatching(stop) { stopWatching = stop; }};
  run.cleanup = async () => {
    await stopWatching?.();
    for (const contender of contenders) contender.kill();
    rmSync(systemctlFails, {force: true});
    rmSync(renameFails, {force: true});
    if (inputFd !== null) endInput();
    // Only the unit's own cgroup, by the gate's rule: a record written by broken code may name any
    // cgroup, the proof's own included (a readiness check that lets a guardian outside its scope pass
    // records the cgroup it runs in).
    for (const unit of [...runUnitsWithGuardian(runId), sessionUnitName(runId)]) {
      for (const path of [unitState(unit).controlGroup, scopeRecord(run)[unit]].filter((path) => cgroupPathOf(unit, path))) {
        try { chmodSync(join(CGROUP_ROOT, path, 'cgroup.events'), 0o444); } catch { /* gone */ }
        try { writeFileSync(join(CGROUP_ROOT, path, 'cgroup.kill'), '1'); } catch { /* gone */ }
      }
    }
    for (const pid of tokenProcesses(token)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    if (!exitedYet) await within(exited, 10_000, 'the remote script\'s exit after cleanup').catch(() => bash.kill('SIGKILL'));
    // A scope that missed its empty event stays loaded: these are the case's own units.
    spawnSync(REAL.systemctl, ['--user', 'stop', '--', ...runUnitsWithGuardian(runId), sessionUnitName(runId)], {timeout: 10_000});
    if (blocker) { try { process.kill(-blocker.pid, 'SIGKILL'); } catch { /* gone */ } }
    await sleep(100);
    rmSync(root, {recursive: true, force: true});
  };
  return run;
}

// Starts the run and waits for its tree. Asserts the scopes hold what they should, under the limits
// asked for, the record names them as systemd does, and both locks are held.
async function startedTree(options = {}) {
  const run = await startRun(options);
  try {
    const scope = await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'scope');
    const tree = await run.fact((fact) => fact.t === 'tree');
    const recorded = scopeRecord(run);
    const guardian = guardianOf(run);
    assert.ok(guardian && alive(guardian.pid), `the guardian runs: ${JSON.stringify(guardian)}`);
    assert.equal(recorded[guardianUnitName(run.runId)], guardian.cgroup, 'the script recorded the guardian\'s verified scope');
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record names the remote script');
    for (const unit of runUnitsWithGuardian(run.runId)) {
      const state = unitState(unit);
      assert.deepEqual([state.ok, state.loadState, state.activeState], [true, 'loaded', 'active'], `${unit} runs`);
      assert.equal(recorded[unit], state.controlGroup, `the record names ${unit}'s cgroup as systemd does`);
    }
    assert.deepEqual([scope.cgroup, scope.telemetryCgroup, scope.supervisorCgroup],
      [recorded[run.unit], recorded[telemetryUnitName(run.runId)], recorded[supervisorUnitName(run.runId)]]);
    const limits = options.limits ?? LIMITS;
    const memory = expectedMemoryMaxBytes(limits.memoryMax, {totalBytes: totalmem(), pageSize: PAGE_SIZE});
    assert.deepEqual(scope.observed, {cpuMax: `${limits.cpuQuotaPercent * 1000} 100000`, memoryMax: String(memory), pidsMax: String(limits.tasksMax)},
      'the limits are in force, memory to the byte');
    assert.deepEqual(Object.keys(scope.expected).sort(), ['cpu', 'nvme'], 'both simulated sensors are expected');
    for (const [name, pid] of Object.entries(tree.pids)) {
      assert.ok(alive(pid), `${name} is running`);
      assert.ok(safeRead(`/proc/${pid}/cgroup`).trim().endsWith(`/${run.unit}`), `${name} is in the run's scope`);
    }
    assert.equal(readlinkSync(`/proc/${tree.pids.session}/cwd`), '/', 'one process changed its working directory');
    const sessionOf = (pid) => safeRead(`/proc/${pid}/stat`).replace(/^.*\) /s, '').split(' ')[3];
    assert.notEqual(sessionOf(tree.pids.session), sessionOf(tree.driverPid), 'one process left the driver\'s session');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'both locks are held while the run runs');
    const sibling = spawn('sleep', ['3001'], {cwd: run.dir, env: {...process.env, LAB_PROOF_TOKEN: run.token}, stdio: 'ignore'});
    // The run itself, not a copy: a copy would drop its getters and its watcher setter.
    return Object.assign(run, {tree, scope, sibling, guardian});
  } catch (error) {
    await run.cleanup();
    throw error;
  }
}

// Watches both locks and the run's verified cgroups until the run exits: neither lock may be free
// while a cgroup holds a process or cannot be read.
function watchRelease(run) {
  const paths = [run.guardian?.cgroup, run.scope.cgroup, run.scope.telemetryCgroup, run.scope.supervisorCgroup].filter(Boolean);
  const samples = [];
  let watching = true;
  const sample = () => ({machineFree: lockFree(run.machineLock), checkoutFree: lockFree(run.checkoutLock),
    held: paths.filter((path) => !cgroupEmpty(path)), at: Date.now()});
  const loop = (async () => {
    while (watching) {
      samples.push(sample());
      await sleep(10);
    }
  })();
  const stop = async () => {
    watching = false;
    await loop;
    samples.push(sample());
    return samples;
  };
  // A case that fails before it reads the samples must not leave the loop running.
  run.stopWatching = stop;
  return stop;
}

const freeWhileHeld = (samples) => samples.filter((sample) => (sample.machineFree || sample.checkoutFree) && sample.held.length);

// The run's cgroups known now: the guardian's and the supervisor's record.
const knownCgroups = (run) => [...new Set(Object.values(scopeRecord(run)))];

// Waits until the remote script holds both locks: before that, a contender could win the lock.
async function bothHeld(run, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  while (!existsSync(run.checkoutLock) || lockFree(run.machineLock) || lockFree(run.checkoutLock)) {
    if (Date.now() > end) throw new Error('the remote script did not hold both locks');
    await sleep(20);
  }
}

// One independent contender on each lock, started now, while both are held. Neither may have its
// lock yet.
async function contendBoth(run, paths = knownCgroups(run)) {
  await bothHeld(run);
  const both = [contend(run.machineLock, paths), contend(run.checkoutLock, paths)];
  run.contenders.push(...both);
  const early = await Promise.race([Promise.all(both.map((each) => each.got)), sleep(300).then(() => null)]);
  assert.equal(early, null, 'a contender got its lock at once');
  return both;
}

// Whether a contender has its lock yet, without waiting.
const gotYet = async (contender) => Promise.race([contender.got, sleep(0).then(() => 'waiting')]);

// A fact that comes after the remote script is gone, from the session (the guardian and the
// supervisor still write to it) or from the evidence file. `run.fact` refuses once the script has
// exited, which is right while the script is meant to live and wrong after a case has killed it.
async function laterFact(run, predicate, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let recorded = [];
    try { recorded = evidenceOf(run); } catch { /* a line still being written */ }
    const found = run.facts.find(predicate) ?? recorded.find(predicate);
    if (found) return found;
    if (Date.now() > end) throw new Error(`no such fact within ${timeoutMs} ms; facts: ${JSON.stringify(run.facts.map(({t, phase, reason}) => [t, phase, reason]))}`);
    await sleep(100);
  }
}

// The time the named gate ('script' or 'guardian') said the run was settled, from the session or the
// evidence file, or null.
function settledAt(run, gate) {
  const named = (each) => each.t === 'settled' && each.gate === gate;
  const fact = run.facts.find(named) ?? evidenceOf(run).find(named);
  return fact ? Date.parse(fact.at) : null;
}

// Both contenders got their lock only after the gate whose answer counts for this run (`gate`) said
// the run was settled, and promptly after; at that moment every cgroup they looked at was empty or gone.
async function assertContendersAfterSettle(run, contenders, {gate, promptMs = 10_000, timeoutMs = 120_000}) {
  const got = await run.within(Promise.all(contenders.map((each) => each.got)), timeoutMs, 'both contenders\' locks');
  const settled = settledAt(run, gate);
  assert.ok(settled, `the ${gate}'s release gate said the run was settled`);
  for (const [index, each] of got.entries()) {
    const name = index === 0 ? 'machine' : 'checkout';
    assert.ok(each, `the ${name} contender gave up`);
    assert.ok(each.at >= settled, `the ${name} lock was free ${settled - each.at} ms before the gate said the run was settled`);
    assert.ok(each.at - settled <= promptMs, `the ${name} lock was free only ${each.at - settled} ms after the gate settled`);
    for (const [path, state] of Object.entries(each.states)) {
      assert.ok(['populated=0', 'gone'].includes(state), `when the ${name} contender got its lock, ${path} was ${state}`);
    }
  }
  return got;
}

// The controller's choice of the settlement that counts for this run (settlementOf in lab-suite.mjs),
// made from the facts the session delivered, is the `gate`'s answer, for the `lifecycle` the case made.
async function assertSettlement(run, {lifecycle, gate}) {
  const answer = await laterFact(run, (fact) => fact.t === 'settled' && fact.gate === gate);
  // The session delivers it too, a moment later than the evidence file may have it.
  for (const end = Date.now() + 5000; !run.facts.some((fact) => fact.t === 'settled' && fact.gate === gate) && Date.now() < end;) await sleep(50);
  assert.equal(typeof suite.settlementOf, 'function', 'the controller has no rule for which settlement counts');
  const chosen = suite.settlementOf(run.facts, {runId: run.runId});
  assert.deepEqual([chosen.lifecycle, chosen.gate, chosen.settled?.at], [lifecycle, gate, answer.at],
    `the controller took ${JSON.stringify([chosen.lifecycle, chosen.gate, chosen.settled?.at])} as the run's settlement`);
}

// Kills a unit's cgroup as systemd names it, only when that is the unit's own (the gate's rule).
function killUnitCgroup(unit) {
  const path = unitState(unit).controlGroup;
  assert.ok(cgroupPathOf(unit, path), `systemd names ${path} as ${unit}'s cgroup`);
  writeFileSync(join(CGROUP_ROOT, path, 'cgroup.kill'), '1');
}

// After one holder was lost, with the gate kept from settling: past every short-lived process that
// inherited the lost holder's descriptors, the survivor alone holds both locks, neither contender
// has its lock, and the holder record names the survivor.
async function assertSurvivorHolds(run, contenders, {holder, waitMs = 5000}) {
  await sleep(waitMs);
  for (const [index, each] of contenders.entries()) {
    assert.equal(await gotYet(each), 'waiting', `the ${index === 0 ? 'machine' : 'checkout'} contender got its lock before the gate settled`);
  }
  assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free before the gate settled');
  assert.ok(alive(holder), `the surviving holder ${holder} is gone`);
  assert.equal(holderRecord(run)?.pid, holder, `the holder record names ${holderRecord(run)?.pid}, not the holder that is left`);
  assert.equal(run.facts.some((fact) => fact.t === 'settled'), false, 'the gate settled while it could not prove it');
}

// Waits until both holders of the locks, the remote script and the guardian, have gone.
async function holdersGone(run, guardian, timeoutMs = 60_000) {
  await run.within(run.exited, timeoutMs, 'the remote script\'s exit');
  const end = Date.now() + timeoutMs;
  while (guardian && alive(guardian.pid)) {
    if (Date.now() > end) throw new Error(`the guardian ${guardian.pid} is still alive`);
    await sleep(50);
  }
}

// What every case ends with: nothing of the run left, every scope settled, both locks free.
async function assertNothingLeft(run, {except = []} = {}) {
  await sleep(1000);
  const left = tokenProcesses(run.token).filter((pid) => !except.includes(pid));
  assert.deepEqual(left, [], `a process of the run survived or started again:\n${described(left)}`);
  assert.equal(runSettled(run), true, 'every scope of the run is empty or gone');
  assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true], 'both locks are free after the run');
  assert.equal(holderRecord(run), null, 'the last holder removed the holder record');
}

// After a stop: the tree, the reader and anything they started are gone and stay gone, the sibling
// lives, every scope is settled, the gate said so, and both locks are free.
async function assertStoppedClean(run, {samples, exit, code}) {
  assert.equal(exit.code, code, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
  assert.deepEqual(freeWhileHeld(samples), [], 'a lock was free while a scope held a process or could not be read');
  for (const [name, pid] of Object.entries(run.tree.pids)) assert.equal(alive(pid), false, `${name} survived the stop`);
  await sleep(2000);
  const left = tokenProcesses(run.token).filter((pid) => pid !== run.sibling.pid);
  assert.deepEqual(left, [], `a process of the run survived or started again:\n${described(left)}`);
  assert.equal(alive(run.sibling.pid), true, 'the unrelated sibling with the same command line and cwd was killed');
  assert.equal(runSettled(run), true, 'every scope of the run is empty or gone');
  assert.ok(run.facts.some((fact) => fact.t === 'settled'), 'the gate said it settled');
  assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true], 'both locks are free after the run');
  assert.equal(alive(run.guardian.pid), false, 'the guardian outlived the run');
  assert.equal(holderRecord(run), null, 'the holder record outlived the run');
  run.sibling.kill('SIGKILL');
}

function evidenceOf(run) {
  return safeRead(join(run.dir, '.lab', 'runs', `${run.runId}.jsonl`)).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

if (!OWNER_PATH || !existsSync(OWNER_PATH)) throw new Error('set LAB_PROOF_OWNER to the thermal owner (wait-for-thermal-headroom.js copied as .mjs)');
if (MUTANT && !MUTANTS[MUTANT]) throw new Error(`unknown mutant ${MUTANT}; known: ${Object.keys(MUTANTS).join(', ')}`);
if (!(Number.isInteger(PAGE_SIZE) && PAGE_SIZE > 0)) throw new Error('cannot read the page size');

const CASE = {timeout: 90_000};

for (const [label, part, value, reason, detail] of [
  ['[S1] the CPU package at 80 C (the owner holds at 75)', 'cpu', '80000', 'thermal-hold', null],
  ['[S2] the NVMe Sensor 2 at 79 C (the owner holds at 78)', 'nvme', '79000', 'thermal-hold', null],
  ['[S3] the CPU sensor removed mid-run', 'cpu', null, 'telemetry-lost', null],
  ['[S4] garbage in the NVMe sensor mid-run', 'nvme', 'garbage', 'telemetry-lost', null],
  ['[S5] a CPU reading that never returns mid-run', 'cpu', 'fifo', 'telemetry-lost', `no reading within ${READ_TIMEOUT_MS} ms`],
]) {
  test(`${label}: the supervisor stops the whole tree, keeps both locks until every scope is settled, and keeps the readings`, CASE, async (t) => {
    const run = await startedTree();
    try {
      t.diagnostic(`lock descriptors the tree inherited: ${JSON.stringify(run.tree.inherited)}`);
      const done = watchRelease(run);
      const changedAt = Date.now();
      setSensor(run.sysRoot, part, value);
      const stopped = await run.fact((fact) => fact.t === 'stopped');
      assert.equal(stopped.reason, reason, JSON.stringify(stopped));
      if (detail) assert.equal(stopped.detail, detail);
      assert.ok(Date.now() - changedAt < READ_TIMEOUT_MS + 3_000, `the stop came ${Date.now() - changedAt} ms after the change`);
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      const samples = await done();
      await assertStoppedClean(run, {samples, exit, code: SUPERVISOR_EXIT.STOPPED});
      const evidence = evidenceOf(run);
      assert.equal(evidence.filter((fact) => fact.t === 'stopped').length, 1, 'one first stop');
      assert.deepEqual(evidence.find((fact) => fact.t === 'stopped'), {...stopped}, 'the evidence file keeps the stop the controller saw');
      assert.ok(evidence.filter((fact) => fact.t === 'thermal').length >= 1);
      const finished = evidence.find((fact) => fact.t === 'supervision' && fact.phase === 'finished');
      assert.equal(finished.empty, true);
      assert.ok(Object.values(finished.scopes).every(({state}) => ['empty', 'gone'].includes(state)), JSON.stringify(finished.scopes));
      assert.equal(evidence.at(-1).t, 'settled', 'the gate\'s answer is the last word');
    } finally {
      await run.cleanup();
    }
  });
}

test('[S6] the wall limit stops the tree', CASE, async () => {
  const run = await startedTree({wallSeconds: 4});
  try {
    const done = watchRelease(run);
    const stopped = await run.fact((fact) => fact.t === 'stopped');
    assert.equal(stopped.reason, 'wall-limit');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    await assertStoppedClean(run, {samples: await done(), exit, code: SUPERVISOR_EXIT.STOPPED});
  } finally {
    await run.cleanup();
  }
});

test('[S7] the controller lost: input closed before the end command stops the tree', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run);
    run.bash.stdin.end();
    const stopped = await run.fact((fact) => fact.t === 'stopped');
    assert.equal(stopped.reason, 'controller-lost');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    await assertStoppedClean(run, {samples: await done(), exit, code: SUPERVISOR_EXIT.STOPPED});
  } finally {
    await run.cleanup();
  }
});

test('[S8] the controller lost: its output gone stops the tree', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run);
    run.bash.stdout.destroy();
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    const samples = await done();
    const evidence = evidenceOf(run);
    assert.equal(evidence.find((fact) => fact.t === 'stopped')?.reason, 'controller-lost');
    // The controller hears nothing more: the gate's answer is in the evidence file alone.
    run.facts.push(...evidence.filter((fact) => fact.t === 'settled'));
    await assertStoppedClean(run, {samples, exit, code: SUPERVISOR_EXIT.STOPPED});
  } finally {
    await run.cleanup();
  }
});

test('[S9] [G6] a run that ends on its own leaves nothing behind, the guardian settles before the script does, and a percentage memory limit is in force to the byte', CASE, async () => {
  const run = await startedTree({limits: {...LIMITS, memoryMax: '25%'}});
  try {
    const done = watchRelease(run);
    run.bash.stdin.write('{"end":true}\n');
    run.bash.stdin.end();
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    const samples = await done();
    assert.equal(run.facts.some((fact) => fact.t === 'stopped'), false, 'an ordinary end is not a stop');
    const finished = run.facts.find((fact) => fact.t === 'supervision' && fact.phase === 'finished');
    assert.deepEqual([finished.driverCode, finished.driverSignal], [0, null],
      `the driver did not exit 0 by itself: ${JSON.stringify({finished, treeDriverPid: run.tree.driverPid, scopeDriverPid: run.scope.driverPid})}`);
    const emptied = run.facts.find((fact) => fact.t === 'emptied');
    assert.equal(emptied.populatedAtStart, true, 'the tree outlived its driver');
    assert.ok(emptied.kills >= 1);
    // The guardian: started, proven ready by the script, went, settled with the supervisor's code,
    // and left before the script's own gate, which proved its scope first.
    const at = (predicate) => run.facts.findIndex(predicate);
    const order = [at((fact) => fact.t === 'guardian' && fact.phase === 'started'), at((fact) => fact.t === 'guardian' && fact.phase === 'ready'),
      at((fact) => fact.t === 'guardian' && fact.phase === 'go'), at((fact) => fact.t === 'supervision' && fact.phase === 'admission'),
      at((fact) => fact.t === 'guardian' && fact.phase === 'settled'), run.facts.findLastIndex((fact) => fact.t === 'settled')];
    assert.ok(order.every((index, position) => index >= 0 && (position === 0 || index > order[position - 1])), `the guardian's order: ${JSON.stringify(order)}`);
    assert.equal(run.facts.find((fact) => fact.t === 'guardian' && fact.phase === 'settled').code, 0);
    const gates = run.facts.filter((fact) => fact.t === 'settled');
    assert.deepEqual(gates.map(({gate}) => gate), ['guardian', 'script'], 'the guardian\'s gate, then the script\'s, each named');
    assert.deepEqual(gates[0].units.map(({unit}) => unit), [supervisorUnitName(run.runId), telemetryUnitName(run.runId), run.unit]);
    assert.deepEqual(gates[1].units.map(({unit}) => unit), runUnitsWithGuardian(run.runId));
    assert.equal(run.facts.some((fact) => fact.t === 'guardian-lost' || (fact.t === 'guardian' && fact.phase === 'takeover')), false);
    // The script's answer, over all four scopes, is the run's settlement, and the locks go after it.
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    const free = samples.find((sample) => sample.machineFree && sample.checkoutFree);
    assert.ok(free && free.at >= settledAt(run, 'script'), `both locks were free at ${free?.at}, before the script's gate settled at ${settledAt(run, 'script')}`);
    await assertStoppedClean(run, {samples, exit, code: 0});
  } finally {
    await run.cleanup();
  }
});

test('[S10] a killed supervisor: the gate empties every scope before either lock is free', CASE, async () => {
  const run = await startedTree();
  try {
    const done = watchRelease(run);
    const admission = run.facts.find((fact) => fact.t === 'supervision' && fact.phase === 'admission');
    process.kill(admission.pid, 'SIGKILL');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    await assertStoppedClean(run, {samples: await done(), exit, code: 137});
    assert.equal(alive(admission.readerPid), false, 'the thermal reader survived its supervisor');
  } finally {
    await run.cleanup();
  }
});

test('[S11] a supervisor killed while the owner waits out a hold: the gate kills the waiting reader before the locks go', CASE, async () => {
  const run = await startRun({sys: {cpu: '80000'}});
  try {
    await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'admission-wait');
    const record = scopeRecord(run);
    const supervisorCgroup = record[supervisorUnitName(run.runId)];
    const readerCgroup = record[telemetryUnitName(run.runId)];
    assert.ok(supervisorCgroup && readerCgroup, `the record names the supervisor's and the reader's scopes: ${JSON.stringify(record)}`);
    const readerPids = safeRead(join(CGROUP_ROOT, readerCgroup, 'cgroup.procs')).trim().split('\n').filter(Boolean).map(Number);
    assert.ok(readerPids.length >= 1, 'the reader is waiting in its scope');
    for (const pid of safeRead(join(CGROUP_ROOT, supervisorCgroup, 'cgroup.procs')).trim().split('\n').filter(Boolean).map(Number)) process.kill(pid, 'SIGKILL');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, 137, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    await sleep(2000);
    const left = tokenProcesses(run.token);
    assert.deepEqual(left, [], `the waiting reader or another process survived:\n${described(left)}`);
    assert.equal(runSettled(run), true);
    assert.ok(run.facts.some((fact) => fact.t === 'settled'));
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true]);
  } finally {
    await run.cleanup();
  }
});

for (const [label, sys, outcome] of [
  ['[S12] no expected telemetry at admission', {cpu: null, nvme: null}, /headroom-unmeasurable/],
  ['[S13] an admission read that never returns', {cpu: 'fifo'}, new RegExp(`telemetry-timeout \\(no reading within ${READ_TIMEOUT_MS} ms\\)`)],
]) {
  test(`${label}: the run is refused before its tree exists, and the reader is gone before the locks are`, CASE, async () => {
    const run = await startRun({sys});
    try {
      const refused = await run.fact((fact) => fact.t === 'refused' && /thermal admission refused/.test(fact.reason), READ_TIMEOUT_MS + 15_000);
      assert.match(refused.reason, outcome);
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, SUPERVISOR_EXIT.ADMISSION_REFUSED);
      assert.deepEqual(unitState(run.unit), {ok: true, loadState: 'not-found', activeState: 'inactive', controlGroup: null}, 'no run scope was started');
      assert.equal(run.facts.some((fact) => fact.t === 'tree'), false);
      await sleep(1000);
      const left = tokenProcesses(run.token);
      assert.deepEqual(left, [], `processes of the refused run are still alive:\n${described(left)}`);
      assert.equal(runSettled(run), true);
      assert.ok(run.facts.some((fact) => fact.t === 'settled'));
      assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true]);
    } finally {
      await run.cleanup();
    }
  });
}

test('[S14] a busy machine: the run is refused without touching it', CASE, async () => {
  const run = await startRun({holdMachine: true});
  try {
    const refused = await run.fact((fact) => fact.t === 'refused');
    assert.match(refused.reason, /machine busy/);
    const exit = await run.exited;
    assert.equal(exit.code, 98);
    assert.equal(existsSync(join(run.dir, '.lab')), false, 'the checkout was touched');
    for (const unit of runUnitsWithGuardian(run.runId)) assert.equal(unitState(unit).loadState, 'not-found', unit);
  } finally {
    await run.cleanup();
  }
});

test('[S15] a release gate that cannot ask systemd keeps both locks held, and releases once it can', CASE, async () => {
  const run = await startedTree({failingSystemctl: true});
  try {
    const done = watchRelease(run);
    writeFileSync(run.systemctlFails, '');
    run.bash.stdin.write('{"end":true}\n');
    run.bash.stdin.end();
    const unsettled = await run.fact((fact) => fact.t === 'unsettled', 20_000);
    assert.ok(unsettled.units.every((unit) => unit.state === 'unknown' && /systemd did not answer/.test(unit.notes.join(' '))), JSON.stringify(unsettled));
    // The scopes really are empty by now: what holds the locks is that the gate cannot prove it.
    await sleep(3000);
    assert.equal(run.exitedYet, null, 'the remote script ended while its gate could not ask systemd');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock was released on a failed lookup');
    unlinkSync(run.systemctlFails);
    const exit = await run.within(run.exited, 15_000, 'the release once systemd answers');
    await assertStoppedClean(run, {samples: await done(), exit, code: 0});
  } finally {
    await run.cleanup();
  }
});

test('[S16] a run scope whose events cannot be read keeps both locks held, and releases once they can', CASE, async () => {
  const run = await startedTree();
  const events = join(CGROUP_ROOT, run.scope.cgroup, 'cgroup.events');
  try {
    const done = watchRelease(run);
    chmodSync(events, 0o000);
    assert.equal(safeRead(events), '', 'the events file is unreadable');
    run.bash.stdin.end();
    const stopped = await run.fact((fact) => fact.t === 'stopped');
    assert.equal(stopped.reason, 'controller-lost');
    const finished = await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'finished', 30_000);
    assert.deepEqual([finished.empty, finished.scopes[run.unit].state], [false, 'unknown'], 'the supervisor took an unreadable scope as emptied');
    const unsettled = await run.fact((fact) => fact.t === 'unsettled', 20_000);
    assert.deepEqual(unsettled.units.filter((unit) => unit.state !== 'settled').map(({unit, state}) => [unit, state]), [[run.unit, 'unknown']]);
    await sleep(3000);
    assert.equal(run.exitedYet, null, 'the remote script ended while the run scope could not be read');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock was released on an unreadable scope');
    chmodSync(events, 0o444);
    const exit = await run.within(run.exited, 15_000, 'the release once the scope can be read');
    await assertStoppedClean(run, {samples: await done(), exit, code: SUPERVISOR_EXIT.NOT_EMPTY});
  } finally {
    try { chmodSync(events, 0o444); } catch { /* gone */ }
    await run.cleanup();
  }
});

test('[S17] a memory limit in force that is not the one asked for refuses the run before it gets any input', CASE, async () => {
  const run = await startRun({memoryInForce: '1G'});
  try {
    const refused = await run.fact((fact) => fact.t === 'refused' && /run scope refused/.test(fact.reason));
    const asked = expectedMemoryMaxBytes(LIMITS.memoryMax, {totalBytes: totalmem(), pageSize: PAGE_SIZE});
    assert.match(refused.reason, new RegExp(`memory\\.max 1073741824 is not ${LIMITS.memoryMax} \\(${asked} bytes\\)`));
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, SUPERVISOR_EXIT.SCOPE_REFUSED);
    assert.equal(run.facts.some((fact) => fact.t === 'ready'), false, 'the driver was given input');
    await sleep(1000);
    const left = tokenProcesses(run.token);
    assert.deepEqual(left, [], `processes of the refused run are still alive:\n${described(left)}`);
    assert.equal(runSettled(run), true);
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [true, true]);
  } finally {
    await run.cleanup();
  }
});

// ---- Admission: every source the owner reports must keep answering from that source (A1-A6) ----
// The owner names a source by its driver and label; it asks a CPU package thermal zone before the
// hwmon coretemp sensor. A hold makes the owner read again after its poll interval (30 s).
const CORETEMP = 'coretemp/Package id 0';
const NVME_SOURCE = 'nvme/Sensor 2';
const ZONE_SOURCE = 'thermal_zone/x86_pkg_temp';
const ADMISSION_CASE = {timeout: 180_000};
const heldPoll = (run, poll) => run.fact((fact) => fact.t === 'supervision' && fact.phase === 'admission-wait' && fact.line.includes(`(poll ${poll}/`), 45_000);

for (const [label, sys, steps, change] of [
  ['[A1] the CPU sensor lost while the owner waits out a CPU hold: the owner would admit on the NVMe alone', {cpu: '80000'},
    [(run) => setSensor(run.sysRoot, 'cpu', null)], `cpu: no reading from ${CORETEMP}`],
  ['[A2] the NVMe sensor lost while the owner waits out an NVMe hold', {cpu: '40000', nvme: '79000'},
    [(run) => setSensor(run.sysRoot, 'nvme', null)], `nvme: no reading from ${NVME_SOURCE}`],
  ['[A3] a cooler CPU source the owner prefers appears while the package sensor stays hot', {cpu: '80000'},
    [(run) => setZone(run.sysRoot, '40000')], `cpu: ${ZONE_SOURCE} answered instead of ${CORETEMP}`],
  ['[A6] an NVMe sensor appears during the hold and is gone by the owner\'s final reading', {cpu: '80000', nvme: null},
    [(run) => setSensor(run.sysRoot, 'nvme', '40000'), (run) => { setSensor(run.sysRoot, 'cpu', '50000'); setSensor(run.sysRoot, 'nvme', null); }],
    `nvme: no reading from ${NVME_SOURCE}`],
]) {
  test(`${label}: admission is refused as a telemetry change before anything of the run starts`, ADMISSION_CASE, async () => {
    const run = await startRun({sys});
    try {
      for (const [index, step] of steps.entries()) {
        await heldPoll(run, index + 1);
        step(run);
      }
      const refused = await run.fact((fact) => fact.t === 'refused' && /thermal admission refused/.test(fact.reason), 45_000);
      assert.equal(refused.reason, `thermal admission refused: telemetry-changed (${change})`);
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, SUPERVISOR_EXIT.ADMISSION_REFUSED);
      assert.equal(unitState(run.unit).loadState, 'not-found', 'no run scope was started');
      assert.equal(run.facts.some((fact) => fact.t === 'tree'), false);
      assert.ok(run.facts.some((fact) => fact.t === 'settled'));
      await assertNothingLeft(run);
    } finally {
      await run.cleanup();
    }
  });
}

for (const [label, sys, cool, expected] of [
  ['[A4] a cooldown on the same sources is admitted, and the run expects both', {cpu: '80000'}, true, {cpu: CORETEMP, nvme: NVME_SOURCE}],
  ['[A5] a host whose owner reports the CPU alone is admitted, and the run expects the CPU alone', {nvme: null}, false, {cpu: CORETEMP}],
]) {
  test(label, ADMISSION_CASE, async () => {
    const run = await startRun({sys});
    try {
      if (cool) {
        await heldPoll(run, 1);
        setSensor(run.sysRoot, 'cpu', '50000');
      }
      const scope = await run.fact((fact) => fact.t === 'supervision' && fact.phase === 'scope', 45_000);
      assert.deepEqual(scope.expected, expected);
      await run.fact((fact) => fact.t === 'tree');
      run.bash.stdin.write('{"end":true}\n');
      run.bash.stdin.end();
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, 0, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
      await assertNothingLeft(run);
    } finally {
      await run.cleanup();
    }
  });
}

// ---- The lock guardian (G0-G7) ----
const GCASE = {timeout: 150_000};

// A checkout that is already there, with a read-only file where the run's `<name>` record is first
// written (`.lab/runs/.<run id>.<name>.tmp`): writing that record fails.
const unwritableRecord = (name) => ({dir, runId}) => {
  mkdirSync(join(dir, '.lab', 'runs'), {recursive: true});
  writeFileSync(join(dir, '.lab', 'owner'), 'lagrange-images lab checkout (proof)\n');
  const file = join(dir, '.lab', 'runs', `.${runId}.${name}.tmp`);
  writeFileSync(file, '');
  chmodSync(file, 0o444);
};
const runRecord = (run, name) => join(run.dir, '.lab', 'runs', `${run.runId}.${name}`);

// A guardian that does not prove itself ready, or one that is ready but whose registration fails
// (R4-R6). The gate cannot ask systemd from the start, so the refusal's gate is held until the case
// lets it settle: the contenders are blocked meanwhile.
for (const [id, label, options, reason, check = async () => {}] of [
  ['G0a', 'a guardian that dies as it starts', {standIns: {setsid: guardianSetsid('kill -KILL $$')}}, /^the lock guardian was not ready: no readiness record yet$/],
  ['G0b', 'a guardian launcher too slow to start its scope', {standIns: {'systemd-run': (runId) => unitStandIn(guardianUnitName(runId), slowLaunch(25))}},
    /^the lock guardian was not ready: no readiness record yet$/],
  ['G0c', 'a guardian scope that cannot be started',
    {standIns: {'systemd-run': (runId) => unitStandIn(guardianUnitName(runId), "echo 'Failed to start transient scope unit (proof)' >&2; exit 1")}},
    /^the lock guardian was not ready: no readiness record yet$/],
  ['G0d', 'a guardian without the lock descriptors', {standIns: {setsid: guardianSetsid(`exec 8>&- 9>&-; exec '${REAL.setsid}' "$@"`)}},
    /^the lock guardian was not ready: fd 8 of the guardian does not hold the machine lock$/],
  ['G0e', 'a guardian left in the script\'s session', {standIns: {setsid: guardianSetsid('exec "$@"')}},
    /^the lock guardian was not ready: the guardian does not lead a session of its own/],
  ['G0f', 'a guardian outside its own scope',
    {standIns: {'systemd-run': (runId) => unitStandIn(guardianUnitName(runId), 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"')}},
    /^the lock guardian was not ready: the guardian is not in lab-images-[a-f0-9]{12}-guardian\.scope/],
  ['R4', 'a ready guardian whose scope record the script cannot rename into place',
    {failingRename: {target: (runId) => `${runId}.guardian-scope`, from: 'start'}}, /^cannot write the guardian scope record$/,
    async (run) => assert.equal(existsSync(runRecord(run, 'guardian-scope')), false, 'the guardian scope record is in place')],
  ['R5', 'a ready guardian whose go record the script cannot rename into place',
    {failingRename: {target: (runId) => `${runId}.go`, from: 'start'}}, /^cannot write the go record$/,
    async (run) => assert.ok(existsSync(runRecord(run, 'guardian-scope')), 'the guardian scope record was not in place before the go')],
  ['R6', 'a guardian that cannot write its readiness record', {prepare: unwritableRecord('guardian')},
    /^the lock guardian was not ready: no readiness record yet$/,
    async (run, refusedAfterMs) => {
      const left = await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'left');
      assert.equal(left.reason, 'cannot write its readiness record');
      assert.ok(refusedAfterMs < 5000, `the refusal came ${refusedAfterMs} ms after the start, not as soon as the guardian left`);
    }],
]) {
  test(`[${id}] ${label}: the run is refused before anything of it starts, the launcher is fenced, and both locks stay held until the gate settles`, GCASE, async () => {
    const begun = Date.now();
    const run = await startRun({...options, failingSystemctl: 'from-start'});
    try {
      const contenders = await contendBoth(run, []);
      const refused = await run.fact((fact) => fact.t === 'refused', 20_000);
      const refusedAfterMs = Date.now() - begun;
      assert.match(refused.reason, reason);
      await check(run, refusedAfterMs);
      await run.fact((fact) => fact.t === 'unsettled', 15_000);
      await sleep(2000);
      for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock before the gate settled');
      assert.equal(run.exitedYet, null, 'the script left before its gate settled');
      unlinkSync(run.systemctlFails);
      const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
      assert.equal(exit.code, GUARDIAN_EXIT.NOT_READY, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
      await assertContendersAfterSettle(run, contenders, {gate: 'script'});
      await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
      for (const unit of [supervisorUnitName(run.runId), telemetryUnitName(run.runId), run.unit]) {
        assert.equal(unitState(unit).loadState, 'not-found', `${unit} was started`);
      }
      assert.equal(existsSync(runRecord(run, 'go')), false, 'a guardian that was not proven ready and registered was told to go');
      await assertNothingLeft(run);
    } finally {
      await run.cleanup();
    }
  });
}

// The script's own registration fails before the guardian exists: the run is refused (exit 70) with
// nothing of it started, and the holder record is left as it was before.
const MACHINE_RECORD_DIR_ENTRY = 'left by someone else';
for (const [id, label, options, reason, check] of [
  ['R1', 'the machine\'s holder record cannot be renamed into place', {failingRename: {target: () => 'machine.holder.json', from: 'start'}},
    'cannot write the machine holder record', (run) => {
      assert.equal(existsSync(join(run.lockDir, 'machine.holder.json')), false, 'a holder record is in place');
      assert.equal(existsSync(run.dir), false, 'the checkout was touched');
    }],
  ['R2', 'the place of the machine\'s holder record is a directory', {prepare: ({lockDir}) => {
    mkdirSync(join(lockDir, 'machine.holder.json'));
    writeFileSync(join(lockDir, 'machine.holder.json', 'note'), `${MACHINE_RECORD_DIR_ENTRY}\n`);
  }}, 'cannot write the machine holder record', (run) => {
    assert.deepEqual(readdirSync(join(run.lockDir, 'machine.holder.json')), ['note'], 'the record was moved into the directory');
    assert.equal(existsSync(run.dir), false, 'the checkout was touched');
  }],
  ['R3', 'the run\'s holder record cannot be written', {prepare: unwritableRecord('holder')}, 'cannot write the run holder record', (run) => {
    assert.equal(existsSync(runRecord(run, 'holder')), false, 'the run holder record is in place');
    assert.equal(existsSync(join(run.dir, '.lab', 'runs', `.${run.runId}.holder.tmp`)), false, 'the unwritable temporary record was left behind');
    assert.equal(lockFree(run.checkoutLock), true, 'the checkout lock is held after the run');
  }],
]) {
  test(`[${id}] ${label}: the run is refused before the guardian or anything else of it starts`, GCASE, async () => {
    const run = await startRun(options);
    try {
      const error = await run.fact((fact) => fact.t === 'error', 15_000);
      assert.equal(error.reason, reason);
      const exit = await run.within(run.exited, 15_000, 'the remote script\'s exit');
      assert.equal(exit.code, 70, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
      for (const unit of runUnitsWithGuardian(run.runId)) assert.equal(unitState(unit).loadState, 'not-found', `${unit} was started`);
      assert.equal(existsSync(runRecord(run, 'go')), false, 'the run was told to go');
      assert.equal(run.facts.some((fact) => typeof fact.runId === 'string'), false, 'something of the run reported');
      await sleep(1000);
      assert.deepEqual(tokenProcesses(run.token), [], 'a process of the refused run is alive');
      assert.equal(lockFree(run.machineLock), true, 'the machine lock is held after the run');
      assert.deepEqual(readdirSync(run.lockDir).filter((name) => name.endsWith('.tmp')), [], 'a temporary holder record was left behind');
      check(run);
    } finally {
      await run.cleanup();
    }
  });
}

test('[G1] the remote script killed while the owner waits out a hold: the guardian keeps both locks and the holder record, and lets go only after the gate settles', GCASE, async () => {
  const run = await startRun({sys: {cpu: '80000'}});
  try {
    await heldPoll(run, 1);
    const guardian = guardianOf(run);
    const contenders = await contendBoth(run);
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    await assertSurvivorHolds(run, contenders, {holder: guardian.pid});
    // The owner's next read admits the run. The controller's input closed with the script, so the
    // run then stops as the controller's loss.
    setSensor(run.sysRoot, 'cpu', '50000');
    const admission = await laterFact(run, (fact) => fact.t === 'supervision' && fact.phase === 'admission', 45_000);
    assert.equal(admission.outcome, 'headroom-ok');
    await holdersGone(run, guardian);
    await assertContendersAfterSettle(run, contenders, {gate: 'guardian'});
    await assertSettlement(run, {lifecycle: 'takeover', gate: 'guardian'});
    assert.ok(run.facts.some((fact) => fact.t === 'guardian' && fact.phase === 'takeover'));
    await assertNothingLeft(run);
  } finally {
    await run.cleanup();
  }
});

// The remote script lost while the tree runs: by a kill of the script, of its process group, or of
// its whole scope. The gate cannot ask systemd meanwhile, so nothing settles until the case allows it.
for (const [id, label, launch, kill] of [
  ['G2', 'the remote script killed while the tree runs', 'plain', (run) => process.kill(run.bash.pid, 'SIGKILL')],
  ['G5a', 'the remote script\'s whole process group killed while the tree runs', 'detached', (run) => process.kill(-run.bash.pid, 'SIGKILL')],
  ['G5b', 'the remote script\'s whole scope killed while the tree runs', 'session-scope',
    (run) => killUnitCgroup(sessionUnitName(run.runId))],
]) {
  test(`[${id}] ${label}: the guardian, in its own session and scope, keeps both locks and the holder record until the gate settles`, GCASE, async (t) => {
    const run = await startedTree({failingSystemctl: true, launch});
    try {
      const contenders = await contendBoth(run);
      writeFileSync(run.systemctlFails, '');
      kill(run);
      await run.within(run.exited, 10_000, 'the remote script\'s death');
      await assertSurvivorHolds(run, contenders, {holder: run.guardian.pid});
      t.diagnostic(`stop: ${JSON.stringify(run.facts.find((fact) => fact.t === 'stopped') ?? null)}`);
      unlinkSync(run.systemctlFails);
      await holdersGone(run, run.guardian);
      await assertContendersAfterSettle(run, contenders, {gate: 'guardian'});
      await assertSettlement(run, {lifecycle: 'takeover', gate: 'guardian'});
      for (const [name, pid] of Object.entries(run.tree.pids)) assert.equal(alive(pid), false, `${name} survived`);
      await assertNothingLeft(run, {except: [run.sibling.pid]});
    } finally {
      run.sibling?.kill('SIGKILL');
      await run.cleanup();
    }
  });
}

test('[G3] the remote script killed while the gate cannot settle: the guardian keeps both locks, past every short-lived inheritor, until it does', GCASE, async () => {
  const run = await startedTree();
  const events = join(CGROUP_ROOT, run.scope.cgroup, 'cgroup.events');
  try {
    const contenders = await contendBoth(run);
    chmodSync(events, 0o000);
    run.bash.stdin.write('{"end":true}\n');
    await run.fact((fact) => fact.t === 'unsettled', 30_000);
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    await assertSurvivorHolds(run, contenders, {holder: run.guardian.pid});
    chmodSync(events, 0o444);
    await holdersGone(run, run.guardian);
    await assertContendersAfterSettle(run, contenders, {gate: 'guardian'});
    await assertSettlement(run, {lifecycle: 'takeover', gate: 'guardian'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    try { chmodSync(events, 0o444); } catch { /* gone */ }
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G4] the guardian killed while the tree runs: the remote script\'s gate stops and settles the run before either lock is free', GCASE, async () => {
  const run = await startedTree();
  try {
    const contenders = await contendBoth(run);
    process.kill(run.guardian.pid, 'SIGKILL');
    const lost = await run.fact((fact) => fact.t === 'guardian-lost', 15_000);
    assert.equal(lost.pid, run.guardian.pid);
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record names the remote script');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, GUARDIAN_EXIT.LOST, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    assert.ok(settledAt(run, 'script'), 'the script left without its gate\'s answer');
    assert.equal(runSettled(run), true, 'the script left before every scope of the run was settled');
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'guardian-lost', gate: 'script'});
    for (const [name, pid] of Object.entries(run.tree.pids)) assert.equal(alive(pid), false, `${name} survived`);
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G4b] the guardian killed while its gate cannot settle: the remote script\'s gate keeps both locks until it does', GCASE, async () => {
  const run = await startedTree();
  const events = join(CGROUP_ROOT, run.scope.cgroup, 'cgroup.events');
  try {
    const contenders = await contendBoth(run);
    chmodSync(events, 0o000);
    run.bash.stdin.write('{"end":true}\n');
    await run.fact((fact) => fact.t === 'unsettled', 30_000);
    process.kill(run.guardian.pid, 'SIGKILL');
    await run.fact((fact) => fact.t === 'guardian-lost', 15_000);
    await assertSurvivorHolds(run, contenders, {holder: run.bash.pid});
    assert.equal(run.exitedYet, null, 'the script left while the run was unsettled');
    chmodSync(events, 0o444);
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, GUARDIAN_EXIT.LOST, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'guardian-lost', gate: 'script'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    try { chmodSync(events, 0o444); } catch { /* gone */ }
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G7] a supervisor start left in flight by a lost guardian: the script\'s gate kills it in the guardian\'s scope, and it never starts', GCASE, async () => {
  const run = await startRun({standIns: {'systemd-run': (runId) => unitStandIn(supervisorUnitName(runId), slowLaunch(20))}});
  try {
    await run.fact((fact) => fact.t === 'guardian' && fact.phase === 'go');
    const guardian = guardianOf(run);
    const contenders = await contendBoth(run, [guardian.cgroup]);
    await sleep(500);
    process.kill(guardian.pid, 'SIGKILL');
    await run.fact((fact) => fact.t === 'guardian-lost', 15_000);
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, GUARDIAN_EXIT.LOST, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    // Past the launcher's delay: the supervisor's scope never appears.
    const until = Date.now() + 22_000;
    while (Date.now() < until) {
      assert.equal(unitState(supervisorUnitName(run.runId)).loadState, 'not-found', 'the supervisor started after the run was settled');
      await sleep(500);
    }
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'guardian-lost', gate: 'script'});
    await assertNothingLeft(run);
  } finally {
    await run.cleanup();
  }
});

test('[R7] the guardian cannot rename its holder record into place as it takes the run over: it says so, keeps both locks until its gate settles, and removes the script\'s record as the last holder', GCASE, async () => {
  const run = await startedTree({failingSystemctl: true, failingRename: {target: () => 'machine.holder.json', from: 'flag'}});
  try {
    const contenders = await contendBoth(run);
    writeFileSync(run.systemctlFails, '');
    writeFileSync(run.renameFails, '');
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    const takeover = await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'takeover');
    assert.equal(takeover.record, 'not rewritten: the write failed', `the guardian reported a takeover it could not record: ${JSON.stringify(takeover)}`);
    await sleep(5000);
    for (const [index, each] of contenders.entries()) {
      assert.equal(await gotYet(each), 'waiting', `the ${index === 0 ? 'machine' : 'checkout'} contender got its lock before the gate settled`);
    }
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free before the gate settled');
    assert.ok(alive(run.guardian.pid), 'the guardian is gone');
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the record names someone other than the script whose record it still is');
    unlinkSync(run.systemctlFails);
    await holdersGone(run, run.guardian);
    await assertContendersAfterSettle(run, contenders, {gate: 'guardian'});
    await assertSettlement(run, {lifecycle: 'takeover', gate: 'guardian'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G8] the remote script killed while its input\'s writer lives on, as sshd does: the run goes on under the guardian, takes the controller\'s end command, and the guardian\'s gate settles it before either lock is free', GCASE, async (t) => {
  const run = await startedTree({input: 'independent'});
  try {
    const contenders = await contendBoth(run);
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    // Past the guardian's takeover and several of the supervisor's readings.
    await sleep(5000);
    const stop = run.facts.find((fact) => fact.t === 'stopped') ?? evidenceOf(run).find((fact) => fact.t === 'stopped') ?? null;
    const tree = Object.fromEntries(Object.entries(run.tree.pids).map(([name, pid]) => [name, alive(pid)]));
    t.diagnostic(`5 s after the script's death: stop ${JSON.stringify(stop)}; tree alive ${JSON.stringify(tree)}; holder ${holderRecord(run)?.pid}`);
    assert.equal(stop, null, 'the run stopped although its input is still open');
    assert.ok(Object.values(tree).every(Boolean), 'the tree did not outlive the script');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the run goes on');
    assert.equal(holderRecord(run)?.pid, run.guardian.pid, 'the holder record does not name the guardian');
    for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the run goes on');
    // The controller ends the run through the input that outlived the script.
    run.write('{"end":true}\n');
    const finished = await laterFact(run, (fact) => fact.t === 'supervision' && fact.phase === 'finished', 30_000);
    assert.deepEqual([finished.driverCode, finished.stop, finished.empty], [0, null, true], JSON.stringify(finished));
    await holdersGone(run, run.guardian);
    assert.equal((await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'settled')).code, 0);
    await assertContendersAfterSettle(run, contenders, {gate: 'guardian'});
    await assertSettlement(run, {lifecycle: 'takeover', gate: 'guardian'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G9] a guardian that starts only once the remote script is gone: it starts nothing, takes the holder record over and removes it, and both locks go when it leaves', GCASE, async () => {
  // The guardian's launcher, in the guardian's scope, waits until the script is gone.
  const run = await startRun({standIns: {setsid: (runId, root) => guardianSetsid(
    `parent=$PPID\n: > '${join(root, 'launcher-waits')}'\nwhile kill -0 "$parent" 2>/dev/null; do sleep 0.05; done`)}});
  try {
    for (const end = Date.now() + 10_000; !existsSync(join(run.root, 'launcher-waits'));) {
      if (Date.now() > end) throw new Error('the guardian\'s launcher did not start');
      await sleep(20);
    }
    const unit = guardianUnitName(run.runId);
    const launcher = unitState(unit).controlGroup;
    assert.ok(cgroupPathOf(unit, launcher), `systemd names ${launcher} as the guardian's scope`);
    const contenders = await contendBoth(run, [launcher]);
    process.kill(run.bash.pid, 'SIGKILL');
    await run.within(run.exited, 10_000, 'the remote script\'s death');
    const left = await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'left', 15_000);
    assert.equal(left.reason, 'the script was gone before the guardian started');
    const takeover = await laterFact(run, (fact) => fact.t === 'guardian' && fact.phase === 'takeover');
    assert.equal(takeover.record, undefined, `the guardian did not take the record over: ${JSON.stringify(takeover)}`);
    const got = await run.within(Promise.all(contenders.map((each) => each.got)), 30_000, 'both contenders\' locks');
    for (const [index, each] of got.entries()) {
      const name = index === 0 ? 'machine' : 'checkout';
      assert.ok(each, `the ${name} contender gave up`);
      assert.ok(['populated=0', 'gone'].includes(each.states[launcher]), `when the ${name} contender got its lock, the guardian's scope was ${each.states[launcher]}`);
    }
    for (const each of [supervisorUnitName(run.runId), telemetryUnitName(run.runId), run.unit]) {
      assert.equal(unitState(each).loadState, 'not-found', `${each} was started`);
    }
    assert.equal(existsSync(runRecord(run, 'guardian')), false, 'the late guardian wrote a readiness record');
    assert.equal(existsSync(runRecord(run, 'go')), false, 'the late guardian was told to go');
    await assertNothingLeft(run);
  } finally {
    await run.cleanup();
  }
});

const isTakeover = (fact) => fact.t === 'guardian' && fact.phase === 'takeover';
// A takeover fact from the session or the evidence file, or null.
const takeoverOf = (run) => run.facts.find(isTakeover) ?? evidenceOf(run).find(isTakeover) ?? null;
// Waits until the stand-in cat has failed its one read of the remote script's start time.
async function scriptReadFailed(run, timeoutMs = 10_000) {
  for (const end = Date.now() + timeoutMs; !existsSync(join(run.root, 'script-read-failed'));) {
    if (Date.now() > end) throw new Error('the guardian did not read the remote script\'s start time');
    await sleep(50);
  }
}

test('[G10] one failed read of the live remote script\'s start time after go: the guardian does not take the run over, the record stays the script\'s, and a session cut while only the script\'s gate is unresolved is not clean', GCASE, async (t) => {
  const run = await startedTree({standIns: {cat: scriptReadFails, systemctl: guardianLookupFails}});
  try {
    const contenders = await contendBoth(run);
    writeFileSync(join(run.root, 'script-read-fails'), '');
    await scriptReadFailed(run);
    // Past two more of the guardian's polls.
    await sleep(2500);
    const takeover = takeoverOf(run);
    assert.equal(takeover, null, `the guardian took the run over while the script lives: ${JSON.stringify(takeover)}`);
    assert.equal(run.exitedYet, null, 'the remote script is gone');
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record does not name the live script');
    t.diagnostic(`after the failed read: ${JSON.stringify(run.facts.filter((fact) => fact.t === 'guardian'))}`);
    // The run ends. The guardian's gate settles its three scopes and the guardian leaves; the script's
    // gate cannot ask systemd for the guardian's unit, so it stays unresolved.
    writeFileSync(join(run.root, 'guardian-lookup-fails'), '');
    run.write('{"end":true}\n');
    await run.fact((fact) => fact.t === 'settled' && fact.gate === 'guardian', 30_000);
    for (const end = Date.now() + 15_000; alive(run.guardian.pid);) {
      if (Date.now() > end) throw new Error('the guardian did not leave after its gate settled');
      await sleep(50);
    }
    await run.fact((fact) => fact.t === 'unsettled' && fact.gate === 'script', 15_000);
    // The session cut here, as a transport lost now would leave it.
    const cut = [...run.facts];
    const judged = suite.aggregate([{name: 'w', facts: cut, dispatched: [], sshCode: 255}], {runId: run.runId}).supervision.workers.w;
    t.diagnostic(`the session cut while the script's gate is unresolved: ${JSON.stringify(judged)}`);
    assert.equal(cut.some(isTakeover), false, 'the cut session holds a takeover');
    assert.notEqual(judged.state, 'clean', 'a session cut while the script\'s gate is unresolved was judged clean');
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record does not name the script, the last holder');
    assert.deepEqual([lockFree(run.machineLock), lockFree(run.checkoutLock)], [false, false], 'a lock is free while the script\'s gate is unresolved');
    for (const each of contenders) assert.equal(await gotYet(each), 'waiting', 'a contender got its lock while the script\'s gate is unresolved');
    assert.equal(run.exitedYet, null, 'the script left before its gate settled');
    // The lookup answers again: the script's gate settles all four scopes, then the locks go.
    unlinkSync(join(run.root, 'guardian-lookup-fails'));
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, 0, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    await assertContendersAfterSettle(run, contenders, {gate: 'script'});
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    await assertNothingLeft(run, {except: [run.sibling.pid]});
  } finally {
    run.sibling?.kill('SIGKILL');
    await run.cleanup();
  }
});

test('[G10s] one failed read of the remote script\'s start time as the guardian starts: the guardian neither takes the run over nor touches the record, and the run goes on', GCASE, async () => {
  const run = await startRun({standIns: {cat: scriptReadFails}, prepare: ({root}) => writeFileSync(join(root, 'script-read-fails'), '')});
  try {
    await scriptReadFailed(run, 20_000);
    const first = await run.fact((fact) => fact.t === 'guardian' && ['go', 'left'].includes(fact.phase), 20_000);
    // Past anything the guardian does next.
    await sleep(1500);
    const takeover = takeoverOf(run);
    assert.equal(takeover, null, `the guardian took the run over as it started, while the script lives: ${JSON.stringify(takeover)}`);
    assert.equal(holderRecord(run)?.pid, run.bash.pid, 'the holder record does not name the live script');
    assert.equal(first.phase, 'go', `the guardian left: ${first.reason}`);
    await run.fact((fact) => fact.t === 'tree', 15_000);
    run.write('{"end":true}\n');
    const exit = await run.within(run.exited, 30_000, 'the remote script\'s exit');
    assert.equal(exit.code, 0, `exit ${JSON.stringify(exit)}; stderr: ${run.stderr}`);
    await assertSettlement(run, {lifecycle: 'normal', gate: 'script'});
    await assertNothingLeft(run);
  } finally {
    await run.cleanup();
  }
});
