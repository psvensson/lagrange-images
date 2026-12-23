import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readdir} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {
  LANES,
  LabScheduler,
  aggregate,
  buildJobs,
  costJobs,
  isDefaultTestFile,
  learnSpeeds,
  parseLabLine,
  recordTimings,
  renderRemoteScript,
  selectWorkers,
  judgeSupervision,
  settlementOf,
  summarizeSupervision,
  simulateSchedule,
  updateLearning,
} from '../scripts/lab-suite.mjs';
import labSuiteReporter from '../scripts/lab-suite-reporter.mjs';
import {LANE_FLAGS, parseCommand} from '../scripts/lab-suite-worker.mjs';
import {createFrameReader} from '../scripts/lab-session.mjs';
import {GUARDIAN_EXIT, KEEPER_LIMITS, SUPERVISOR_EXIT, readRunRecord, runUnits, runUnitsWithGuardian} from '../scripts/lab-supervisor.mjs';

// The lab fan-out (scripts/lab-suite.mjs). These proofs cover its pure parts: which files node
// would run, which workers qualify, how files are shared out, the program a worker runs, how the
// workers' reports are folded into one verdict, and the reporter's output. The effects (ssh, git
// archive) are proved by running it; its receipts are recorded on the Bead.

test('the default test-file set matches node:test, including the name trap the script avoids', () => {
  for (const path of ['test/a.test.js', 'test/support/helper.js', 'test/x.mjs', 'lib/a.test.mjs', 'src/foo-test.js',
    'src/foo_test.cjs', 'src/test-foo.js', 'src/test.js', 'scripts/lab-test.mjs']) {
    assert.equal(isDefaultTestFile(path), true, path);
  }
  for (const path of ['src/a.js', 'test/fixtures/data.json', 'node_modules/x/test/a.js', 'scripts/lab-suite.mjs', 'src/latest.js', 'src/contest.js']) {
    assert.equal(isDefaultTestFile(path), false, path);
  }
});

test('no script in scripts/ is picked up by node --test as a test file', async () => {
  // `npm test` runs node's default file set; a script matching it would be EXECUTED as a test in
  // every lane. scripts/lab-suite.mjs was first written as lab-test.mjs, which matches `*-test.*`.
  const names = await readdir(new URL('../scripts/', import.meta.url));
  assert.deepEqual(names.filter((name) => isDefaultTestFile(`scripts/${name}`)), []);
});

const INVENTORY = Object.freeze({
  controller: {testCapability: {bootId: 'boot-controller', cpuSampleMs: 100}},
  nodes: {
    fast: {name: 'fast', ssh: 'peter@10.0.0.1', os: 'linux', roles: ['runner'], testCapability: {bootId: 'b1', cores: 12, cpuSampleMs: 150, nodePath: '/home/peter/.nvm/versions/node/v22/bin/node'}},
    slow: {name: 'slow', ssh: 'peter@10.0.0.2', os: 'linux', roles: ['runner', 'harness'], testCapability: {bootId: 'b2', cores: 4, cpuSampleMs: 300}},
    self: {name: 'self', ssh: 'peter@10.0.0.3', os: 'linux', roles: ['runner'], testCapability: {bootId: 'boot-controller', cores: 20}},
    mac: {name: 'mac', ssh: 'peter@mac', os: 'macos', roles: ['runner'], testCapability: {bootId: 'b4'}},
    harnessOnly: {name: 'harnessOnly', ssh: 'peter@10.0.0.5', os: 'linux', roles: ['harness'], testCapability: {bootId: 'b5'}},
    gone: {name: 'gone', ssh: 'peter@10.0.0.6', os: 'linux', roles: ['runner'], testCapability: {bootId: 'b6'}},
    hostile: {name: 'hostile', ssh: 'peter@x; rm -rf ~', os: 'linux', roles: ['runner'], testCapability: {bootId: 'b7'}},
  },
});

test('workers are reachable linux runners other than the controller, with this repository\'s own settings', () => {
  const probes = {fast: {reachable: true, cores: 12}, slow: {reachable: true, cores: 4}, gone: {reachable: false, reason: 'No route to host'}};
  const config = {defaultDir: '~/lab/lagrange-images', nodes: {slow: {dir: '/mnt/old/lab/lagrange-images', slots: 2}}};
  const {workers, skipped} = selectWorkers(INVENTORY, config, probes);
  assert.deepEqual(workers.map(({name}) => name), ['fast', 'slow']);
  const [fast, slow] = workers;
  assert.equal(fast.slots, 4, 'about a third of the logical cores by default');
  assert.equal(fast.speed, 1.5, 'relative to the controller\'s probe sample');
  assert.equal(fast.nodeBinDir, '/home/peter/.nvm/versions/node/v22/bin');
  assert.equal(fast.dir, '~/lab/lagrange-images');
  assert.equal(fast.singleThread, 1.5, 'single-core speed comes from the probe sample');
  assert.equal(slow.slots, 2, 'a configured slot count wins');
  assert.deepEqual(fast.limits, {cpuQuotaPercent: 400, memoryMax: '50%', tasksMax: 4096}, 'by default one core per slot bounds the run\'s whole tree');
  const limited = selectWorkers(INVENTORY, {nodes: {fast: {cpuQuota: 150, memoryMax: '4G', tasksMax: 512}}}, probes).workers[0];
  assert.deepEqual(limited.limits, {cpuQuotaPercent: 150, memoryMax: '4G', tasksMax: 512}, 'configured limits win');
  assert.equal(slow.dir, '/mnt/old/lab/lagrange-images');
  const reasons = Object.fromEntries(skipped.map(({name, reason}) => [name, reason]));
  assert.equal(reasons.self, 'same machine as the controller');
  assert.match(reasons.mac, /not linux/);
  assert.equal(reasons.harnessOnly, 'no runner role');
  assert.match(reasons.gone, /unreachable: No route to host/);
  assert.equal(selectWorkers(INVENTORY, {}, {}).workers.length, 0, 'a node nobody probed this run is not used on the strength of its inventory entry');
  assert.equal(reasons.hostile, 'unusable name or ssh target');
});

test('--nodes and --exclude narrow the set, and an unknown node name is reported', () => {
  const probes = {fast: {reachable: true, cores: 12}, slow: {reachable: true, cores: 4}};
  const only = selectWorkers(INVENTORY, {}, probes, {only: ['slow', 'nosuch']});
  assert.deepEqual(only.workers.map(({name}) => name), ['slow']);
  assert.deepEqual(only.skipped, [{name: 'nosuch', reason: 'not in the Lagrange lab inventory'}]);
  const excluded = selectWorkers(INVENTORY, {nodes: {fast: {exclude: true}}}, probes);
  assert.deepEqual(excluded.workers.map(({name}) => name), ['slow']);
});

test('the recovery lane gets only files that name a sweep; the ordinary lane gets every file', () => {
  const jobs = buildJobs({files: ['test/a.test.js', 'test/b.test.js'], lanes: ['fast', 'recovery'], sweepFiles: ['test/b.test.js']});
  assert.deepEqual(jobs, [
    {lane: 'fast', file: 'test/a.test.js'}, {lane: 'fast', file: 'test/b.test.js'}, {lane: 'recovery', file: 'test/b.test.js'},
  ]);
  assert.throws(() => buildJobs({files: [], lanes: ['nightly'], sweepFiles: []}), /unknown lane/);
});

const worker = (name, slots, speed = 1) => ({name, slots, speed, dir: '~/lab/lagrange-images', nodeBinDir: null});
const job = (id, cost, lane = 'fast') => ({id, lane, file: `test/f${String(id).padStart(3, '0')}.test.js`, cost});

test('jobs are costed from their lane\'s recorded timings, and an unknown file costs the lane median', () => {
  const costed = costJobs([{lane: 'fast', file: 'test/a.test.js'}, {lane: 'fast', file: 'test/new.test.js'}, {lane: 'recovery', file: 'test/r.test.js'}],
    {fast: {'test/a.test.js': 4000, 'test/b.test.js': 6000, 'test/c.test.js': 8000}});
  assert.deepEqual(costed.map(({id, cost}) => [id, cost]), [[0, 4000], [1, 6000], [2, 2000]], 'no recovery timings at all: the default');
});

test('the first wave deals the longest files one per worker, fastest single core first, before any worker gets a second', () => {
  // `fast-few` has the better single core; `slow-many` has the better learned factor (the one that
  // comes from running few files at a time). Placement of the longest files follows the core.
  const scheduler = new LabScheduler([job(0, 90_000), job(1, 80_000), job(2, 70_000), job(3, 5000), job(4, 4000), job(5, 3000)],
    [{...worker('slow-many', 3, 0.9), singleThread: 2}, {...worker('fast-few', 3, 1.2), singleThread: 1}]);
  scheduler.markReady('slow-many');
  scheduler.markReady('fast-few');
  const first = scheduler.start();
  assert.deepEqual(first.get('fast-few').map(({id}) => id), [0, 2, 4], 'the fastest worker gets the longest file, then every other round');
  assert.deepEqual(first.get('slow-many').map(({id}) => id), [1, 3, 5]);
});

test('after the first wave a worker is topped up as its files finish, never beyond its slots, longest remaining first', () => {
  const jobs = Array.from({length: 10}, (_, id) => job(id, 10_000 - id * 100));
  const scheduler = new LabScheduler(jobs, [worker('a', 2), worker('b', 1, 1.5)]);
  assert.deepEqual(scheduler.markReady('a'), [], 'nothing is dispatched before start');
  scheduler.markReady('b');
  const first = scheduler.start();
  assert.equal(first.get('a').length, 2);
  assert.equal(first.get('b').length, 1);
  const next = scheduler.complete('a', first.get('a')[0].id);
  assert.deepEqual(next.map(({id}) => id), [3], 'exactly one slot freed, filled with the longest remaining job');
  assert.deepEqual(scheduler.complete('a', 999), [], 'an unknown job id frees nothing');
  assert.equal(scheduler.remaining, 6);
});

test('a worker that joins after the start is filled on arrival, and a dropped worker\'s files are re-run once elsewhere', () => {
  const scheduler = new LabScheduler([job(0, 9000), job(1, 8000), job(2, 7000), job(3, 6000)], [worker('early', 1), worker('late', 2)]);
  scheduler.markReady('early');
  const first = scheduler.start();
  assert.deepEqual([...first.keys()], ['early']);
  assert.deepEqual(scheduler.markReady('late').map(({id}) => id), [1, 2]);
  assert.equal(scheduler.inFlight, 3);
  const lost = scheduler.drop('late');
  assert.deepEqual(lost.map(({id}) => id), [1, 2], 'the files it held are returned');
  assert.deepEqual(scheduler.markReady('late'), [], 'a dropped worker gets nothing more');
  const {requeued, abandoned} = scheduler.requeue(lost);
  assert.deepEqual(requeued.map(({id, attempt}) => [id, attempt]), [[1, 2], [2, 2]], 'back on the queue, marked as a second attempt');
  assert.deepEqual(abandoned, []);
  assert.deepEqual(scheduler.complete('early', 0).map(({id}) => id), [1], 'the longest job, a requeued one, goes first');
  // Lost a second time: abandoned, never a third attempt.
  const again = scheduler.drop('early');
  const second = scheduler.requeue(again);
  assert.deepEqual(second.requeued, []);
  assert.deepEqual(second.abandoned.map(({id}) => id), [1]);
});

test('work that reappears is dealt to every ready worker with a free slot', () => {
  const scheduler = new LabScheduler([job(0, 9000)], [worker('a', 2), worker('b', 2)]);
  scheduler.markReady('a');
  scheduler.markReady('b');
  scheduler.start();
  scheduler.complete('a', 0);
  scheduler.requeue([job(5, 4000), job(6, 3000), job(7, 2000)]);
  const dealt = scheduler.fillAll();
  assert.equal([...dealt.values()].flat().length, 3);
  assert.equal(scheduler.remaining, 0);
});

test('the simulation replays the dispatch rules: every job runs once, and finish times follow speed', () => {
  const jobs = Array.from({length: 30}, (_, id) => job(id, id < 2 ? 60_000 : 3000));
  const prediction = simulateSchedule(jobs, [worker('fast', 4, 1), worker('slow', 4, 2)]);
  assert.equal(prediction.workers.fast.jobs + prediction.workers.slow.jobs, 30);
  assert.equal(prediction.makespanMs, Math.max(prediction.workers.fast.finishMs, prediction.workers.slow.finishMs));
  assert.ok(prediction.workers.fast.jobs > prediction.workers.slow.jobs, 'the faster worker drains more of the queue');
  assert.ok(prediction.makespanMs >= 60_000, 'a file cannot be split: the longest bounds the run');
  assert.throws(() => simulateSchedule(jobs, []), /no usable lab workers/);
});

const REMOTE = Object.freeze({
  dir: '~/lab/lagrange-images', nodeBinDir: '/home/peter/.nvm/versions/node/v22/bin',
  driverSource: "console.log('driver');\n", sessionSource: "console.log('session');\n", supervisorSource: "console.log('supervisor');\n",
  guardianSource: "echo guardian\n", thermalOwnerSource: "console.log('owner');\n",
  runId: '0123456789ab', limits: {cpuQuotaPercent: 300, memoryMax: '50%', tasksMax: 4096}, wallSeconds: 1920,
  holder: {agent: 'claude:idhw', controller: 'workstation', purpose: 'test:fast', sha: 'f'.repeat(40), expectedMinutes: 3},
});

// The packed sources in a rendered program, unpacked as the worker unpacks them.
function unpackedSources(script) {
  return Object.fromEntries([...script.matchAll(/unpack (\.lab\/[a-z-]+\.(?:mjs|sh)) '([A-Za-z0-9+/=]+)'/g)]
    .map(([, path, packed]) => [path, gunzipSync(Buffer.from(packed, 'base64')).toString('utf8')]));
}

