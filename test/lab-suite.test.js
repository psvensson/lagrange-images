import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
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
import {GUARDIAN_EXIT, SUPERVISOR_EXIT, runUnits, runUnitsWithGuardian} from '../scripts/lab-supervisor.mjs';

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

test('the worker program is valid bash, holds the machine and then the checkout, and runs the supervisor over the installed driver', () => {
  const script = renderRemoteScript(REMOTE);
  execFileSync('bash', ['-n'], {input: script});
  assert.match(script, /DIR="\$HOME"\/'lab\/lagrange-images'/, 'a home-relative directory expands on the worker');
  const machine = script.indexOf('flock -w 600 8');
  const checkout = script.indexOf('flock -w 900 9');
  const guardian = script.indexOf('--unit="lab-images-$RUN-guardian.scope"');
  const verify = script.indexOf('bash .lab/guardian.sh --verify');
  const go = script.indexOf('"go=$GPID:');
  const wait = script.indexOf('do wait "$GPID"; done');
  const gate = script.lastIndexOf('\nsettle\n');
  assert.ok(machine > 0 && machine < checkout && checkout < guardian && guardian < verify && verify < go && go < wait && wait < gate,
    'the machine lock comes first, the checkout lock inside it, then the guardian, proven ready before it may go, and the release gate after it');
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
    'the guardian is told which record is this run\'s, or the run is refused before the guardian starts');
  assert.match(script, /\.lab\/owner/, 'a non-empty directory without the owner marker is refused, never cleaned');
  assert.deepEqual(unpackedSources(script), {
    '.lab/driver.mjs': REMOTE.driverSource, '.lab/lab-session.mjs': REMOTE.sessionSource, '.lab/supervisor.mjs': REMOTE.supervisorSource,
    '.lab/guardian.sh': REMOTE.guardianSource, '.lab/thermal-owner.mjs': REMOTE.thermalOwnerSource,
  });
  // The guardian: its own scope and session, the supervisor's command after it, the session's input.
  assert.match(script, /\nsystemd-run --user --scope --quiet --collect --unit="lab-images-\$RUN-guardian\.scope" -- setsid bash \.lab\/guardian\.sh "\$RUN" \$\$ "\$NODE" -- "\$NODE" \.lab\/supervisor\.mjs --run-id "\$RUN" --cpu-quota 300 --memory-max 50% --tasks-max 4096 --wall-seconds 1920 --page-size "\$PAGE" --evidence "\.lab\/runs\/\$RUN\.jsonl" --scopes "\.lab\/runs\/\$RUN\.scopes" <&0 &\nGPID=\$!\n/,
    'the guardian runs in its own scope and session and gets the session\'s input');
  assert.doesNotMatch(script, /--unit="lab-images-\$RUN-supervisor\.scope"/, 'only the guardian starts the supervisor');
  // Not ready in 10 s, or gone: the launcher is fenced, the gate runs, and the run is refused.
  assert.match(script, /\nREADY_BY=\$\(\(SECONDS \+ 10\)\)\nuntil PROOF=\$\(bash \.lab\/guardian\.sh --verify "\$RUN" "\$GPID" "\$LAB_LOCK_DIR\/machine\.lock" "\$DIR\/\.lab\/lock" \$\$ <\/dev\/null 2>&1\); do\n  if ! kill -0 "\$GPID" 2>\/dev\/null \|\| \[ \$SECONDS -ge \$READY_BY \]; then\n    refuse "the lock guardian was not ready: .*"\n  fi\n  sleep 0\.1\ndone\n/);
  // A refusal once the guardian may exist: its launcher fenced, the gate settled, exit 72.
  assert.match(script, /\nrefuse\(\) \{\n  kill -KILL "\$GPID" 2>\/dev\/null\n  emit '\{"t":"refused","reason":"'"\$1"'"\}'\n  settle\n  exit 72\n\}\n/);
  assert.equal(GUARDIAN_EXIT.NOT_READY, 72);
  // No go unless the gate's record of the guardian's verified cgroup is in place first.
  const guard = script.indexOf('\nput ".lab/runs/.$RUN.guardian-scope.tmp" "$GUARD" "lab-images-$RUN-guardian.scope ${PROOF#* }" || refuse \'cannot write the guardian scope record\'\n');
  const goRecord = script.indexOf('\nput ".lab/runs/.$RUN.go.tmp" ".lab/runs/$RUN.go" "go=$GPID:${PROOF%% *}" || refuse \'cannot write the go record\'\n');
  assert.ok(verify < guard && guard < goRecord && goRecord < wait, 'the guardian\'s scope record, then the go, each checked');
  assert.equal((script.match(/\bgo=/g) ?? []).length, 1, 'one way to say go');
  // A guardian that left without its done record was lost: the gate stops and settles the run.
  assert.match(script, /\nwhile kill -0 "\$GPID" 2>\/dev\/null; do wait "\$GPID"; done\nif \[ ! -s "\.lab\/runs\/\$RUN\.guardian-done" \]; then\n.*guardian-lost.*\n  settle\n  exit 78\nfi\nsettle\nCODE=\$\(sed -n 's\/\^code=\/\/p' "\.lab\/runs\/\$RUN\.guardian-done"\)\nexit "\$\{CODE:-78\}"\n$/);
  assert.equal(GUARDIAN_EXIT.LOST, 78);
  assert.doesNotMatch(script, /--sys-root/, 'a real run reads the machine\'s own sensors');
  assert.doesNotMatch(script, /exec node/, 'the script outlives the supervisor, to empty the scope before the locks go');
  assert.match(script, /trap ':' HUP INT TERM/);
  // The release gate: the locks go only when the gate exits 0, and nothing else ends the loop. It
  // proves the guardian's scope first.
  assert.match(script, /\nsettle\(\) \{\n  TRIES=0\n  while :; do\n    REPORT=\n    \[ \$\(\(TRIES % 30\)\) -eq 1 \] && REPORT=--report\n    "\$NODE" \.lab\/supervisor\.mjs --settle --gate script --run-id "\$RUN" --scopes "\.lab\/runs\/\$RUN\.scopes" --guardian "\$GUARD" --evidence "\.lab\/runs\/\$RUN\.jsonl" \$REPORT <\/dev\/null 2>\/dev\/null && break\n    TRIES=\$\(\(TRIES \+ 1\)\)\n    sleep 1\n  done\n\}\n/);
  assert.equal((script.match(/\bbreak\b/g) ?? []).length, 1, 'one way out of the gate');
  assert.equal((script.match(/\n *settle\n/g) ?? []).length, 3, 'the gate runs on every way out once anything may have started');
  assert.doesNotMatch(script, /\bfind \/sys|cgroup\.events|cgroup\.kill/, 'the script itself never looks a scope up or judges it');
  const preflight = script.indexOf('getconf PAGESIZE');
  assert.ok(preflight > 0 && preflight < guardian, 'node and the page size are checked before anything starts');
  assert.match(script, /\nfor used in "\.lab\/runs\/\$RUN"\.\*; do \[ ! -e "\$used" \] \|\| \{ emit .*; exit 70; \}; done\n/, 'a run id used before is refused');
  assert.match(renderRemoteScript({...REMOTE, thermalSimulation: {sysRoot: '/tmp/proof/sys'}}), /--sys-root '\/tmp\/proof\/sys' <&0 &\n/);
});

