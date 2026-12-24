#!/usr/bin/env node
// Run this repository's test lanes across the Lagrange home-lab workers (bead lagrange-images-labt).
//
//   node scripts/lab-suite.mjs                      both lanes, every reachable worker
//   node scripts/lab-suite.mjs --lanes fast         the ordinary lane only
//   node scripts/lab-suite.mjs test/x.test.js ...   only these files (targeted iteration)
//   node scripts/lab-suite.mjs --nodes tv-dator     only these workers
//   node scripts/lab-suite.mjs --dry-run            print the plan and ship nothing
//
// WHAT IT IS. A way for an agent or a person on a thermally constrained workstation to get a
// full-suite receipt in about a minute without running a single test file locally. It is NOT a
// merge authority: `.github/workflows/test.yml` on the exact PR head stays that (docs/runbook.md).
//
// WHAT IT RUNS. Exactly the lanes CI runs, with the same selection flags: `fast` is `node --test
// --test-skip-pattern=exhaustive-recovery:` and `recovery` is `--test-name-pattern=exhaustive-
// recovery:`, over node's own default test-file set, one file per `node --test` process — which is
// how node isolates files anyway. The recovery lane is given only the files whose source names a
// sweep (`test/ci-split.test.js` requires every sweep to carry the prefix literally). Env-gated
// real-lane tests skip on workers exactly as they do in the ordinary CI lanes, because no LAGRANGE_*
// integration variable is set there.
//
// HOW IT SHARES THE WORK. Dynamically (bead lagrange-images-kq98). All (lane, file) jobs go into one
// queue, longest first by recorded duration. Each worker keeps `slots` files in flight and is sent
// the next job from the queue as each one finishes, so a worker that turns out slower than expected
// — a throttling laptop, a busy machine — simply takes fewer files. A static split cannot do this:
// measured over four consecutive runs it missed per-worker finish times by 20-60 s, because a file's
// time on a worker depends on what else runs beside it. The first wave spreads the longest files one
// per machine, fastest single core first; learned per-worker speeds (`learnSpeeds`) predict finish
// times for the report. Slots default to about a third of the logical cores (see `selectWorkers`).
//
// WHAT IT SHIPS. The working tree as it is — HEAD plus uncommitted and untracked-but-not-ignored
// files — snapshotted into a git tree object through a temporary index (the real index is never
// touched), sent as a `git archive` tar at the start of one SSH session per worker, under a `flock`,
// with `npm ci --ignore-scripts` only when the lockfile changed. The worker side of that session is
// scripts/lab-suite-worker.mjs, shipped from the same snapshot. So a branch can be tested before it is
// committed or pushed, and the receipt names the exact tree it tested.
//
// WHERE. Workers come from the Lagrange lab inventory (`~/.config/lagrange/lab/inventory.json`,
// owned by the Lagrange repository's `scripts/lab.js`; this script only reads it): Linux nodes with
// the `runner` role that answer SSH now. The controller's own machine is never used — a node whose
// probed boot id equals the controller's is the same box under another name. Per-worker settings
// that belong to THIS repository (checkout directory, slots, exclusion) live in
// `~/.config/lagrange-images/lab.json`, never in the Lagrange inventory.
//
// THE NAME. Not `lab-test.mjs`: node's default test-file patterns include `**/*-test.{js,mjs}`, so
// a script with that name would itself be picked up and executed by `npm test` and by CI.
//
// SAFETY ON THE WORKER. The checkout directory must be named `lagrange-images`, and it is cleaned
// only when it is empty or carries this script's owner marker, so a misconfigured path cannot wipe
// someone's directory. Everything runs under `nice`. A run on a worker:
// - holds the machine's lock (`${LAB_LOCK_DIR:-$HOME/.lab}/machine.lock`, with its holder record,
//   as the Lagrange repository's docs/development/home-lab.md sets out), then the checkout's lock;
// - keeps both held by a second holder, the release keeper (scripts/lab-guardian.sh --keep), in its
//   own scope and session outside the run's, proven ready before anything of the run starts, so the
//   session script's death cannot release them before the run is settled: the keeper then runs the
//   same release gate itself, once the script's work still in flight (marked by the run's in-flight
//   lock, .lab/runs/<run id>.inflight) has ended (beads lagrange-images-1abv, lagrange-images-idhw).
//   The keeper starts with nothing of the run's environment but KEEPER_ENVIRONMENT. The script sets
//   its own shell options before anything else, and nothing it starts takes the bash startup state it
//   inherited; when it cannot prove both, it refuses the run before it takes a lock (bead
//   lagrange-images-meh4). The guardian that launches the run holds neither lock;
// - is admitted only when Lagrange's thermal owner answers headroom-ok, every source it reported
//   during admission still answering from that source;
// - runs in its own transient systemd scope, `lab-images-<run id>.scope`, whose CPU, memory and
//   task limits bound the whole tree;
// - is stopped by scripts/lab-supervisor.mjs when the owner answers hold, an expected sensor is lost
//   or does not answer in time, the wall limit passes, or the controller is lost.
// The locks are released only once the release gate proves every scope of the run empty or gone
// (bead lagrange-images-idhw). The receipt's `ok` needs both the coverage and every worker's
// supervision confirmed by the settlement of its last holder's gate (see `settlementOf` and
// `aggregate`). The thermal owner comes from a Lagrange checkout named by
// `thermalOwner` in lab.json. It is never copied into this repository, and a run refuses to start
// without it.