test('the worker program is valid bash, holds the machine and then the checkout, proves the keeper and then the guardian ready, and releases only after its gate and the keeper', () => {
  const script = renderRemoteScript(REMOTE);
  execFileSync('bash', ['-n'], {input: script});
  assert.match(script, /DIR="\$HOME"\/'lab\/lagrange-images'/, 'a home-relative directory expands on the worker');
  const machine = script.indexOf('flock -w 600 8');
  const checkout = script.indexOf('flock -w 900 9');
  const runRecord = script.indexOf('\nput ".lab/runs/.$RUN.holder.tmp"');
  const self = script.indexOf('SSTART=$(bash .lab/guardian.sh --start $$ </dev/null 2>/dev/null)');
  const inflight = script.indexOf('\n{ exec 7>".lab/runs/$RUN.inflight"; }');
  const keeper = script.indexOf('--unit="lab-images-$RUN-keeper.scope"');
  const keeperReady = script.indexOf('\nuntil keeper_ready; do\n');
  const guardian = script.indexOf('--unit="lab-images-$RUN-guardian.scope"');
  const verify = script.indexOf('bash .lab/guardian.sh --verify guardian');
  const go = script.indexOf('"go=$GPID:');
  const wait = script.indexOf('do wait "$GPID"; done');
  const release = script.lastIndexOf('\nrelease "${CODE:-78}"\n');
  assert.ok(machine > 0 && machine < checkout && checkout < runRecord && runRecord < self && self < inflight && inflight < keeper && keeper < keeperReady
    && keeperReady < guardian && guardian < verify && verify < go && go < wait && wait < release,
    'the machine lock, the checkout lock inside it, the script\'s own start time, the run\'s in-flight lock, the keeper proven ready, then the guardian proven ready before it may go, and the release after it');
  // The run's in-flight lock, taken before the keeper exists, or the run is refused before anything
  // starts: everything the script starts after it holds it with it, but the keeper.
  assert.match(script, /\n\{ exec 7>"\.lab\/runs\/\$RUN\.inflight"; \} 2>\/dev\/null && flock -n 7 \|\| \{ emit '\{"t":"error","reason":"cannot take the in-flight lock of the run"\}'; exit 70; \}\n/);
  assert.equal((script.match(/\bexec 7>/g) ?? []).length, 1, 'one way to open the in-flight lock');
  assert.match(script, /exec 8>"\$LAB_LOCK_DIR\/machine\.lock"/);
  assert.match(script, /\$\{LAB_LOCK_DIR:=\$HOME\/\.lab\}/, 'the shared lock directory of the Lagrange convention');
  assert.match(script, /exit 98/, 'a busy machine exits 98, as the convention says');
  assert.match(script, /"project":"lagrange-images"/);
  assert.match(script, /'claude:idhw' 'workstation' 'test:fast' 'f{40}' "\$\(date -u \+%Y-%m-%dT%H:%M:%SZ\)" 3 \$\$\)\n/);
  // Every record goes in whole or not at all, renamed onto its place and never into a directory there;
  // a write or rename that fails answers non-zero and leaves nothing behind.
  assert.match(script, /\nput\(\) \{ \{ printf '%s\\n' "\$3" > "\$1" && mv -fT -- "\$1" "\$2"; \} 2>\/dev\/null \|\| \{ rm -f -- "\$1" 2>\/dev\/null; return 1; \}; \}\n/);
  assert.match(script, /\nput "\$LAB_LOCK_DIR\/\.machine\.holder\.\$\$\.tmp" "\$LAB_LOCK_DIR\/machine\.holder\.json" "\$HOLDER" \|\| \{ emit '\{"t":"error","reason":"cannot write the machine holder record"\}'; exit 70; \}\n/,
    'the holder record is replaced whole, or the run is refused before anything starts');
  assert.match(script, /trap '\[ "\$\(cat "\$LAB_LOCK_DIR\/machine\.holder\.json" 2>\/dev\/null\)" = "\$HOLDER" \] && rm -f "\$LAB_LOCK_DIR\/machine\.holder\.json"' EXIT/,
    'the record goes only while it is still this script\'s');
  assert.match(script, /\nput "\.lab\/runs\/\.\$RUN\.holder\.tmp" "\.lab\/runs\/\$RUN\.holder" "\$HOLDER" \|\| \{ emit '\{"t":"error","reason":"cannot write the run holder record"\}'; exit 70; \}\n/,
    'the keeper is told which record is this run\'s, or the run is refused before the keeper starts');
  // The script's own start time, read in full, or the run is refused before anything starts.
  assert.match(script, /\nSSTART=\nfor _ in 1 2 3 4 5 6 7 8 9 10; do SSTART=\$\(bash \.lab\/guardian\.sh --start \$\$ <\/dev\/null 2>\/dev\/null\) && \[ -n "\$SSTART" \] && break; SSTART=; sleep 0\.1; done\n\[ -n "\$SSTART" \] \|\| \{ emit '\{"t":"error","reason":"cannot read its own start time"\}'; exit 70; \}\n/);
  assert.match(script, /\.lab\/owner/, 'a non-empty directory without the owner marker is refused, never cleaned');
  assert.deepEqual(unpackedSources(script), {
    '.lab/driver.mjs': REMOTE.driverSource, '.lab/lab-session.mjs': REMOTE.sessionSource, '.lab/supervisor.mjs': REMOTE.supervisorSource,
    '.lab/guardian.sh': REMOTE.guardianSource, '.lab/thermal-owner.mjs': REMOTE.thermalOwnerSource,
  });
  // The keeper: its own scope, under limits, and session; it holds both locks, is told this script's
  // pid and start time, gets no input, and does not hold the in-flight lock. It starts with nothing of
  // the run's environment but its allow-list (bead lagrange-images-meh4).
  assert.match(script, /\nsystemd-run --user --scope --quiet --collect --unit="lab-images-\$RUN-keeper\.scope" -p CPUQuota=50% -p MemoryMax=256M -p TasksMax=32 -- env -i \$\{PATH\+"PATH=\$PATH"\} \$\{HOME\+"HOME=\$HOME"\} \$\{USER\+"USER=\$USER"\} \$\{LOGNAME\+"LOGNAME=\$LOGNAME"\} \$\{XDG_RUNTIME_DIR\+"XDG_RUNTIME_DIR=\$XDG_RUNTIME_DIR"\} \$\{DBUS_SESSION_BUS_ADDRESS\+"DBUS_SESSION_BUS_ADDRESS=\$DBUS_SESSION_BUS_ADDRESS"\} setsid bash \.lab\/guardian\.sh --keep "\$RUN" \$\$ "\$SSTART" "\$NODE" <\/dev\/null 7>&- &\nKPID=\$!\n/);
  assert.equal((script.match(/ -- env -i /g) ?? []).length, 1, 'only the keeper is started with env -i');
  // Before anything else: the script sets its own options, removes the bash startup state it
  // inherited from what it starts, and proves both or refuses the run (70) before it takes a lock.
  const firstCommand = script.split('\n').find((line) => line && !line.startsWith('#'));
  assert.match(firstCommand, /^set (\+o [a-z-]+ )+(-o [a-z-]+ ?)+$/, 'the script\'s first command is not the setting of its own options');
  const refusal = script.indexOf('{"t":"error","reason":"cannot clear the bash startup state it inherited"}\'; exit 70; }\n');
  assert.ok(refusal > 0 && refusal < script.indexOf('\nDIR=') && script.indexOf('\nDIR=') < script.indexOf('flock -w'),
    'the script does not prove its startup state, or refuse, before it takes a lock');
  assert.equal((script.match(/7>&-/g) ?? []).length, 1, 'only the keeper is started without the in-flight lock');
  assert.deepEqual({...KEEPER_LIMITS}, {cpuQuotaPercent: 50, memoryMax: '256M', tasksMax: 32});
  assert.match(script, /\nkeeper_ready\(\) \{ KPROOF=\$\(bash \.lab\/guardian\.sh --verify keeper "\$RUN" "\$KPID" "\$LAB_LOCK_DIR\/machine\.lock" "\$DIR\/\.lab\/lock" \$\$ "\$SSTART" <\/dev\/null 2>&1\); \}\n/);
  // Not ready in 10 s, or gone: the keeper is fenced, the gate runs, and the run is refused; nothing
  // of the run started, and there is no keeper to release.
  assert.match(script, /\nREADY_BY=\$\(\(SECONDS \+ 10\)\)\nuntil keeper_ready; do\n  if ! kill -0 "\$KPID" 2>\/dev\/null \|\| \[ \$SECONDS -ge \$READY_BY \]; then\n    kill -KILL "\$KPID" 2>\/dev\/null\n    emit '\{"t":"refused","reason":"the release keeper was not ready: .*\n    settle\n    exit 72\n  fi\n  sleep 0\.1\ndone\nemit '\{"t":"keeper","runId":"'"\$RUN"'","pid":'"\$KPID"',"phase":"ready"\}'\n/);
  // The guardian: its own scope and session, the supervisor's command after it, the session's input,
  // and neither lock.
  assert.match(script, /\nsystemd-run --user --scope --quiet --collect --unit="lab-images-\$RUN-guardian\.scope" -- setsid bash \.lab\/guardian\.sh "\$RUN" -- "\$NODE" \.lab\/supervisor\.mjs --run-id "\$RUN" --cpu-quota 300 --memory-max 50% --tasks-max 4096 --wall-seconds 1920 --page-size "\$PAGE" --evidence "\.lab\/runs\/\$RUN\.jsonl" --scopes "\.lab\/runs\/\$RUN\.scopes" <&0 8>&- 9>&- &\nGPID=\$!\n/,
    'the guardian runs in its own scope and session, gets the session\'s input, and holds no lock');
  assert.doesNotMatch(script, /--unit="lab-images-\$RUN-supervisor\.scope"/, 'only the guardian starts the supervisor');
  assert.match(script, /\nREADY_BY=\$\(\(SECONDS \+ 10\)\)\nuntil PROOF=\$\(bash \.lab\/guardian\.sh --verify guardian "\$RUN" "\$GPID" "\$LAB_LOCK_DIR\/machine\.lock" "\$DIR\/\.lab\/lock" \$\$ "\$SSTART" <\/dev\/null 2>&1\); do\n  if ! kill -0 "\$GPID" 2>\/dev\/null \|\| \[ \$SECONDS -ge \$READY_BY \]; then\n    refuse "the lock guardian was not ready: .*"\n  fi\n  sleep 0\.1\ndone\n/);
  // A refusal once the guardian may exist: its launcher fenced, then the release, exit 72.
  assert.match(script, /\nrefuse\(\) \{\n  \[ -z "\$GPID" \] \|\| kill -KILL "\$GPID" 2>\/dev\/null\n  emit '\{"t":"refused","reason":"'"\$1"'"\}'\n  release 72\n\}\n/);
  assert.equal(GUARDIAN_EXIT.NOT_READY, 72);
  // The release: the gate settles the run, then the keeper is proven still to hold both locks, and
  // only then does the release record let it go.
  assert.match(script, /\nrelease\(\) \{\n  settle\n  if ! keeper_ready; then\n    emit '\{"t":"keeper-lost","runId":"'"\$RUN"'","pid":'"\$KPID"',"reason":".*\n    exit 79\n  fi\n  if put "\.lab\/runs\/\.\$RUN\.released\.tmp" "\.lab\/runs\/\$RUN\.released" "released=script"; then\n    emit '\{"t":"released","runId":"'"\$RUN"'","gate":"script","pid":'"\$\$"'\}'\n  else\n    emit '\{"t":"unreleased","runId":"'"\$RUN"'","gate":"script","reason":"cannot write the release record"\}'\n  fi\n  exit "\$1"\n\}\n/);
  assert.equal(GUARDIAN_EXIT.KEEPER_LOST, 79);
  assert.equal((script.match(/released=/g) ?? []).length, 1, 'one way to release the run');
  // No go unless the gate's record of the guardian's verified cgroup is in place first.
  const guard = script.indexOf('\nput ".lab/runs/.$RUN.guardian-scope.tmp" "$GUARD" "lab-images-$RUN-guardian.scope ${PROOF#* }" || refuse \'cannot write the guardian scope record\'\n');
  const goRecord = script.indexOf('\nput ".lab/runs/.$RUN.go.tmp" ".lab/runs/$RUN.go" "go=$GPID:${PROOF%% *}" || refuse \'cannot write the go record\'\n');
  assert.ok(verify < guard && guard < goRecord && goRecord < wait, 'the guardian\'s scope record, then the go, each checked');
  assert.equal((script.match(/\bgo=/g) ?? []).length, 1, 'one way to say go');
  // A guardian that left without its done record was lost: the gate stops and settles the run. Every
  // way out once the guardian may exist is the release.
  assert.match(script, /\nwhile kill -0 "\$GPID" 2>\/dev\/null; do wait "\$GPID"; done\nif \[ ! -s "\.lab\/runs\/\$RUN\.guardian-done" \]; then\n  emit '\{"t":"guardian-lost","runId":"'"\$RUN"'","pid":'"\$GPID"',"by":"script","reason":"no done record"\}'\n  release 78\nfi\nCODE=\$\(sed -n 's\/\^code=\/\/p' "\.lab\/runs\/\$RUN\.guardian-done"\)\nrelease "\$\{CODE:-78\}"\n$/);
  assert.equal(GUARDIAN_EXIT.LOST, 78);
  assert.doesNotMatch(script, /--sys-root/, 'a real run reads the machine\'s own sensors');
  assert.doesNotMatch(script, /exec node/, 'the script outlives the supervisor, to empty the scope before the locks go');
  assert.match(script, /trap ':' HUP INT TERM/);
  // The release gate: the locks go only when the gate exits 0, and nothing else ends the loop. It
  // proves the guardian's scope first.
  assert.match(script, /\nsettle\(\) \{\n  TRIES=0\n  while :; do\n    REPORT=\n    \[ \$\(\(TRIES % 30\)\) -eq 1 \] && REPORT=--report\n    "\$NODE" \.lab\/supervisor\.mjs --settle --gate script --run-id "\$RUN" --scopes "\.lab\/runs\/\$RUN\.scopes" --guardian "\$GUARD" --evidence "\.lab\/runs\/\$RUN\.jsonl" \$REPORT <\/dev\/null 2>\/dev\/null && break\n    TRIES=\$\(\(TRIES \+ 1\)\)\n    sleep 1\n  done\n\}\n/);
  assert.equal((script.match(/\bbreak\b/g) ?? []).length, 2, 'one way out of the gate, and one out of the start-time read');
  assert.equal((script.match(/\n *settle\n/g) ?? []).length, 2, 'the gate runs in the release, and when the keeper was not ready');
  assert.doesNotMatch(script, /\bfind \/sys|cgroup\.events|cgroup\.kill/, 'the script itself never looks a scope up or judges it');
  const preflight = script.indexOf('getconf PAGESIZE');
  assert.ok(preflight > 0 && preflight < keeper, 'node and the page size are checked before anything starts');
  assert.match(script, /\nfor used in "\.lab\/runs\/\$RUN"\.\*; do \[ ! -e "\$used" \] \|\| \{ emit .*; exit 70; \}; done\n/, 'a run id used before is refused');
  assert.match(renderRemoteScript({...REMOTE, thermalSimulation: {sysRoot: '/tmp/proof/sys'}}), /--sys-root '\/tmp\/proof\/sys' <&0 8>&- 9>&- &\n/);
});

// The holders' program itself is proved on a lab host (scripts/lab-supervisor-proof.mjs). Here: it
// parses, its order of work holds, and what it knows of a process comes from a complete reading.
const HOLDERS = new URL('../scripts/lab-guardian.sh', import.meta.url);
test('the holders\' program is valid bash: the keeper holds both locks and starts nothing, the guardian holds neither and launches the run, and one gate is the keeper\'s', () => {
  const holders = readFileSync(HOLDERS, 'utf8');
  execFileSync('bash', ['-n'], {input: holders});
  assert.match(holders, /\ntrap ':' HUP INT TERM PIPE\n/, 'a signal or a closed session does not end either');
  // The proof the script asks for: alive as recorded, its own session and scope; the keeper holding
  // both locks on fds 8 and 9 and watching this script, the guardian with no lock open at all.
  for (const check of [/alive_as "\$PID" "\$START" \|\| no/, /holds_lock "\$PID" 8 "\$MLOCK" \|\| no/, /holds_lock "\$PID" 9 "\$CLOCK" \|\| no/,
    /\[ "\$\(ready script\)" = "\$SHELL_PID:\$SHELL_START" \] \|\| no/, /no "the guardian has a lock open on fd \$\{fd##\*\/\}"/,
    /ls "\/proc\/\$PID\/fd" >\/dev\/null 2>&1 \|\| no/,
    /\[ "\$SID" = "\$PID" \] \|\| no/, /\[ "\$SID" != "\$\(proc_field "\$SHELL_PID" 6\)" \] \|\| no/, /case "\$CG" in \*\/"\$UNIT"\) ;; \*\) no/,
    // The in-flight lock: the keeper has it open on fd 6 and holds it on no descriptor; the guardian
    // holds it on fd 7.
    /\[ "\$\(readlink "\/proc\/\$PID\/fd\/6" 2>\/dev\/null\)" = "\$\(readlink -f -- "\$INFLIGHT"\)" \] \|\| no/,
    /\n    for fd in "\/proc\/\$PID\/fd\/"\*; do\n      ! holds_lock "\$PID" "\$\{fd##\*\/\}" "\$INFLIGHT" \|\| no /,
    /holds_lock "\$PID" 7 "\$INFLIGHT" \|\| no/]) {
    assert.match(holders, check);
  }
  const keeper = holders.slice(holders.indexOf('\nif [ "$ROLE" = keeper ]; then\n'), holders.indexOf('\n# The guardian.\n'));
  const guardian = holders.slice(holders.indexOf('\n# The guardian.\n'));
  assert.ok(keeper.length > 0 && guardian.length > 0);
  // The keeper: the in-flight lock opened, ready, watching, the in-flight lock taken, the release record
  // read, the handoff, the go record read, the guardian's end, the gate, the release record.
  const order = [keeper.indexOf('exec 6<"$RUNS/$RUN.inflight"'), keeper.indexOf('put "$RUNS/.$RUN.keeper.tmp" "$RUNS/$RUN.keeper"'),
    keeper.indexOf('\n    record "$RELEASED"\n    case $? in\n      0) [ "$REC" = released=script ] && leave_released ;;\n      1) MARKED=-1 ;;\n'), keeper.indexOf('    case $(observe "$SHELL_PID" "$SHELL_START") in\n      gone) break ;;'),
    keeper.indexOf('\n  until flock -n 6; do\n'), keeper.indexOf('\n    record "$RELEASED"\n    case $? in\n      0) [ "$REC" = released=script ] && leave_released ;;\n      1) break ;;\n'),
    keeper.indexOf('\\"phase\\":\\"handoff\\"'), keeper.indexOf('\n    record "$RUNS/$RUN.go"\n'), keeper.indexOf('case $(observe "$GPID" "$GSTART") in'),
    keeper.indexOf('"$NODE" .lab/supervisor.mjs --settle --gate keeper --run-id "$RUN" --scopes "$RUNS/$RUN.scopes" --guardian "$RUNS/$RUN.guardian-scope" --evidence "$EVIDENCE" $REPORT </dev/null 2>/dev/null && break'),
    keeper.indexOf('put "$RUNS/.$RUN.released.tmp" "$RELEASED" "released=keeper"')];
  assert.ok(order.every((index, at) => index > 0 && (at === 0 || index > order[at - 1])), `the keeper's order: ${JSON.stringify(order)}`);
  // Once it has seen the script gone, it decides nothing until it can take the in-flight lock; then it
  // reads the release record again, the script's release lets it go, and only an absent one lets it
  // take the run over. A record it cannot read is not absent: it waits.
  assert.match(keeper, /\n  done\n(  #.*\n)+  WAITING=\n  until flock -n 6; do\n    \[ -n "\$WAITING" \] \|\| fact '"phase":"waiting",.*'\n    WAITING=1\n    sleep 1\n  done\n  UNKNOWN=\n  while :; do\n    record "\$RELEASED"\n    case \$\? in\n      0\) \[ "\$REC" = released=script \] && leave_released ;;\n      1\) break ;;\n    esac\n    \[ -n "\$UNKNOWN" \] \|\| fact '"phase":"unknown",.*'\n    UNKNOWN=1\n    sleep 1\n  done\n/);
  // The go record the same way: a guardian only from a whole go record that begins with `go=` byte for
  // byte, none only from an absent one (E3h: a pattern would follow nocasematch).
  assert.match(keeper, /\n  while :; do\n    record "\$RUNS\/\$RUN\.go"\n    case \$\? in\n      0\) \[ "\$\{REC:0:3\}" = go= \] && \[\[ \$\{REC:3\} =~ \^\(\[0-9\]\+\):\(\[0-9\]\+\)\$ \]\] && \{ GPID=\$\{BASH_REMATCH\[1\]\} GSTART=\$\{BASH_REMATCH\[2\]\}; break; \} ;;\n      1\) break ;;\n    esac\n/);
  assert.match(keeper, /\{ record "\$RUNS\/\$RUN\.guardian-done" && \[ "\$\{REC:0:5\}" = code= \]; \} \|\|\n/);
  // While the script may still be alive, the release record is read the same way (E3f), and the
  // release that lets the keeper go is the same line as once the script is gone (E3h): only the
  // script's own, whole and the same byte for byte; anything else keeps it, said once it has stood
  // for two readings.
  assert.match(keeper, /\n  while :; do\n    record "\$RELEASED"\n    case \$\? in\n      0\) \[ "\$REC" = released=script \] && leave_released ;;\n      1\) MARKED=-1 ;;\n    esac\n    MARKED=\$\(\(MARKED \+ 1\)\)\n    \[ "\$MARKED" != 2 \] \|\| fact '"phase":"unknown",.*'\n    case \$\(observe "\$SHELL_PID" "\$SHELL_START"\) in\n/);
  const code = keeper.replace(/#.*$/gm, '');
  assert.doesNotMatch(code, /\[ -s /, 'the keeper reads no record unchecked');
  const leaving = code.split('\n').filter((line) => /leave_released/.test(line) && !/leave_released\(\) \{/.test(line));
  assert.deepEqual(leaving, Array(2).fill('      0) [ "$REC" = released=script ] && leave_released ;;'),
    'the keeper leaves on the release record in two places, both on the one literal release of the script\'s');
  // No record's text goes through a pattern, which nocasematch, inherited from the run's environment,
  // would make blind to case: no `case` on it, no `==` and no `=~` on it but on digits alone.
  assert.doesNotMatch(code, /case [^\n]*\$REC|\[\[ \$REC (==|=~)|\[\[ "\$REC"/, 'a record\'s text compared through a pattern');
  assert.doesNotMatch(code, /\$\(cat "\$(RELEASED|RUNS\/\$RUN\.(go|guardian-done))"/, 'the keeper reads a record it decides on outside the reader');
  assert.doesNotMatch(keeper, /systemd-run|--unit=/, 'the keeper starts nothing of the run');
  // The guardian: ready, go, the supervisor, done; no gate, no lock, no reading of the script.
  const steps = [guardian.indexOf('put "$RUNS/.$RUN.guardian.tmp" "$RUNS/$RUN.guardian" "$READINESS"'), guardian.indexOf('= "go=$ME:$ME_START" ]'),
    guardian.indexOf('\nfact \'"phase":"go"\'\n'), guardian.indexOf('\nexec 7>&-\n'),
    guardian.indexOf('--unit="lab-images-$RUN-supervisor.scope" -- "$@" <&0 &'), guardian.indexOf('put "$RUNS/.$RUN.guardian-done.tmp" "$RUNS/$RUN.guardian-done" "code=$CODE"')];
  assert.ok(steps.every((index, at) => index > 0 && (at === 0 || index > steps[at - 1])), `the guardian's order: ${JSON.stringify(steps)}`);
  for (const absent of ['--settle', 'SHELL_PID', 'observe', 'machine.holder', '/fd/8', 'flock']) assert.ok(!guardian.includes(absent), `the guardian's part names ${absent}`);
  assert.equal((holders.match(/--settle/g) ?? []).length, 1, 'one gate, the keeper\'s');
  assert.match(guardian, /\n  fact '"phase":"unrecorded","reason":"cannot write its done record: the gate takes it as lost"'\n/);
  // Its records go in whole or not at all, the same way as the script's.
  const putOf = (text) => text.split('\n').find((line) => line.startsWith('put() {'));
  assert.equal(putOf(holders), putOf(renderRemoteScript(REMOTE)));
  assert.match(keeper, /\n    if put "\$LOCKDIR\/\.machine\.holder\.\$ME\.tmp" "\$LOCKDIR\/machine\.holder\.json" "\$mine"; then\n      MINE=\$mine\n/);
  assert.match(keeper, /"record\\":\\"not rewritten: the write failed\\"/);
  assert.equal((holders.match(/\bmv\b/g) ?? []).length, 1, 'every record goes through put');
  // One reading of /proc/<pid>/stat for every decision, complete or none.
  assert.equal((holders.replace(/^\s*#.*$/gm, '').match(/\/proc\/[^ "]*\/stat\b/g) ?? []).length, 1, 'every reading of a stat file goes through stat_of');
  assert.match(holders, /\n  s=\$\(cat "\/proc\/\$1\/stat" 2>\/dev\/null\) \|\| return 1\n  \[ "\$\{s%% \*\}" = "\$1" \] && \[\[ \$s == \*'\) '\* \]\] \|\| return 1\n/);
  assert.match(holders, /\n  \[ "\$\{#STAT\[@\]\}" -ge 21 \] && \[\[ \$\{STAT\[19\]\} =~ \^\[0-9\]\+\$ \]\]\n/);
  assert.equal((holders.match(/\$\(observe /g) ?? []).length, 2, 'the keeper decides on the script and on the guardian through observe alone');
  assert.doesNotMatch(holders.replace(/#.*$/gm, ''), /exec [89][<>]/, 'it never re-opens either lock');
  assert.deepEqual(holders.replace(/#.*$/gm, '').match(/\bflock\b.*/g), ['flock -n 6; do'], 'the one lock it takes is the in-flight lock, on the keeper\'s own descriptor');
});

// An observation of a live process from a reading that is cut short or fails: never gone. The
// stand-in cat answers for this process's own stat file alone; `--observe` and `--start` are the
// holders' own (lab-guardian.sh).
test('[O] what the holders know of a process comes from a complete reading of its stat file: a cut or failed reading of a live one is unknown, never gone', () => {
  const realCat = execFileSync('sh', ['-c', 'command -v cat'], {encoding: 'utf8'}).trim();
  const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  const start = stat.slice(stat.lastIndexOf(') ') + 2).trim().split(' ')[19];
  assert.match(start, /^\d{2,}$/);
  const pidMax = Number(readFileSync('/proc/sys/kernel/pid_max', 'utf8').trim());
  const dir = mkdtempSync(join(tmpdir(), 'lab-observe-'));
  try {
    const run = (args, mode = null) => {
      const bin = join(dir, mode ?? 'real');
      if (mode) {
        mkdirSync(bin, {recursive: true});
        writeFileSync(join(bin, 'cat'), `#!/bin/bash
if [ "$#" = 1 ] && [ "$1" = /proc/${process.pid}/stat ]; then
  s=$('${realCat}' "$1") || exit 1; rest=\${s##*) }; head=\${s%"$rest"}; a=($rest); f=\${a[19]}
  case ${mode} in
    prefix-fail) printf '%s%s %s' "$head" "\${a[*]:0:19}" "\${f:0:\${#f}-1}"; exit 1 ;;
    cut-22) printf '%s%s %s' "$head" "\${a[*]:0:19}" "\${f:0:\${#f}-1}" ;;
    cut-early) printf '%s%s' "$head" "\${a[*]:0:8}" ;;
    fail-empty) exit 1 ;;
    other-pid) printf '1%s' "\${s#${process.pid}}" ;;
  esac
  exit 0
fi
exec '${realCat}' "$@"
`);
        chmodSync(join(bin, 'cat'), 0o755);
      }
      const result = spawnSync('bash', [HOLDERS.pathname, ...args], {encoding: 'utf8', env: {...process.env, PATH: mode ? `${bin}:${process.env.PATH}` : process.env.PATH}});
      return {code: result.status, out: result.stdout.trim()};
    };
    assert.deepEqual(run(['--observe', String(process.pid), start]), {code: 0, out: 'alive'});
    assert.deepEqual(run(['--observe', String(process.pid), String(Number(start) + 1)]), {code: 0, out: 'gone'}, 'another process under the same pid');
    assert.deepEqual(run(['--observe', String(pidMax + 1), start]), {code: 0, out: 'gone'}, 'no process of that pid at all');
    assert.deepEqual(run(['--start', String(process.pid)]), {code: 0, out: start});
    for (const mode of ['prefix-fail', 'cut-22', 'cut-early', 'fail-empty', 'other-pid']) {
      assert.deepEqual(run(['--observe', String(process.pid), start], mode), {code: 0, out: 'unknown'}, `${mode}: the live process was not unknown`);
      const read = run(['--start', String(process.pid)], mode);
      assert.ok(read.code !== 0 && read.out === '', `${mode}: a start time from an incomplete reading: ${JSON.stringify(read)}`);
    }
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

// The run's record reader and its rules (E3h, beads lagrange-images-1abv, lagrange-images-idhw): the
// supervisor's readRunRecord (`--record <path>`), which decides on the error codes the system returns,
// and the keeper's `record` (scripts/lab-guardian.sh --record <path> <node>), which counts an answer
// of the reader's only when it is exactly one of its three, with status 0. Each record case is read
// both ways, in a worker's layout (the supervisor as .lab/supervisor.mjs), plainly and `hostile`ly:
// with BASHOPTS=nocasematch and QUOTING_STYLE=shell-always in the environment, and with cat, ls, grep,
// stat, find, head and od failing on its PATH, none of which may enter the answer.
const ROOT = process.getuid?.() === 0;
const SUPERVISOR_FILE = new URL('../scripts/lab-supervisor.mjs', import.meta.url);
function withRecordDir(body) {
  const dir = mkdtempSync(join(tmpdir(), 'lab-record-'));
  try {
    const runs = join(dir, 'runs');
    mkdirSync(runs);
    mkdirSync(join(dir, '.lab'));
    writeFileSync(join(dir, '.lab', 'supervisor.mjs'), readFileSync(SUPERVISOR_FILE));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const name of ['cat', 'ls', 'grep', 'stat', 'find', 'head', 'od']) {
      writeFileSync(join(bin, name), '#!/bin/bash\nexit 2\n');
      chmodSync(join(bin, name), 0o755);
    }
    const envOf = (hostile) => (hostile ? {...process.env, BASHOPTS: 'nocasematch', QUOTING_STYLE: 'shell-always', PATH: `${bin}:${process.env.PATH}`} : process.env);
    const outOf = (result) => ({code: result.status, out: result.stdout});
    const readers = {
      reader: (path, env) => outOf(spawnSync(process.execPath, ['.lab/supervisor.mjs', '--record', path], {cwd: dir, encoding: 'latin1', env})),
      keeper: (path, env, node = process.execPath) => outOf(spawnSync('bash', [HOLDERS.pathname, '--record', path, node], {cwd: dir, encoding: 'latin1', env})),
    };
    const says = (path, expected, what) => {
      for (const hostile of [false, true]) {
        for (const [who, read] of Object.entries(readers)) {
          assert.deepEqual(read(path, envOf(hostile)), {code: 0, out: `${expected}\n`},
            `${what}, as the ${who} reads it${hostile ? ' (BASHOPTS=nocasematch, QUOTING_STYLE=shell-always, every other program failing)' : ''}`);
        }
      }
    };
    body({dir, runs, says, envOf, keeper: readers.keeper});
  } finally {
    spawnSync('chmod', ['-R', 'u+rwx', dir]);
    rmSync(dir, {recursive: true, force: true});
  }
}

test('[RC1] a record is absent only when its open found no such name in its directory, the same directory before and after: a link (to nothing, or to a whole record), a record that cannot be read, or one in a directory that cannot be searched or is not there is unknown', () => {
  withRecordDir(({dir, runs, says}) => {
    const go = join(runs, '0123456789ab.go');
    says(go, 'absent', 'a record never written');
    symlinkSync(join(dir, 'nowhere'), go);
    says(go, 'unknown', 'a link to nothing');
    rmSync(go);
    writeFileSync(join(dir, 'elsewhere'), 'go=4242:987654\n');
    symlinkSync(join(dir, 'elsewhere'), go);
    says(go, 'unknown', 'a link to a whole record');
    rmSync(go);
    says(join(dir, 'gone', '0123456789ab.go'), 'unknown', 'a record in a directory that is not there');
    says(join(dir, 'elsewhere', '0123456789ab.go'), 'unknown', 'a record under a file where its directory should be');
    if (!ROOT) {
      writeFileSync(go, 'go=4242:987654\n');
      chmodSync(go, 0o000);
      says(go, 'unknown', 'a record that cannot be read');
      rmSync(go);
      chmodSync(runs, 0o600);
      says(go, 'unknown', 'a record in a directory that cannot be searched');
      chmodSync(runs, 0o300);
      says(go, 'absent', 'a record never written, in a directory that can be searched but not listed');
      chmodSync(runs, 0o700);
    }
  });
});

test('[RC2] a record as its writer writes it, one line of printable ASCII with its end, is whole, whatever any other program does', () => {
  withRecordDir(({runs, says}) => {
    const go = join(runs, '0123456789ab.go');
    writeFileSync(go, 'go=4242:987654\n');
    says(go, 'whole go=4242:987654', 'a go record');
    const released = join(runs, '0123456789ab.released');
    writeFileSync(released, 'released=script\n');
    says(released, 'whole released=script', 'a release record');
    if (!ROOT) {
      chmodSync(runs, 0o300);
      says(go, 'whole go=4242:987654', 'a go record in a directory that can be searched but not listed');
      chmodSync(runs, 0o700);
    }
  });
});

test('[RC3] every byte counts: a NUL byte anywhere, a carriage return, a space, a tab, a byte past ASCII, a second line, a missing line end, or no line at all makes a record unknown, and so does a directory in its place', () => {
  withRecordDir(({runs, says}) => {
    const released = join(runs, '0123456789ab.released');
    for (const [what, bytes] of [
      ['a NUL byte inside the script\'s own text', Buffer.from('released=scr\0ipt\n', 'latin1')],
      ['a NUL byte after the line', Buffer.from('released=script\n\0', 'latin1')],
      ['a NUL byte before the line', Buffer.from('\0released=script\n', 'latin1')],
      ['a carriage return', Buffer.from('released=script\r\n', 'latin1')],
      ['a space', Buffer.from('released= script\n', 'latin1')],
      ['a tab', Buffer.from('released=\tscript\n', 'latin1')],
      ['a byte past ASCII', Buffer.from('released=scr\xe9ipt\n', 'latin1')],
      ['two lines', Buffer.from('released=script\nreleased=script\n', 'latin1')],
      ['no line end', Buffer.from('released=script', 'latin1')],
      ['a line end alone', Buffer.from('\n', 'latin1')],
      ['nothing', Buffer.alloc(0)],
    ]) {
      writeFileSync(released, bytes);
      says(released, 'unknown', what);
    }
    rmSync(released);
    mkdirSync(released);
    says(released, 'unknown', 'a directory');
  });
});

test('[RC4] the reading is bounded: a record of 255 bytes in all is whole, one of 256 bytes or more is unknown', () => {
  withRecordDir(({runs, says}) => {
    const done = join(runs, '0123456789ab.guardian-done');
    const record = (bytes) => `code=${'0'.repeat(bytes - 6)}\n`;
    writeFileSync(done, record(255));
    says(done, `whole ${record(255).slice(0, -1)}`, '255 bytes');
    for (const bytes of [256, 257, 4096, 1 << 20]) {
      writeFileSync(done, record(bytes));
      says(done, 'unknown', `${bytes} bytes`);
    }
  });
});

// E3h: faults at the reader's own lookup and reading, through its `fs`, each where an answer without
// the fault is known: only ENOENT from the open, with the directory the same before and after, is an
// absence, and only a reading through to the record's end with no read failing is whole.
test('[RC5] a lookup or a reading that fails is never an absence and never a whole record: any error of the open but ENOENT, a directory that cannot be looked at or is another after the open, and a read that fails at any point make a record unknown; the reading goes on to the end of the record', () => {
  withRecordDir(({runs}) => {
    const released = join(runs, '0123456789ab.released');
    const missing = join(runs, '0123456789ab.go');
    const twice = join(runs, '0123456789ab.guardian-done');
    writeFileSync(released, 'released=script\n');
    writeFileSync(twice, 'released=script\nreleased=early\n');
    const real = {openSync, readSync, closeSync, statSync};
    const failing = (code) => () => { throw Object.assign(new Error(`${code ?? 'no code'} (unit)`), code ? {code} : {}); };
    const reads = (path, fs) => readRunRecord(path, {...real, ...fs});
    assert.deepEqual(reads(released, {}), {state: 'whole', line: 'released=script'}, 'the record as written');
    assert.deepEqual(reads(missing, {}), {state: 'absent'}, 'a record never written');
    for (const code of ['EIO', 'EACCES', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG', 'EMFILE', 'ENFILE', 'ENOMEM', 'EINTR', undefined]) {
      for (const [path, there] of [[released, 'the record there'], [missing, 'no record there']]) {
        assert.deepEqual(reads(path, {openSync: failing(code)}), {state: 'unknown'}, `an open that fails with ${code ?? 'no code'}, ${there}`);
      }
    }
    // The directory, looked at once before the open and once after it.
    const thenAfter = (after) => { let looks = 0; return (path, ...rest) => ((looks += 1) === 1 ? statSync(path, ...rest) : after(path, ...rest)); };
    const another = (path) => { const seen = statSync(path); return {isDirectory: () => true, dev: seen.dev, ino: seen.ino + 1}; };
    const noDirectory = (path) => { const seen = statSync(path); return {isDirectory: () => false, dev: seen.dev, ino: seen.ino}; };
    for (const [what, statOf] of [
      ['the directory cannot be looked at before the open', () => failing('EIO')],
      ['the directory is no directory', () => noDirectory],
      ['the directory cannot be looked at after the open', () => thenAfter(failing('EIO'))],
      ['the directory is another after the open', () => thenAfter(another)],
      ['the directory is no directory after the open', () => thenAfter(noDirectory)],
    ]) {
      assert.deepEqual(reads(missing, {statSync: statOf()}), {state: 'unknown'}, `no record there, and ${what}`);
    }
    // Reads of at most `size` bytes each, the `fail`th and every later one failing.
    const inPieces = (size, fail = Infinity) => {
      let calls = 0;
      return (fd, buffer, offset, length, position) => {
        calls += 1;
        if (calls >= fail) failing('EIO')();
        return readSync(fd, buffer, offset, Math.min(length, size), position);
      };
    };
    assert.deepEqual(reads(released, {readSync: inPieces(3)}), {state: 'whole', line: 'released=script'}, 'the record read in pieces of 3 bytes');
    // 16 bytes in pieces of 3: six reads with bytes, the seventh at the end.
    for (const fail of [1, 2, 6, 7]) {
      assert.deepEqual(reads(released, {readSync: inPieces(3, fail)}), {state: 'unknown'}, `a read that fails at read ${fail} of 7`);
    }
    // Its first 16 bytes are a whole release; the reading goes on past them to the record's end.
    assert.deepEqual(reads(twice, {readSync: inPieces(16)}), {state: 'unknown'}, 'a record that goes on past a whole first line');
  });
});

// E3h: stand-ins for node give the keeper's record each answer: it counts only one of the reader's
// three, exactly, with its line's end and status 0.
test('[RC6] the keeper takes the reader\'s answer only when it is exactly `whole <line>`, `absent` or `unknown` with its line\'s end and status 0: an answer cut short, doubled, in capitals or with a NUL byte inside, and one from a reader that failed, was killed or could not start, is unknown', () => {
  withRecordDir(({dir, runs, envOf, keeper}) => {
    const path = join(runs, '0123456789ab.released');
    const answers = [
      ['absent', 'absent\n', 0, 'absent'],
      ['whole', 'whole released=script\n', 0, 'whole released=script'],
      ['unknown', 'unknown\n', 0, 'unknown'],
      ['absent from a reader that failed', 'absent\n', 1, 'unknown'],
      ['whole from a reader that failed', 'whole released=script\n', 3, 'unknown'],
      ['absent from a reader then killed', 'absent\n', 'kill', 'unknown'],
      ['absent with a second line end', 'absent\n\n', 0, 'unknown'],
      ['absent with a NUL byte inside', 'abs\0ent\n', 0, 'unknown'],
      ['absent with a NUL byte after', 'absent\n\0', 0, 'unknown'],
      ['absent without its line end', 'absent', 0, 'unknown'],
      ['absent in capitals', 'ABSENT\n', 0, 'unknown'],
      ['whole without its line end', 'whole released=script', 0, 'unknown'],
      ['whole with a NUL byte inside', 'whole released=scr\0ipt\n', 0, 'unknown'],
      ['whole in capitals', 'WHOLE released=script\n', 0, 'unknown'],
      ['whole with two spaces', 'whole  released=script\n', 0, 'unknown'],
      ['whole with no line', 'whole \n', 0, 'unknown'],
      ['whole, then absent', 'whole released=script\nabsent\n', 0, 'unknown'],
      ['an answer of 400 bytes', `whole ${'a'.repeat(393)}\n`, 0, 'unknown'],
      ['no answer', '', 0, 'unknown'],
    ];
    for (const [index, [what, bytes, status, expected]] of answers.entries()) {
      // The shell's own printf, every byte escaped: no other program between the bytes and the keeper.
      const escaped = [...Buffer.from(bytes, 'latin1')].map((byte) => `\\x${byte.toString(16).padStart(2, '0')}`).join('');
      const node = join(dir, `node-${index}`);
      writeFileSync(node, `#!/bin/bash\nprintf '${escaped}'\n${status === 'kill' ? 'kill -KILL $$' : `exit ${status}`}\n`);
      chmodSync(node, 0o755);
      for (const hostile of [false, true]) {
        assert.deepEqual(keeper(path, envOf(hostile), node), {code: 0, out: `${expected}\n`}, `${what}${hostile ? ' (BASHOPTS=nocasematch)' : ''}`);
      }
    }
    assert.deepEqual(keeper(path, envOf(false), join(dir, 'no-node')), {code: 0, out: 'unknown\n'}, 'a reader that cannot start');
  });
});

// meh4: the remote script's own beginning, up to its first line of work, run from an environment that
// carries bash startup state, then what it starts, each a plain command as the script's launches of its
// holders are (the subshell of a command substitution would drop errexit by itself): one started as the
// script starts the guardian and the holders' checks, and one started as it starts the keeper (the
// rendered launch up to `setsid`). Each child writes what it took: errexit, nocasematch, its functions,
// whether the startup file ran, and the names in its environment as it was started. `self`, run in the
// script's own shell after its beginning, writes its SHELLOPTS, BASHOPTS, functions and IFS. A case
// runs the same children without the script's beginning first, to show that its startup state does
// reach a child. Every shell here is started by `shell`, its input /dev/null: a `bash -c` whose input
// is a socket (as node's pipes are) and whose shell level is below 2 (these environments carry no
// SHLVL) takes itself for one started by rshd or sshd, and reads ~/.bashrc in place of BASH_ENV, so
// that a startup file would never run in the script's own shell. RE2 and RE3 show it does.
function withStartupProbe(body) {
  const script = renderRemoteScript(REMOTE);
  const beginning = script.slice(0, script.indexOf('\nDIR=') + 1);
  const keeperLine = script.split('\n').find((line) => line.includes('--unit="lab-images-$RUN-keeper.scope"'));
  const from = keeperLine.indexOf(' -- ') + 4;
  const to = keeperLine.indexOf('setsid bash .lab/guardian.sh --keep ');
  const launch = to > from ? keeperLine.slice(from, to) : '';
  const dir = mkdtempSync(join(tmpdir(), 'lab-startup-'));
  try {
    const out = (name) => join(dir, `${name}.out`);
    // An exported function's body may span lines: the first line of each environment entry is a name.
    const probe = join(dir, 'probe.sh');
    writeFileSync(probe, `printf '%s|%s|%s|%s|%s\\n' "\${-//[^e]/}" "$(shopt -q nocasematch && echo nocasematch)" "$(declare -F | tr '\\n' ,)" "\${RAN_STARTUP:-}" "$(tr '\\0' '\\n' < /proc/$$/environ | sed -n 's/^\\([A-Za-z_][A-Za-z0-9_%]*\\)=.*/\\1/p' | sort | tr '\\n' ,)"\n`);
    const self = `printf '%s|%s|%s|%s\\n' "$SHELLOPTS" "$BASHOPTS" "$(declare -F | tr '\\n' ,)" "\${IFS-unset}" > '${out('script')}'\n`;
    const children = `bash '${probe}' > '${out('guardian')}'\n${launch} bash '${probe}' > '${out('keeper')}'\n`;
    const names = ['script', 'guardian', 'keeper', 'after'];
    const shell = (text, env) => spawnSync('bash', ['-c', text], {encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe']});
    const run = (text, env) => {
      for (const name of names) rmSync(out(name), {force: true});
      const result = shell(text, env);
      const read = (name) => { try { return readFileSync(out(name), 'utf8').trim().split('|'); } catch { return null; } };
      return {status: result.status, stdout: result.stdout, stderr: result.stderr, ...Object.fromEntries(names.map((name) => [name, read(name)]))};
    };
    return body({beginning, self, children, run, shell, dir, out});
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
}
const KEEPER_ALLOWED = ['PATH', 'HOME', 'USER', 'LOGNAME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'];
const SCRIPT_SHELLOPTS = 'braceexpand:hashall:interactive-comments:nounset';

test('[RE1] the remote script sets its own shell options before anything else, nothing it starts takes the bash startup state it inherited, and the release keeper starts with nothing of the run\'s environment but its allow-list: no option, startup file, function or node option of the run reaches it', () => withStartupProbe(({beginning, self, children, run, dir}) => {
  const startup = join(dir, 'startup.sh');
  writeFileSync(startup, 'RAN_STARTUP=yes\n');
  const inherited = ['nocasematch', 'failglob', 'nullglob', 'extglob', 'lastpipe', 'expand_aliases'];
  const env = {PATH: process.env.PATH, HOME: '/home/proof', USER: 'proof', LOGNAME: 'proof', XDG_RUNTIME_DIR: '/run/user/proof', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/proof/bus',
    SHELLOPTS: 'errexit:noclobber:pipefail', BASHOPTS: inherited.join(':'), BASH_ENV: startup, ENV: startup, 'BASH_FUNC_hostile%%': '() { :; }',
    NODE_OPTIONS: '--max-old-space-size=64', LAB_RUN_VALUE: 'kept'};
  // [errexit, nocasematch, functions, startup file, environment names]
  const bare = run(children, env);
  assert.equal(bare.status, 0, `the children did not run: ${bare.stderr}`);
  assert.deepEqual(bare.guardian?.slice(0, 4), ['e', 'nocasematch', 'declare -fx hostile,', 'yes'],
    `a child started without the script's beginning did not take the bash startup state, so the probe shows nothing: ${JSON.stringify(bare.guardian)}`);
  const said = run(`${beginning}${self}${children}`, env);
  assert.equal(said.status, 0, `the script's beginning did not run through: ${said.stdout} ${said.stderr}`);
  // [SHELLOPTS, BASHOPTS, functions, IFS] of the script's own shell
  const [options, shopts = '', functions, ifs] = said.script ?? [];
  assert.equal(options, SCRIPT_SHELLOPTS, `the script's own shell kept options it inherited: ${JSON.stringify(said.script)}`);
  assert.deepEqual(inherited.filter((name) => shopts.split(':').includes(name)), [], `the script's own shell kept shell options it inherited: ${shopts}`);
  assert.deepEqual([functions, ifs], ['', 'unset'], `the script's own shell kept a function, or IFS: ${JSON.stringify(said.script)}`);
  const [gErr, gCase, gFunctions, gStartup, gNames] = said.guardian ?? [];
  assert.deepEqual([gErr, gCase, gFunctions, gStartup], ['', '', '', ''], `what the script starts took the script's bash startup state: ${JSON.stringify(said.guardian)}`);
  const guardianNames = gNames.split(',').filter(Boolean);
  for (const name of ['SHELLOPTS', 'BASHOPTS', 'BASH_ENV', 'ENV', 'BASH_FUNC_hostile%%']) assert.ok(!guardianNames.includes(name), `what the script starts was given ${name}`);
  for (const name of ['NODE_OPTIONS', 'LAB_RUN_VALUE', ...KEEPER_ALLOWED]) assert.ok(guardianNames.includes(name), `the run's own ${name} did not stay the run's`);
  const [kErr, kCase, kFunctions, kStartup, kNames] = said.keeper ?? [];
  assert.deepEqual([kErr, kCase, kFunctions, kStartup], ['', '', '', ''], `the keeper took the run's bash startup state: ${JSON.stringify(said.keeper)}`);
  assert.deepEqual(kNames.split(',').filter(Boolean), [...KEEPER_ALLOWED].sort(), 'the keeper was started with something of the run\'s environment beyond its allow-list');
  // A plain, sparse environment: the beginning runs through, and only the names that are set go to the
  // keeper (a name the script does not have is not given to the keeper empty).
  const sparse = run(`${beginning}${self}${children}`, {PATH: process.env.PATH, HOME: '/home/proof', NODE_OPTIONS: '--max-old-space-size=64'});
  assert.deepEqual([sparse.status, sparse.script?.[0]], [0, SCRIPT_SHELLOPTS], `the script's beginning in a sparse environment: ${JSON.stringify(sparse)}`);
  assert.equal(sparse.keeper?.[4], 'HOME,PATH,', `the keeper of a script with only PATH and HOME: ${JSON.stringify(sparse)}`);
}));

// The review of f06d2a3 and c035d81 (P2): a startup file that sets IFS=:, with the two exported
// functions of lab case L5c. Split on that IFS, the names `compgen` writes one to a line would be one
// word, and neither function would be removed: both would reach --start, --verify and the guardian.
test('[RE2] a startup file that sets IFS=:, with two exported functions in the run\'s environment: the script still removes each by its name, and nothing it starts takes either or the startup file', () => withStartupProbe(({beginning, self, children, run, dir}) => {
  const startup = join(dir, 'startup.sh');
  writeFileSync(startup, 'IFS=:\nRAN_STARTUP=yes\n');
  const env = {PATH: process.env.PATH, HOME: '/home/proof', BASH_ENV: startup,
    'BASH_FUNC_read%%': '() { builtin read "$@"; }', 'BASH_FUNC_cat%%': '() { command cat "$@"; }'};
  const bare = run(`${self}${children}`, env);
  assert.equal(bare.status, 0, `the children did not run: ${bare.stderr}`);
  assert.deepEqual(bare.script?.slice(2), ['declare -fx cat,declare -fx read,', ':'],
    `the script's own shell, without its beginning, did not take both functions and the startup file's IFS: ${JSON.stringify(bare.script)}`);
  assert.deepEqual(bare.guardian?.slice(2, 4), ['declare -fx cat,declare -fx read,', 'yes'],
    `a child started without the script's beginning did not take both functions and the startup file: ${JSON.stringify(bare.guardian)}`);
  const said = run(`${beginning}${self}${children}`, env);
  assert.equal(said.status, 0, `the script's beginning did not run through: ${said.stdout} ${said.stderr}`);
  for (const [who, child] of [['what the script starts', said.guardian], ['the keeper', said.keeper]]) {
    assert.deepEqual(child?.slice(2, 4), ['', ''], `${who} took the run's exported functions or its startup file: ${JSON.stringify(child)}`);
  }
  assert.deepEqual(said.script?.slice(2), ['', 'unset'], `the script's own shell kept a function, or the startup file's IFS: ${JSON.stringify(said.script)}`);
}));

// Startup state the script cannot remove: a function its startup file made read-only. The script
// refuses the run (70) before its first line of work, and so before it takes a lock.
test('[RE3] a function the script cannot remove (made read-only by its startup file): the script refuses the run before its first line of work, and so before it takes a lock', () => withStartupProbe(({beginning, run, shell, dir, out}) => {
  const startup = join(dir, 'startup.sh');
  writeFileSync(startup, 'readonly -f kept\n');
  const env = {PATH: process.env.PATH, HOME: '/home/proof', BASH_ENV: startup, 'BASH_FUNC_kept%%': '() { :; }'};
  const plain = shell('unset -f kept 2>/dev/null; declare -F', env);
  assert.match(plain.stdout, /^declare -frx kept$/m, `the startup file did not keep the function from being removed: ${JSON.stringify(plain.stdout)}`);
  const said = run(`${beginning}printf 'went on\\n' > '${out('after')}'\n`, env);
  assert.equal(said.after, null, 'the script went on with a function it could not remove');
  assert.equal(said.status, 70, `the script's exit: ${said.status}; ${said.stderr}`);
  assert.equal(said.stdout, 'LAB {"t":"error","reason":"cannot clear the bash startup state it inherited"}\n');
}));

// The keeper's comparisons on what a record says (meh4 keeps nocasematch from reaching the keeper; these
// stay byte for byte all the same): the live and the post-death release readings and the go reading,
// each as the holders' program has it, run with `record` standing in for the reader and answering a
// whole record, with and without BASHOPTS=nocasematch.
test('[RC7] the keeper compares what a record says byte for byte, also with BASHOPTS=nocasematch: both release readings take only released=script, and the go reading only a record that begins with go=', () => {
  const holders = readFileSync(HOLDERS, 'utf8');
  const keeper = holders.slice(holders.indexOf('\nif [ "$ROLE" = keeper ]; then\n'), holders.indexOf('\n# The guardian.\n'));
  const blocks = (anchor) => {
    const found = [];
    for (let at = keeper.indexOf(anchor); at !== -1; at = keeper.indexOf(anchor, at + 1)) {
      const end = keeper.indexOf('\n    esac\n', at);
      found.push(keeper.slice(at, end + '\n    esac\n'.length));
    }
    return found;
  };
  const releases = blocks('\n    record "$RELEASED"\n');
  const goes = blocks('\n    record "$RUNS/$RUN.go"\n');
  assert.equal(releases.length, 2, 'the live and the post-death release readings');
  assert.equal(goes.length, 1, 'the go reading');
  const run = (block, line, caseless) => spawnSync('bash', ['-c', `record() { REC=$LINE; return 0; }
leave_released() { echo leaves; exit 0; }
fact() { :; }
MARKED=0 GPID=
while :; do${block}  break
done
echo "stays pid=$GPID"
`], {encoding: 'utf8', env: {PATH: process.env.PATH, LINE: line, ...(caseless ? {BASHOPTS: 'nocasematch'} : {})}}).stdout.trim();
  for (const caseless of [false, true]) {
    const how = caseless ? ' (BASHOPTS=nocasematch)' : '';
    for (const [index, block] of releases.entries()) {
      const which = index === 0 ? 'the live' : 'the post-death';
      assert.equal(run(block, 'released=script', caseless), 'leaves', `${which} release reading of the script's release${how}`);
      for (const other of ['released=SCRIPT', 'Released=script', 'released=scripT', 'RELEASED=SCRIPT']) {
        assert.equal(run(block, other, caseless), 'stays pid=', `${which} release reading of ${other}${how}`);
      }
    }
    assert.equal(run(goes[0], 'go=12:34', caseless), 'stays pid=12', `the go reading of a go record${how}`);
    for (const other of ['GO=12:34', 'Go=12:34', 'gO=12:34']) assert.equal(run(goes[0], other, caseless), 'stays pid=', `the go reading of ${other}${how}`);
  }
});

test('the worker program refuses a directory, limit, identity or holder value it could misuse', () => {
  for (const dir of ['~', '/home/peter', '~/lab/other', 'lagrange-images', '~/lab/lagrange images', '~/$(id)/lagrange-images', "~/a'b/lagrange-images"]) {
    assert.throws(() => renderRemoteScript({...REMOTE, dir}), /lab checkout directory/, dir);
  }
  assert.throws(() => renderRemoteScript({...REMOTE, nodeBinDir: '/bin; rm'}), /unusable node directory/);
  for (const key of ['driverSource', 'sessionSource', 'supervisorSource', 'guardianSource', 'thermalOwnerSource']) {
    assert.throws(() => renderRemoteScript({...REMOTE, [key]: ''}), new RegExp(key));
  }
  assert.throws(() => renderRemoteScript({...REMOTE, runId: '0123456789AB'}), /runId/);
  assert.throws(() => renderRemoteScript({...REMOTE, limits: {...REMOTE.limits, memoryMax: '50%; rm -rf ~'}}), /unusable run limits/);
  assert.throws(() => renderRemoteScript({...REMOTE, limits: {...REMOTE.limits, cpuQuotaPercent: 0}}), /unusable run limits/);
  assert.throws(() => renderRemoteScript({...REMOTE, holder: {...REMOTE.holder, agent: 'a"b'}}), /unusable holder agent/);
  assert.throws(() => renderRemoteScript({...REMOTE, holder: {...REMOTE.holder, expectedMinutes: 0}}), /expectedMinutes/);
  assert.throws(() => renderRemoteScript({...REMOTE, thermalSimulation: {sysRoot: '/tmp/$(id)'}}), /simulated sysfs root/);
});

// The release gate's answers for one run, and the holders' facts around them. One gate proves all four
// scopes of the run, the guardian's first, and names who ran it: the script, or the keeper once it has
// taken the run over.
const RUN = '0123456789ab';
const unitsOf = (units) => units.map((unit) => ({unit, state: 'settled', systemd: null, cgroups: {}}));
const gateUnits = (runId = RUN) => unitsOf(runUnitsWithGuardian(runId));
const heldUnits = () => gateUnits().map((each, index) => (index === 0 ? {...each, state: 'unknown'} : each));
const GATES = Object.freeze({
  script: {t: 'settled', gate: 'script', runId: RUN, at: 'T', units: gateUnits()},
  keeper: {t: 'settled', gate: 'keeper', runId: RUN, at: 'TK', units: gateUnits()},
  scriptHeld: {t: 'unsettled', gate: 'script', runId: RUN, at: 'TU', units: heldUnits()},
  keeperHeld: {t: 'unsettled', gate: 'keeper', runId: RUN, at: 'TKU', units: heldUnits()},
  // The reviewed guardian's own gate, over the run's three scopes: never an answer that counts.
  threeScopes: {t: 'settled', gate: 'guardian', runId: RUN, at: 'TG', units: unitsOf(runUnits(RUN))},
  handoff: {t: 'keeper', runId: RUN, pid: 9, phase: 'handoff', script: 5},
  done: {t: 'guardian', runId: RUN, pid: 7, phase: 'done', code: 0},
  unrecorded: {t: 'guardian', runId: RUN, pid: 7, phase: 'unrecorded', reason: 'cannot write its done record: the gate takes it as lost'},
  lost: {t: 'guardian-lost', runId: RUN, pid: 7, by: 'script', reason: 'no done record'},
  lostToKeeper: {t: 'guardian-lost', runId: RUN, pid: 7, by: 'keeper', reason: 'no done record'},
  released: {t: 'released', runId: RUN, gate: 'script', pid: 5},
  keeperReleased: {t: 'released', runId: RUN, gate: 'keeper', pid: 9},
  unreleased: {t: 'unreleased', runId: RUN, gate: 'script', reason: 'cannot write the release record'},
  keeperLost: {t: 'keeper-lost', runId: RUN, pid: 9, reason: 'fd 8 of the keeper does not hold the machine lock'},
});
// Another run, and a run's facts as that run's: every fact that carries a run id, and every unit a
// gate names, moved to it.
const OTHER = 'ba9876543210';
const asRun = (facts, runId) => facts.map((fact) => (typeof fact.runId !== 'string' ? fact : {...fact, runId,
  ...(Array.isArray(fact.units) ? {units: fact.units.map((each) => ({...each, unit: each.unit.replace(RUN, runId)}))} : {}),
  ...(typeof fact.unit === 'string' ? {unit: fact.unit.replace(RUN, runId)} : {})}));

// One worker's facts: the keeper and the guardian proven ready and the go, as the holders send them,
// then the supervisor's.
const KEEPER_STARTED = Object.freeze({t: 'keeper', runId: RUN, pid: 9, phase: 'started'});
const KEEPER_READY = Object.freeze({t: 'keeper', runId: RUN, pid: 9, phase: 'ready'});
const GUARDIAN_STARTED = Object.freeze({t: 'guardian', runId: RUN, pid: 7, phase: 'started'});
const LAUNCH = Object.freeze([KEEPER_STARTED, KEEPER_READY, GUARDIAN_STARTED, {t: 'guardian', runId: RUN, pid: 7, phase: 'ready'},
  {t: 'guardian', runId: RUN, pid: 7, phase: 'go'}]);
const RUN_FACTS = Object.freeze({
  admission: {t: 'supervision', phase: 'admission', runId: '0123456789ab', outcome: 'headroom-ok', reading: {cpu: 50}, simulated: false},
  scope: {t: 'supervision', phase: 'scope', runId: '0123456789ab', unit: 'lab-images-0123456789ab.scope', cgroup: '/x', limits: {}, observed: {}, expected: {cpu: 'c'}},
  finished: {t: 'supervision', phase: 'finished', runId: '0123456789ab', driverCode: 0, samples: 2, peak: {cpu: 50}, empty: true, kills: 1, waitedMs: 12},
  settled: GATES.script,
});
const JOB = Object.freeze({id: 1, lane: 'fast', file: 'test/a.test.js'});
const DONE = Object.freeze({t: 'done', id: 1, lane: 'fast', file: 'test/a.test.js', code: 0, ms: 5});
const started = () => [...LAUNCH, RUN_FACTS.admission, RUN_FACTS.scope, {t: 'ready'}];
const cleanRun = (...middle) => [...started(), ...middle, RUN_FACTS.finished, GATES.done, RUN_FACTS.settled, GATES.released];

test('a refused or stopped worker is noted, its files run elsewhere, and the receipt keeps its supervision', () => {
  const stoppedRun = [
    ...started(),
    {t: 'thermal', cpu: 70}, {t: 'thermal', cpu: 76},
    {t: 'stopped', runId: '0123456789ab', reason: 'thermal-hold', detail: 'cpu 76C >= 75C', at: 'T', reading: {cpu: 76}},
    {...RUN_FACTS.finished, driverCode: null, peak: {cpu: 76}},
    {...GATES.done, code: 76}, RUN_FACTS.settled, GATES.released,
  ];
  const verdict = aggregate([
    {name: 'hot', facts: stoppedRun, dispatched: [JOB], sshCode: 76},
    {name: 'busy', facts: [{t: 'refused', reason: 'machine busy: another run holds its lock'}], dispatched: [], sshCode: 98},
    {name: 'cool', facts: cleanRun(DONE), dispatched: [JOB], sshCode: 0},
  ], {runId: RUN});
  assert.equal(verdict.ok, true, JSON.stringify([verdict.problems, verdict.supervision]));
  assert.deepEqual([verdict.coverage.ok, verdict.supervision.state], [true, 'clean']);
  assert.deepEqual(verdict.supervision.workers.hot, {state: 'clean', started: true, lifecycle: 'normal', admitted: true, reasons: [],
    firstStop: {reason: 'thermal-hold', detail: 'cpu 76C >= 75C', at: 'T'}}, 'a confirmed clean stop is clean, and keeps its first cause');
  assert.deepEqual(verdict.supervision.workers.busy, {state: 'clean', started: false, reasons: [], firstStop: null});
  assert.ok(verdict.notes.includes('hot: stopped by its supervisor: thermal-hold (cpu 76C >= 75C)'));
  assert.ok(verdict.notes.includes('busy: refused the run: machine busy: another run holds its lock'));
  const summary = summarizeSupervision(stoppedRun, {runId: RUN, sshCode: 76});
  assert.deepEqual([summary.runId, summary.admission.outcome, summary.scope.unit, summary.stop.reason, summary.readings, summary.finished.empty, summary.settled.at],
    ['0123456789ab', 'headroom-ok', 'lab-images-0123456789ab.scope', 'thermal-hold', 2, true, 'T']);
  // The receipt keeps apart the cleanup, the records and what the session showed.
  assert.deepEqual(summary.records, {done: {code: 76}, released: {gate: 'script'}, handoff: null, guardianLost: [], keeperLost: null});
  assert.deepEqual(summary.stream, {sshCode: 76, facts: stoppedRun.length, last: {t: 'released', phase: null, gate: 'script'}});
  assert.equal(summarizeSupervision([{t: 'refused', reason: 'x'}], {runId: RUN}).refused, 'x');
});

test('every file passing is not enough: the run is ok only when each worker\'s cleanup is confirmed', () => {
  const judged = (facts, sshCode = 0) => {
    const verdict = aggregate([{name: 'w', facts, dispatched: [JOB], sshCode}], {runId: RUN});
    return {ok: verdict.ok, coverage: verdict.coverage.ok, supervision: verdict.supervision.state, worker: verdict.supervision.workers.w};
  };
  assert.deepEqual(judged(cleanRun(DONE)).ok, true);
  // The last file passed, then the session was lost before the supervisor and the gate answered.
  const lost = judged([...started(), DONE], 255);
  assert.deepEqual([lost.ok, lost.coverage, lost.supervision], [false, true, 'unconfirmed']);
  assert.match(lost.worker.reasons[0], /before the script's release gate answered \(ssh exit 255\)/);
  // The supervisor finished, but the gate's answer never arrived; or it did, but the release did not.
  assert.equal(judged(cleanRun(DONE).slice(0, -2), 255).supervision, 'unconfirmed');
  const unreleasedYet = judged(cleanRun(DONE).slice(0, -1), 255);
  assert.deepEqual([unreleasedYet.supervision, unreleasedYet.worker.reasons], ['unconfirmed', ['the session ended before the script released the run (ssh exit 255)']]);
  // The supervisor could not empty its scopes: failed, even if the gate settled them later.
  const notEmpty = judged([...started(), DONE, {...RUN_FACTS.finished, empty: false, scopes: {'lab-images-0123456789ab.scope': {state: 'unknown'}}},
    {...GATES.done, code: 77}, RUN_FACTS.settled, GATES.released], SUPERVISOR_EXIT.NOT_EMPTY);
  assert.deepEqual([notEmpty.ok, notEmpty.coverage, notEmpty.supervision], [false, true, 'failed']);
  assert.match(notEmpty.worker.reasons[0], /could not empty its scopes/);
  assert.equal(judged(cleanRun(DONE), SUPERVISOR_EXIT.NOT_EMPTY).supervision, 'failed', 'exit 77 alone');
  // The gate reported scopes it could not settle, and the session ended without its answer.
  const held = judged([...cleanRun(DONE).slice(0, -2), {...GATES.scriptHeld, units: gateUnits().map((each) => (each.unit === 'lab-images-0123456789ab.scope' ? {...each, state: 'unknown'} : each))}], 255);
  assert.deepEqual([held.supervision, held.worker.reasons], ['failed', ['the script\'s release gate could not settle: lab-images-0123456789ab.scope unknown']]);
  // The supervisor died after admitting the run: the gate settled, but the run's record is missing.
  const killed = judged([...started(), DONE, {...GATES.done, code: 137}, RUN_FACTS.settled, GATES.released], 137);
  assert.deepEqual([killed.supervision, killed.worker.reasons], ['failed', ['the supervisor admitted the run and left no finished record']]);
  // Nothing arrived at all: nobody knows what the worker started.
  assert.equal(judged([], 255).supervision, 'unconfirmed');
  assert.equal(judged([{t: 'ready'}, DONE], 0).supervision, 'unconfirmed', 'files without supervision evidence');
  // A refusal of the supervisor's is clean once the gate settled and the script released the run.
  assert.equal(judged([...LAUNCH, RUN_FACTS.admission, {t: 'refused', runId: '0123456789ab', reason: 'thermal admission refused'}, {...GATES.done, code: 73},
    RUN_FACTS.settled, GATES.released], 73).supervision, 'clean');
  // A guardian that was not ready: nothing of the run started, the gate settled, the script released.
  const guardianRefused = [KEEPER_STARTED, KEEPER_READY, GUARDIAN_STARTED, {t: 'refused', reason: 'the lock guardian was not ready: the guardian has a lock open on fd 8'},
    RUN_FACTS.settled];
  assert.equal(judged([...guardianRefused, GATES.released], GUARDIAN_EXIT.NOT_READY).supervision, 'clean');
  assert.equal(judged(guardianRefused, 255).supervision, 'unconfirmed', 'a proven keeper is released by a release record, or the run is not confirmed');
  // A keeper that was not ready: fenced, nothing of the run started, the gate settled, no keeper to release.
  assert.equal(judged([KEEPER_STARTED, {t: 'refused', reason: 'the release keeper was not ready: fd 8 of the keeper does not hold the machine lock'},
    RUN_FACTS.settled], GUARDIAN_EXIT.NOT_READY).supervision, 'clean');
  // The guardian left without its done record: the gate stopped and settled the run, which still fails it.
  const lostGuardian = judged([...started(), DONE, RUN_FACTS.finished, GATES.lost, RUN_FACTS.settled, GATES.released], GUARDIAN_EXIT.LOST);
  assert.deepEqual([lostGuardian.ok, lostGuardian.supervision], [false, 'failed']);
  assert.deepEqual(lostGuardian.worker.reasons, ['the lock guardian left without its done record']);
  assert.equal(judged(cleanRun(DONE), GUARDIAN_EXIT.LOST).supervision, 'failed', 'exit 78 alone');
  assert.equal(judged(cleanRun(DONE), GUARDIAN_EXIT.KEEPER_LOST).supervision, 'failed', 'exit 79 alone');
});

// One worker's session, judged on each part separately: coverage, supervision, the overall verdict,
// and the settlement and records the receipt keeps.
function judgedSession(facts, sshCode) {
  const verdict = aggregate([{name: 'w', facts, dispatched: [JOB], sshCode}], {runId: RUN});
  const receipt = summarizeSupervision(facts, {runId: RUN, sshCode});
  return {coverage: verdict.coverage.ok, supervision: verdict.supervision.state, ok: verdict.ok, reasons: verdict.supervision.workers.w.reasons,
    notes: verdict.notes, lifecycle: receipt.lifecycle, records: receipt.records, orphans: receipt.gates.filter((gate) => gate.orphan).length,
    settled: receipt.settled && {gate: receipt.settled.gate, at: receipt.settled.at, units: receipt.settled.units.length}};
}
// A run that passed its one file, then `more`.
const passedRun = (...more) => [...started(), DONE, ...more];

test('[V1] an answer over three scopes never counts: the session ended after it, and before the script\'s gate answered: unconfirmed, and the receipt names no settlement', () => {
  const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.done, GATES.threeScopes), 255);
  assert.equal(run.coverage, true, 'coverage');
  assert.equal(run.supervision, 'unconfirmed', 'three scopes were taken for the run\'s four');
  assert.equal(run.ok, false, 'verdict');
  assert.deepEqual(run.reasons, ['the session ended before the script\'s release gate answered (ssh exit 255)']);
  assert.equal(run.settled, null, 'the receipt\'s settlement');
  assert.equal(run.lifecycle, 'normal');
});

test('[V2] the script\'s gate could not settle, and the session ended: failed, whatever else answered, and the receipt names no settlement', () => {
  for (const facts of [passedRun(RUN_FACTS.finished, GATES.done, GATES.scriptHeld), passedRun(RUN_FACTS.finished, GATES.done, GATES.threeScopes, GATES.scriptHeld)]) {
    const run = judgedSession(facts, 255);
    assert.equal(run.coverage, true, 'coverage');
    assert.equal(run.supervision, 'failed', 'an unresolved gate was hidden');
    assert.equal(run.ok, false, 'verdict');
    assert.deepEqual(run.reasons, [`the script's release gate could not settle: lab-images-${RUN}-guardian.scope unknown`]);
    assert.equal(run.settled, null, 'the receipt\'s settlement');
  }
});

test('[V3] the script\'s gate settled all four scopes after the guardian\'s done record, then the script released the run: clean, and nothing less is', () => {
  const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.released), 0);
  assert.deepEqual([run.coverage, run.supervision, run.ok, run.reasons, run.lifecycle], [true, 'clean', true, [], 'normal']);
  assert.deepEqual(run.settled, {gate: 'script', at: 'T', units: 4}, 'the receipt\'s settlement');
  assert.deepEqual([run.records.done, run.records.released], [{code: 0}, {gate: 'script'}]);
  for (const [what, facts, state, reasons] of [
    ['no release', passedRun(RUN_FACTS.finished, GATES.done, GATES.script), 'unconfirmed', ['the session ended before the script released the run (ssh exit 255)']],
    ['a release before the settlement', passedRun(RUN_FACTS.finished, GATES.done, GATES.released, GATES.script), 'unconfirmed',
      ['the session ended before the script released the run (ssh exit 255)']],
    ['no done record', passedRun(RUN_FACTS.finished, GATES.script, GATES.released), 'failed',
      ['the lock guardian\'s done record did not come before the script\'s release gate settled the run']],
    ['the done record after the settlement', passedRun(RUN_FACTS.finished, GATES.script, GATES.done, GATES.released), 'failed',
      ['the lock guardian\'s done record did not come before the script\'s release gate settled the run']],
    ['the keeper\'s release instead of the script\'s', passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.keeperReleased), 'failed',
      ['contradictory evidence: the keeper\'s gate answered before it took the run over']],
  ]) {
    const other = judgedSession(facts, 255);
    assert.deepEqual([other.supervision, other.ok, other.reasons], [state, false, reasons], what);
  }
});

test('[V4] the script lost and the keeper took the run over: the keeper\'s gate settles it, whether the script was lost while the run ran or after the guardian left', () => {
  for (const facts of [passedRun(GATES.handoff, RUN_FACTS.finished, GATES.done, GATES.keeper, GATES.keeperReleased),
    passedRun(RUN_FACTS.finished, GATES.done, GATES.scriptHeld, GATES.handoff, GATES.keeper, GATES.keeperReleased)]) {
    const run = judgedSession(facts, 255);
    assert.deepEqual([run.coverage, run.supervision, run.ok, run.reasons], [true, 'clean', true, []]);
    assert.deepEqual(run.settled, {gate: 'keeper', at: 'TK', units: 4}, 'the receipt\'s settlement');
    assert.equal(run.lifecycle, 'handoff');
    assert.deepEqual([run.records.handoff, run.records.released], [{script: 5, record: 'rewritten'}, {gate: 'keeper'}]);
    assert.ok(run.notes.includes('w: the remote script was lost; its release keeper took the run over and settled it'), JSON.stringify(run.notes));
  }
  // The receipt keeps the cleanup apart from the release: a settlement the session showed is kept,
  // whether or not its holder's release followed.
  for (const [what, facts, state, reasons, settled = null] of [
    ['taken over, and the session ended before the keeper\'s gate answered', passedRun(GATES.handoff, RUN_FACTS.finished, GATES.done), 'unconfirmed',
      ['the session ended before the keeper\'s release gate answered (ssh exit 255)']],
    ['the keeper\'s gate settled, and the session ended before its release', passedRun(RUN_FACTS.finished, GATES.done, GATES.handoff, GATES.keeper), 'unconfirmed',
      ['the session ended before the keeper released the run (ssh exit 255)'], {gate: 'keeper', at: 'TK', units: 4}],
    ['the keeper\'s gate could not settle', passedRun(RUN_FACTS.finished, GATES.done, GATES.scriptHeld, GATES.handoff, GATES.keeperHeld), 'failed',
      [`the keeper's release gate could not settle: lab-images-${RUN}-guardian.scope unknown`]],
    ['the session ended as the script died with its gate unsettled', passedRun(RUN_FACTS.finished, GATES.done, GATES.scriptHeld), 'failed',
      [`the script's release gate could not settle: lab-images-${RUN}-guardian.scope unknown`]],
    ['the script\'s release with the keeper\'s answer', passedRun(RUN_FACTS.finished, GATES.done, GATES.handoff, GATES.keeper, GATES.released), 'failed',
      ['contradictory evidence: the script reported on the run after the keeper took it over']],
  ]) {
    const run = judgedSession(facts, 255);
    assert.deepEqual([run.supervision, run.ok, run.reasons, run.settled], [state, false, reasons, settled], what);
  }
});

test('[V5] the guardian lost: failed whatever the transport\'s exit, and the receipt keeps the gate\'s answer as observed', () => {
  for (const [facts, reasons, gate] of [
    [passedRun(RUN_FACTS.finished, GATES.lost, GATES.script, GATES.released), ['the lock guardian left without its done record'], 'script'],
    [passedRun(GATES.lost, GATES.script, GATES.released), ['the lock guardian left without its done record', 'the supervisor admitted the run and left no finished record'], 'script'],
    [passedRun(GATES.handoff, RUN_FACTS.finished, GATES.lostToKeeper, GATES.keeper, GATES.keeperReleased), ['the lock guardian left without its done record'], 'keeper'],
  ]) {
    // The transport's own exit first: a lost guardian alone, and not exit 78, must fail the run.
    for (const sshCode of [255, GUARDIAN_EXIT.LOST]) {
      const run = judgedSession(facts, sshCode);
      assert.equal(run.coverage, true, 'coverage');
      assert.equal(run.supervision, 'failed', `supervision (ssh exit ${sshCode})`);
      assert.equal(run.ok, false, 'verdict');
      assert.deepEqual(run.reasons, reasons);
      assert.deepEqual(run.settled, {gate, at: gate === 'script' ? 'T' : 'TK', units: 4}, 'the receipt\'s settlement');
      assert.equal(run.lifecycle, 'guardian-lost');
      assert.deepEqual(run.records.guardianLost, [gate]);
    }
  }
});

test('[V6] a settled answer that does not prove every scope of the run, or names no holder\'s gate, does not settle it', () => {
  for (const [what, answer, state] of [
    ['the guardian\'s scope left out', {...GATES.script, units: unitsOf(runUnits(RUN))}, 'failed'],
    ['a scope it could not prove', {...GATES.script, units: gateUnits().map((each, index) => (index === 3 ? {...each, state: 'unknown'} : each))}, 'failed'],
    ['another run\'s scopes', {...GATES.script, runId: OTHER, units: gateUnits(OTHER)}, 'failed'],
    ['no gate named', {t: 'settled', runId: RUN, at: 'T', units: gateUnits()}, 'unconfirmed'],
    ['the reviewed guardian\'s gate over all four', {...GATES.script, gate: 'guardian'}, 'unconfirmed'],
  ]) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.done, answer, GATES.released), 0);
    assert.equal(run.coverage, true, `${what}: coverage`);
    assert.equal(run.supervision, state, `${what}: supervision`);
    assert.equal(run.ok, false, `${what}: verdict`);
    assert.equal(run.settled, null, `${what}: the receipt's settlement`);
  }
});

test('[V7] the guardian lost and the session ended before the gate answered: failed, and neither the reasons nor the receipt claim a settlement', () => {
  for (const [facts, gate] of [[passedRun(RUN_FACTS.finished, GATES.lost), 'script'], [passedRun(GATES.handoff, RUN_FACTS.finished, GATES.lostToKeeper), 'keeper']]) {
    const run = judgedSession(facts, 255);
    assert.equal(run.coverage, true, 'coverage');
    assert.equal(run.supervision, 'failed', 'supervision');
    assert.equal(run.ok, false, 'verdict');
    assert.deepEqual(run.reasons, ['the lock guardian left without its done record', `the session ended before the ${gate}'s release gate answered (ssh exit 255)`]);
    assert.equal(run.settled, null, 'the receipt\'s settlement');
    assert.equal(run.lifecycle, 'guardian-lost');
  }
});

test('[V8] the guardian could not write its done record: failed as a missing record, and the receipt keeps the gate\'s answer', () => {
  for (const sshCode of [GUARDIAN_EXIT.LOST, 255]) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.unrecorded, GATES.lost, GATES.script, GATES.released), sshCode);
    assert.equal(run.coverage, true, 'coverage');
    assert.equal(run.supervision, 'failed', 'supervision');
    assert.equal(run.ok, false, 'verdict');
    assert.deepEqual(run.reasons, ['the lock guardian could not write its done record']);
    assert.deepEqual(run.settled, {gate: 'script', at: 'T', units: 4}, 'the receipt\'s settlement');
    assert.equal(run.lifecycle, 'guardian-lost');
    assert.equal(run.records.done, 'unrecorded');
  }
});

test('[V9] evidence of two holders running the gate at once, or of a takeover of a released run, is contradictory: failed, with no settlement', () => {
  for (const [what, facts, sshCode] of [
    ['two handoffs', passedRun(RUN_FACTS.finished, GATES.done, GATES.handoff, GATES.handoff, GATES.keeper, GATES.keeperReleased), 255],
    ['a keeper answer with no handoff', passedRun(RUN_FACTS.finished, GATES.done, GATES.keeper, GATES.keeperReleased), 0],
    ['a keeper answer before its handoff', passedRun(RUN_FACTS.finished, GATES.done, GATES.keeper, GATES.handoff, GATES.keeperReleased), 255],
    ['a lost guardian reported by the keeper before its handoff', passedRun(RUN_FACTS.finished, GATES.lostToKeeper, GATES.handoff, GATES.keeper, GATES.keeperReleased), 255],
    ['the script\'s release after a handoff', passedRun(RUN_FACTS.finished, GATES.done, GATES.handoff, GATES.script, GATES.released), 0],
    ['the script\'s report of a lost guardian after a handoff', passedRun(GATES.handoff, RUN_FACTS.finished, GATES.lost, GATES.keeper, GATES.keeperReleased), GUARDIAN_EXIT.LOST],
    ['the script\'s report of a lost keeper after a handoff', passedRun(RUN_FACTS.finished, GATES.done, GATES.handoff, GATES.script, GATES.keeperLost), GUARDIAN_EXIT.KEEPER_LOST],
    ['a handoff after the script released the run', passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.released, GATES.handoff, GATES.keeper, GATES.keeperReleased), 0],
  ]) {
    const run = judgedSession(facts, sshCode);
    assert.equal(run.coverage, true, `${what}: coverage`);
    assert.equal(run.supervision, 'failed', `${what}: supervision`);
    assert.equal(run.ok, false, `${what}: verdict`);
    assert.equal(run.settled, null, `${what}: the receipt's settlement`);
    assert.equal(run.lifecycle, 'contradictory', `${what}: lifecycle`);
    assert.equal(run.reasons.length, 1, `${what}: ${JSON.stringify(run.reasons)}`);
    assert.match(run.reasons[0], /^contradictory evidence: /, what);
  }
});

test('[V9b] an answer of the script\'s gate after the handoff, from a pass the script left in flight, is kept but neither counts nor conflicts', () => {
  for (const orphan of [{...GATES.script, at: 'TO'}, {...GATES.scriptHeld, at: 'TOU'}]) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.done, GATES.scriptHeld, GATES.handoff, orphan, GATES.keeper, GATES.keeperReleased), 255);
    assert.deepEqual([run.supervision, run.ok, run.lifecycle, run.orphans], ['clean', true, 'handoff', 1], orphan.t);
    assert.deepEqual(run.settled, {gate: 'keeper', at: 'TK', units: 4});
  }
  // The orphan alone settles nothing: the keeper's gate has not answered.
  const alone = judgedSession(passedRun(RUN_FACTS.finished, GATES.done, GATES.handoff, GATES.script), 255);
  assert.deepEqual([alone.supervision, alone.settled, alone.reasons], ['unconfirmed', null, ['the session ended before the keeper\'s release gate answered (ssh exit 255)']]);
});

test('[V10] a fact of another run in a session fails it, whatever this run\'s own gates said', () => {
  for (const [what, stray] of [['a handoff', GATES.handoff], ['a lost guardian', GATES.lost], ['a three-scope answer', GATES.threeScopes], ['a keeper\'s answer', GATES.keeper]]) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.done, ...asRun([stray], OTHER), GATES.script, GATES.released), 0);
    assert.equal(run.coverage, true, `${what}: coverage`);
    assert.equal(run.supervision, 'failed', `${what}: supervision`);
    assert.equal(run.ok, false, `${what}: verdict`);
    assert.equal(run.settled, null, `${what}: the receipt's settlement`);
    assert.equal(run.reasons.length, 1, `${what}: ${JSON.stringify(run.reasons)}`);
    assert.match(run.reasons[0], new RegExp(`of another run \\(${OTHER}\\)`), what);
  }
});

test('[V11] a session whose every fact is another run\'s fails, even a complete and clean one', () => {
  const run = judgedSession(asRun(passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.released), OTHER), 0);
  assert.equal(run.coverage, true, 'coverage');
  assert.equal(run.supervision, 'failed', 'supervision');
  assert.equal(run.ok, false, 'verdict');
  assert.equal(run.settled, null, 'the receipt\'s settlement');
  assert.equal(run.reasons.length, 1, JSON.stringify(run.reasons));
  assert.match(run.reasons[0], new RegExp(`of another run \\(${OTHER}\\)`));
});

test('[V12] a gate\'s answer settles the run only unit by unit: one unit named by joining the four, or one unit too many, does not', () => {
  const units = gateUnits();
  for (const [what, answer] of [
    ['one unit named by joining the four', {...GATES.script, units: [{...units[0], unit: units.map((each) => each.unit).join(' ')}]}],
    ['the four and one more', {...GATES.script, units: [...units, {...units[0], unit: 'lab-images-0123456789ab-other.scope'}]}],
  ]) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.done, answer, GATES.released), 0);
    assert.equal(run.coverage, true, `${what}: coverage`);
    assert.equal(run.supervision, 'failed', `${what}: supervision`);
    assert.equal(run.ok, false, `${what}: verdict`);
    assert.equal(run.settled, null, `${what}: the receipt's settlement`);
    assert.match(run.reasons[0] ?? '', /^the script's release gate said settled without proving every scope of run 0123456789ab: /, what);
  }
});