// The guardian itself is proved on a lab host (scripts/lab-supervisor-proof.mjs). Here: it parses,
// and its order of work holds.
test('the lock guardian is valid bash: proven ready from outside, it starts the supervisor only on the go naming it, and runs the gate before it leaves', () => {
  const guardian = readFileSync(new URL('../scripts/lab-guardian.sh', import.meta.url), 'utf8');
  execFileSync('bash', ['-n'], {input: guardian});
  assert.match(guardian, /\ntrap ':' HUP INT TERM PIPE\n/, 'a signal or a closed session does not end it');
  // The proof the script asks for: alive as recorded, both locks held on fds 8 and 9, its own session and scope.
  for (const check of [/alive_as "\$PID" "\$START" \|\| no/, /holds_lock "\$PID" 8 "\$MLOCK" \|\| no/, /holds_lock "\$PID" 9 "\$CLOCK" \|\| no/,
    /\[ "\$SID" = "\$PID" \] \|\| no/, /\[ "\$SID" != "\$\(proc_field "\$SHELL_PID" 6\)" \] \|\| no/, /case "\$CG" in \*\/"\$UNIT"\) ;; \*\) no/]) {
    assert.match(guardian, check);
  }
  const ready = guardian.indexOf('"$RUNS/$RUN.guardian"');
  const go = guardian.indexOf('= "go=$ME:$ME_START" ]');
  const supervisor = guardian.indexOf('--unit="lab-images-$RUN-supervisor.scope" -- "$@" <&0 &');
  const gate = guardian.indexOf('"$NODE" .lab/supervisor.mjs --settle --gate guardian --run-id "$RUN" --scopes "$RUNS/$RUN.scopes" --evidence "$EVIDENCE" $REPORT </dev/null 2>/dev/null && break');
  const done = guardian.indexOf('"$RUNS/$RUN.guardian-done"');
  assert.ok(ready > 0 && ready < go && go < supervisor && supervisor < gate && gate < done, 'ready, go, supervisor, gate, done');
  assert.doesNotMatch(guardian, /--guardian/, 'its own gate cannot include the scope it runs in');
  // Its records go in whole or not at all, the same way as the script's; a readiness record it cannot
  // write ends it before anything starts, and a takeover it cannot record is reported as such.
  const putOf = (text) => text.split('\n').find((line) => line.startsWith('put() {'));
  assert.equal(putOf(guardian), putOf(renderRemoteScript(REMOTE)));
  assert.match(guardian, /\nif ! put "\$RUNS\/\.\$RUN\.guardian\.tmp" "\$RUNS\/\$RUN\.guardian" .*; then\n  fact '"phase":"left","reason":"cannot write its readiness record"'; leave 71\nfi\nfact '"phase":"started"'\n/);
  assert.match(guardian, /\n    if put "\$LOCKDIR\/\.machine\.holder\.\$ME\.tmp" "\$LOCKDIR\/machine\.holder\.json" "\$mine"; then\n      MINE=\$mine\n/);
  assert.match(guardian, /"record\\":\\"not rewritten: the write failed\\"/);
  assert.equal((guardian.match(/\bmv\b/g) ?? []).length, 1, 'every record goes through put');
  // What it knows of the script is alive, gone or unknown, and only gone lets it take the run over or
  // leave as the last holder; one it cannot read at its start ends it without touching the record.
  assert.match(guardian, /\n  case \$\(script_state\) in\n    gone\) ;;\n    alive\) UNKNOWN=; return 0 ;;\n    \*\)\n/);
  assert.match(guardian, /\n  echo unknown\n\}\n/);
  assert.match(guardian, /\n  if \[ -z "\$SHELL_START" \]; then fact '"phase":"left","reason":"cannot read the start time of the script that started it"'; exit 71; fi\n/);
  assert.equal((guardian.match(/script_state\) in|"\$\(script_state\)" = gone/g) ?? []).length, 3, 'every decision on the script goes through script_state');
  assert.doesNotMatch(guardian, /shell_alive/, 'no second rule for the script\'s life');
  assert.doesNotMatch(guardian.replace(/#.*$/gm, ''), /\bflock\b|exec [89][<>]/, 'it never re-opens or re-acquires a lock');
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

// The release gate's answers for one run. Each holder of the locks runs the gate and names it: the
// guardian's proves the run's three scopes, the script's all four, the guardian's first.
const RUN = '0123456789ab';
const gateUnits = (gate, runId = RUN) => (gate === 'script' ? runUnitsWithGuardian(runId) : runUnits(runId))
  .map((unit) => ({unit, state: 'settled', systemd: null, cgroups: {}}));
const GATES = Object.freeze({
  guardian: {t: 'settled', gate: 'guardian', runId: RUN, at: 'TG', units: gateUnits('guardian')},
  script: {t: 'settled', gate: 'script', runId: RUN, at: 'T', units: gateUnits('script')},
  scriptHeld: {t: 'unsettled', gate: 'script', runId: RUN, at: 'TU', units: gateUnits('script').map((each, index) => (index === 0 ? {...each, state: 'unknown'} : each))},
  takeover: {t: 'guardian', runId: RUN, pid: 7, phase: 'takeover', script: 5},
  lost: {t: 'guardian-lost', runId: RUN, pid: 7},
  unrecorded: {t: 'guardian', runId: RUN, pid: 7, phase: 'unrecorded', reason: 'cannot write its done record: the script takes it as lost'},
});
// Another run, and a run's facts as that run's: every fact that carries a run id, and every unit a
// gate names, moved to it.
const OTHER = 'ba9876543210';
const asRun = (facts, runId) => facts.map((fact) => (typeof fact.runId !== 'string' ? fact : {...fact, runId,
  ...(Array.isArray(fact.units) ? {units: fact.units.map((each) => ({...each, unit: each.unit.replace(RUN, runId)}))} : {}),
  ...(typeof fact.unit === 'string' ? {unit: fact.unit.replace(RUN, runId)} : {})}));

// One worker's supervision facts, as the supervisor and the release gate send them.
const RUN_FACTS = Object.freeze({
  admission: {t: 'supervision', phase: 'admission', runId: '0123456789ab', outcome: 'headroom-ok', reading: {cpu: 50}, simulated: false},
  scope: {t: 'supervision', phase: 'scope', runId: '0123456789ab', unit: 'lab-images-0123456789ab.scope', cgroup: '/x', limits: {}, observed: {}, expected: {cpu: 'c'}},
  finished: {t: 'supervision', phase: 'finished', runId: '0123456789ab', driverCode: 0, samples: 2, peak: {cpu: 50}, empty: true, kills: 1, waitedMs: 12},
  settled: GATES.script,
});
const JOB = Object.freeze({id: 1, lane: 'fast', file: 'test/a.test.js'});
const DONE = Object.freeze({t: 'done', id: 1, lane: 'fast', file: 'test/a.test.js', code: 0, ms: 5});
const cleanRun = (...middle) => [RUN_FACTS.admission, RUN_FACTS.scope, {t: 'ready'}, ...middle, RUN_FACTS.finished, RUN_FACTS.settled];

test('a refused or stopped worker is noted, its files run elsewhere, and the receipt keeps its supervision', () => {
  const stoppedRun = [
    RUN_FACTS.admission, RUN_FACTS.scope, {t: 'ready'},
    {t: 'thermal', cpu: 70}, {t: 'thermal', cpu: 76},
    {t: 'stopped', runId: '0123456789ab', reason: 'thermal-hold', detail: 'cpu 76C >= 75C', at: 'T', reading: {cpu: 76}},
    {...RUN_FACTS.finished, driverCode: null, peak: {cpu: 76}},
    RUN_FACTS.settled,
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
  const summary = summarizeSupervision(stoppedRun, {runId: RUN});
  assert.deepEqual([summary.runId, summary.admission.outcome, summary.scope.unit, summary.stop.reason, summary.readings, summary.finished.empty, summary.settled.at],
    ['0123456789ab', 'headroom-ok', 'lab-images-0123456789ab.scope', 'thermal-hold', 2, true, 'T']);
  assert.equal(summarizeSupervision([{t: 'refused', reason: 'x'}], {runId: RUN}).refused, 'x');
});

test('every file passing is not enough: the run is ok only when each worker\'s cleanup is confirmed', () => {
  const judged = (facts, sshCode = 0) => {
    const verdict = aggregate([{name: 'w', facts, dispatched: [JOB], sshCode}], {runId: RUN});
    return {ok: verdict.ok, coverage: verdict.coverage.ok, supervision: verdict.supervision.state, worker: verdict.supervision.workers.w};
  };
  assert.deepEqual(judged(cleanRun(DONE)).ok, true);
  // The last file passed, then the session was lost before the supervisor and the gate answered.
  const lost = judged([RUN_FACTS.admission, RUN_FACTS.scope, {t: 'ready'}, DONE], 255);
  assert.deepEqual([lost.ok, lost.coverage, lost.supervision], [false, true, 'unconfirmed']);
  assert.match(lost.worker.reasons[0], /before the script's release gate answered \(ssh exit 255\)/);
  // The supervisor finished, but the gate's answer never arrived.
  assert.equal(judged([...cleanRun(DONE)].slice(0, -1), 255).supervision, 'unconfirmed');
  // The supervisor could not empty its scopes: failed, even if the gate settled them later.
  const notEmpty = judged([RUN_FACTS.admission, RUN_FACTS.scope, {t: 'ready'}, DONE,
    {...RUN_FACTS.finished, empty: false, scopes: {'lab-images-0123456789ab.scope': {state: 'unknown'}}}, RUN_FACTS.settled], SUPERVISOR_EXIT.NOT_EMPTY);
  assert.deepEqual([notEmpty.ok, notEmpty.coverage, notEmpty.supervision], [false, true, 'failed']);
  assert.match(notEmpty.worker.reasons[0], /could not empty its scopes/);
  assert.equal(judged([RUN_FACTS.admission, RUN_FACTS.scope, {t: 'ready'}, DONE, RUN_FACTS.settled], SUPERVISOR_EXIT.NOT_EMPTY).supervision, 'failed', 'exit 77 alone');
  // The gate reported scopes it could not settle, and the session ended without its answer.
  const held = judged([...cleanRun(DONE).slice(0, -1), {...GATES.scriptHeld, units: gateUnits('script').map((each) => (each.unit === 'lab-images-0123456789ab.scope' ? {...each, state: 'unknown'} : each))}], 255);
  assert.deepEqual([held.supervision, held.worker.reasons], ['failed', ['the script\'s release gate could not settle: lab-images-0123456789ab.scope unknown']]);
  // The supervisor died after admitting the run: the gate settled, but the run's record is missing.
  const killed = judged([RUN_FACTS.admission, RUN_FACTS.scope, {t: 'ready'}, DONE, RUN_FACTS.settled], 137);
  assert.deepEqual([killed.supervision, killed.worker.reasons], ['failed', ['the supervisor admitted the run and left no finished record']]);
  // Nothing arrived at all: nobody knows what the worker started.
  assert.equal(judged([], 255).supervision, 'unconfirmed');
  assert.equal(judged([{t: 'ready'}, DONE], 0).supervision, 'unconfirmed', 'files without supervision evidence');
  // A refusal of the supervisor's is clean once the gate settled.
  assert.equal(judged([RUN_FACTS.admission, {t: 'refused', runId: '0123456789ab', reason: 'thermal admission refused'}, RUN_FACTS.settled], 73).supervision, 'clean');
  // A guardian that was not ready: nothing of the run started, and the gate settled.
  const guardianStarted = {t: 'guardian', runId: '0123456789ab', pid: 7, phase: 'started'};
  assert.equal(judged([guardianStarted, {t: 'refused', reason: 'the lock guardian was not ready: fd 8 of the guardian does not hold the machine lock'},
    RUN_FACTS.settled], GUARDIAN_EXIT.NOT_READY).supervision, 'clean');
  // The guardian left without its done record: the script's gate stopped and settled the run, which still fails it.
  const lostGuardian = judged([guardianStarted, ...cleanRun(DONE).slice(0, -1), {t: 'guardian-lost', runId: '0123456789ab', pid: 7}, RUN_FACTS.settled],
    GUARDIAN_EXIT.LOST);
  assert.deepEqual([lostGuardian.ok, lostGuardian.supervision], [false, 'failed']);
  assert.match(lostGuardian.worker.reasons.at(-1), /^the lock guardian left without its done record$/);
  assert.equal(judged([...cleanRun(DONE)], GUARDIAN_EXIT.LOST).supervision, 'failed', 'exit 78 alone');
});

// One worker's session, judged on each part separately: coverage, supervision, the overall verdict,
// and the settlement the receipt keeps.
function judgedSession(facts, sshCode) {
  const verdict = aggregate([{name: 'w', facts, dispatched: [JOB], sshCode}], {runId: RUN});
  const receipt = summarizeSupervision(facts, {runId: RUN});
  return {coverage: verdict.coverage.ok, supervision: verdict.supervision.state, ok: verdict.ok, reasons: verdict.supervision.workers.w.reasons,
    notes: verdict.notes, lifecycle: receipt.lifecycle,
    settled: receipt.settled && {gate: receipt.settled.gate, at: receipt.settled.at, units: receipt.settled.units.length}};
}
// A run that passed its one file, then `more`.
const passedRun = (...more) => [{t: 'guardian', runId: RUN, pid: 7, phase: 'started'}, RUN_FACTS.admission, RUN_FACTS.scope, {t: 'ready'}, DONE, ...more];

test('[V1] the guardian\'s gate settled and the session ended before the script\'s answered: unconfirmed, and the receipt names no settlement', () => {
  const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.guardian), 255);
  assert.equal(run.coverage, true, 'coverage');
  assert.equal(run.supervision, 'unconfirmed', 'the guardian\'s three scopes were taken for the run\'s four');
  assert.equal(run.ok, false, 'verdict');
  assert.deepEqual(run.reasons, ['the session ended before the script\'s release gate answered (ssh exit 255)']);
  assert.equal(run.settled, null, 'the receipt\'s settlement');
  assert.equal(run.lifecycle, 'normal');
});

test('[V2] the guardian\'s gate settled, the script\'s could not, and the session ended: failed, and the receipt names no settlement', () => {
  const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.guardian, GATES.scriptHeld), 255);
  assert.equal(run.coverage, true, 'coverage');
  assert.equal(run.supervision, 'failed', 'an unresolved script gate was hidden by the guardian\'s answer');
  assert.equal(run.ok, false, 'verdict');
  assert.deepEqual(run.reasons, [`the script's release gate could not settle: lab-images-${RUN}-guardian.scope unknown`]);
  assert.equal(run.settled, null, 'the receipt\'s settlement');
});