import {spawn, execFileSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {homedir, hostname, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';
import {GUARDIAN_EXIT, KEEPER_LIMITS, MEMORY_MAX, RUN_ID, SETTLE_GATE, SUPERVISOR_EXIT, gateUnits} from './lab-supervisor.mjs';

export const LANES = Object.freeze({
  fast: Object.freeze({flag: '--test-skip-pattern=exhaustive-recovery:', sweepsOnly: false}),
  recovery: Object.freeze({flag: '--test-name-pattern=exhaustive-recovery:', sweepsOnly: true}),
});

const SWEEP_MARKER = 'exhaustive-recovery:';
const OWNER_MARKER = 'lagrange-images-lab/v1';
const DEFAULT_DIR = '~/lab/lagrange-images';
const DEFAULT_COST_MS = 2000;
const SAFE_PATH = /^[~A-Za-z0-9_./-]+$/;
const SAFE_TEST_FILE = /^test\/[A-Za-z0-9_./-]+\.(?:c|m)?js$/;
const SAFE_NODE_NAME = /^[A-Za-z0-9_.-]+$/;
const SAFE_SSH = /^[A-Za-z0-9_.@:-]+$/;
// A holder-record value: no quote and no backslash (home-lab.md).
const HOLDER_TEXT = /^[A-Za-z0-9_.:@+\/-]{1,120}$/;
const DEFAULT_MEMORY_MAX = '50%';
const DEFAULT_TASKS_MAX = 4096;

// --- pure planning --------------------------------------------------------------------------

// node:test's default file set (Node 22), applied to repository-relative paths: `**/*.test.*`,
// `**/*-test.*`, `**/*_test.*`, `**/test-*.*`, `**/test.*` and everything under a `test/`
// directory, for .js/.cjs/.mjs, never under node_modules.
export function isDefaultTestFile(path) {
  if (!/\.(?:c|m)?js$/.test(path)) return false;
  const segments = path.split('/');
  if (segments.includes('node_modules')) return false;
  if (segments.slice(0, -1).includes('test')) return true;
  const base = segments.at(-1).replace(/\.(?:c|m)?js$/, '');
  return base === 'test' || base.startsWith('test-') || base.endsWith('.test') || base.endsWith('-test') || base.endsWith('_test');
}

// Workers from the Lagrange inventory plus this repository's per-node config and a live probe.
// `probes` maps node name -> {reachable, cores} from `probeWorkers`. Answers {workers, skipped}.
export function selectWorkers(inventory, config = {}, probes = {}, {only = null, exclude = [], speeds = {}} = {}) {
  const controllerBoot = inventory?.controller?.testCapability?.bootId ?? null;
  const controllerSample = inventory?.controller?.testCapability?.cpuSampleMs ?? null;
  const workers = [];
  const skipped = [];
  for (const node of Object.values(inventory?.nodes ?? {})) {
    const name = node.name;
    const perNode = config.nodes?.[name] ?? {};
    const skip = (reason) => skipped.push({name, reason});
    if (only && !only.includes(name)) continue;
    if (exclude.includes(name) || perNode.exclude) { skip('excluded by configuration'); continue; }
    if (!SAFE_NODE_NAME.test(name ?? '') || !SAFE_SSH.test(node.ssh ?? '')) { skip('unusable name or ssh target'); continue; }
    if ((node.os ?? 'linux') !== 'linux') { skip(`not linux (${node.os})`); continue; }
    if (!Array.isArray(node.roles) || !node.roles.includes('runner')) { skip('no runner role'); continue; }
    const capability = node.testCapability ?? {};
    if (controllerBoot && capability.bootId === controllerBoot) { skip('same machine as the controller'); continue; }
    // A node is used only on the strength of a probe made for this run: an inventory entry says
    // what a machine was, not that it answers now.
    const probe = probes[name];
    if (!probe) { skip('not probed'); continue; }
    if (!probe.reachable) { skip(`unreachable: ${probe.reason ?? 'ssh failed'}`); continue; }
    const cores = probe.cores ?? capability.cores ?? 2;
    // About a third of the logical cores. A test file is two processes plus V8's compiler and GC
    // threads, so it needs more than one core: measured on a 12-core worker, the whole ordinary lane
    // took 124 s at 11 slots, 116 s at 6 and 117 s at 4 — the machine saturates at about four files —
    // while the longest file went from 96 s at 4 slots to 123 s at 11 (49 s alone). More slots only
    // slow every file down, and the longest files decide the run.
    const slots = perNode.slots ?? Math.max(1, Math.round(cores / 3));
    // A worker's measured speed (see `learnSpeeds`) beats the probe's one-shot CPU sample, which
    // missed real finish times by 20-40 s on the first runs; the sample is only the prior for a
    // worker with no history yet.
    const learned = speeds[name]?.factor;
    const probed = controllerSample && capability.cpuSampleMs ? capability.cpuSampleMs / controllerSample : null;
    const speed = Number.isFinite(learned) && learned > 0 ? learned : probed ?? 1;
    const speedSource = Number.isFinite(learned) && learned > 0 ? 'learned' : probed ? 'probe' : 'default';
    const nodeBinDir = capability.nodePath ? dirname(capability.nodePath) : null;
    const dir = perNode.dir ?? config.defaultDir ?? DEFAULT_DIR;
    // Single-core speed, for placing the longest files: the probe's CPU sample is a single-threaded
    // measurement, which is what one long file needs. The learned factor is the wrong guide there —
    // it is measured at the worker's own concurrency, so a small machine running three files at a
    // time looks faster per file than a big one running eleven (measured: a 4-core machine with the
    // best learned factor, given the longest file, finished 70 s after the 12-core one).
    const singleThread = probed ?? speed;
    // The run scope's limits for the whole tree on this worker: by default one core per slot, half the
    // memory, and 4096 tasks (threads count as tasks).
    const limits = {
      cpuQuotaPercent: perNode.cpuQuota ?? slots * 100,
      memoryMax: perNode.memoryMax ?? DEFAULT_MEMORY_MAX,
      tasksMax: perNode.tasksMax ?? DEFAULT_TASKS_MAX,
    };
    workers.push({name, ssh: node.ssh, dir, nodeBinDir, cores, slots, speed, speedSource, singleThread, limits});
  }
  if (only) {
    for (const name of only) {
      if (!workers.some((worker) => worker.name === name) && !skipped.some((entry) => entry.name === name)) {
        skipped.push({name, reason: 'not in the Lagrange lab inventory'});
      }
    }
  }
  return {workers, skipped};
}

// Jobs are (lane, file) pairs. The recovery lane gets only files that name a sweep.
export function buildJobs({files, lanes, sweepFiles}) {
  const sweeps = new Set(sweepFiles);
  const jobs = [];
  for (const lane of lanes) {
    if (!LANES[lane]) throw new TypeError(`unknown lane: ${lane}`);
    for (const file of files) {
      if (LANES[lane].sweepsOnly && !sweeps.has(file)) continue;
      jobs.push({lane, file});
    }
  }
  return jobs;
}

// Gives every job an id and a cost in reference milliseconds (see `recordTimings`); a file with no
// recorded timing costs the median of its lane's recorded timings.
export function costJobs(jobs, timings = {}) {
  const medians = Object.fromEntries(Object.keys(LANES).map((lane) => {
    const known = Object.values(timings[lane] ?? {}).filter((value) => Number.isFinite(value)).sort((x, y) => x - y);
    return [lane, known.length ? known[Math.floor(known.length / 2)] : DEFAULT_COST_MS];
  }));
  return jobs.map((job, id) => ({...job, id, cost: timings[job.lane]?.[job.file] ?? medians[job.lane]}));
}

const byCostDescending = (x, y) => y.cost - x.cost || (x.lane + x.file < y.lane + y.file ? -1 : 1);

// The dispatch rules, as a pure state machine the controller drives and `simulateSchedule` replays.
// Jobs leave the queue longest first. Nothing is dispatched until `start()`, which deals the first
// wave round-robin — one job per ready worker per round, the worker with the fastest single core
// first (`singleThread`, see `selectWorkers`) — so the longest files are spread one to a machine and
// the very longest go to the fastest cores. (Measured: filling the fastest-looking worker's slots
// first gave a 4-core machine the three longest files at once, and it finished 60 s after everyone
// else.) After that a worker is topped up to
// `slots` whenever one of its files finishes, and one that becomes ready late joins on arrival. A
// worker that drops (a laptop leaving the network) loses its in-flight jobs; `requeue` puts each back
// at the front ONCE, to run on another worker, and the verdict notes it. A job lost a second time is
// abandoned and fails the run, so a file that takes machines down cannot hide behind a retry.
export class LabScheduler {
  constructor(jobs, workers) {
    this.queue = [...jobs].sort(byCostDescending);
    this.workers = new Map(workers.map((worker) => [worker.name, {worker, ready: false, alive: true, inFlight: new Map()}]));
    this.started = false;
  }

  markReady(name) {
    const state = this.workers.get(name);
    if (!state || !state.alive) return [];
    state.ready = true;
    return this.started ? this.fill(name) : [];
  }

  start() {
    this.started = true;
    const core = (state) => state.worker.singleThread ?? state.worker.speed;
    const ready = [...this.workers.values()].filter((state) => state.ready && state.alive)
      .sort((x, y) => core(x) - core(y) || (x.worker.name < y.worker.name ? -1 : 1));
    const assignments = new Map();
    let dealt = true;
    while (dealt && this.queue.length) {
      dealt = false;
      for (const state of ready) {
        if (state.inFlight.size >= state.worker.slots || !this.queue.length) continue;
        const job = this.queue.shift();
        state.inFlight.set(job.id, job);
        if (!assignments.has(state.worker.name)) assignments.set(state.worker.name, []);
        assignments.get(state.worker.name).push(job);
        dealt = true;
      }
    }
    return assignments;
  }

  fill(name) {
    const state = this.workers.get(name);
    const sent = [];
    if (!this.started || !state?.alive || !state.ready) return sent;
    while (state.inFlight.size < state.worker.slots && this.queue.length) {
      const job = this.queue.shift();
      state.inFlight.set(job.id, job);
      sent.push(job);
    }
    return sent;
  }

  complete(name, id) {
    const state = this.workers.get(name);
    if (!state?.inFlight.delete(id)) return [];
    return this.fill(name);
  }

  drop(name) {
    const state = this.workers.get(name);
    if (!state) return [];
    state.alive = false;
    const lost = [...state.inFlight.values()];
    state.inFlight.clear();
    return lost;
  }

  requeue(jobs) {
    const requeued = [];
    const abandoned = [];
    for (const job of jobs) {
      if ((job.attempt ?? 1) >= 2) { abandoned.push(job); continue; }
      requeued.push({...job, attempt: 2});
    }
    this.queue = [...requeued, ...this.queue].sort(byCostDescending);
    return {requeued, abandoned};
  }

  // Fills every ready worker, for when work reappears (a requeue) rather than when a slot frees.
  fillAll() {
    const assignments = new Map();
    for (const name of this.workers.keys()) {
      const sent = this.fill(name);
      if (sent.length) assignments.set(name, sent);
    }
    return assignments;
  }

  idle(name) {
    const state = this.workers.get(name);
    return Boolean(state && state.inFlight.size === 0);
  }

  get inFlight() {
    let total = 0;
    for (const state of this.workers.values()) total += state.inFlight.size;
    return total;
  }

  get remaining() {
    return this.queue.length;
  }
}

// Replays the dispatch rules with each job taking cost * speed on the worker it lands on, to predict
// each worker's finish time and the whole run's. The prediction is a report, not a plan: the real
// run dispatches by what actually finishes.
export function simulateSchedule(jobs, workers) {
  if (workers.length === 0) throw new Error('no usable lab workers');
  const scheduler = new LabScheduler(jobs, workers);
  for (const worker of workers) scheduler.markReady(worker.name);
  const speedOf = new Map(workers.map((worker) => [worker.name, worker.speed]));
  const finish = new Map(workers.map((worker) => [worker.name, 0]));
  const counts = new Map(workers.map((worker) => [worker.name, 0]));
  const events = [];
  const launch = (name, list, now) => {
    for (const job of list) {
      events.push({at: now + job.cost * speedOf.get(name), name, id: job.id});
      counts.set(name, counts.get(name) + 1);
    }
  };
  for (const [name, list] of scheduler.start()) launch(name, list, 0);
  while (events.length) {
    events.sort((x, y) => x.at - y.at);
    const event = events.shift();
    finish.set(event.name, Math.max(finish.get(event.name), event.at));
    launch(event.name, scheduler.complete(event.name, event.id), event.at);
  }
  return {
    makespanMs: Math.round(Math.max(0, ...finish.values())),
    workers: Object.fromEntries(workers.map((worker) => [worker.name, {jobs: counts.get(worker.name), finishMs: Math.round(finish.get(worker.name))}])),
  };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// The bash program one worker runs: guard the checkout directory, take the worker's lock, clean the
// directory, install the driver and hand the session's stdin to it. Everything it interpolates is
// validated against a closed character set first; the driver source travels base64-encoded.
function packSource(source) {
  return gzipSync(Buffer.from(source, 'utf8')).toString('base64');
}

// What the release keeper is started with, and nothing else (bead lagrange-images-meh4): `env -i` with
// each of these names that the remote script has set, as the script has it. The keeper starts nothing
// of the run; it needs a PATH, and its gate needs to reach the user's systemd (XDG_RUNTIME_DIR, or
// DBUS_SESSION_BUS_ADDRESS). No option, startup file, function or node option of the run reaches the
// keeper, its record reader or its gate.
const KEEPER_ENVIRONMENT = Object.freeze(['PATH', 'HOME', 'USER', 'LOGNAME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']);
const keeperEnvironment = KEEPER_ENVIRONMENT.map((name) => `\${${name}+"${name}=$${name}"}`).join(' ');

// The remote script's own shell options, set before it does anything else, whatever it took from its
// environment (SHELLOPTS, BASHOPTS) or a startup file (bead lagrange-images-meh4). On: those of a plain
// non-interactive bash, and nounset, in bash's own order. Off: every other `set -o` option, except
// noexec, which a shell cannot turn off from inside (a shell under it runs nothing, this script
// included). Turning posix off also unsets POSIXLY_CORRECT (bash couples the two), and turning
// ignoreeof off unsets IGNOREEOF. Off as well: each `shopt` option that changes what the script's own
// words mean (its globbing, matching, aliases, pipelines, echo and errexit). The script then proves
// these in force from SHELLOPTS and BASHOPTS, or refuses the run before it takes a lock.
const SCRIPT_OPTIONS_ON = Object.freeze(['braceexpand', 'hashall', 'interactive-comments', 'nounset']);
const SCRIPT_OPTIONS_OFF = Object.freeze(['allexport', 'emacs', 'errexit', 'errtrace', 'functrace', 'histexpand', 'history', 'ignoreeof', 'keyword',
  'monitor', 'noclobber', 'noglob', 'nolog', 'notify', 'onecmd', 'physical', 'pipefail', 'posix', 'privileged', 'verbose', 'vi', 'xtrace']);
const SCRIPT_SHOPT_OFF = Object.freeze(['dotglob', 'expand_aliases', 'extdebug', 'extglob', 'failglob', 'globstar', 'inherit_errexit', 'lastpipe',
  'nocaseglob', 'nocasematch', 'nullglob', 'xpg_echo']);
const scriptOptions = [...SCRIPT_OPTIONS_OFF.map((name) => `+o ${name}`), ...SCRIPT_OPTIONS_ON.map((name) => `-o ${name}`)].join(' ');
const scriptShoptPattern = SCRIPT_SHOPT_OFF.map((name) => `*:${name}:*`).join('|');

// The program a worker runs for one session (see the header: SAFETY ON THE WORKER). It holds the
// machine's lock and then the checkout's. It installs the driver, its session framing, the
// supervisor, the holders' program (scripts/lab-guardian.sh) and the thermal owner. Two processes hold
// both locks, on the same open file descriptions, before anything of the run starts, and whichever of
// them survives keeps them until the run's release gate has proven all four of its scopes settled:
// this script, and the release keeper (`guardian.sh --keep`), which it starts
// first, in the keeper's own scope and session, with its own pid and start time (read in full, or the
// run is refused: 70). Before it starts the keeper it takes the run's in-flight lock on fd 7
// (.lab/runs/<run id>.inflight, or the run is refused: 70); everything it starts after that holds the
// lock with it, but the keeper, which is started without it: each record's rename, each gate pass,
// each check, and the guardian's launcher until the guardian has its go. Once this script is gone, the
// keeper acts on the absence of a record or of a launch only when it can take that lock, that is when
// nothing of this script's is left that could still write one or start one. It proves from outside
// that the keeper is ready (alive as recorded, both locks held on its fds 8 and 9, its own session and
// scope, watching this script, the in-flight lock open on its fd 6 and held by none of its
// descriptors) before anything of the run starts; a keeper not ready within 10 s is fenced and the run
// refused (72). Then it starts the guardian, with fds 8 and 9 closed, in the guardian's own scope and
// session, and proves it ready in the same way, holding neither lock but the in-flight lock on its fd
// 7, before it lets the guardian start the supervisor; a guardian not ready within 10 s is fenced, the
// gate settles, and the run is refused (72). Every record the run
// needs is written whole or not at all (`put`), and checked: a holder record that cannot be written
// refuses the run before anything starts (70); a guardian scope record or go record that cannot be
// written fences the guardian, the gate settles, and the run is refused (72). No go is written unless
// every record before it is in place. The guardian runs the supervisor and leaves with its done
// record. Then this script runs the release gate (`supervisor.mjs --settle --gate script`), all four
// scopes, the guardian's first: also when the supervisor was killed, never started a scope, or left
// something behind. A guardian that left without its done record was lost (78): the gate then stops
// and settles the run. A gate that cannot prove it keeps the machine held. Once it has settled, this
// script proves the keeper still holds both locks (or reports it lost: 79), and only then writes the
// release record (.lab/runs/<run id>.released), which lets the keeper leave. If this script is gone
// before that, the keeper takes the holder record over and runs the same gate itself.
// `thermalSimulation` ({sysRoot}) is for the lab proof alone: the owner then reads that sysfs tree
// instead of the machine's sensors.
export function renderRemoteScript({dir, nodeBinDir, driverSource, sessionSource, supervisorSource, guardianSource, thermalOwnerSource, runId,
  limits, wallSeconds, holder, lockWaitSeconds = 900, machineLockWaitSeconds = 600, thermalSimulation = null}) {
  if (!SAFE_PATH.test(dir) || dir.split('/').filter(Boolean).at(-1) !== 'lagrange-images' || dir.split('/').filter(Boolean).length < 2) {
    throw new TypeError(`lab checkout directory must be a plain path ending in /lagrange-images: ${dir}`);
  }
  if (nodeBinDir !== null && !SAFE_PATH.test(nodeBinDir)) throw new TypeError(`unusable node directory: ${nodeBinDir}`);
  for (const [name, source] of [['driverSource', driverSource], ['sessionSource', sessionSource], ['supervisorSource', supervisorSource],
    ['guardianSource', guardianSource], ['thermalOwnerSource', thermalOwnerSource]]) {
    if (typeof source !== 'string' || source.length === 0) throw new TypeError(`${name} must be that program's source text`);
  }
  if (!RUN_ID.test(runId ?? '')) throw new TypeError('runId must be 12 lowercase hex digits');
  const positive = (value) => Number.isInteger(value) && value > 0;
  if (!positive(limits?.cpuQuotaPercent) || !positive(limits?.tasksMax) || !MEMORY_MAX.test(limits?.memoryMax ?? '')) {
    throw new TypeError(`unusable run limits: ${JSON.stringify(limits)}`);
  }
  if (!positive(wallSeconds) || !positive(lockWaitSeconds) || !positive(machineLockWaitSeconds)) throw new TypeError('wait and wall limits must be positive integers');
  for (const key of ['agent', 'controller', 'purpose', 'sha']) {
    if (!HOLDER_TEXT.test(holder?.[key] ?? '')) throw new TypeError(`unusable holder ${key}: ${holder?.[key]}`);
  }
  if (!positive(holder.expectedMinutes)) throw new TypeError('holder expectedMinutes must be a positive integer');
  if (thermalSimulation !== null && !SAFE_PATH.test(thermalSimulation?.sysRoot ?? '')) throw new TypeError('unusable simulated sysfs root');
  const expandedDir = dir.startsWith('~/') ? `"$HOME"/${shellQuote(dir.slice(2))}` : shellQuote(dir);
  const simulation = thermalSimulation ? ` --sys-root ${shellQuote(thermalSimulation.sysRoot)}` : '';
  return `# This shell's own options, before anything here can depend on them, whatever it took from its
# environment or a startup file (bead lagrange-images-meh4): errexit, for one, would end it at a wait or
# a kill that answers non-zero, with the run's gate unsettled.
set ${scriptOptions}
shopt -u ${SCRIPT_SHOPT_OFF.join(' ')}
# Nothing this script starts takes the bash startup state this script inherited: no option of its
# environment (SHELLOPTS, BASHOPTS), no startup file (BASH_ENV, ENV) and no function. Each function is
# removed by its name, read as a whole line, without globbing, whatever IFS was. The rest of the run's
# environment stays the run's.
set -f
IFS=$'\\n'
for _f in $(compgen -A function); do unset -f -- "$_f"; done
set +f
unset IFS _f
export -n SHELLOPTS BASHOPTS
unset BASH_ENV ENV
# Proven, or the run is refused before this script takes a lock (70): no function left, none of that
# state left in the environment, IFS unset, and this shell's options as set above.
[ -z "$(declare -F)" ] && [ -z "\${BASH_ENV+x}\${ENV+x}\${IFS+x}" ] && [ "\${SHELLOPTS@a}\${BASHOPTS@a}" = rr ] &&
  [ "$SHELLOPTS" = ${SCRIPT_OPTIONS_ON.join(':')} ] && case :$BASHOPTS: in ${scriptShoptPattern}) false ;; esac ||
  { printf 'LAB %s\\n' '{"t":"error","reason":"cannot clear the bash startup state it inherited"}'; exit 70; }
DIR=${expandedDir}
RUN=${runId}
# A write to a closed session must not kill this script before the run's scope is empty.
emit() { ( trap '' PIPE; printf 'LAB %s\\n' "$1" ) 2>/dev/null || :; }
# A record, whole or not at all: \`put <temporary> <record> <text>\` writes the text beside the record
# and renames it onto the record, never into a directory of that name. When either step fails it
# answers non-zero and leaves no temporary file.
put() { { printf '%s\\n' "$3" > "$1" && mv -fT -- "$1" "$2"; } 2>/dev/null || { rm -f -- "$1" 2>/dev/null; return 1; }; }
# A signal stops the supervisor, not this script, which still settles the scopes before the locks go.
trap ':' HUP INT TERM
mkdir -p "\${LAB_LOCK_DIR:=$HOME/.lab}" || { emit '{"t":"error","reason":"cannot create the machine lock directory"}'; exit 70; }
exec 8>"$LAB_LOCK_DIR/machine.lock"
if ! flock -w ${machineLockWaitSeconds} 8; then
  cat "$LAB_LOCK_DIR/machine.holder.json" >&2 2>/dev/null
  emit '{"t":"refused","reason":"machine busy: another run holds its lock"}'; exit 98
fi
HOLDER=$(printf '{"project":"lagrange-images","agent":"%s","controller":"%s","purpose":"%s","sha":"%s","startedAt":"%s","expectedMinutes":%s,"pid":%s}' ${shellQuote(holder.agent)} ${shellQuote(holder.controller)} ${shellQuote(holder.purpose)} ${shellQuote(holder.sha)} "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ${holder.expectedMinutes} $$)
put "$LAB_LOCK_DIR/.machine.holder.$$.tmp" "$LAB_LOCK_DIR/machine.holder.json" "$HOLDER" || { emit '{"t":"error","reason":"cannot write the machine holder record"}'; exit 70; }
# The record goes with the lock, and only while it is still this script's: a keeper that took it
# over removes its own.
trap '[ "$(cat "$LAB_LOCK_DIR/machine.holder.json" 2>/dev/null)" = "$HOLDER" ] && rm -f "$LAB_LOCK_DIR/machine.holder.json"' EXIT
if [ -e "$DIR" ] && [ ! -f "$DIR/.lab/owner" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
  emit '{"t":"error","reason":"checkout directory is not empty and is not a lab checkout"}'; exit 70
fi
mkdir -p "$DIR/.lab/runs" || { emit '{"t":"error","reason":"cannot create checkout directory"}'; exit 70; }
printf '%s\\n' ${shellQuote(OWNER_MARKER)} > "$DIR/.lab/owner"
exec 9>"$DIR/.lab/lock"
if ! flock -w ${Number(lockWaitSeconds)} 9; then emit '{"t":"error","reason":"another lab run holds this worker"}'; exit 75; fi
cd "$DIR" || exit 70
find . -mindepth 1 -maxdepth 1 ! -name node_modules ! -name .lab -exec rm -rf {} +
unpack() { printf '%s' "$2" | base64 -d | gzip -dc > "$1"; }
unpack .lab/driver.mjs ${shellQuote(packSource(driverSource))} &&
  unpack .lab/lab-session.mjs ${shellQuote(packSource(sessionSource))} &&
  unpack .lab/supervisor.mjs ${shellQuote(packSource(supervisorSource))} &&
  unpack .lab/guardian.sh ${shellQuote(packSource(guardianSource))} &&
  unpack .lab/thermal-owner.mjs ${shellQuote(packSource(thermalOwnerSource))} || { emit '{"t":"error","reason":"cannot install the driver"}'; exit 70; }
${nodeBinDir ? `export PATH=${shellQuote(nodeBinDir)}:"$PATH"` : ':'}
# Nothing has started yet: without a working node or page size the run is refused here.
NODE=$(command -v node) && "$NODE" --version >/dev/null 2>&1 || { emit '{"t":"error","reason":"no working node on the worker"}'; exit 70; }
PAGE=$(getconf PAGESIZE) && [ -n "$PAGE" ] && [ -z "\${PAGE//[0-9]/}" ] || { emit '{"t":"error","reason":"cannot read the page size"}'; exit 70; }
for used in ".lab/runs/$RUN".*; do [ ! -e "$used" ] || { emit '{"t":"error","reason":"this run id was used before"}'; exit 70; }; done
put ".lab/runs/.$RUN.holder.tmp" ".lab/runs/$RUN.holder" "$HOLDER" || { emit '{"t":"error","reason":"cannot write the run holder record"}'; exit 70; }
# This script's own start time, from a complete reading: the keeper knows this script by it.
SSTART=
for _ in 1 2 3 4 5 6 7 8 9 10; do SSTART=$(bash .lab/guardian.sh --start $$ </dev/null 2>/dev/null) && [ -n "$SSTART" ] && break; SSTART=; sleep 0.1; done
[ -n "$SSTART" ] || { emit '{"t":"error","reason":"cannot read its own start time"}'; exit 70; }
# The run's in-flight lock: this script holds it from here on, and so does everything it starts but
# the keeper. Once this script is gone, the keeper acts on the absence of a record or of a launch only
# when it can take this lock: when nothing of this script's is left that could still write one or
# start one.
{ exec 7>".lab/runs/$RUN.inflight"; } 2>/dev/null && flock -n 7 || { emit '{"t":"error","reason":"cannot take the in-flight lock of the run"}'; exit 70; }
GUARD=".lab/runs/$RUN.guardian-scope"
KPID=
GPID=
# The release gate: the locks go only once it proves every scope of the run empty or gone, the
# guardian's first. Whatever it cannot prove keeps the machine held; it reports after a second and
# then twice a minute.
settle() {
  TRIES=0
  while :; do
    REPORT=
    [ $((TRIES % 30)) -eq 1 ] && REPORT=--report
    "$NODE" .lab/supervisor.mjs --settle --gate script --run-id "$RUN" --scopes ".lab/runs/$RUN.scopes" --guardian "$GUARD" --evidence ".lab/runs/$RUN.jsonl" $REPORT </dev/null 2>/dev/null && break
    TRIES=$((TRIES + 1))
    sleep 1
  done
}
# Whether the keeper, as this script launched it, is ready: alive as recorded, both locks held on its
# fds 8 and 9, its own session and scope, watching this script, the in-flight lock open on its fd 6
# and not held by it.
keeper_ready() { KPROOF=$(bash .lab/guardian.sh --verify keeper "$RUN" "$KPID" "$LAB_LOCK_DIR/machine.lock" "$DIR/.lab/lock" $$ "$SSTART" </dev/null 2>&1); }
# The release, once the gate has settled the run: the keeper must still be proven to hold both locks
# before the release record lets it go. A keeper not proven then was lost (79). A release record
# that cannot be written leaves the run to the keeper, which, once this script is gone, runs the same
# gate itself before it lets go.
release() {
  settle
  if ! keeper_ready; then
    emit '{"t":"keeper-lost","runId":"'"$RUN"'","pid":'"$KPID"',"reason":"'"$(printf %s "$KPROOF" | tr -d '"\\\\\\n')"'"}'
    exit ${GUARDIAN_EXIT.KEEPER_LOST}
  fi
  if put ".lab/runs/.$RUN.released.tmp" ".lab/runs/$RUN.released" "released=script"; then
    emit '{"t":"released","runId":"'"$RUN"'","gate":"script","pid":'"$$"'}'
  else
    emit '{"t":"unreleased","runId":"'"$RUN"'","gate":"script","reason":"cannot write the release record"}'
  fi
  exit "$1"
}
# The run refused once the guardian may exist: its launcher is fenced (killed here, so nothing it
# would have started can start later), and the gate settles before the locks go.
refuse() {
  [ -z "$GPID" ] || kill -KILL "$GPID" 2>/dev/null
  emit '{"t":"refused","reason":"'"$1"'"}'
  release ${GUARDIAN_EXIT.NOT_READY}
}
# The release keeper: the second holder of both locks, in its own scope and session, outside every
# scope the gate proves, and without the in-flight lock. It starts nothing; it leaves once this script
# has released the run, or runs the gate itself if this script is gone before that and its work in
# flight has ended. Nothing of the run starts until it is proven ready: one that is not is fenced, the
# gate settles, and the run is refused. It starts with nothing of the run's environment but the names
# of KEEPER_ENVIRONMENT (env -i).
systemd-run --user --scope --quiet --collect --unit="lab-images-$RUN-keeper.scope" -p CPUQuota=${KEEPER_LIMITS.cpuQuotaPercent}% -p MemoryMax=${KEEPER_LIMITS.memoryMax} -p TasksMax=${KEEPER_LIMITS.tasksMax} -- env -i ${keeperEnvironment} setsid bash .lab/guardian.sh --keep "$RUN" $$ "$SSTART" "$NODE" </dev/null 7>&- &
KPID=$!
READY_BY=$((SECONDS + 10))
until keeper_ready; do
  if ! kill -0 "$KPID" 2>/dev/null || [ $SECONDS -ge $READY_BY ]; then
    kill -KILL "$KPID" 2>/dev/null
    emit '{"t":"refused","reason":"the release keeper was not ready: '"$(printf %s "$KPROOF" | tr -d '"\\\\\\n')"'"}'
    settle
    exit ${GUARDIAN_EXIT.NOT_READY}
  fi
  sleep 0.1
done
emit '{"t":"keeper","runId":"'"$RUN"'","pid":'"$KPID"',"phase":"ready"}'
# The guardian: in its own scope and session, holding no lock, so that nothing of the run inherits
# one. It starts the supervisor only once this script has proven it ready and said go. Its launcher
# holds the in-flight lock from here on, and the guardian lets go of it at its go.
systemd-run --user --scope --quiet --collect --unit="lab-images-$RUN-guardian.scope" -- setsid bash .lab/guardian.sh "$RUN" -- "$NODE" .lab/supervisor.mjs --run-id "$RUN" --cpu-quota ${limits.cpuQuotaPercent} --memory-max ${limits.memoryMax} --tasks-max ${limits.tasksMax} --wall-seconds ${wallSeconds} --page-size "$PAGE" --evidence ".lab/runs/$RUN.jsonl" --scopes ".lab/runs/$RUN.scopes"${simulation} <&0 8>&- 9>&- &
GPID=$!
READY_BY=$((SECONDS + 10))
until PROOF=$(bash .lab/guardian.sh --verify guardian "$RUN" "$GPID" "$LAB_LOCK_DIR/machine.lock" "$DIR/.lab/lock" $$ "$SSTART" </dev/null 2>&1); do
  if ! kill -0 "$GPID" 2>/dev/null || [ $SECONDS -ge $READY_BY ]; then
    refuse "the lock guardian was not ready: $(printf %s "$PROOF" | tr -d '"\\\\\\n')"
  fi
  sleep 0.1
done
# The go comes last, only once the gate's record of the guardian's verified scope is in place.
put ".lab/runs/.$RUN.guardian-scope.tmp" "$GUARD" "lab-images-$RUN-guardian.scope \${PROOF#* }" || refuse 'cannot write the guardian scope record'
emit '{"t":"guardian","runId":"'"$RUN"'","pid":'"$GPID"',"phase":"ready"}'
put ".lab/runs/.$RUN.go.tmp" ".lab/runs/$RUN.go" "go=$GPID:\${PROOF%% *}" || refuse 'cannot write the go record'
# A signal ends this wait, not the script.
while kill -0 "$GPID" 2>/dev/null; do wait "$GPID"; done
if [ ! -s ".lab/runs/$RUN.guardian-done" ]; then
  emit '{"t":"guardian-lost","runId":"'"$RUN"'","pid":'"$GPID"',"by":"script","reason":"no done record"}'
  release ${GUARDIAN_EXIT.LOST}
fi
CODE=$(sed -n 's/^code=//p' ".lab/runs/$RUN.guardian-done")
release "\${CODE:-${GUARDIAN_EXIT.LOST}}"
`;
}

export function parseLabLine(text) {
  if (!text.startsWith('LAB ')) return null;
  try { return JSON.parse(text.slice(4)); } catch { return null; }
}

// The exit codes of a remote script that refused before it started anything: a busy machine, a
// held checkout, or a worker that cannot run the supervisor.
const REFUSED_BEFORE_START = new Set([70, 75, 98]);

// The run id the controller issued, required wherever a session is judged: the facts' own run ids
// are what is checked against it, never where it comes from.
function issuedRunId(runId) {
  if (!RUN_ID.test(runId ?? '')) throw new TypeError(`a session is judged against the run id the controller issued, not ${JSON.stringify(runId)}`);
  return runId;
}

// Whether a gate's answer proves every scope that gate owns for the run (gateUnits), unit by unit: the
// same number of units, each the one expected at its place, each settled.
function provesEveryScope(answer, runId, gate) {
  const expected = gateUnits(runId, gate);
  return Array.isArray(answer.units) && answer.units.length === expected.length
    && expected.every((unit, index) => answer.units[index]?.unit === unit && answer.units[index]?.state === 'settled');
}

const isHandoff = (fact) => fact.t === 'keeper' && fact.phase === 'handoff';
// What the keeper may still say after the run is released, as it leaves: nothing else of the run may.
const KEEPER_LEAVING = new Set(['left', 'waiting', 'unknown']);
const isAnswer = (fact) => fact.t === 'settled' || fact.t === 'unsettled';
// Who reported a lost guardian: the script, unless the keeper says it did.
const lostBy = (fact) => (fact.by === SETTLE_GATE.KEEPER ? SETTLE_GATE.KEEPER : SETTLE_GATE.SCRIPT);

// Which release gate's answer settles one worker's run, from the facts its session delivered, in the
// order it delivered them, and the run id the controller issued (beads lagrange-images-idhw,
// lagrange-images-1abv). One gate proves all four scopes of the run, the guardian's first, and every
// answer names who ran it (`gate`): the remote script, or the release keeper once it has taken the
// run over (its `handoff`), which it does only once the script is gone without having released the
// run. The answer that counts is the last holder's: the script's when there is no handoff, the
// keeper's after it. It settles the run only when it proves every scope of this run, in order, each
// settled, and the run is released only when that holder says so after it (`released`). An answer of
// the script's before the handoff is the script's, and does not count; one after it comes from a pass
// the script left in flight as it died: it is kept, and neither counts nor conflicts. An answer named
// by any other gate never counts. Which answer came first or last decides nothing else.
// Nothing settles a session whose evidence cannot all be this run's:
// - a fact that names another run id: the session's facts are not this run's alone;
// - two handoffs, or anything of the keeper's gate (an answer, a release, a lost guardian) before a
//   handoff: the keeper runs the gate only once it has taken the run over;
// - after a handoff, the script's release or its report of a lost guardian or keeper; or the script's
//   release before one: the keeper takes over only a run the script is gone without releasing;
// - after the release that counts, any fact of the run but the keeper's as it leaves (`left`, and the
//   `waiting` or `unknown` it may say before): a guardian launched late, a gate pass or another
//   release means that something of the run outlived its release.
// Answers:
// - `lifecycle`: 'normal', 'handoff', 'guardian-lost', or 'contradictory' for such evidence;
// - `conflict`: what made it contradictory, or null;
// - `gate`: the gate whose answer counts (null when contradictory);
// - `settled`: that gate's complete `settled` answer, or null;
// - `released`: that holder's `released` after it, or null;
// - `incomplete`: a `settled` answer of that gate's that does not prove every scope, when none does;
// - `unsettled`: when nothing settled, that gate's last `unsettled` answer, or else the script's
//   last before the handoff;
// - `orphans`: the script's answers after the handoff.
export function settlementOf(facts, {runId} = {}) {
  issuedRunId(runId);
  const foreign = [...new Set(facts.filter((fact) => fact.runId !== undefined && fact.runId !== runId).map((fact) => String(fact.runId)))];
  const own = facts.filter((fact) => fact.runId === runId);
  const handoffs = own.filter(isHandoff);
  const cut = handoffs.length ? own.indexOf(handoffs[0]) : own.length;
  const before = own.slice(0, cut);
  const after = own.slice(cut + 1);
  const keeperSays = (fact) => ((isAnswer(fact) || fact.t === 'released' || fact.t === 'unreleased') && fact.gate === SETTLE_GATE.KEEPER)
    || (fact.t === 'guardian-lost' && lostBy(fact) === SETTLE_GATE.KEEPER);
  const scriptReleased = (fact) => fact.t === 'released' && fact.gate === SETTLE_GATE.SCRIPT;
  const scriptSays = (fact) => scriptReleased(fact) || fact.t === 'keeper-lost' || (fact.t === 'guardian-lost' && lostBy(fact) === SETTLE_GATE.SCRIPT);
  const conflict = foreign.length ? `the session delivered facts of another run (${foreign.join(', ')}) than ${runId}`
    : handoffs.length > 1 ? 'contradictory evidence: the keeper took the run over twice'
    : before.some(keeperSays) ? 'contradictory evidence: the keeper\'s gate answered before it took the run over'
    : handoffs.length && after.some(scriptSays) ? 'contradictory evidence: the script reported on the run after the keeper took it over'
    : handoffs.length && before.some(scriptReleased) ? 'contradictory evidence: the keeper took over a run the script had released'
    : null;
  if (conflict) return {lifecycle: 'contradictory', conflict, gate: null, settled: null, released: null, incomplete: null, unsettled: null, orphans: []};
  const handoff = handoffs.length === 1;
  const gate = handoff ? SETTLE_GATE.KEEPER : SETTLE_GATE.SCRIPT;
  const span = handoff ? after : own;
  const answers = span.filter((fact) => isAnswer(fact) && fact.gate === gate);
  const said = answers.filter((fact) => fact.t === 'settled');
  const settled = said.find((answer) => provesEveryScope(answer, runId, gate)) ?? null;
  const released = settled ? span.slice(span.indexOf(settled) + 1).find((fact) => fact.t === 'released' && fact.gate === gate) ?? null : null;
  const late = released ? own.slice(own.indexOf(released) + 1).find((fact) => !(fact.t === 'keeper' && KEEPER_LEAVING.has(fact.phase))) : null;
  if (late) {
    return {lifecycle: 'contradictory', conflict: `contradictory evidence: the run went on after its release (${[late.t, late.phase].filter(Boolean).join(' ')})`,
      gate: null, settled: null, released: null, incomplete: null, unsettled: null, orphans: []};
  }
  const lastHeld = (list) => (list.some((fact) => fact.t === 'settled') ? null : list.filter((fact) => fact.t === 'unsettled').at(-1) ?? null);
  const scriptBefore = handoff ? before.filter((fact) => isAnswer(fact) && fact.gate === SETTLE_GATE.SCRIPT) : [];
  const lost = own.some((fact) => fact.t === 'guardian-lost');
  return {lifecycle: lost ? 'guardian-lost' : handoff ? 'handoff' : 'normal', conflict: null, gate, settled, released,
    incomplete: settled ? null : said[0] ?? null, unsettled: settled ? null : lastHeld(answers) ?? lastHeld(scriptBefore),
    orphans: handoff ? after.filter((fact) => isAnswer(fact) && fact.gate === SETTLE_GATE.SCRIPT) : []};
}

const gateOwner = (gate) => (gate === SETTLE_GATE.KEEPER ? 'the keeper\'s' : 'the script\'s');
const holderName = (gate) => (gate === SETTLE_GATE.KEEPER ? 'the keeper' : 'the script');

// Whether one worker's supervision is confirmed, from the facts its session delivered. The `settled`
// answer that settlementOf names is the only proof that nothing of the run is left: the gate sends
// it once every scope it proves is empty or gone, and only then does its holder release the locks.
// Answers:
// - `clean`: nothing was started; or the run was refused before its keeper was proven ready and that
//   answer came; or that answer came and then its holder's release, the guardian's done record came
//   before it if anything of the run was launched, and the supervisor, if it admitted the run, finished
//   and emptied its scopes itself;
// - `failed`: the supervisor could not empty its scopes, its finished record is missing although the
//   run settled, a gate reported scopes it could not settle and never settled, a gate said settled
//   without proving every scope it owns, the guardian left without its done record or could not write
//   it (in any lifecycle: the gate then stops and settles the run, and whether it did is reported as
//   observed), the guardian's done record came after the settlement or not at all, the keeper could
//   not be proven to hold both locks at the script's release, a release record could not be written,
//   or the evidence is contradictory or names another run (settlementOf);
// - `unconfirmed`: the session ended without that answer, or without its holder's release after it
//   (its transport was lost or cut), so the worker may still hold the run. Its evidence file
//   (`.lab/runs/<run id>.jsonl`) on the worker says how it ended.
// `lifecycle` is settlementOf's, and `firstStop` the first stop the supervisor recorded. `runId` is the
// run id the controller issued.
export function judgeSupervision({facts, sshCode, runId}) {
  const settlement = settlementOf(facts, {runId});
  const {settled, released, unsettled, incomplete, lifecycle, conflict, gate} = settlement;
  const phase = (name) => facts.find((fact) => fact.t === 'supervision' && fact.phase === name) ?? null;
  const started = facts.some((fact) => fact.runId === runId);
  const admission = phase('admission');
  const scope = phase('scope');
  const finished = phase('finished');
  const stopped = facts.find((fact) => fact.t === 'stopped') ?? null;
  const refused = facts.find((fact) => fact.t === 'refused') ?? null;
  const admitted = admission?.outcome === 'headroom-ok';
  const firstStop = stopped && {reason: stopped.reason, detail: stopped.detail, at: stopped.at};
  if (conflict) return {state: 'failed', started, lifecycle, reasons: [conflict], firstStop};
  if (!started) {
    const refusal = facts.find((fact) => fact.t === 'refused' || fact.t === 'error');
    if (refusal && REFUSED_BEFORE_START.has(sshCode)) return {state: 'clean', started: false, reasons: [], firstStop};
    return {state: 'unconfirmed', started: false, reasons: [`no supervision evidence (ssh exit ${sshCode})`], firstStop};
  }
  const own = facts.filter((fact) => fact.runId === runId);
  const guardian = (name) => own.findIndex((fact) => fact.t === 'guardian' && fact.phase === name);
  const failures = [];
  const unitStates = (answer) => (Array.isArray(answer.units) ? answer.units : []).map((unit) => `${unit?.unit} ${unit?.state}`);
  if (finished && finished.empty !== true) failures.push(`the supervisor could not empty its scopes: ${JSON.stringify(finished.scopes ?? null)}`);
  if (sshCode === SUPERVISOR_EXIT.NOT_EMPTY && !failures.length) failures.push('the supervisor exited 77: a scope was not empty');
  // The guardian's done record, in any lifecycle: one it could not write, or none at all. Whether the
  // gate then settled the run is its own answer, below.
  const unrecorded = guardian('unrecorded') !== -1;
  const lost = own.some((fact) => fact.t === 'guardian-lost');
  if (unrecorded || lost) {
    failures.push(`the lock guardian ${unrecorded ? 'could not write' : 'left without'} its done record`);
    if (!settled && !incomplete && !unsettled) failures.push(`the session ended before ${gateOwner(gate)} release gate answered (ssh exit ${sshCode})`);
  } else if (sshCode === GUARDIAN_EXIT.LOST) {
    failures.push('the remote script exited 78: its lock guardian left without its done record');
  } else if (settled && (guardian('go') !== -1 || admission || scope)) {
    const done = guardian('done');
    if (done === -1 || done > own.indexOf(settled)) failures.push(`the lock guardian's done record did not come before ${gateOwner(gate)} release gate settled the run`);
  }
  const keeperLost = own.find((fact) => fact.t === 'keeper-lost');
  if (keeperLost) failures.push(`the keeper could not be proven to hold both locks when the script released the run: ${keeperLost.reason}`);
  else if (sshCode === GUARDIAN_EXIT.KEEPER_LOST) failures.push('the remote script exited 79: its keeper could not be proven to hold both locks');
  const unreleased = own.find((fact) => fact.t === 'unreleased');
  if (unreleased) failures.push(`${holderName(unreleased.gate)} could not write the run's release record`);
  if (incomplete) {
    failures.push(`${gateOwner(incomplete.gate)} release gate said settled without proving every scope of run ${incomplete.runId}: ${unitStates(incomplete).join(', ')}`);
  }
  if (unsettled) {
    const held = [...unitStates(unsettled).filter((each) => !each.endsWith(' settled')), ...(unsettled.record ? [unsettled.record] : [])];
    failures.push(`${gateOwner(unsettled.gate)} release gate could not settle: ${held.join(', ')}`);
  }
  if (settled && admitted && !refused && !finished) failures.push('the supervisor admitted the run and left no finished record');
  if (failures.length) return {state: 'failed', started: true, lifecycle, reasons: failures, firstStop};
  if (!settled) {
    return {state: 'unconfirmed', started: true, lifecycle, reasons: [`the session ended before ${gateOwner(gate)} release gate answered (ssh exit ${sshCode})`], firstStop};
  }
  // The one run released without a release record: refused before its keeper was proven ready.
  const keeperReady = own.some((fact) => fact.t === 'keeper' && fact.phase === 'ready');
  if (!released && (keeperReady || !refused)) {
    return {state: 'unconfirmed', started: true, lifecycle, reasons: [`the session ended before ${holderName(gate)} released the run (ssh exit ${sshCode})`], firstStop};
  }
  return {state: 'clean', started: true, lifecycle, admitted: admitted && Boolean(scope), reasons: [], firstStop};
}

// Folds every worker's session into one verdict with two parts.
//
// Coverage: every dispatched job must report `done` somewhere. A job lost with its worker and not
// re-run to completion elsewhere, a file that exited non-zero without reporting a failure (a crash),
// an error from any worker, or a job never dispatched at all fails it: a missing result is not a
// pass. A worker that never became ready took no jobs, and a lost file that was re-run to completion
// on another worker, are only noted.
//
// Supervision: every worker's judgeSupervision must be `clean`. A stopped run whose gate settled is
// clean: its files are re-run elsewhere. The run is ok only when both parts are.
export function aggregate(sessions, {undispatched = [], runId} = {}) {
  issuedRunId(runId);
  const totals = {};
  const failures = [];
  const problems = [];
  const notes = [];
  const fileMs = {};
  const supervision = {};
  const doneAnywhere = new Set();
  for (const {facts} of sessions) for (const fact of facts) if (fact.t === 'done') doneAnywhere.add(fact.id);
  for (const {name, facts, dispatched = [], sshCode} of sessions) {
    const done = new Map();
    const failedFiles = new Set();
    let ready = false;
    for (const fact of facts) {
      if (fact.t === 'summary') {
        totals[fact.lane] ??= {};
        totals[fact.lane][fact.key] = (totals[fact.lane][fact.key] ?? 0) + (fact.key === 'duration_ms' ? 0 : fact.value);
      } else if (fact.t === 'result') {
        if (fact.status === 'fail') {
          failures.push({worker: name, ...fact});
          if (fact.file) failedFiles.add(`${fact.lane}\u0000${relativeTestPath(fact.file)}`);
        }
        // Sweeps are counted by name: node reports a file with no matching test as one empty
        // entry, so the recovery lane's raw `tests` count mostly counts files, not sweeps.
        if (fact.nesting === 0 && typeof fact.name === 'string' && fact.name.startsWith(SWEEP_MARKER)) {
          totals[fact.lane] ??= {};
          totals[fact.lane].sweeps = (totals[fact.lane].sweeps ?? 0) + 1;
        }
      } else if (fact.t === 'done') {
        done.set(fact.id, fact);
        if (Number.isFinite(fact.ms)) {
          fileMs[fact.lane] ??= {};
          fileMs[fact.lane][fact.file] = {ms: fact.ms, worker: name};
        }
      } else if (fact.t === 'ready') {
        ready = true;
      } else if (fact.t === 'error') {
        problems.push(`${name}: ${fact.reason}`);
      } else if (fact.t === 'refused') {
        // A worker refused before it took any file (a busy machine, no thermal headroom, no scope):
        // its files run elsewhere, and a file nobody runs fails the run below.
        notes.push(`${name}: refused the run: ${fact.reason}`);
      } else if (fact.t === 'stopped') {
        notes.push(`${name}: stopped by its supervisor: ${fact.reason} (${fact.detail})`);
      }
    }
    supervision[name] = judgeSupervision({facts, sshCode, runId});
    if (supervision[name].lifecycle === 'handoff') {
      notes.push(`${name}: the remote script was lost; its release keeper took the run over${supervision[name].state === 'clean' ? ' and settled it' : ''}`);
    }
    if (!ready && dispatched.length === 0) notes.push(`${name}: never became ready (ssh exit ${sshCode}); it took no files`);
    for (const job of dispatched) {
      const fact = done.get(job.id);
      if (!fact && doneAnywhere.has(job.id)) notes.push(`${name}: [${job.lane}] ${job.file} was lost when the worker dropped (ssh exit ${sshCode}) and re-run on another worker`);
      else if (!fact) problems.push(`${name}: [${job.lane}] ${job.file} never finished (ssh exit ${sshCode})`);
      else if (fact.code !== 0 && !failedFiles.has(`${job.lane}\u0000${job.file}`)) {
        problems.push(`${name}: [${job.lane}] ${job.file} exited ${fact.code} without a reported failure${fact.stderr ? `: ${fact.stderr.split('\n').slice(-3).join(' | ')}` : ''}`);
      }
    }
  }
  if (undispatched.length) problems.push(`${undispatched.length} file(s) were never dispatched: no worker was left to run them`);
  const fail = Object.values(totals).reduce((sum, lane) => sum + (lane.fail ?? 0) + (lane.cancelled ?? 0), 0);
  const coverageOk = problems.length === 0 && fail === 0 && failures.length === 0;
  const states = Object.values(supervision).map((each) => each.state);
  const supervisionState = states.includes('failed') ? 'failed' : states.includes('unconfirmed') ? 'unconfirmed' : 'clean';
  return {totals, failures, problems, notes, fileMs,
    coverage: {ok: coverageOk},
    supervision: {state: supervisionState, ok: supervisionState === 'clean', workers: supervision},
    ok: coverageOk && supervisionState === 'clean'};
}

function relativeTestPath(file) {
  const at = file.lastIndexOf('/test/');
  return at === -1 ? file : file.slice(at + 1);
}

// Timings are stored in controller-milliseconds (a worker's wall time divided by its relative
// speed) and smoothed, so plans improve run over run without one noisy run dominating.
export function recordTimings(timings, fileMs, workersByName) {
  const next = structuredClone(timings);
  for (const [lane, entries] of Object.entries(fileMs)) {
    next[lane] ??= {};
    for (const [file, {ms, worker: name}] of Object.entries(entries)) {
      const worker = workersByName.get(name);
      const normalized = ms / (worker?.speed ?? 1);
      const previous = next[lane][file];
      next[lane][file] = Math.round(Number.isFinite(previous) ? previous * 0.5 + normalized * 0.5 : normalized);
    }
  }
  return next;
}

// A worker's speed, learned from its own run: for every file it ran that already had a stored
// timing of at least MIN_LEARNING_COST_MS (smaller files are dominated by process start-up), the
// ratio of its measured time to that stored reference time; the median of those ratios, smoothed
// with the previous estimate. Fewer than MIN_LEARNING_SAMPLES usable files leaves the estimate
// alone. Learning runs against the timings as they were BEFORE this run, and `recordTimings` then
// normalizes this run's times with the updated speeds, so the two stay on one reference scale: a
// worker whose measurements agree with the stored times keeps its factor, and the stored times keep
// their median.
const MIN_LEARNING_COST_MS = 1000;
const MIN_LEARNING_SAMPLES = 3;

export function learnSpeeds(speeds, timings, fileMs, {now = new Date().toISOString()} = {}) {
  const ratios = new Map();
  for (const [lane, entries] of Object.entries(fileMs)) {
    for (const [file, {ms, worker}] of Object.entries(entries)) {
      const reference = timings[lane]?.[file];
      if (!Number.isFinite(reference) || reference < MIN_LEARNING_COST_MS || !Number.isFinite(ms) || ms <= 0) continue;
      if (!ratios.has(worker)) ratios.set(worker, []);
      ratios.get(worker).push(ms / reference);
    }
  }
  const next = structuredClone(speeds);
  for (const [worker, list] of ratios) {
    if (list.length < MIN_LEARNING_SAMPLES) continue;
    const sorted = [...list].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const observed = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    const previous = next[worker]?.factor;
    const factor = Number.isFinite(previous) && previous > 0 ? previous * 0.5 + observed * 0.5 : observed;
    next[worker] = {factor: Math.round(factor * 1000) / 1000, observed: Math.round(observed * 1000) / 1000, samples: list.length, updatedAt: now};
  }
  return next;
}

// What one run teaches: speeds learned against the timings as they stood BEFORE the run, then this
// run's times normalized with those updated speeds. The order matters — normalizing with the old
// speed would write a slow worker's inflated times into the reference and teach every later plan
// the wrong costs.
export function updateLearning({speeds, timings, fileMs, workers, now}) {
  const nextSpeeds = learnSpeeds(speeds, timings, fileMs, now === undefined ? {} : {now});
  const byName = new Map(workers.map((worker) => [worker.name, {...worker, speed: nextSpeeds[worker.name]?.factor ?? worker.speed}]));
  return {speeds: nextSpeeds, timings: recordTimings(timings, fileMs, byName)};
}

// --- effects ---------------------------------------------------------------------------------

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const git = (args, options = {}) => execFileSync('git', args, {cwd: REPO, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options}).trim();

// HEAD plus the working tree, as a tree object, through a throwaway index.
function snapshotTree() {
  const index = join(tmpdir(), `lagrange-images-lab-index-${process.pid}`);
  const env = {...process.env, GIT_INDEX_FILE: index};
  try {
    git(['read-tree', 'HEAD'], {env});
    git(['add', '-A'], {env});
    // A worktree's node_modules is often a symlink, which `node_modules/` in .gitignore does not
    // match; it must never ship.
    git(['rm', '-r', '--cached', '--quiet', '--ignore-unmatch', 'node_modules'], {env});
    const tree = git(['write-tree'], {env});
    const headTree = git(['rev-parse', 'HEAD^{tree}']);
    return {tree, head: git(['rev-parse', 'HEAD']), dirty: tree !== headTree};
  } finally {
    rm(index, {force: true}).catch(() => {});
  }
}

function listTestFiles(tree) {
  return git(['ls-tree', '-r', '--name-only', tree]).split('\n').filter(Boolean).filter(isDefaultTestFile).sort();
}

function listSweepFiles(tree) {
  let out = '';
  try { out = git(['grep', '-l', '-F', SWEEP_MARKER, tree, '--', 'test']); } catch (error) { if (error.status !== 1) throw error; }
  return out.split('\n').filter(Boolean).map((line) => line.slice(line.indexOf(':') + 1));
}

function sshArgs(target, command) {
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=30', target, command];
}

async function probeWorkers(inventory) {
  const entries = Object.values(inventory?.nodes ?? {}).filter((node) => SAFE_SSH.test(node.ssh ?? ''));
  const results = await Promise.all(entries.map((node) => new Promise((done) => {
    const child = spawn('ssh', sshArgs(node.ssh, 'nproc'), {stdio: ['ignore', 'pipe', 'pipe']});
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => {
      clearTimeout(timer);
      const cores = Number.parseInt(out.trim(), 10);
      done([node.name, code === 0 && Number.isInteger(cores)
        ? {reachable: true, cores}
        : {reachable: false, reason: err.trim().split('\n').at(-1) || `ssh exit ${code}`}]);
    });
  })));
  return Object.fromEntries(results);
}

// One worker's session: the snapshot first, then job commands as the scheduler releases them.
function openSession(worker, {tarBuffer, remote, onFact, onClose}) {
  const script = renderRemoteScript({dir: worker.dir, nodeBinDir: worker.nodeBinDir, limits: worker.limits, ...remote});
  const encoded = Buffer.from(script, 'utf8').toString('base64');
  const ssh = spawn('ssh', sshArgs(worker.ssh, `bash -c "$(printf %s ${encoded} | base64 -d)"`), {stdio: ['pipe', 'pipe', 'pipe']});
  const facts = [];
  let buffer = '';
  let stderr = '';
  let ended = false;
  ssh.stdin.on('error', () => {});
  ssh.stdin.write(`TAR ${tarBuffer.length}\n`);
  ssh.stdin.write(tarBuffer);
  ssh.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const fact = parseLabLine(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (fact) { facts.push(fact); onFact(worker.name, fact); }
    }
  });
  ssh.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  ssh.on('close', (code) => onClose(worker.name, code, stderr));
  return {
    facts,
    send(job) { ssh.stdin.write(`${JSON.stringify({run: {id: job.id, lane: job.lane, file: job.file}})}\n`); },
    end() { if (ended) return; ended = true; ssh.stdin.write('{"end":true}\n'); ssh.stdin.end(); },
    get ended() { return ended; },
    kill() { ssh.kill('SIGKILL'); },
  };
}