test('[V13] a done record the guardian could not write fails the worker in every lifecycle, at any exit of the transport, with the settlement kept apart', () => {
  for (const [what, facts, gate] of [
    ['reported lost by the script', passedRun(RUN_FACTS.finished, GATES.unrecorded, GATES.lost, GATES.script, GATES.released), 'script'],
    ['not reported lost at all', passedRun(RUN_FACTS.finished, GATES.unrecorded, GATES.script, GATES.released), 'script'],
    ['the script lost after it, the keeper reporting it lost', passedRun(RUN_FACTS.finished, GATES.unrecorded, GATES.handoff, GATES.lostToKeeper, GATES.keeper, GATES.keeperReleased), 'keeper'],
    ['the script lost while the run ran, nobody reporting it lost', passedRun(GATES.handoff, RUN_FACTS.finished, GATES.unrecorded, GATES.keeper, GATES.keeperReleased), 'keeper'],
  ]) {
    for (const sshCode of [0, 255, GUARDIAN_EXIT.LOST]) {
      const run = judgedSession(facts, sshCode);
      assert.deepEqual([run.supervision, run.ok, run.reasons[0]], ['failed', false, 'the lock guardian could not write its done record'], `${what} (ssh exit ${sshCode})`);
      assert.deepEqual(run.settled, {gate, at: gate === 'script' ? 'T' : 'TK', units: 4}, `${what}: the receipt's settlement`);
      assert.equal(run.records.done, 'unrecorded', what);
    }
  }
  // The session cut before the guardian tried to write it, and after it failed to.
  const before = judgedSession(passedRun(RUN_FACTS.finished), 255);
  assert.deepEqual([before.supervision, before.reasons], ['unconfirmed', ['the session ended before the script\'s release gate answered (ssh exit 255)']]);
  const after = judgedSession(passedRun(RUN_FACTS.finished, GATES.unrecorded), 255);
  assert.deepEqual([after.supervision, after.reasons],
    ['failed', ['the lock guardian could not write its done record', 'the session ended before the script\'s release gate answered (ssh exit 255)']]);
});