test('[V3] both gates settled: clean, and the receipt keeps the script\'s answer over all four scopes', () => {
  const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.guardian, GATES.script), 0);
  assert.equal(run.coverage, true, 'coverage');
  assert.equal(run.supervision, 'clean', 'supervision');
  assert.equal(run.ok, true, 'verdict');
  assert.deepEqual(run.reasons, []);
  assert.deepEqual(run.settled, {gate: 'script', at: 'T', units: 4}, 'the receipt kept the guardian\'s answer, or no gate');
  assert.equal(run.lifecycle, 'normal');
});

test('[V4] the script lost and the guardian took the run over: the guardian\'s gate settles it, before or after its takeover', () => {
  for (const facts of [passedRun(GATES.takeover, RUN_FACTS.finished, GATES.guardian), passedRun(RUN_FACTS.finished, GATES.guardian, GATES.takeover)]) {
    const run = judgedSession(facts, 255);
    assert.equal(run.coverage, true, 'coverage');
    assert.equal(run.supervision, 'clean', 'supervision');
    assert.equal(run.ok, true, 'verdict');
    assert.deepEqual(run.settled, {gate: 'guardian', at: 'TG', units: 3}, 'the receipt\'s settlement');
    assert.equal(run.lifecycle, 'takeover');
    assert.ok(run.notes.includes('w: the remote script was lost; its lock guardian took the run over and settled it'), JSON.stringify(run.notes));
  }
  // Taken over, but the session ended before the guardian's gate answered.
  const unanswered = judgedSession(passedRun(GATES.takeover, RUN_FACTS.finished), 255);
  assert.deepEqual([unanswered.coverage, unanswered.supervision, unanswered.ok, unanswered.settled], [true, 'unconfirmed', false, null]);
  assert.deepEqual(unanswered.reasons, ['the session ended before the guardian\'s release gate answered (ssh exit 255)']);
});