// Drives the scheduler from the sessions' facts until every session has closed.
function runSessions({workers, jobs, tarBuffer, remote, timeoutMs, startWaitMs = 20_000, log}) {
  return new Promise((finish) => {
    const scheduler = new LabScheduler(jobs, workers);
    const started = Date.now();
    const sessions = new Map();
    const dispatched = new Map(workers.map((worker) => [worker.name, []]));
    const finishedAt = new Map();
    const sshCodes = new Map();
    const open = new Set(workers.map((worker) => worker.name));
    let startTimer = null;
    const send = (name, list) => {
      for (const job of list) {
        dispatched.get(name).push(job);
        sessions.get(name).send(job);
      }
    };
    const beginIfDue = () => {
      if (scheduler.started) return;
      const alive = [...scheduler.workers.values()].filter((state) => state.alive);
      if (alive.length && alive.every((state) => state.ready)) begin();
    };
    const begin = () => {
      if (scheduler.started) return;
      clearTimeout(startTimer);
      for (const [name, list] of scheduler.start()) send(name, list);
      settle();
    };
    // Once the queue is empty and nothing is in flight anywhere, every worker is told to finish and a
    // worker that never became ready is not waited for. Idle workers stay connected until then,
    // because a worker that drops puts its files back on the queue.
    const settle = () => {
      if (!scheduler.started || scheduler.remaining > 0 || scheduler.inFlight > 0) return;
      for (const [name, state] of scheduler.workers) {
        const session = sessions.get(name);
        if (!state.alive || !session || session.ended) continue;
        if (!state.ready) { session.kill(); continue; }
        session.end();
      }
    };
    const onFact = (name, fact) => {
      const at = `${String(Math.round((Date.now() - started) / 1000)).padStart(4)}s`;
      if (fact.t === 'ready') {
        log(`${at} ${name.padEnd(16)} ready`);
        send(name, scheduler.markReady(name));
        if (!scheduler.started && !startTimer) startTimer = setTimeout(begin, startWaitMs);
        beginIfDue();
      } else if (fact.t === 'done') {
        // A worker's finish is its last completed file, not its session's end: idle workers stay
        // connected until nothing is in flight anywhere (see `settle`).
        finishedAt.set(name, Date.now() - started);
        send(name, scheduler.complete(name, fact.id));
        settle();
      } else if (fact.t === 'phase' && fact.phase === 'npm-ci') {
        log(`${at} ${name.padEnd(16)} npm ci`);
      } else if (fact.t === 'error') {
        log(`${at} ${name.padEnd(16)} ERROR ${fact.reason}`);
      } else if (fact.t === 'refused') {
        log(`${at} ${name.padEnd(16)} REFUSED ${fact.reason}`);
      } else if (fact.t === 'stopped') {
        log(`${at} ${name.padEnd(16)} STOPPED ${fact.reason}: ${fact.detail}`);
      } else if (fact.t === 'unsettled') {
        log(`${at} ${name.padEnd(16)} HELD (${fact.gate} gate) ${fact.units?.filter((unit) => unit.state !== 'settled').map((unit) => `${unit.unit} ${unit.state}`).join(', ')}`);
      } else if (fact.t === 'supervision' && fact.phase === 'admission') {
        log(`${at} ${name.padEnd(16)} thermal ${fact.outcome} cpu ${fact.reading?.cpu ?? '-'} nvme ${fact.reading?.nvme ?? '-'}`);
      } else if (fact.t === 'result' && fact.status === 'fail') {
        log(`${at} ${name.padEnd(16)} not ok ${fact.name}`);
      }
    };
    const onClose = (name, code, stderr) => {
      open.delete(name);
      sshCodes.set(name, code);
      const lost = scheduler.drop(name);
      if (lost.length || (code !== 0 && code !== null)) {
        log(`     ${name.padEnd(16)} closed (ssh exit ${code})${lost.length ? `, ${lost.length} file(s) lost` : ''}${stderr.trim() ? `: ${stderr.trim().split('\n').slice(-2).join(' | ')}` : ''}`);
      }
      if (lost.length && scheduler.started) {
        const {requeued, abandoned} = scheduler.requeue(lost);
        if (requeued.length) log(`     ${name.padEnd(16)} ${requeued.length} file(s) put back on the queue`);
        if (abandoned.length) log(`     ${name.padEnd(16)} ${abandoned.length} file(s) lost a second time, not retried`);
        for (const [target, list] of scheduler.fillAll()) send(target, list);
      }
      beginIfDue();
      settle();
      if (open.size === 0) {
        clearTimeout(timer);
        clearTimeout(startTimer);
        finish({
          sessions: workers.map((worker) => ({
            name: worker.name, facts: sessions.get(worker.name).facts, dispatched: dispatched.get(worker.name),
            finishedMs: finishedAt.get(worker.name) ?? null, sshCode: sshCodes.get(worker.name) ?? null,
          })),
          undispatched: [...scheduler.queue],
          wallMs: Date.now() - started,
        });
      }
    };
    const timer = setTimeout(() => {
      log(`     timed out after ${Math.round(timeoutMs / 1000)}s`);
      for (const session of sessions.values()) session.kill();
    }, timeoutMs);
    for (const worker of workers) sessions.set(worker.name, openSession(worker, {tarBuffer, remote, onFact, onClose}));
  });
}