test('[V14] a keeper not proven at the script\'s release, or a release record that could not be written, fails the worker', () => {
  for (const [what, facts, sshCode, gate] of [
    ['the keeper not proven', passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.keeperLost), GUARDIAN_EXIT.KEEPER_LOST, 'script'],
    ['the keeper not proven, and then taking the run over', passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.keeperLost, GATES.handoff, GATES.keeper, GATES.keeperReleased), 255, 'keeper'],
  ]) {
    const run = judgedSession(facts, sshCode);
    assert.deepEqual([run.supervision, run.ok], ['failed', false], what);
    assert.deepEqual(run.reasons, [`the keeper could not be proven to hold both locks when the script released the run: ${GATES.keeperLost.reason}`], what);
    assert.equal(run.settled?.gate, gate, what);
    assert.equal(run.records.keeperLost, GATES.keeperLost.reason, what);
  }
  for (const [what, facts, gate] of [
    ['the script\'s', passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.unreleased), 'script'],
    ['the script\'s, and the keeper then taking the run over', passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.unreleased, GATES.handoff, GATES.keeper, GATES.keeperReleased), 'keeper'],
    ['the keeper\'s', passedRun(RUN_FACTS.finished, GATES.done, GATES.handoff, GATES.keeper, {...GATES.unreleased, gate: 'keeper'}), 'keeper'],
  ]) {
    const run = judgedSession(facts, 255);
    assert.deepEqual([run.supervision, run.ok, run.settled?.gate], ['failed', false, gate], what);
    assert.match(run.reasons.join('; '), /^the (script|keeper) could not write the run's release record$/, what);
  }
});