test('[V5] the guardian lost: failed whatever the transport\'s exit, and the receipt keeps the script\'s answer from its own gate', () => {
  for (const [facts, reasons] of [
    [passedRun(RUN_FACTS.finished, GATES.guardian, GATES.lost, GATES.script), ['the lock guardian left without its done record, after its own gate had settled its three scopes']],
    [passedRun(GATES.lost, GATES.script), ['the lock guardian left without its done record', 'the supervisor admitted the run and left no finished record']],
  ]) {
    // The transport's own exit first: a lost guardian alone, and not exit 78, must fail the run.
    for (const sshCode of [255, GUARDIAN_EXIT.LOST]) {
      const run = judgedSession(facts, sshCode);
      assert.equal(run.coverage, true, 'coverage');
      assert.equal(run.supervision, 'failed', `supervision (ssh exit ${sshCode})`);
      assert.equal(run.ok, false, 'verdict');
      assert.deepEqual(run.reasons, reasons);
      assert.deepEqual(run.settled, {gate: 'script', at: 'T', units: 4}, 'the receipt\'s settlement');
      assert.equal(run.lifecycle, 'guardian-lost');
    }
  }
});

test('[V6] a settled answer that does not prove every scope of its gate, or names no gate, does not settle the run', () => {
  const other = 'ba9876543210';
  for (const [what, answer, state] of [
    ['the guardian\'s scope left out', {...GATES.script, units: gateUnits('guardian')}, 'failed'],
    ['a scope it could not prove', {...GATES.script, units: gateUnits('script').map((each, index) => (index === 3 ? {...each, state: 'unknown'} : each))}, 'failed'],
    ['another run\'s scopes', {...GATES.script, runId: other, units: gateUnits('script', other)}, 'failed'],
    ['no gate named', {t: 'settled', runId: RUN, at: 'T', units: gateUnits('script')}, 'unconfirmed'],
  ]) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.guardian, answer), 0);
    assert.equal(run.coverage, true, `${what}: coverage`);
    assert.equal(run.supervision, state, `${what}: supervision`);
    assert.equal(run.ok, false, `${what}: verdict`);
    assert.equal(run.settled, null, `${what}: the receipt's settlement`);
  }
});