// One worker's supervision, from its facts and the run id the controller issued, for the receipt: how
// it was admitted, the scope and the limits the kernel applied, the first stop, how the scopes emptied,
// and, kept apart:
// - the physical cleanup: the settlement that counts (settlementOf; none for contradictory evidence,
//   and `conflict` says why), whose gate gave it and when;
// - the records: the guardian's done record, the release record, and a lost guardian or keeper;
// - what the session showed: the transport's exit (`sshCode`, when the controller knows it), how many
//   facts it delivered, and the last of them, where the stream ended;
// and every answer of either gate, in order, the script's after a handoff marked as orphaned.
export function summarizeSupervision(facts, {runId, sshCode = null} = {}) {
  const phase = (name) => facts.find((fact) => fact.t === 'supervision' && fact.phase === name) ?? null;
  const admission = phase('admission');
  const scope = phase('scope');
  const finished = phase('finished');
  const stopped = facts.find((fact) => fact.t === 'stopped') ?? null;
  const refused = facts.find((fact) => fact.t === 'refused') ?? null;
  const {lifecycle, conflict, settled, released, orphans} = settlementOf(facts, {runId});
  const own = facts.filter((fact) => fact.runId === runId);
  const guardian = (name) => own.find((fact) => fact.t === 'guardian' && fact.phase === name) ?? null;
  const handoff = own.find(isHandoff) ?? null;
  const unreleased = own.find((fact) => fact.t === 'unreleased') ?? null;
  const last = facts.at(-1) ?? null;
  return {
    runId,
    lifecycle,
    conflict,
    records: {
      done: guardian('done') ? {code: guardian('done').code} : guardian('unrecorded') ? 'unrecorded' : null,
      released: released ? {gate: released.gate} : unreleased ? {unreleased: unreleased.gate} : null,
      handoff: handoff && {script: handoff.script ?? null, record: handoff.record ?? 'rewritten'},
      guardianLost: own.filter((fact) => fact.t === 'guardian-lost').map(lostBy),
      keeperLost: own.find((fact) => fact.t === 'keeper-lost')?.reason ?? null,
    },
    stream: {sshCode, facts: facts.length, last: last && {t: last.t ?? null, phase: last.phase ?? null, gate: last.gate ?? null}},
    admission: admission && {outcome: admission.outcome, reading: admission.reading, simulated: admission.simulated},
    scope: scope && {unit: scope.unit, cgroup: scope.cgroup, limits: scope.limits, observed: scope.observed, expected: scope.expected},
    refused: refused?.reason ?? null,
    stop: stopped && {reason: stopped.reason, detail: stopped.detail, at: stopped.at, reading: stopped.reading ?? null},
    readings: facts.filter((fact) => fact.t === 'thermal').length,
    finished: finished && {driverCode: finished.driverCode, samples: finished.samples, peak: finished.peak, empty: finished.empty,
      kills: finished.kills, waitedMs: finished.waitedMs, scopes: finished.scopes ?? null},
    settled: settled && {gate: settled.gate, at: settled.at, units: settled.units.map(({unit, systemd, cgroups}) => ({unit, systemd, cgroups}))},
    gates: facts.filter(isAnswer).map((fact) => ({t: fact.t, gate: fact.gate ?? null, runId: fact.runId ?? null, at: fact.at, ...(orphans.includes(fact) ? {orphan: true} : {})})),
  };
}