test('[V15] nothing of the run may speak after the release that counts but the keeper as it leaves: a guardian launched late, a gate pass or another release is contradictory', () => {
  const late = [{t: 'guardian', runId: RUN, pid: 17, phase: 'started'}, {t: 'guardian', runId: RUN, pid: 17, phase: 'left', reason: 'the script did not confirm the guardian'}];
  for (const [what, facts, sshCode] of [
    ['a guardian started and gone after the script\'s release', passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.released, ...late), 0],
    ['a guardian started and gone after the keeper\'s release', passedRun(RUN_FACTS.finished, GATES.done, GATES.handoff, GATES.keeper, GATES.keeperReleased, ...late), 255],
    ['a gate pass after the script\'s release', passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.released, {...GATES.script, at: 'T2'}), 0],
    ['a second release of the keeper\'s', passedRun(RUN_FACTS.finished, GATES.done, GATES.handoff, GATES.keeper, GATES.keeperReleased, GATES.keeperReleased), 255],
    ['the supervisor after the script\'s release', passedRun(GATES.done, GATES.script, GATES.released, RUN_FACTS.finished), 0],
  ]) {
    const run = judgedSession(facts, sshCode);
    assert.deepEqual([run.supervision, run.ok, run.lifecycle, run.settled], ['failed', false, 'contradictory', null], what);
    assert.equal(run.reasons.length, 1, `${what}: ${JSON.stringify(run.reasons)}`);
    assert.match(run.reasons[0], /^contradictory evidence: the run went on after its release \(/, what);
  }
  // The keeper's own leaving after the script's release, and what it may say before it: clean.
  for (const phase of ['waiting', 'unknown']) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.released,
      {t: 'keeper', runId: RUN, pid: 9, phase, reason: 'r'}, {t: 'keeper', runId: RUN, pid: 9, phase: 'left', reason: 'the run was released'}), 0);
    assert.deepEqual([run.supervision, run.ok, run.lifecycle], ['clean', true, 'normal'], phase);
  }
  // The script's facts before a handoff come before the release that counts: they decide nothing here.
  const before = judgedSession(passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.unreleased, GATES.handoff, GATES.keeper, GATES.keeperReleased), 255);
  assert.equal(before.lifecycle, 'handoff');
});