test('[V7] the guardian lost and the session ended before the script\'s gate answered: failed, and neither the reasons nor the receipt claim a settlement', () => {
  for (const [facts, lost] of [
    [passedRun(RUN_FACTS.finished, GATES.guardian, GATES.lost), 'the lock guardian left without its done record, after its own gate had settled its three scopes'],
    [passedRun(RUN_FACTS.finished, GATES.lost), 'the lock guardian left without its done record'],
  ]) {
    const run = judgedSession(facts, 255);
    assert.equal(run.coverage, true, 'coverage');
    assert.equal(run.supervision, 'failed', 'supervision');
    assert.equal(run.ok, false, 'verdict');
    assert.deepEqual(run.reasons, [lost, 'the session ended before the script\'s release gate answered (ssh exit 255)']);
    assert.equal(run.settled, null, 'the receipt\'s settlement');
    assert.equal(run.lifecycle, 'guardian-lost');
  }
});

test('[V8] the guardian\'s gate settled but its done record could not be written: failed as a missing record, not as a guardian lost before its gate settled', () => {
  for (const sshCode of [GUARDIAN_EXIT.LOST, 255]) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.guardian, GATES.unrecorded, GATES.lost, GATES.script), sshCode);
    assert.equal(run.coverage, true, 'coverage');
    assert.equal(run.supervision, 'failed', 'supervision');
    assert.equal(run.ok, false, 'verdict');
    assert.deepEqual(run.reasons, ['the lock guardian could not write its done record, after its own gate had settled its three scopes']);
    assert.deepEqual(run.settled, {gate: 'script', at: 'T', units: 4}, 'the receipt\'s settlement');
    assert.equal(run.lifecycle, 'guardian-lost');
  }
});