// The thermal owner, read from the Lagrange checkout lab.json names: its source, digest and revision.
function readThermalOwner(config) {
  const path = config.thermalOwner;
  if (typeof path !== 'string' || !path.endsWith('/scripts/checks/wait-for-thermal-headroom.js')) {
    throw new Error('lab runs are supervised: set "thermalOwner" in ~/.config/lagrange-images/lab.json to a Lagrange checkout\'s scripts/checks/wait-for-thermal-headroom.js');
  }
  const source = readFileSync(path, 'utf8');
  const repo = dirname(dirname(dirname(path)));
  const revision = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
  const dirty = execFileSync('git', ['-C', repo, 'status', '--porcelain', '--', 'scripts/checks/wait-for-thermal-headroom.js'], {encoding: 'utf8'}).trim() !== '';
  return {source, path, sha256: createHash('sha256').update(source).digest('hex'), revision, dirty};
}

function holderText(value, fallback) {
  return HOLDER_TEXT.test(value ?? '') ? value : fallback;
}

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`cannot read ${path}: ${error.message}`);
  }
}

function parseArgs(argv) {
  const options = {lanes: Object.keys(LANES), only: null, exclude: [], dryRun: false, receipt: null, files: [], timeoutMs: 30 * 60_000};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => { const next = argv[index += 1]; if (next === undefined) throw new Error(`${arg} needs a value`); return next; };
    if (arg === '--lanes') options.lanes = value().split(',').filter(Boolean);
    else if (arg === '--nodes') options.only = value().split(',').filter(Boolean);
    else if (arg === '--exclude') options.exclude = value().split(',').filter(Boolean);
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--receipt') options.receipt = value();
    else if (arg === '--timeout-minutes') options.timeoutMs = Number(value()) * 60_000;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else options.files.push(arg.replace(/^\.\//, ''));
  }
  for (const lane of options.lanes) if (!LANES[lane]) throw new Error(`unknown lane ${lane}; lanes are ${Object.keys(LANES).join(', ')}`);
  return options;
}

const HELP = `usage: node scripts/lab-suite.mjs [test files...] [--lanes fast,recovery] [--nodes a,b]
                                 [--exclude a,b] [--dry-run] [--receipt path] [--timeout-minutes n]
Runs the CI lanes across the Lagrange lab workers. See docs/runbook.md, "Running the suite on the lab".`;

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) { process.stdout.write(`${HELP}\n`); return 0; }
  const labHome = process.env.LAGRANGE_LAB_HOME ?? join(homedir(), '.config', 'lagrange', 'lab');
  const inventory = await readJson(join(labHome, 'inventory.json'), null);
  if (!inventory) throw new Error(`no Lagrange lab inventory at ${labHome}/inventory.json (see the Lagrange repository's docs/development/home-lab.md)`);
  const configPath = process.env.LAGRANGE_IMAGES_LAB_CONFIG ?? join(homedir(), '.config', 'lagrange-images', 'lab.json');
  const config = await readJson(configPath, {});
  const cacheDir = join(homedir(), '.cache', 'lagrange-images');
  const timingsPath = join(cacheDir, 'lab-timings.json');
  const timings = await readJson(timingsPath, {});
  const speedsPath = join(cacheDir, 'lab-speeds.json');
  const speeds = await readJson(speedsPath, {});

  const snapshot = snapshotTree();
  let files = listTestFiles(snapshot.tree);
  if (options.files.length) {
    const unknown = options.files.filter((file) => !files.includes(file));
    if (unknown.length) throw new Error(`not test files in this tree: ${unknown.join(', ')}`);
    files = options.files;
  }
  const sweepFiles = listSweepFiles(snapshot.tree);
  const jobs = buildJobs({files, lanes: options.lanes, sweepFiles});

  const probes = await probeWorkers(inventory);
  const {workers, skipped} = selectWorkers(inventory, config, probes, {only: options.only, exclude: options.exclude, speeds});
  for (const {name, reason} of skipped) process.stdout.write(`skip  ${name}: ${reason}\n`);
  if (workers.length === 0) throw new Error('no usable lab workers');
  const costed = costJobs(jobs, timings);
  const prediction = simulateSchedule(costed, workers);
  process.stdout.write(`tree  ${snapshot.tree}${snapshot.dirty ? ` (HEAD ${snapshot.head.slice(0, 12)} + working tree)` : ` (HEAD ${snapshot.head.slice(0, 12)})`}\n`);
  process.stdout.write(`jobs  ${costed.length} (${options.lanes.map((lane) => `${lane} ${costed.filter((job) => job.lane === lane).length}`).join(', ')}), predicted ${Math.round(prediction.makespanMs / 1000)}s\n`);
  for (const worker of workers) {
    const predicted = prediction.workers[worker.name];
    process.stdout.write(`plan  ${worker.name.padEnd(16)} slots ${String(worker.slots).padStart(2)}  speed ${worker.speed.toFixed(2)} (${worker.speedSource})  ~${predicted.jobs} files  est ${Math.round(predicted.finishMs / 1000)}s  ${worker.dir}  limits cpu ${worker.limits.cpuQuotaPercent}% mem ${worker.limits.memoryMax} tasks ${worker.limits.tasksMax}\n`);
  }
  const thermalOwner = readThermalOwner(config);
  process.stdout.write(`therm ${thermalOwner.path} sha256 ${thermalOwner.sha256.slice(0, 16)} (Lagrange ${thermalOwner.revision.slice(0, 12)}${thermalOwner.dirty ? ', modified' : ''})\n`);
  if (options.dryRun) return 0;

  const tarBuffer = execFileSync('git', ['archive', '--format=tar', snapshot.tree], {cwd: REPO, maxBuffer: 1024 * 1024 * 1024});
  const runId = randomBytes(6).toString('hex');
  const remote = {
    runId,
    driverSource: git(['show', `${snapshot.tree}:scripts/lab-suite-worker.mjs`]),
    sessionSource: git(['show', `${snapshot.tree}:scripts/lab-session.mjs`]),
    supervisorSource: git(['show', `${snapshot.tree}:scripts/lab-supervisor.mjs`]),
    guardianSource: git(['show', `${snapshot.tree}:scripts/lab-guardian.sh`]),
    thermalOwnerSource: thermalOwner.source,
    // The worker's own wall limit outlasts the controller's timeout, which ends the sessions first.
    wallSeconds: Math.ceil(options.timeoutMs / 1000) + 120,
    holder: {
      agent: holderText(process.env.LAGRANGE_LAB_AGENT, `lagrange-images:${process.pid}`),
      controller: holderText(hostname(), 'controller'),
      purpose: `test:${options.lanes.join('+')}`,
      sha: snapshot.head,
      expectedMinutes: Math.max(1, Math.ceil(prediction.makespanMs / 60_000)),
    },
  };
  process.stdout.write(`run   ${runId} (scope lab-images-${runId}.scope on each worker)\n`);
  const run = await runSessions({
    workers, jobs: costed, tarBuffer, remote, timeoutMs: options.timeoutMs,
    log: (text) => process.stdout.write(`${text}\n`),
  });
  const verdict = aggregate(run.sessions, {undispatched: run.undispatched, runId});

  await mkdir(cacheDir, {recursive: true});
  const learned = updateLearning({speeds, timings, fileMs: verdict.fileMs, workers});
  await writeFile(speedsPath, `${JSON.stringify(learned.speeds, null, 1)}\n`);
  await writeFile(timingsPath, `${JSON.stringify(learned.timings, null, 1)}\n`);
  const receipt = {
    format: 'lagrange-images-lab-receipt/v6', tree: snapshot.tree, head: snapshot.head, dirty: snapshot.dirty,
    lanes: options.lanes, files: options.files.length ? files : 'default', startedAt: new Date(Date.now() - run.wallMs).toISOString(),
    wallMs: run.wallMs, predictedMs: prediction.makespanMs,
    workers: run.sessions.map(({name, dispatched, finishedMs}) => {
      const worker = workers.find((entry) => entry.name === name);
      return {
        name, slots: worker.slots, speed: worker.speed, speedSource: worker.speedSource,
        learnedSpeed: learned.speeds[name]?.factor ?? null,
        files: dispatched.length, predictedFiles: prediction.workers[name].jobs,
        estimatedMs: prediction.workers[name].finishMs, actualMs: finishedMs,
      };
    }),
    // Every file's measured wall time on the worker that ran it, longest first: the evidence for
    // why a run took as long as it did.
    fileTimes: Object.entries(verdict.fileMs).flatMap(([lane, entries]) => Object.entries(entries)
      .map(([file, {ms, worker}]) => ({lane, file, worker, ms}))).sort((x, y) => y.ms - x.ms),
    // Each worker's admission, scope, limits, first stop and release; every reading is in the
    // `.thermal.jsonl` file beside the receipt.
    supervision: {
      runId,
      thermalOwner: {path: thermalOwner.path, sha256: thermalOwner.sha256, revision: thermalOwner.revision, dirty: thermalOwner.dirty},
      state: verdict.supervision.state,
      workers: Object.fromEntries(run.sessions.map(({name, facts, sshCode}) => [name, {...summarizeSupervision(facts, {runId, sshCode}), verdict: verdict.supervision.workers[name]}])),
    },
    coverage: verdict.coverage,
    totals: verdict.totals, problems: verdict.problems, notes: verdict.notes,
    failures: verdict.failures.map(({worker, lane, file, name, error}) => ({worker, lane, file: file && relativeTestPath(file), name, error})),
    ok: verdict.ok,
  };
  const receiptPath = options.receipt ?? join(cacheDir, 'lab-receipts', `${receipt.startedAt.replace(/[:.]/g, '-')}.json`);
  await mkdir(dirname(receiptPath), {recursive: true});
  await writeFile(receiptPath, `${JSON.stringify(receipt, null, 1)}\n`);
  const supervisionFacts = run.sessions.flatMap(({name, facts}) => facts
    .filter((fact) => ['supervision', 'thermal', 'stopped', 'refused', 'emptied', 'settled', 'unsettled', 'guardian', 'guardian-lost'].includes(fact.t))
    .map((fact) => JSON.stringify({worker: name, ...fact})));
  await writeFile(receiptPath.replace(/\.json$/, '') + '.thermal.jsonl', supervisionFacts.length ? `${supervisionFacts.join('\n')}\n` : '');

  for (const failure of receipt.failures) {
    process.stdout.write(`FAIL  [${failure.lane}] ${failure.file ?? '?'} :: ${failure.name}\n      ${(failure.error?.message ?? '').split('\n').slice(0, 4).join('\n      ')}\n`);
  }
  for (const problem of verdict.problems) process.stdout.write(`PROBLEM ${problem}\n`);
  for (const [name, judged] of Object.entries(verdict.supervision.workers)) {
    if (judged.state !== 'clean') process.stdout.write(`SUPERVISION ${name}: ${judged.state}: ${judged.reasons.join('; ')}\n`);
  }
  for (const note of verdict.notes) process.stdout.write(`note  ${note}\n`);
  for (const entry of receipt.workers) {
    const seconds = (ms) => (ms === null ? '   -' : String(Math.round(ms / 1000)).padStart(4));
    process.stdout.write(`time  ${entry.name.padEnd(16)} files ${String(entry.files).padStart(3)} (est ${String(entry.predictedFiles).padStart(3)})  finished ${seconds(entry.actualMs)}s (est ${seconds(entry.estimatedMs)}s)  speed ${entry.speed.toFixed(2)} (${entry.speedSource}) -> ${entry.learnedSpeed?.toFixed(2) ?? 'unchanged'}\n`);
  }
  for (const [lane, counts] of Object.entries(verdict.totals)) {
    const sweeps = lane === 'recovery' ? ` (sweeps ${counts.sweeps ?? 0})` : '';
    process.stdout.write(`# lane ${lane}: tests ${counts.tests ?? 0}${sweeps} pass ${counts.pass ?? 0} fail ${counts.fail ?? 0} cancelled ${counts.cancelled ?? 0} skipped ${counts.skipped ?? 0} todo ${counts.todo ?? 0}\n`);
  }
  const fail = Object.values(verdict.totals).reduce((sum, lane) => sum + (lane.fail ?? 0), 0);
  process.stdout.write(`# coverage ${verdict.coverage.ok ? 'ok' : 'failed'}\n# supervision ${verdict.supervision.state}\n`);
  process.stdout.write(`# fail ${fail}\n# wall ${Math.round(run.wallMs / 1000)}s (predicted ${Math.round(prediction.makespanMs / 1000)}s)\n# receipt ${receiptPath}\nEXIT=${verdict.ok ? 0 : 1}\n`);
  return verdict.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`lab-suite: ${error.message}\n`);
    process.exitCode = 2;
  });
}

export {main};