test('the controller judges a session only against the run id it issued', () => {
  const facts = passedRun(RUN_FACTS.finished, GATES.done, GATES.script, GATES.released);
  for (const runId of [undefined, null, '', 'run', '0123456789AB', OTHER.slice(1)]) {
    assert.throws(() => settlementOf(facts, {runId}), /run id/, String(runId));
    assert.throws(() => judgeSupervision({facts, sshCode: 0, runId}), /run id/, String(runId));
    assert.throws(() => summarizeSupervision(facts, {runId}), /run id/, String(runId));
    assert.throws(() => aggregate([{name: 'w', facts, dispatched: [JOB], sshCode: 0}], {runId}), /run id/, String(runId));
  }
  assert.equal(summarizeSupervision(asRun(facts, OTHER), {runId: RUN}).runId, RUN, 'the receipt names the run the controller issued');
});

test('the first stop is the one the receipt keeps', () => {
  const facts = cleanRun(
    {t: 'stopped', runId: '0123456789ab', reason: 'telemetry-lost', detail: 'no reading within 5000 ms', at: 'T1'},
    {t: 'stopped', runId: '0123456789ab', reason: 'controller-lost', detail: 'later', at: 'T2'},
  );
  assert.deepEqual(judgeSupervision({facts, sshCode: 76, runId: RUN}).firstStop, {reason: 'telemetry-lost', detail: 'no reading within 5000 ms', at: 'T1'});
  assert.equal(summarizeSupervision(facts, {runId: RUN}).stop.reason, 'telemetry-lost');
});