test('[V9] a takeover alongside an answer of the script\'s own gate, or the script\'s report that the guardian was lost, is contradictory: failed, with no settlement', () => {
  for (const [what, facts, sshCode] of [
    ['the script\'s gate could not settle', passedRun(RUN_FACTS.finished, GATES.guardian, GATES.takeover, GATES.scriptHeld), 255],
    ['the script\'s gate settled', passedRun(GATES.takeover, RUN_FACTS.finished, GATES.guardian, GATES.script), 0],
    ['the script reported the guardian lost', passedRun(RUN_FACTS.finished, GATES.guardian, GATES.takeover, GATES.lost, GATES.script), GUARDIAN_EXIT.LOST],
  ]) {
    const run = judgedSession(facts, sshCode);
    assert.equal(run.coverage, true, `${what}: coverage`);
    assert.equal(run.supervision, 'failed', `${what}: supervision`);
    assert.equal(run.ok, false, `${what}: verdict`);
    assert.equal(run.settled, null, `${what}: the receipt's settlement`);
    assert.equal(run.lifecycle, 'contradictory', `${what}: lifecycle`);
    assert.equal(run.reasons.length, 1, `${what}: ${JSON.stringify(run.reasons)}`);
    assert.match(run.reasons[0], /^contradictory evidence: the guardian took the run over/, what);
  }
});