test('the driver splits the session into the snapshot and the commands, whatever the chunk boundaries', () => {
  const tar = Buffer.from('0123456789abcdef');
  const session = Buffer.concat([Buffer.from(`TAR ${tar.length}\n`), tar, Buffer.from('{"run":{"id":1,"lane":"fast","file":"test/a.test.js"}}\n{"end":true}\n')]);
  for (const size of [1, 3, 7, session.length]) {
    const received = [];
    const lines = [];
    let ended = 0;
    const reader = createFrameReader({onTarChunk: (part) => received.push(part), onTarEnd: () => { ended += 1; }, onLine: (line) => lines.push(line)});
    for (let at = 0; at < session.length; at += size) reader.push(session.subarray(at, at + size));
    reader.end();
    assert.equal(Buffer.concat(received).toString(), tar.toString(), `chunk size ${size}: the tar bytes, exactly`);
    assert.equal(ended, 1);
    assert.deepEqual(lines, ['{"run":{"id":1,"lane":"fast","file":"test/a.test.js"}}', '{"end":true}']);
  }
  assert.throws(() => createFrameReader({onTarChunk() {}, onTarEnd() {}, onLine() {}}).push(Buffer.from('HELLO\n')), /TAR header/);
  const short = createFrameReader({onTarChunk() {}, onTarEnd() {}, onLine() {}});
  short.push(Buffer.from('TAR 10\nabc'));
  assert.throws(() => short.end(), /before the snapshot was complete/);
});

test('the driver runs only a known lane over a plain test path', () => {
  assert.deepEqual(parseCommand('{"run":{"id":3,"lane":"recovery","file":"test/x.test.js"}}'), {run: {id: 3, lane: 'recovery', file: 'test/x.test.js'}});
  assert.deepEqual(parseCommand('{"end":true}'), {end: true});
  for (const bad of ['{"run":{"id":1,"lane":"nightly","file":"test/x.test.js"}}', '{"run":{"id":1,"lane":"fast","file":"src/x.js"}}',
    '{"run":{"id":1,"lane":"fast","file":"test/$(id).test.js"}}', '{"run":{"id":"1","lane":"fast","file":"test/x.test.js"}}', '{"run":{"id":1,"lane":"__proto__","file":"test/x.test.js"}}']) {
    assert.throws(() => parseCommand(bad), /unusable lab command/, bad);
  }
  assert.deepEqual(Object.fromEntries(Object.entries(LANES).map(([lane, {flag}]) => [lane, flag])), LANE_FLAGS, 'controller and driver agree on the lane flags');
});

test('only LAB-prefixed JSON lines are facts', () => {
  assert.deepEqual(parseLabLine('LAB {"t":"done","id":1,"code":0}'), {t: 'done', id: 1, code: 0});
  assert.equal(parseLabLine('LAB not json'), null);
  assert.equal(parseLabLine('ok 1 - something'), null);
});

const dispatched = (...entries) => entries.map(([id, lane, file]) => ({id, lane, file}));

test('the verdict sums every worker, counts sweeps by name, and times each file from its own process', () => {
  const green = aggregate([
    {name: 'a', dispatched: dispatched([1, 'fast', 'test/a.test.js'], [2, 'recovery', 'test/r.test.js']), facts: [
      {t: 'ready'},
      {t: 'result', lane: 'fast', file: '/w/test/a.test.js', name: 'a works', nesting: 0, status: 'pass', ms: 120},
      {t: 'summary', lane: 'fast', key: 'tests', value: 3}, {t: 'summary', lane: 'fast', key: 'pass', value: 3},
      {t: 'done', id: 1, lane: 'fast', file: 'test/a.test.js', code: 0, ms: 900},
      {t: 'result', lane: 'recovery', file: '/w/test/r.test.js', name: 'exhaustive-recovery: every write', nesting: 0, status: 'pass', ms: 800},
      {t: 'summary', lane: 'recovery', key: 'tests', value: 1}, {t: 'done', id: 2, lane: 'recovery', file: 'test/r.test.js', code: 0, ms: 1500},
    ]},
    {name: 'b', dispatched: dispatched([3, 'fast', 'test/b.test.js']), facts: [
      {t: 'ready'}, {t: 'summary', lane: 'fast', key: 'tests', value: 2}, {t: 'summary', lane: 'fast', key: 'pass', value: 2},
      {t: 'done', id: 3, lane: 'fast', file: 'test/b.test.js', code: 0, ms: 400},
    ]},
    {name: 'c', dispatched: [], sshCode: 255, facts: []},
  ], {runId: RUN});
  assert.equal(green.coverage.ok, true);
  assert.deepEqual([green.supervision.state, green.ok], ['unconfirmed', false], 'these sessions carry no supervision evidence, and c never answered');
  assert.deepEqual(green.totals.fast, {tests: 5, pass: 5});
  assert.equal(green.totals.recovery.sweeps, 1);
  assert.deepEqual(green.fileMs.fast['test/a.test.js'], {ms: 900, worker: 'a'}, 'the file\'s whole process, not its tests\' sum');
  assert.deepEqual(green.problems, []);
  assert.match(green.notes[0], /c: never became ready \(ssh exit 255\); it took no files/);
});

test('a lost file, a crash without a reported failure, a worker error or an undispatched file fails the run', () => {
  const lost = aggregate([{name: 'a', sshCode: 255, dispatched: dispatched([1, 'fast', 'test/a.test.js']), facts: [{t: 'ready'}]}], {runId: RUN});
  assert.equal(lost.ok, false);
  assert.match(lost.problems[0], /\[fast\] test\/a\.test\.js never finished \(ssh exit 255\)/, 'a silent worker is not a passing worker');

  const crashed = aggregate([{name: 'a', dispatched: dispatched([1, 'fast', 'test/a.test.js']), facts: [
    {t: 'ready'}, {t: 'done', id: 1, lane: 'fast', file: 'test/a.test.js', code: 1, ms: 50, stderr: 'SyntaxError: bad'},
  ]}], {runId: RUN});
  assert.equal(crashed.ok, false);
  assert.match(crashed.problems[0], /exited 1 without a reported failure: SyntaxError: bad/);

  const failed = aggregate([{name: 'a', dispatched: dispatched([1, 'fast', 'test/a.test.js']), facts: [
    {t: 'ready'},
    {t: 'result', lane: 'fast', file: '/w/test/a.test.js', name: 'inner', nesting: 1, status: 'fail', ms: 3, error: {message: 'boom'}},
    {t: 'summary', lane: 'fast', key: 'fail', value: 1}, {t: 'done', id: 1, lane: 'fast', file: 'test/a.test.js', code: 1, ms: 50},
  ]}], {runId: RUN});
  assert.equal(failed.ok, false);
  assert.equal(failed.failures[0].error.message, 'boom');
  assert.deepEqual(failed.problems, [], 'a reported test failure is a failure, not also a crash');

  const rerun = aggregate([
    {name: 'flaky', sshCode: 255, dispatched: dispatched([1, 'fast', 'test/a.test.js']), facts: [{t: 'ready'}]},
    {name: 'steady', dispatched: dispatched([1, 'fast', 'test/a.test.js']), facts: [{t: 'ready'}, {t: 'done', id: 1, lane: 'fast', file: 'test/a.test.js', code: 0, ms: 10}]},
  ], {runId: RUN});
  assert.equal(rerun.coverage.ok, true, 'a file lost with a dropped worker and completed on another is not a coverage failure');
  assert.equal(rerun.supervision.workers.flaky.state, 'unconfirmed', 'the dropped worker\'s cleanup is not confirmed');
  assert.match(rerun.notes[0], /flaky: \[fast\] test\/a\.test\.js was lost when the worker dropped \(ssh exit 255\) and re-run on another worker/);

  const locked = aggregate([{name: 'a', dispatched: [], facts: [{t: 'error', reason: 'another lab run holds this worker'}]}], {runId: RUN});
  assert.equal(locked.ok, false);
  const orphaned = aggregate([], {undispatched: [{id: 9, lane: 'fast', file: 'test/z.test.js'}], runId: RUN});
  assert.equal(orphaned.ok, false);
  assert.match(orphaned.problems[0], /1 file\(s\) were never dispatched/);
});

test('timings are stored in controller time and smoothed', () => {
  const workers = new Map([['slow', {speed: 2}]]);
  const first = recordTimings({}, {fast: {'test/a.test.js': {ms: 4000, worker: 'slow'}}}, workers);
  assert.equal(first.fast['test/a.test.js'], 2000, 'a slow worker\'s 4 s is 2 s of controller time');
  const second = recordTimings(first, {fast: {'test/a.test.js': {ms: 8000, worker: 'slow'}}}, workers);
  assert.equal(second.fast['test/a.test.js'], 3000, 'half the old estimate plus half the new one');
  assert.equal(first.fast['test/a.test.js'], 2000, 'the previous timings object is not mutated');
});

async function collect(events, lane = 'fast') {
  const previous = process.env.LAB_LANE;
  process.env.LAB_LANE = lane;
  try {
    async function* source() { yield* events; }
    const lines = [];
    for await (const chunk of labSuiteReporter(source())) lines.push(parseLabLine(chunk.trimEnd()));
    return lines;
  } finally {
    if (previous === undefined) delete process.env.LAB_LANE; else process.env.LAB_LANE = previous;
  }
}

test('the reporter emits top-level results, every failure with its own message, and the run summary', async () => {
  const cause = Object.assign(new Error('expected 1 to equal 2'), {code: 'ERR_ASSERTION'});
  const facts = await collect([
    {type: 'test:pass', data: {name: 'top', nesting: 0, file: '/w/test/a.test.js', details: {duration_ms: 12.5}}},
    {type: 'test:pass', data: {name: 'inner pass', nesting: 1, file: '/w/test/a.test.js', details: {duration_ms: 1}}},
    {type: 'test:fail', data: {name: 'inner fail', nesting: 1, file: '/w/test/a.test.js', details: {duration_ms: 2, error: Object.assign(new Error('test failed'), {cause, failureType: 'testCodeFailure'})}}},
    {type: 'test:pass', data: {name: 'skipped one', nesting: 0, file: '/w/test/b.test.js', skip: true, details: {duration_ms: 0}}},
    {type: 'test:diagnostic', data: {nesting: 0, message: 'tests 3'}},
    {type: 'test:diagnostic', data: {nesting: 0, message: 'duration_ms 1234.5'}},
    {type: 'test:diagnostic', data: {nesting: 0, message: 'a free-form note'}},
    {type: 'test:diagnostic', data: {nesting: 1, message: 'tests 99'}},
  ], 'recovery');
  assert.deepEqual(facts, [
    {t: 'result', lane: 'recovery', file: '/w/test/a.test.js', name: 'top', nesting: 0, status: 'pass', ms: 12.5},
    {t: 'result', lane: 'recovery', file: '/w/test/a.test.js', name: 'inner fail', nesting: 1, status: 'fail', ms: 2,
      error: {message: 'expected 1 to equal 2', name: 'Error', code: 'ERR_ASSERTION', failureType: 'testCodeFailure'}},
    {t: 'result', lane: 'recovery', file: '/w/test/b.test.js', name: 'skipped one', nesting: 0, status: 'skip', ms: 0},
    {t: 'summary', lane: 'recovery', key: 'tests', value: 3},
    {t: 'summary', lane: 'recovery', key: 'duration_ms', value: 1234.5},
  ]);
  assert.deepEqual(Object.keys(LANES), ['fast', 'recovery']);
});

test('the reporter classifies a test as node counts it: a failing todo or skip is no failure, and only a real failure fails the run', async () => {
  // The events are shaped exactly as node 22.23.2 emits them (probed on a lab worker): a `todo` or
  // `skip` directive rides on test:fail as well as test:pass, as `true` or the reason string (even
  // an empty one), and a todo test or suite hands `todo: true` to every test under it. node counts
  // such a test as skipped or todo, never as failed, and exits 0 (lib/internal/test_runner/utils.js
  // countCompletedTest). A lab run that called them failures printed `# fail 0 ... todo 1` beside a
  // FAIL line and EXIT=1.
  const file = '/w/test/t.test.js';
  const thrown = () => ({duration_ms: 1, type: 'test', error: Object.assign(new Error('test failed'), {cause: new Error('boom'), failureType: 'testCodeFailure'})});
  const ok = (type = 'test') => ({duration_ms: 2, type});
  const directives = await collect([
    {type: 'test:fail', data: {name: 'todo:true fails', nesting: 0, file, todo: true, details: thrown()}},
    {type: 'test:fail', data: {name: 'todo:reason fails', nesting: 0, file, todo: 'not yet', details: thrown()}},
    {type: 'test:fail', data: {name: 'todo:empty-reason fails', nesting: 0, file, todo: '', details: thrown()}},
    {type: 'test:fail', data: {name: 'todo child fails', nesting: 1, file, todo: true, details: thrown()}},
    {type: 'test:pass', data: {name: 'plain parent', nesting: 0, file, details: ok()}},
    {type: 'test:fail', data: {name: 'child of a todo suite fails', nesting: 1, file, todo: true, details: thrown()}},
    {type: 'test:pass', data: {name: 'todo suite', nesting: 0, file, todo: 'later', details: ok('suite')}},
    {type: 'test:fail', data: {name: 't.skip() then fails', nesting: 0, file, skip: 'later', details: thrown()}},
    {type: 'test:pass', data: {name: 'todo passes', nesting: 0, file, todo: true, details: ok()}},
    ...[['tests', 8], ['suites', 1], ['pass', 1], ['fail', 0], ['cancelled', 0], ['skipped', 1], ['todo', 6]]
      .map(([key, value]) => ({type: 'test:diagnostic', data: {nesting: 0, message: `${key} ${value}`}})),
  ]);
  const result = (name, status, ms) => ({t: 'result', lane: 'fast', file, name, nesting: 0, status, ms});
  assert.deepEqual(directives.filter(({t}) => t === 'result'), [
    result('todo:true fails', 'todo', 1),
    result('todo:reason fails', 'todo', 1),
    result('todo:empty-reason fails', 'todo', 1),
    result('plain parent', 'pass', 2),
    result('todo suite', 'todo', 2),
    result('t.skip() then fails', 'skip', 1),
    result('todo passes', 'todo', 2),
  ], 'a nested failing todo is not a failure, so like any nested non-failure it is not reported');

  const real = await collect([
    {type: 'test:fail', data: {name: 'plain child fails', nesting: 1, file, details: thrown()}},
    {type: 'test:fail', data: {name: 'plain parent', nesting: 0, file, details: {...thrown(), error: Object.assign(new Error('1 subtest failed'), {failureType: 'subtestsFailed'})}}},
    {type: 'test:diagnostic', data: {nesting: 0, message: 'fail 2'}},
  ]);
  assert.deepEqual(real.filter(({t}) => t === 'result').map(({name, nesting, status}) => [name, nesting, status]),
    [['plain child fails', 1, 'fail'], ['plain parent', 0, 'fail']]);

  // The run's FAIL lines are the verdict's failures and its EXIT= is the verdict's `ok`, here with
  // the worker's cleanup confirmed.
  const verdict = (facts, code) => aggregate([{name: 'w', dispatched: dispatched([1, 'fast', 'test/t.test.js']), sshCode: 0,
    facts: cleanRun(...facts, {t: 'done', id: 1, lane: 'fast', file: 'test/t.test.js', code, ms: 80})}], {runId: RUN});
  const todoRun = verdict(directives, 0);
  assert.deepEqual(todoRun.failures, [], 'no FAIL line for a todo or skipped test');
  assert.equal(todoRun.ok, true, 'node exits 0 for this file, and so does the lab run');
  assert.equal(todoRun.totals.fast.todo, 6);
  const failedRun = verdict(real, 1);
  assert.equal(failedRun.ok, false);
  assert.equal(failedRun.failures.length, 2);
});

test('a learned speed beats the probe sample; the probe is only the prior for a worker with no history', () => {
  const probes = {fast: {reachable: true, cores: 12}, slow: {reachable: true, cores: 4}};
  const {workers} = selectWorkers(INVENTORY, {}, probes, {speeds: {slow: {factor: 1.8}}});
  const byName = Object.fromEntries(workers.map((entry) => [entry.name, entry]));
  assert.equal(byName.slow.speed, 1.8);
  assert.equal(byName.slow.speedSource, 'learned');
  assert.equal(byName.slow.singleThread, 3, 'the learned factor does not replace the single-core sample (300 / 100)');
  assert.equal(byName.fast.speed, 1.5, 'no history: the probe sample (150 / 100)');
  assert.equal(byName.fast.speedSource, 'probe');
  const noSample = selectWorkers({...INVENTORY, controller: {testCapability: {bootId: 'boot-controller'}}}, {}, probes);
  assert.equal(noSample.workers.find((entry) => entry.name === 'fast').speedSource, 'default');
});

const measured = (worker, entries) => Object.fromEntries(entries.map(([file, ms]) => [file, {ms, worker}]));

test('a worker\'s speed is the median ratio of its measured times to the stored reference times, smoothed', () => {
  const timings = {fast: {'test/a.test.js': 10_000, 'test/b.test.js': 20_000, 'test/c.test.js': 4000, 'test/tiny.test.js': 200}};
  const fileMs = {fast: {
    ...measured('w', [['test/a.test.js', 20_000], ['test/b.test.js', 30_000], ['test/c.test.js', 12_000]]),
    'test/tiny.test.js': {ms: 5000, worker: 'w'},
  }};
  // Ratios 2.0, 1.5, 3.0 -> median 2.0; the tiny file (reference under a second, dominated by
  // process start-up) and a file with no reference do not vote.
  const first = learnSpeeds({}, timings, fileMs, {now: 't1'});
  assert.deepEqual(first.w, {factor: 2, observed: 2, samples: 3, updatedAt: 't1'});
  const second = learnSpeeds({w: {factor: 1}}, timings, fileMs, {now: 't2'});
  assert.equal(second.w.factor, 1.5, 'half the previous estimate plus half the observation');
  assert.equal(second.w.observed, 2);
});

test('too few usable files leaves a worker\'s speed alone, and each worker learns only from its own files', () => {
  const timings = {fast: {'test/a.test.js': 10_000, 'test/b.test.js': 10_000, 'test/c.test.js': 10_000, 'test/d.test.js': 10_000}};
  const fileMs = {fast: {
    ...measured('one', [['test/a.test.js', 30_000], ['test/b.test.js', 30_000]]),
    ...measured('two', [['test/c.test.js', 5000], ['test/d.test.js', 5000]]),
  }, recovery: measured('two', [['test/r.test.js', 5000]])};
  const speeds = {one: {factor: 1.2}};
  const next = learnSpeeds(speeds, {...timings, recovery: {'test/r.test.js': 10_000}}, fileMs);
  assert.deepEqual(next.one, {factor: 1.2}, 'two samples are not enough');
  assert.equal(next.two.factor, 0.5, 'three samples across both lanes, all at half the reference time');
  assert.deepEqual(speeds, {one: {factor: 1.2}}, 'the previous speeds object is not mutated');
});

test('learning and recording keep one reference scale: a worker that runs as predicted changes nothing', () => {
  // The worker was known to run at 1.5x the reference; this run measured exactly 1.5x again.
  const timings = {fast: {'test/a.test.js': 10_000, 'test/b.test.js': 20_000, 'test/c.test.js': 4000}};
  const fileMs = {fast: measured('w', [['test/a.test.js', 15_000], ['test/b.test.js', 30_000], ['test/c.test.js', 6000]])};
  const speeds = learnSpeeds({w: {factor: 1.5}}, timings, fileMs);
  assert.equal(speeds.w.factor, 1.5);
  const next = recordTimings(timings, fileMs, new Map([['w', {speed: speeds.w.factor}]]));
  assert.deepEqual(next, timings, 'the stored reference times do not drift');
});

test('a run learns speeds first and normalizes its times with the updated speed, not the old one', () => {
  // Stored with a prior of 1.0, the worker actually ran every file at 2x the reference. Learning
  // moves it to 1.5; normalizing 20 s with 1.5 (not 1.0) keeps the reference from absorbing the
  // worker's slowness: 10 s * 0.5 + (20 s / 1.5) * 0.5.
  const timings = {fast: {'test/a.test.js': 10_000, 'test/b.test.js': 10_000, 'test/c.test.js': 10_000}};
  const fileMs = {fast: measured('w', [['test/a.test.js', 20_000], ['test/b.test.js', 20_000], ['test/c.test.js', 20_000]])};
  const result = updateLearning({speeds: {w: {factor: 1}}, timings, fileMs, workers: [{name: 'w', speed: 1}], now: 't'});
  assert.equal(result.speeds.w.factor, 1.5);
  assert.equal(result.timings.fast['test/a.test.js'], Math.round(10_000 * 0.5 + (20_000 / 1.5) * 0.5));
});