test('[V10] a fact of another run in a session fails it, whatever this run\'s own gates said', () => {
  for (const [what, stray] of [['a takeover', GATES.takeover], ['a lost guardian', GATES.lost], ['a settled answer', GATES.guardian]]) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.guardian, ...asRun([stray], OTHER), GATES.script), 0);
    assert.equal(run.coverage, true, `${what}: coverage`);
    assert.equal(run.supervision, 'failed', `${what}: supervision`);
    assert.equal(run.ok, false, `${what}: verdict`);
    assert.equal(run.settled, null, `${what}: the receipt's settlement`);
    assert.equal(run.reasons.length, 1, `${what}: ${JSON.stringify(run.reasons)}`);
    assert.match(run.reasons[0], new RegExp(`of another run \\(${OTHER}\\)`), what);
  }
});

test('[V11] a session whose every fact is another run\'s fails, even a complete and clean one', () => {
  const run = judgedSession(asRun(passedRun(RUN_FACTS.finished, GATES.guardian, GATES.script), OTHER), 0);
  assert.equal(run.coverage, true, 'coverage');
  assert.equal(run.supervision, 'failed', 'supervision');
  assert.equal(run.ok, false, 'verdict');
  assert.equal(run.settled, null, 'the receipt\'s settlement');
  assert.equal(run.reasons.length, 1, JSON.stringify(run.reasons));
  assert.match(run.reasons[0], new RegExp(`of another run \\(${OTHER}\\)`));
});

test('[V12] a gate\'s answer settles the run only unit by unit: one unit named by joining the four, or one unit too many, does not', () => {
  const units = gateUnits('script');
  for (const [what, answer] of [
    ['one unit named by joining the four', {...GATES.script, units: [{...units[0], unit: units.map((each) => each.unit).join(' ')}]}],
    ['the four and one more', {...GATES.script, units: [...units, {...units[0], unit: 'lab-images-0123456789ab-other.scope'}]}],
  ]) {
    const run = judgedSession(passedRun(RUN_FACTS.finished, GATES.guardian, answer), 0);
    assert.equal(run.coverage, true, `${what}: coverage`);
    assert.equal(run.supervision, 'failed', `${what}: supervision`);
    assert.equal(run.ok, false, `${what}: verdict`);
    assert.equal(run.settled, null, `${what}: the receipt's settlement`);
    assert.match(run.reasons[0] ?? '', /^the script's release gate said settled without proving every scope of run 0123456789ab: /, what);
  }
});

test('the controller judges a session only against the run id it issued', () => {
  const facts = passedRun(RUN_FACTS.finished, GATES.guardian, GATES.script);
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
