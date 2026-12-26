// DIAGNOSTIC, never to merge (ADR 0118 step C0, bead lagrange-images-m0xr).
//
// Forms a three-node Lagrange cluster in which EVERY node holds an Images runtime, all on one
// Image, and drives a write load through all three at once. It answers two questions and no more:
//
//   race 1  how often another node's commit lands between the frontier a write could read and
//           the write's own commit (what ADR 0116's comparison would refuse);
//   race 2  what a write receives when its transaction overlaps another node's, and how often.
//
// It asserts nothing about the product and retries nothing. Exit 0 means the load ran to its end
// and the report was written; the report is diagnostic evidence, not a proof of any lane.
//
// Usage: node diagnostic/three-node/run.mjs --data-dir <fresh dir> --out <report.json>
//          [--count 30] [--max-seconds 900] [--hosts same|distinct] [--formation core|lane]
//          [--mode process|docker --image distributed-db:test --cpus 1.0 --memory 1g]
//
// Defaults follow Lagrange's own three-node formation (test/distributed/config/local-three-node.json
// and cluster-class-lifecycle-base.js start()): one container per node at 1.0 CPU and 1 GB, the
// seed first, both joiners together once the seed answers, and budgets of 60 s for a node start
// and 90 s for convergence. The budgets are reported against, not enforced.
import {spawn, spawnSync} from 'node:child_process';
import {mkdirSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {hostname} from 'node:os';
import {dirname, join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const MARK = '@@C0 ';
const HERE = dirname(fileURLToPath(import.meta.url));
const NODE_ENTRY = join(HERE, 'node.mjs');
const NAMESPACE = 'lagrange-images-c0';
const IMAGE_ID = 'c0-image';
const NODES = Object.freeze([
  {name: 'n1', id: '550e8400-e29b-41d4-a716-446655440071'},
  {name: 'n2', id: '550e8400-e29b-41d4-a716-446655440072'},
  {name: 'n3', id: '550e8400-e29b-41d4-a716-446655440073'},
]);

function options(argv) {
  const out = {count: 30, maxSeconds: 900, hosts: 'same', mode: 'process', image: 'distributed-db:test', cpus: '1.0', memory: '1g',
    formation: 'core', nodeBin: '/nodejs/bin/node', plan: 'c0'};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    out[key] = argv[index + 1];
  }
  out.count = Number(out.count);
  out.maxSeconds = Number(out.maxSeconds);
  if (!out.dataDir || !out.out) throw new TypeError('usage: run.mjs --data-dir <fresh dir> --out <report.json>');
  if (!['core', 'lane'].includes(out.formation)) throw new TypeError('--formation is core or lane');
  if (!['c0', 'contention', 'followup', 'headfirst'].includes(out.plan)) throw new TypeError('--plan is c0, contention, followup or headfirst');
  return out;
}

async function freePorts(count) {
  const probes = [];
  try {
    for (let index = 0; index < count; index++) {
      probes.push(await new Promise((resolve, reject) => {
        const probe = createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => resolve(probe));
      }));
    }
    return probes.map((probe) => probe.address().port);
  } finally {
    await Promise.all(probes.map((probe) => new Promise((resolve) => probe.close(resolve))));
  }
}

// The lane's own node settings (fixtures/real-lagrange-core-peer.js), with one difference that is
// the point of this run: with --hosts distinct each node declares a host of its own.
function nodeConfiguration({id, hostId, dataDir, ports: [restApiPort, wsPort, websocketPort]}) {
  return {
    admin: {websocketPort},
    logging: {level: 'error', prettyPrint: false},
    messageGroup: {replicaCount: 3},
    node: {id, address: `localhost:${restApiPort}`, hostId, restApiPort, wsPort},
    partition: {defaultReplicaCount: 3},
    storage: {dataDir},
    worker: {maxThreads: 2, minThreads: 2},
  };
}

const live = new Set();
const runId = `c0-${process.pid}`;
const REPO = join(HERE, '..', '..');
const CORE_DEFAULTS = Object.freeze({nodeStartupMs: 60000, convergenceMs: 90000, cpus: '1.0', memory: '1g'});

function launch(opts, node, configuration, seedNodeAddress) {
  const env = {...process.env};
  delete env.SEED_NODE_ADDRESS;
  if (seedNodeAddress) env.SEED_NODE_ADDRESS = seedNodeAddress;
  const argument = JSON.stringify({configuration, name: node.name});
  let child;
  let container = null;
  if (opts.mode === 'docker') {
    // Host networking keeps the lane's localhost addresses; the data directory is the same path
    // inside and outside. The container is capped by Docker itself, because a container does not
    // live in the cgroup of the job that started it.
    container = `${runId}-${node.name}`;
    // Lagrange's own node image supplies the Node runtime; the sources are this checkout, mounted
    // at its own path. The process runs as the caller, so what it writes can be removed again, and
    // it ends when its stdin does, so it cannot outlive the coordinator.
    child = spawn('docker', ['run', '-i', '--rm', '--name', container, '--network', 'host',
      '--cpus', opts.cpus, '--memory', opts.memory, '--label', `lagrange-images-c0=${runId}`,
      '--user', `${process.getuid()}:${process.getgid()}`, '-e', `HOME=${configuration.storage.dataDir}`,
      '-e', `C0_MAX_SECONDS=${opts.maxSeconds + 60}`,
      ...(seedNodeAddress ? ['-e', `SEED_NODE_ADDRESS=${seedNodeAddress}`] : []),
      '-v', `${REPO}:${REPO}`, '-v', `${configuration.storage.dataDir}:${configuration.storage.dataDir}`,
      '-w', REPO, '--entrypoint', opts.nodeBin,
      opts.image, '--max-old-space-size=1536', NODE_ENTRY, argument], {stdio: ['pipe', 'pipe', 'pipe']});
  } else {
    child = spawn(process.execPath, [NODE_ENTRY, argument], {env, stdio: ['pipe', 'pipe', 'pipe']});
  }
  const peer = {name: node.name, id: node.id, child, container, tail: '', exited: null, next: 1, pending: new Map()};
  live.add(peer);
  const keep = (chunk) => { peer.tail = (peer.tail + chunk).slice(-8192); };
  child.stderr.setEncoding('utf8').on('data', keep);
  createInterface({input: child.stdout}).on('line', (line) => {
    if (!line.startsWith(MARK)) { keep(`${line}\n`); return; }
    const message = JSON.parse(line.slice(MARK.length));
    peer.pending.get(message.request)?.(message);
    peer.pending.delete(message.request);
  });
  child.once('close', (code, signal) => {
    peer.exited = {code, signal};
    live.delete(peer);
    for (const settle of peer.pending.values()) settle({error: `node ${peer.name} exited (${code}, ${signal})`});
    peer.pending.clear();
  });
  peer.request = (op, body = {}) => new Promise((resolve, reject) => {
    if (peer.exited) { reject(new Error(`node ${peer.name} exited; tail:\n${peer.tail}`)); return; }
    const request = peer.next++;
    peer.pending.set(request, (message) => (message.error
      ? reject(new Error(`${peer.name} ${op}: ${message.error}\n${message.detail ?? ''}\ntail:\n${peer.tail}`))
      : resolve(message.result)));
    child.stdin.write(`${MARK}${JSON.stringify({...body, op, request})}\n`);
  });
  return peer;
}

function killAll() {
  for (const peer of live) {
    if (peer.container) spawnSync('docker', ['rm', '-f', peer.container], {stdio: 'ignore'});
    peer.child.kill('SIGKILL');
  }
}

async function until(peer, fact, nodeIds) {
  for (;;) {
    const answer = await peer.request('fact', {fact, nodeIds});
    if (answer.holds) return answer;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const quantile = (sorted, q) => (sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]);

// One phase's records beside the history: where each successful write landed, and how many
// commits of anyone landed between the frontier it read first and its own.
function summarize(phase, perNode, landedAt) {
  const all = perNode.flatMap(({node, result}) => result.records.map((record) => ({...record, node})));
  const failures = {};
  let ok = 0; let othersInside = 0; let unknownLanding = 0; let widest = 0;
  for (const record of all) {
    if (!record.ok) {
      const settled = record.error.settlement === null ? 'no-settlement' : `non-commit:${JSON.stringify(record.error.settlement).slice(0, 90)}`;
      const key = `${record.error.name}|${record.error.code ?? '-'}|${settled}`;
      failures[key] = (failures[key] ?? 0) + 1;
      continue;
    }
    ok++;
    const landed = landedAt.get(record.kind === 'update' ? `c0-shared@${record.version}` : `${record.id}@${record.version}`);
    if (landed === undefined) { unknownLanding++; continue; }
    const inside = landed - 1 - record.frontierBefore;
    if (inside > 0) othersInside++;
    widest = Math.max(widest, inside);
  }
  const ms = all.map(({ms: value}) => value).sort((a, b) => a - b);
  const begin = Math.min(...perNode.map(({result}) => result.startedAt));
  const end = Math.max(...perNode.map(({result}) => result.endedAt));
  return {phase: phase.name, kind: phase.kind, guarded: phase.guarded, inFlight: phase.inFlight,
    nodes: perNode.length, attempts: all.length, ok, failed: all.length - ok, failures,
    okWithAnotherCommitInside: othersInside, widestWindow: widest, okLandingUnknown: unknownLanding,
    reruns: perNode.map(({node, result}) => ({node, delta: result.reruns.after.reruns - result.reruns.before.reruns})),
    msP50: quantile(ms, 0.5), msP95: quantile(ms, 0.95), wallMs: end - begin};
}

async function main() {
  const opts = options(process.argv.slice(2));
  mkdirSync(opts.dataDir, {recursive: true});
  report = {type: 'IMAGES_C0_THREE_NODE_LOAD', label: 'diagnostic', phaseReached: 'preparation', options: opts,
    host: hostname(), startedAt: new Date().toISOString(), phases: [], error: null};
  write = () => writeFileSync(opts.out, `${JSON.stringify(report, null, 1)}\n`);
  const watchdog = setTimeout(() => {
    report.error = `wall-time limit of ${opts.maxSeconds} s reached in phase ${report.phaseReached}; result is incomplete`;
    write();
    killAll();
    process.stdout.write(`C0-INTERRUPTED ${report.error}\n`);
    process.exit(2);
  }, opts.maxSeconds * 1000);
  process.on('exit', killAll);

  const ports = await freePorts(9);
  const configurations = NODES.map((node, index) => {
    const dataDir = join(opts.dataDir, node.name);
    mkdirSync(dataDir, {recursive: true});
    return nodeConfiguration({id: node.id, dataDir, ports: ports.slice(index * 3, index * 3 + 3),
      hostId: opts.hosts === 'distinct' ? `c0-host-${node.name}` : hostname()});
  });
  configurations[0].formation = {declaredHostCount: opts.hosts === 'distinct' ? 3 : 1};
  report.topology = {nodes: NODES, hosts: opts.hosts, declaredHostCount: configurations[0].formation.declaredHostCount,
    note: opts.hosts === 'distinct' ? 'host identities are declared, not physical' : 'one truthful host identity'};
  const seedAddress = configurations[0].node.address;
  const ids = NODES.map(({id}) => id);

  report.phaseReached = 'formation';
  const formationStarted = Date.now();
  const peers = [];
  report.formation = [];
  const step = (what) => { report.formation.push({what, ms: Date.now() - formationStarted}); write(); };
  peers.push(launch(opts, NODES[0], configurations[0], null));
  await peers[0].request('start');
  step('n1 started');
  const seedMs = Date.now() - formationStarted;
  let joinersMs;
  if (opts.formation === 'core') {
    // Lagrange's own harness: both joiners start together once the seed answers.
    peers.push(launch(opts, NODES[1], configurations[1], seedAddress));
    peers.push(launch(opts, NODES[2], configurations[2], seedAddress));
    await Promise.all([
      peers[1].request('start').then(() => step('n2 started')),
      peers[2].request('start').then(() => step('n3 started')),
    ]);
    joinersMs = Date.now() - formationStarted - seedMs;
  } else {
    // The Images lane's composition owner (fixtures/real-lagrange-core-peer.js): one joiner, the
    // two-node formation facts observed through the seed, and only then the third.
    peers.push(launch(opts, NODES[1], configurations[1], seedAddress));
    await peers[1].request('start');
    step('n2 started');
    await until(peers[0], 'active', ids.slice(0, 2));
    await until(peers[0], 'published', ids.slice(0, 2));
    step('two-node formation facts hold');
    peers.push(launch(opts, NODES[2], configurations[2], seedAddress));
    await peers[2].request('start');
    step('n3 started');
    joinersMs = Date.now() - formationStarted - seedMs;
  }
  const joined = Date.now();
  await until(peers[0], 'active', ids);
  await until(peers[0], 'published', ids);
  step('three-node formation facts hold');
  const convergenceMs = Date.now() - joined;
  report.formationAgainstCoreDefaults = {defaults: CORE_DEFAULTS, seedMs, joinersMs, convergenceMs,
    seedWithinNodeStartup: seedMs <= CORE_DEFAULTS.nodeStartupMs,
    joinersWithinNodeStartup: joinersMs <= CORE_DEFAULTS.nodeStartupMs,
    convergenceWithinBudget: convergenceMs <= CORE_DEFAULTS.convergenceMs,
    note: 'an embedded start() includes the join; Lagrange\'s harness times a container start and a later active gate'};
  report.formationMs = Date.now() - formationStarted;

  report.phaseReached = 'attach';
  for (const peer of peers) await peer.request('attach', {namespace: NAMESPACE});
  if (opts.plan === 'contention') { await contention(opts, peers, watchdog); return; }
  if (opts.plan === 'followup') { await followup(opts, peers, watchdog); return; }
  if (opts.plan === 'headfirst') { await headFirstPlan(opts, peers, watchdog, {configurations, seedAddress, ids}); return; }
  report.setup = await peers[0].request('setup', {imageId: IMAGE_ID});
  write();

  const count = opts.count;
  const phases = [
    {name: 'seq', kind: 'create', guarded: false, inFlight: 1, together: false},
    {name: 'conc1', kind: 'create', guarded: false, inFlight: 1, together: true},
    {name: 'conc1g', kind: 'create', guarded: true, inFlight: 1, together: true},
    {name: 'conc3', kind: 'create', guarded: false, inFlight: 3, together: true},
    {name: 'conc3g', kind: 'create', guarded: true, inFlight: 3, together: true},
    {name: 'shared', kind: 'update', guarded: false, inFlight: 1, together: true},
  ];
  const raw = [];
  for (const phase of phases) {
    report.phaseReached = `load:${phase.name}`;
    const body = {imageId: IMAGE_ID, phase: phase.name, kind: phase.kind, count, inFlight: phase.inFlight, guarded: phase.guarded};
    let perNode;
    if (phase.together) {
      const startAt = Date.now() + 1500;
      perNode = await Promise.all(peers.map(async (peer) => ({node: peer.name, result: await peer.request('load', {...body, startAt})})));
    } else {
      perNode = [];
      for (const peer of peers) perNode.push({node: peer.name, result: await peer.request('load', {...body, startAt: 0})});
    }
    raw.push({phase, perNode});
    report.raw = raw;
    write();
  }

  report.phaseReached = 'collection';
  const {head, events} = await peers[0].request('history', {imageId: IMAGE_ID});
  const landedAt = new Map(events.filter(([, type]) => type === 'object.put').map(([revision, , id, version]) => [`${id}@${version}`, revision]));
  report.historyHead = head;
  report.phases = raw.map(({phase, perNode}) => summarize(phase, perNode, landedAt));
  report.raw = raw;

  report.phaseReached = 'stop';
  const stops = await Promise.allSettled(peers.map((peer) => peer.request('stop')));
  report.stopped = stops.map(({status}) => status);
  report.phaseReached = 'collected';
  report.endedAt = new Date().toISOString();
  clearTimeout(watchdog);
  write();
  for (const phase of report.phases) {
    const {raw: _raw, ...line} = phase;
    process.stdout.write(`C0-PHASE ${JSON.stringify(line)}\n`);
  }
  process.stdout.write(`C0-DONE formationMs=${report.formationMs} head=${head} out=${opts.out}\n`);
  process.exit(0);
}

// --plan contention (bead lagrange-images-m0xr, owner's request of 2026-12-26). Three ways for three
// nodes to create objects of their own at once, nothing retried anywhere:
//   one-image   every node writes the same Image, with today's append (reads the head, then
//               updates it on the condition that it has not moved);
//   own-image   each node writes an Image of its own on the same cluster, today's append;
//   increment   the same Image, with the experimental append that advances the head in one
//               statement and reads it afterwards (src/backend/lagrange-backend.js).
// Each at one and at three writes in flight a node, in two rounds, the second in reverse order.
// Afterwards every Image is read back and checked against what the writers were told.
const CONFIGS = Object.freeze([
  {config: 'one-image', headAppend: 'read', own: false},
  {config: 'own-image', headAppend: 'read', own: true},
  {config: 'increment', headAppend: 'increment', own: false},
]);
const SHARED_IMAGE = 'c1-shared';
const ownImage = (peer) => `c1-own-${peer.name}`;

function summarizeContention(phase, perNode) {
  const all = perNode.flatMap(({node, result}) => result.records.map((record) => ({...record, node})));
  const failures = {};
  for (const record of all.filter(({ok}) => !ok)) {
    const settled = record.error.settlement === null ? 'no-settlement' : `non-commit:${JSON.stringify(record.error.settlement).slice(0, 60)}`;
    const key = `${record.error.name}|${record.error.code ?? '-'}|${settled}`;
    failures[key] = (failures[key] ?? 0) + 1;
  }
  const okMs = all.filter(({ok}) => ok).map(({ms}) => ms).sort((a, b) => a - b);
  const failedMs = all.filter(({ok}) => !ok).map(({ms}) => ms).sort((a, b) => a - b);
  const okPerNode = perNode.map(({node, result}) => ({node, ok: result.records.filter(({ok}) => ok).length}));
  const counts = okPerNode.map(({ok}) => ok);
  const wallMs = Math.max(...perNode.map(({result}) => result.endedAt)) - Math.min(...perNode.map(({result}) => result.startedAt));
  return {phase: phase.name, config: phase.config, inFlight: phase.inFlight, round: phase.round,
    attempts: all.length, ok: okMs.length, failed: failedMs.length, failures, okPerNode,
    fairnessMinOverMax: Math.max(...counts) === 0 ? null : Number((Math.min(...counts) / Math.max(...counts)).toFixed(2)),
    wallMs, okPerSecond: Number((okMs.length / (wallMs / 1000)).toFixed(2)),
    okMsP50: quantile(okMs, 0.5), okMsP95: quantile(okMs, 0.95), okMsMax: okMs.at(-1) ?? null,
    failedMsP50: quantile(failedMs, 0.5), failedMsP95: quantile(failedMs, 0.95),
    reruns: perNode.map(({result}) => result.reruns.after.reruns - result.reruns.before.reruns).reduce((a, b) => a + b, 0)};
}

// One Image read back: is the history a gapless run of revisions ending at the head, and does it
// hold exactly what the writers were told - one put for each write that succeeded, at the version
// it was given, and nothing at all for a write that was refused?
function auditImage(imageId, audit, written) {
  const revisions = audit.events.map(([revision]) => revision);
  const gapless = revisions.every((revision, index) => revision === index + 1);
  const puts = new Map();
  for (const [revision, type, id, version] of audit.events) {
    if (type !== 'object.put') continue;
    puts.set(id, [...(puts.get(id) ?? []), {revision, version}]);
  }
  const stored = new Map(audit.objects);
  const problems = [];
  let okChecked = 0; let refusedChecked = 0;
  for (const record of written) {
    const events = puts.get(record.id) ?? [];
    if (record.ok) {
      okChecked++;
      if (events.length !== 1 || events[0].version !== record.version) problems.push({id: record.id, told: 'ok', events});
      else if (stored.get(record.id) !== record.version) problems.push({id: record.id, told: 'ok', storedVersion: stored.get(record.id) ?? null});
    } else {
      refusedChecked++;
      if (events.length !== 0 || stored.has(record.id)) problems.push({id: record.id, told: record.error.name, events, storedVersion: stored.get(record.id) ?? null});
    }
  }
  return {imageId, head: audit.head, events: audit.events.length, headEqualsEventCount: audit.head === audit.events.length,
    gapless, duplicateRevisions: new Set(revisions).size !== revisions.length,
    okChecked, refusedChecked, problems: problems.slice(0, 20), problemCount: problems.length,
    intact: gapless && audit.head === audit.events.length && problems.length === 0};
}

async function contention(opts, peers, watchdog) {
  report.plan = 'contention';
  report.phaseReached = 'setup';
  report.setup = {};
  for (const imageId of [SHARED_IMAGE, ...peers.map(ownImage)]) report.setup[imageId] = await peers[0].request('setup', {imageId});
  write();
  const round = (number, order) => order.flatMap((inFlight) => CONFIGS.map((config) => ({...config, inFlight, round: number,
    name: `r${number}-${config.config}-${inFlight}`})));
  const first = round(1, [1, 3]);
  const phases = [...first, ...round(2, [1, 3]).reverse()];
  const raw = [];
  const writtenTo = new Map();
  for (const phase of phases) {
    report.phaseReached = `load:${phase.name}`;
    const startAt = Date.now() + 1500;
    const perNode = await Promise.all(peers.map(async (peer) => {
      const imageId = phase.own ? ownImage(peer) : SHARED_IMAGE;
      const result = await peer.request('load', {imageId, phase: phase.name, kind: 'create', count: opts.count,
        inFlight: phase.inFlight, guarded: false, headAppend: phase.headAppend, probe: false, startAt});
      writtenTo.set(imageId, [...(writtenTo.get(imageId) ?? []), ...result.records]);
      return {node: peer.name, imageId, result};
    }));
    raw.push({phase, perNode});
    report.phases = raw.map((entry) => summarizeContention(entry.phase, entry.perNode));
    report.raw = raw;
    write();
  }
  report.phaseReached = 'audit';
  report.integrity = [];
  for (const [imageId, written] of writtenTo) {
    // Read through a node that is not the one that set the Images up.
    report.integrity.push(auditImage(imageId, await peers[1].request('audit', {imageId}), written));
  }
  report.aggregate = CONFIGS.flatMap(({config}) => [1, 3].map((inFlight) => {
    const rows = report.phases.filter((phase) => phase.config === config && phase.inFlight === inFlight);
    const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
    const failures = {};
    for (const row of rows) for (const [key, value] of Object.entries(row.failures)) failures[key] = (failures[key] ?? 0) + value;
    return {config, inFlight, rounds: rows.length, attempts: sum('attempts'), ok: sum('ok'), failures,
      okPerSecond: rows.map((row) => row.okPerSecond), okMsP50: rows.map((row) => row.okMsP50), okMsP95: rows.map((row) => row.okMsP95),
      okPerNode: rows.map((row) => row.okPerNode.map(({ok}) => ok)), reruns: sum('reruns')};
  }));
  report.phaseReached = 'stop';
  const stops = await Promise.allSettled(peers.map((peer) => peer.request('stop')));
  report.stopped = stops.map(({status}) => status);
  report.phaseReached = 'collected';
  report.endedAt = new Date().toISOString();
  clearTimeout(watchdog);
  write();
  for (const row of report.aggregate) process.stdout.write(`C1-AGGREGATE ${JSON.stringify(row)}\n`);
  for (const row of report.integrity) process.stdout.write(`C1-INTEGRITY ${JSON.stringify(row)}\n`);
  process.stdout.write(`C1-DONE formationMs=${report.formationMs} out=${opts.out}\n`);
  process.exit(0);
}

// --plan followup (bead lagrange-images-h457, owner's instructions of 2026-12-26). Three parts on
// one formed cluster, nothing retried by any application or adapter:
//   pairs        the experimental head increment with all three nodes writing, then each pair
//                while the third node stays up and idle; every failed attempt is kept with its
//                statements, timestamps and the place it failed;
//   conditional  what survives when a single write must commit at a stated revision: once, as
//                ADR 0116 compares, or in the bounded loop ADR 0118 outlines, with today's
//                conditional append and with the one written as a single statement;
//   waiting      staged scenarios in which one transaction holds its writes while another arrives:
//                is a write that was validated before the wait committed after what it names was
//                removed? Each under both implementations, with controls.
const TODAY = Object.freeze({headAppend: 'read', conditionalAppend: 'read'});
const EXPERIMENT = Object.freeze({headAppend: 'increment', conditionalAppend: 'one-statement'});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errorKey = (error) => `${error.name}|${error.code ?? '-'}`;

async function loadTogether(writers, imageId, phase, count) {
  const startAt = Date.now() + 1500;
  return await Promise.all(writers.map(async (peer) => ({node: peer.name, imageId,
    result: await peer.request('load', {imageId, phase: phase.name, kind: 'create', count, inFlight: phase.inFlight,
      headAppend: phase.headAppend, conditionalAppend: phase.conditionalAppend, guard: phase.guard ?? 'off',
      probe: false, trace: phase.trace ?? true, startAt})})));
}

function siteHistogram(perNode) {
  const sites = {};
  for (const {result} of perNode) {
    for (const attempt of result.failedAttempts) {
      const key = `${attempt.site}|${attempt.error?.code ?? attempt.error?.name}|${attempt.error?.operation ?? '-'}|${attempt.error?.provenance ?? '-'}`;
      sites[key] = (sites[key] ?? 0) + 1;
    }
  }
  return sites;
}

function summarizeFollowup(phase, perNode) {
  const base = summarizeContention(phase, perNode);
  const t0 = Math.min(...perNode.map(({result}) => result.startedAt));
  return {...base, writers: perNode.map(({node}) => node), headAppend: phase.headAppend, conditionalAppend: phase.conditionalAppend,
    guard: phase.guard ?? 'off', failedAttemptSites: siteHistogram(perNode),
    guard_attempts: perNode.reduce((total, {result}) => total + result.guardStats.attempts, 0),
    guard_incompleteReads: perNode.reduce((total, {result}) => total + result.guardStats.incompleteReads, 0),
    nodeWindows: perNode.map(({node, result}) => ({node, startedMs: result.startedAt - t0, endedMs: result.endedAt - t0})),
    failedWrites: perNode.flatMap(({node, result}) => result.records.map((record, index) => ({node, index, record}))
      .filter(({record}) => !record.ok).map(({node, index, record}) => ({node, index, startedMs: record.at - t0, ms: record.ms,
        error: errorKey(record.error), settlement: record.error.settlement,
        attempts: (record.traces ?? []).map(({begunAt, endedAt, callbackReturnedAt, site, error, statements}) => ({begunMs: begunAt - t0,
          endedMs: endedAt - t0, callbackReturnedMs: callbackReturnedAt === null ? null : callbackReturnedAt - t0, site,
          code: error?.code ?? null, operation: error?.operation ?? null, provenance: error?.provenance ?? null, message: error?.message ?? null,
          statements: statements.map(({label, at, ms, failed}) => ({label, atMs: at - t0, ms, failed}))}))}))).slice(0, 60)};
}

// One staged scenario. `overlap`: the first step is held with its writes staged, the second is
// begun on another node, and the first is released once the second is seen waiting in a statement
// (or has settled, or 2.5 s have passed). `before-begin`: the second step is held after its checks
// and before its transaction; the first runs to its end; the second goes on.
async function scenario(peers, spec) {
  const [n1, n2, n3] = peers;
  const imageId = spec.imageId;
  await n1.request('setup', {imageId});
  const act = async (peer, id, action, args, extra = {}) => {
    await peer.request('begin', {id, action, args, ...extra});
    return await peer.request('finish', {id});
  };
  for (const [action, args] of spec.prepare ?? []) {
    const prepared = await act(n1, `prepare-${action}`, action, {imageId, ...args});
    if (!prepared.outcome.ok) throw new Error(`scenario ${spec.name}: prepare ${action} failed: ${JSON.stringify(prepared.outcome.error)}`);
  }
  await n1.request('quiet'); await n2.request('quiet');
  const second = {...spec.second.args, imageId};
  const firstArgs = {...spec.first.args, imageId};
  if (spec.second.atFrontier) second.frontier = (await act(n2, 'frontier', 'frontier', {imageId})).outcome.result;
  if (spec.first.atFrontier) firstArgs.frontier = (await act(n2, 'frontier', 'frontier', {imageId})).outcome.result;
  await n2.request('quiet');
  const secondImplementation = {...spec.implementation, guard: spec.guard ?? spec.implementation.guard ?? 'off'};
  let seen = null;
  if (spec.flow === 'overlap') {
    await n1.request('begin', {id: 'first', action: spec.first.action, args: firstArgs, hold: 'commit', implementation: spec.implementation});
    const held = await n1.request('reached', {id: 'first'});
    if (held.reachedAt === null) throw new Error(`scenario ${spec.name}: the first step was not held (settled=${held.settled})`);
    await n2.request('begin', {id: 'second', action: spec.second.action, args: second, implementation: secondImplementation});
    const began = Date.now();
    for (;;) {
      seen = await n2.request('peek', {id: 'second'});
      if (seen.settled || (seen.inStatement && seen.inStatement.forMs >= 150) || Date.now() - began > 2500) break;
      await sleep(25);
    }
    seen.afterMs = Date.now() - began;
    await n1.request('release', {id: 'first', fail: spec.abandonFirst === true});
  } else {
    await n2.request('begin', {id: 'second', action: spec.second.action, args: second, hold: 'begin', implementation: secondImplementation});
    const held = await n2.request('reached', {id: 'second'});
    if (held.reachedAt === null) throw new Error(`scenario ${spec.name}: the second step was not held (settled=${held.settled})`);
    await n1.request('begin', {id: 'first', action: spec.first.action, args: firstArgs, implementation: spec.implementation});
    await n1.request('finish', {id: 'first'});
    await n2.request('release', {id: 'second'});
  }
  const first = await n1.request('finish', {id: 'first'});
  const secondResult = await n2.request('finish', {id: 'second'});
  await n1.request('quiet'); await n2.request('quiet');
  const state = await n3.request('state', {imageId, ids: spec.ids});
  const brief = (step) => ({ok: step.outcome.ok, error: step.outcome.ok ? null : errorKey(step.outcome.error),
    message: step.outcome.ok ? null : step.outcome.error.message, result: step.outcome.ok ? step.outcome.result : null,
    ms: step.settledAt === null ? null : step.settledAt - step.beganAt, heldMs: step.reachedAt && step.releasedAt ? step.releasedAt - step.reachedAt : null,
    settledAfterReleaseMs: null, guardRefusals: step.guardRefusals,
    attempts: step.attempts.map(({site, error, statements, begunAt, endedAt}) => ({site, code: error?.code ?? null, operation: error?.operation ?? null,
      ms: endedAt - begunAt, statements: statements.map(({label, ms, failed}) => `${label} ${ms}ms${failed ? ' FAILED' : ''}`)}))});
  const out = {name: spec.name, flow: spec.flow, implementation: spec.implementationName, guard: spec.guard ?? 'off', imageId,
    first: {action: spec.first.action, ...brief(first)}, second: {action: spec.second.action, ...brief(secondResult)},
    secondSeenWhileFirstHeld: seen, state};
  if (spec.flow === 'overlap' && first.releasedAt && secondResult.settledAt) out.second.settledAfterReleaseMs = secondResult.settledAt - first.releasedAt;
  out.verdict = spec.verdict({first: first.outcome, second: secondResult.outcome, state});
  out.consistent = state.gapless && state.head === state.events;
  return out;
}

const isLive = (state, id) => state.records[id]?.live === true;
const CASES = Object.freeze([
  {name: 'shape-reference', what: 'a put of an object whose Shape is swept meanwhile',
    prepare: [['putShape', {id: 's2'}]], first: {action: 'sweep', args: {ids: ['s2']}},
    second: {action: 'putObject', args: {id: 'x', shapeId: 's2', expectedVersion: 0}}, ids: ['s2', 'x'], guardable: true,
    verdict: ({second, state}) => ({broken: second.ok && !isLive(state, 's2') && isLive(state, 'x'),
      means: 'a live object whose Shape was swept'})},
  {name: 'set-root', what: 'setRoot to an object that is swept meanwhile',
    prepare: [['putObject', {id: 'b', expectedVersion: 0}]], first: {action: 'sweep', args: {ids: ['b']}},
    second: {action: 'setRoot', args: {rootObjectId: 'b'}}, ids: ['b'], guardable: false,
    verdict: ({second, state}) => ({broken: second.ok && !isLive(state, 'b') && state.rootObjectId === 'b',
      means: 'the root names a swept object'})},
  {name: 'collection', what: 'a collection sweeps an unreachable object while the root is updated to name it',
    prepare: [['putObject', {id: 'v', expectedVersion: 0}]], first: {action: 'collect', args: {}},
    second: {action: 'putObject', args: {id: 'c0-root', next: 'v', expectedVersion: 1}}, ids: ['v', 'c0-root'], guardable: true,
    verdict: ({second, state}) => ({broken: second.ok && !isLive(state, 'v') && (state.records['c0-root'].names ?? []).includes('v'),
      means: 'the root object names a swept object'})},
  {name: 'shared-update', what: 'two updates of one object at the same stated version',
    first: {action: 'putObject', args: {id: 'c0-shared', next: 1, expectedVersion: 1}},
    second: {action: 'putObject', args: {id: 'c0-shared', next: 2, expectedVersion: 1}}, ids: ['c0-shared'], guardable: false,
    verdict: ({first, second, state}) => ({broken: (first.ok && second.ok) || state.records['c0-shared'].version !== 2,
      means: 'both updates told ok, or the stored version is not 2'})},
  {name: 'publication', what: 'a publication of two records at a stated frontier while another write moves the head',
    first: {action: 'putObject', args: {id: 'y', expectedVersion: 0}},
    second: {action: 'publish', atFrontier: true, args: {ids: ['z1', 'z2']}}, ids: ['y', 'z1', 'z2'], guardable: false,
    verdict: ({first, second, state}) => ({broken: (first.ok && second.ok) || (!second.ok && (isLive(state, 'z1') || isLive(state, 'z2')))
      || (second.ok && !(isLive(state, 'z1') && isLive(state, 'z2'))),
      means: 'published although the head moved, or published in part'})},
  {name: 'create-at-frontier', what: 'a guarded creation of two records at a stated frontier while another write moves the head',
    first: {action: 'putObject', args: {id: 'y', expectedVersion: 0}},
    second: {action: 'createAtFrontier', atFrontier: true, args: {ids: ['z1', 'z2']}}, ids: ['y', 'z1', 'z2'], guardable: false,
    verdict: ({first, second, state}) => ({broken: (first.ok && second.ok) || (!second.ok && (isLive(state, 'z1') || isLive(state, 'z2')))
      || (second.ok && !(isLive(state, 'z1') && isLive(state, 'z2'))),
      means: 'created although the head moved, or created in part'})},
  {name: 'collection-reversed', what: 'the root is updated to name an object while a collection that planned to sweep it arrives',
    prepare: [['putObject', {id: 'v', expectedVersion: 0}]],
    first: {action: 'putObject', args: {id: 'c0-root', next: 'v', expectedVersion: 1}}, second: {action: 'collect', args: {}},
    ids: ['v', 'c0-root'], guardable: false,
    verdict: ({first, second, state}) => ({broken: first.ok && second.ok && !isLive(state, 'v') && (state.records['c0-root'].names ?? []).includes('v'),
      means: 'the root object names a swept object'})},
]);

async function followup(opts, peers, watchdog) {
  report.plan = 'followup';
  const count = opts.count;
  const writtenTo = new Map();
  const keep = (perNode) => { for (const {imageId, result} of perNode) writtenTo.set(imageId, [...(writtenTo.get(imageId) ?? []), ...result.records]); };
  const facts = async (label) => {
    report.coreFacts ??= {};
    report.coreFacts[label] = {};
    for (const sql of ['SELECT * FROM partitions', 'SELECT * FROM tables', 'SELECT node_id, status FROM nodes']) {
      report.coreFacts[label][sql] = await peers[0].request('facts', {sql});
    }
  };

  // Part 1: pairs.
  report.phaseReached = 'pairs';
  await peers[0].request('setup', {imageId: 'f-pairs'});
  await facts('before');
  const sets = [['n1', 'n2', 'n3'], ['n2', 'n3'], ['n1', 'n2'], ['n1', 'n3']];
  const pairPhases = [...sets.map((set) => ({set, round: 1})), ...[...sets].reverse().map((set) => ({set, round: 2}))]
    .map(({set, round}) => ({name: `p${round}-${set.join('')}`, config: `increment:${set.join('+')}`, round, inFlight: 1, ...EXPERIMENT, set, trace: 'all'}));
  report.pairs = [];
  report.rawPairs = [];
  for (const phase of pairPhases) {
    report.phaseReached = `pairs:${phase.name}`;
    const perNode = await loadTogether(peers.filter((peer) => phase.set.includes(peer.name)), 'f-pairs', phase, count);
    keep(perNode);
    report.pairs.push(summarizeFollowup(phase, perNode));
    report.rawPairs.push({phase, perNode});
    write();
  }

  // Part 2: conditional append.
  report.phaseReached = 'conditional';
  await peers[0].request('setup', {imageId: 'f-cond'});
  const configs = [
    {config: 'unconditional, today', ...TODAY, guard: 'off'},
    {config: 'unconditional, increment', ...EXPERIMENT, guard: 'off'},
    {config: 'at a stated revision once, today', ...TODAY, guard: 'once'},
    {config: 'at a stated revision once, one statement', ...EXPERIMENT, guard: 'once'},
    {config: 'at a stated revision in a loop, today', ...TODAY, guard: 'loop'},
    {config: 'at a stated revision in a loop, one statement', ...EXPERIMENT, guard: 'loop'},
    {config: 'increment, named records read again under the head', ...EXPERIMENT, guard: 'under-head'},
  ];
  const condRound = (round) => [1, 3].flatMap((inFlight) => configs.map((config, index) => ({...config, inFlight, round, name: `c${round}-${index}-${inFlight}`})));
  report.conditional = [];
  for (const phase of [...condRound(1), ...condRound(2).reverse()]) {
    report.phaseReached = `conditional:${phase.name}`;
    const perNode = await loadTogether(peers, 'f-cond', phase, count);
    keep(perNode);
    const {failedWrites: _failedWrites, ...summary} = summarizeFollowup(phase, perNode);
    report.conditional.push(summary);
    write();
  }
  report.conditionalAggregate = configs.flatMap(({config}) => [1, 3].map((inFlight) => {
    const rows = report.conditional.filter((phase) => phase.config === config && phase.inFlight === inFlight);
    const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
    const merged = (key) => rows.reduce((all, row) => { for (const [k, v] of Object.entries(row[key])) all[k] = (all[k] ?? 0) + v; return all; }, {});
    return {config, inFlight, attempts: sum('attempts'), ok: sum('ok'), failures: merged('failures'), failedAttemptSites: merged('failedAttemptSites'),
      guardAttempts: sum('guard_attempts'), incompleteReads: sum('guard_incompleteReads'),
      okPerSecond: rows.map((row) => row.okPerSecond), okMsP50: rows.map((row) => row.okMsP50), okMsP95: rows.map((row) => row.okMsP95),
      fairness: rows.map((row) => row.fairnessMinOverMax)};
  }));

  // Integrity of the two load Images.
  report.phaseReached = 'audit';
  report.integrity = [];
  for (const [imageId, written] of writtenTo) report.integrity.push(auditImage(imageId, await peers[1].request('audit', {imageId}), written));
  write();

  // Part 3: waiting.
  report.phaseReached = 'waiting';
  report.waiting = [];
  const implementations = [['today', TODAY], ['experimental', EXPERIMENT]];
  const plan = [];
  for (const [implementationName, implementation] of implementations) {
    for (const item of CASES) plan.push({...item, flow: 'overlap', implementationName, implementation});
    for (const item of CASES.slice(0, 3)) plan.push({...item, flow: 'before-begin', implementationName, implementation});
    for (const item of CASES.filter(({guardable}) => guardable)) {
      for (const guard of ['once', 'loop']) plan.push({...item, flow: 'overlap', implementationName, implementation, guard});
    }
  }
  // The head taken first and the named records read again under it: the three reference cases in
  // both flows, and the shared update.
  for (const item of CASES.slice(0, 4)) plan.push({...item, flow: 'overlap', implementationName: 'experimental', implementation: EXPERIMENT, guard: 'under-head'});
  for (const item of CASES.slice(0, 3)) plan.push({...item, flow: 'before-begin', implementationName: 'experimental', implementation: EXPERIMENT, guard: 'under-head'});
  let serial = 0;
  for (const spec of plan) {
    serial += 1;
    report.phaseReached = `waiting:${spec.name}:${spec.flow}:${spec.implementationName}:${spec.guard ?? 'off'}`;
    try {
      report.waiting.push(await scenario(peers, {...spec, imageId: `w${serial}-${spec.name}`}));
    } catch (error) {
      report.waiting.push({name: spec.name, flow: spec.flow, implementation: spec.implementationName, guard: spec.guard ?? 'off',
        scenarioError: String(error?.message ?? error).slice(0, 1500)});
      for (const peer of peers) { try { await peer.request('release', {id: 'first'}); } catch { /* not begun here */ } }
      for (const peer of peers) await peer.request('quiet');
    }
    write();
  }
  await facts('after');

  report.phaseReached = 'stop';
  const stops = await Promise.allSettled(peers.map((peer) => peer.request('stop')));
  report.stopped = stops.map(({status}) => status);
  report.phaseReached = 'collected';
  report.endedAt = new Date().toISOString();
  clearTimeout(watchdog);
  write();
  for (const row of report.pairs) process.stdout.write(`F-PAIRS ${JSON.stringify({phase: row.phase, writers: row.writers, ok: row.ok, attempts: row.attempts, failures: row.failures, sites: row.failedAttemptSites})}\n`);
  for (const row of report.conditionalAggregate) process.stdout.write(`F-CONDITIONAL ${JSON.stringify(row)}\n`);
  for (const row of report.integrity) process.stdout.write(`F-INTEGRITY ${JSON.stringify({imageId: row.imageId, intact: row.intact, head: row.head, okChecked: row.okChecked, refusedChecked: row.refusedChecked, problemCount: row.problemCount})}\n`);
  for (const row of report.waiting) process.stdout.write(`F-WAITING ${JSON.stringify(row.scenarioError ? row : {name: row.name, flow: row.flow, implementation: row.implementation, guard: row.guard, first: row.first.ok ? 'ok' : row.first.error, second: row.second.ok ? 'ok' : row.second.error, broken: row.verdict.broken})}\n`);
  process.stdout.write(`F-DONE formationMs=${report.formationMs} out=${opts.out}\n`);
  process.exit(0);
}

// --plan headfirst (bead lagrange-images-h457, owner's instructions of 2026-12-26, second set).
// The single-record write path takes the stream's next revision first, through ONE backend
// operation, and makes the service's own checks again inside it. Together with the collector of
// PR #438, which publishes at its plan's frontier. Nothing is run again by anyone.
//   pairs       the two-writer experiment, with head-first on;
//   load        today's order and head-first, three nodes writing;
//   staged      writer against collector, sweep, guarded publication and guarded creation, each in
//               both transaction orders and both flows, and a first transaction that is abandoned;
//   visibility  the same two staged cases many times: is a record removed by the transaction that
//               was waited for ever read as present afterwards?
//   recovery    the node that holds the head is killed, then the node that waits.
const ORDER_TODAY = Object.freeze({headAppend: 'read', conditionalAppend: 'read', guard: 'off'});
const HEAD_FIRST = Object.freeze({headAppend: 'read', conditionalAppend: 'read', guard: 'head-first'});
const HEAD_FIRST_HELD = Object.freeze({headAppend: 'read', conditionalAppend: 'read', guard: 'head-first-held'});
const allLive = (state, ids) => ids.every((id) => isLive(state, id));
const noneLive = (state, ids) => ids.every((id) => !isLive(state, id));
const whole = (outcome, state, ids) => (outcome.ok ? allLive(state, ids) : noneLive(state, ids));
const STAGED = Object.freeze([
  {name: 'sweep, then object of that Shape', prepare: [['putShape', {id: 's2'}]],
    first: {action: 'sweep', args: {ids: ['s2']}}, second: {action: 'putObject', args: {id: 'x', shapeId: 's2', expectedVersion: 0}}, ids: ['s2', 'x'],
    verdict: ({second, state}) => ({broken: second.ok && !isLive(state, 's2') && isLive(state, 'x'), means: 'a live object whose Shape was swept'})},
  {name: 'sweep, then setRoot to it', prepare: [['putObject', {id: 'b', expectedVersion: 0}]],
    first: {action: 'sweep', args: {ids: ['b']}}, second: {action: 'setRoot', args: {rootObjectId: 'b'}}, ids: ['b'],
    verdict: ({second, state}) => ({broken: second.ok && !isLive(state, 'b') && state.rootObjectId === 'b', means: 'the root names a swept object'})},
  {name: 'collector, then object of the Shape it sweeps', prepare: [['putShape', {id: 's2'}]],
    first: {action: 'collect', args: {}}, second: {action: 'putObject', args: {id: 'x', shapeId: 's2', expectedVersion: 0}}, ids: ['s2', 'x'],
    verdict: ({second, state}) => ({broken: second.ok && !isLive(state, 's2') && isLive(state, 'x'), means: 'a live object whose Shape was swept'})},
  {name: 'object of a Shape, then the collector that planned to sweep the Shape', prepare: [['putShape', {id: 's2'}]],
    first: {action: 'putObject', args: {id: 'x', shapeId: 's2', expectedVersion: 0}}, second: {action: 'collect', args: {}}, ids: ['s2', 'x'],
    verdict: ({state}) => ({broken: !isLive(state, 's2') && isLive(state, 'x'), means: 'a live object whose Shape was swept'})},
  {name: 'collector, then setRoot to what it sweeps', prepare: [['putObject', {id: 'b', expectedVersion: 0}]],
    first: {action: 'collect', args: {}}, second: {action: 'setRoot', args: {rootObjectId: 'b'}}, ids: ['b'],
    verdict: ({second, state}) => ({broken: second.ok && !isLive(state, 'b') && state.rootObjectId === 'b', means: 'the root names a swept object'})},
  {name: 'setRoot, then the collector that planned to sweep it', prepare: [['putObject', {id: 'b', expectedVersion: 0}]],
    first: {action: 'setRoot', args: {rootObjectId: 'b'}}, second: {action: 'collect', args: {}}, ids: ['b'],
    verdict: ({state}) => ({broken: !isLive(state, 'b') && state.rootObjectId === 'b', means: 'the root names a swept object'})},
  // A slot reference is stored as an identity and is checked by no write (bead cp48, undecided).
  {name: 'collector, then the root object names what it swept (identity reference)', identity: true,
    prepare: [['putObject', {id: 'v', expectedVersion: 0}]],
    first: {action: 'collect', args: {}}, second: {action: 'putObject', args: {id: 'c0-root', next: 'v', expectedVersion: 1}}, ids: ['v', 'c0-root'],
    verdict: ({second, state}) => ({broken: second.ok && !isLive(state, 'v') && (state.records['c0-root'].names ?? []).includes('v'),
      means: 'the root object names a swept object, at a position no write checks'})},
  {name: 'the root object names an object, then the collector that planned to sweep it',
    prepare: [['putObject', {id: 'v', expectedVersion: 0}]],
    first: {action: 'putObject', args: {id: 'c0-root', next: 'v', expectedVersion: 1}}, second: {action: 'collect', args: {}}, ids: ['v', 'c0-root'],
    verdict: ({state}) => ({broken: !isLive(state, 'v') && (state.records['c0-root'].names ?? []).includes('v'), means: 'the root object names a swept object'})},
  {name: 'ordinary write, then publication at a frontier',
    first: {action: 'putObject', args: {id: 'y', expectedVersion: 0}}, second: {action: 'publish', atFrontier: true, args: {ids: ['z1', 'z2']}}, ids: ['y', 'z1', 'z2'],
    verdict: ({first, second, state}) => ({broken: (first.ok && second.ok) || !whole(second, state, ['z1', 'z2']) || isLive(state, 'y') !== first.ok,
      means: 'published although the head moved, or published in part'})},
  {name: 'publication at a frontier, then ordinary write',
    first: {action: 'publish', atFrontier: true, args: {ids: ['z1', 'z2']}}, second: {action: 'putObject', args: {id: 'y', expectedVersion: 0}}, ids: ['y', 'z1', 'z2'],
    verdict: ({first, second, state}) => ({broken: !whole(first, state, ['z1', 'z2']) || isLive(state, 'y') !== second.ok,
      means: 'a publication stored in part, or a write stored against what it was told'})},
  {name: 'ordinary write, then guarded creation at a frontier',
    first: {action: 'putObject', args: {id: 'y', expectedVersion: 0}}, second: {action: 'createAtFrontier', atFrontier: true, args: {ids: ['z1', 'z2']}}, ids: ['y', 'z1', 'z2'],
    verdict: ({first, second, state}) => ({broken: (first.ok && second.ok) || !whole(second, state, ['z1', 'z2']) || isLive(state, 'y') !== first.ok,
      means: 'created although the head moved, or created in part'})},
  {name: 'guarded creation at a frontier, then ordinary write',
    first: {action: 'createAtFrontier', atFrontier: true, args: {ids: ['z1', 'z2']}}, second: {action: 'putObject', args: {id: 'y', expectedVersion: 0}}, ids: ['y', 'z1', 'z2'],
    verdict: ({first, second, state}) => ({broken: !whole(first, state, ['z1', 'z2']) || isLive(state, 'y') !== second.ok,
      means: 'a creation stored in part, or a write stored against what it was told'})},
  {name: 'publication removes a Shape, then object of that Shape', prepare: [['putShape', {id: 's2'}]],
    first: {action: 'publishRemove', atFrontier: true, args: {ids: ['s2']}}, second: {action: 'putObject', args: {id: 'x', shapeId: 's2', expectedVersion: 0}}, ids: ['s2', 'x'],
    verdict: ({second, state}) => ({broken: second.ok && !isLive(state, 's2') && isLive(state, 'x'), means: 'a live object whose Shape was removed'})},
  {name: 'two updates of one object at one version', overlapOnly: true,
    first: {action: 'putObject', args: {id: 'c0-shared', next: 1, expectedVersion: 1}}, second: {action: 'putObject', args: {id: 'c0-shared', next: 2, expectedVersion: 1}}, ids: ['c0-shared'],
    verdict: ({first, second, state}) => ({broken: (first.ok && second.ok) || state.records['c0-shared'].version !== 2, means: 'both updates told ok, or the stored version is not 2'})},
  // Rollback: the first transaction has taken the head and staged its record, and is abandoned.
  {name: 'a write that holds the head is abandoned, then another write', overlapOnly: true, abandonFirst: true,
    first: {action: 'putObject', args: {id: 'y', expectedVersion: 0}}, second: {action: 'putObject', args: {id: 'q', expectedVersion: 0}}, ids: ['y', 'q'],
    verdict: ({first, second, state}) => ({broken: first.ok || isLive(state, 'y') || isLive(state, 'q') !== second.ok || state.head !== 5 + (second.ok ? 1 : 0),
      means: 'the abandoned write left a record or a revision behind'})},
]);

const briefScenario = (row) => (row.scenarioError ? row : {name: row.name, flow: row.flow, implementation: row.implementation,
  first: row.first.ok ? 'ok' : row.first.error, second: row.second.ok ? 'ok' : row.second.error, secondMessage: row.second.message?.slice(0, 80) ?? null,
  broken: row.verdict.broken, identity: row.identity === true, consistent: row.consistent, head: row.state.head,
  secondWaitedIn: row.secondSeenWhileFirstHeld?.inStatement?.label ?? null});

async function runScenario(peers, spec, serial, into) {
  try {
    into.push({...await scenario(peers, {...spec, imageId: `h${serial}`}), identity: spec.identity === true});
  } catch (error) {
    into.push({name: spec.name, flow: spec.flow, implementation: spec.implementationName, scenarioError: String(error?.message ?? error).slice(0, 1500)});
    for (const peer of peers) { try { await peer.request('release', {id: 'first'}); } catch { /* not begun here */ } }
    for (const peer of peers) { try { await peer.request('quiet'); } catch { /* gone */ } }
  }
}

function killNode(peer) {
  if (peer.container) spawnSync('docker', ['kill', peer.container], {stdio: 'ignore'});
  peer.child.kill('SIGKILL');
}
const within = (promise, ms, what) => Promise.race([promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: not within ${ms} ms`)), ms))]);
const leadersOf = async (peer) => {
  const answer = await peer.request('facts', {sql: 'SELECT * FROM partitions'});
  return Object.fromEntries((answer.rows ?? []).filter((row) => /lagrange_images/.test(row.table_name))
    .map((row) => [row.table_name.replace('lagrange_images_', ''), NODES.find(({id}) => id === row.leader_node_id)?.name ?? row.leader_node_id]));
};

// One node is killed while the other two go on. `holder` has the head with its writes staged and
// `waiter` waits for it; `victim` is one of them, or the third node. Every wait is bounded and every
// outcome is recorded as it was.
async function killCase(peers, {imageId, holder, waiter, victim, implementation, windowMs = 90000}) {
  const survivor = peers.find((peer) => peer !== victim && peer !== waiter) ?? peers.find((peer) => peer !== victim);
  const out = {imageId, holder: holder.name, waiter: waiter.name, killed: victim.name, writesAfterFrom: survivor.name, order: implementation.guard};
  await survivor.request('setup', {imageId});
  out.leadersBefore = await leadersOf(survivor);
  out.killedLeads = Object.entries(out.leadersBefore).filter(([, node]) => node === victim.name).map(([table]) => table);
  await holder.request('begin', {id: 'holder', action: 'putObject', args: {imageId, id: 'k-holder', expectedVersion: 0}, hold: 'commit', implementation});
  out.holderHeld = (await holder.request('reached', {id: 'holder'})).reachedAt !== null;
  await waiter.request('begin', {id: 'waiter', action: 'putObject', args: {imageId, id: 'k-waiter', expectedVersion: 0}, implementation});
  await sleep(400);
  const seen = await waiter.request('peek', {id: 'waiter'});
  out.waiterSeen = {settled: seen.settled, inStatement: seen.inStatement};
  const killedAt = Date.now();
  killNode(victim);
  const settle = async (peer, id) => {
    const step = await peer.request('finish', {id, withinMs: 60000});
    return {ok: step.outcome.ok, error: step.outcome.ok ? null : `${step.outcome.error.name}|${step.outcome.error.code ?? '-'}`,
      settlement: step.outcome.ok ? null : step.outcome.error.settlement ?? null, message: step.outcome.ok ? null : step.outcome.error.message,
      msAfterKill: step.settledAt === null ? null : step.settledAt - killedAt};
  };
  if (victim !== holder) await holder.request('release', {id: 'holder'});
  if (victim !== waiter) out.waiterOutcome = await settle(waiter, 'waiter');
  if (victim !== holder) out.holderOutcome = await settle(holder, 'holder');
  // Until a write to the Image is told ok again.
  out.writesAfter = [];
  for (let index = 0; index < 80 && Date.now() - killedAt < windowMs; index++) {
    await survivor.request('begin', {id: `after-${index}`, action: 'putObject', args: {imageId, id: `k-after-${index}`, expectedVersion: 0}, implementation});
    const step = await survivor.request('finish', {id: `after-${index}`, withinMs: 30000});
    out.writesAfter.push({ok: step.outcome.ok, error: step.outcome.ok ? null : `${step.outcome.error.name}|${step.outcome.error.code ?? '-'}`,
      msAfterKill: Date.now() - killedAt});
    if (step.outcome.ok) break;
    await sleep(1000);
  }
  out.firstWriteOkMsAfterKill = out.writesAfter.find(({ok}) => ok)?.msAfterKill ?? null;
  await survivor.request('quiet');
  const ids = ['k-holder', 'k-waiter', ...out.writesAfter.map((_, index) => `k-after-${index}`)];
  try {
    out.state = await within(survivor.request('state', {imageId, ids}), 60000, 'state after the kill');
    const told = {'k-holder': out.holderOutcome?.ok ?? false, 'k-waiter': out.waiterOutcome?.ok ?? false};
    out.writesAfter.forEach(({ok}, index) => { told[`k-after-${index}`] = ok; });
    const notTold = [victim === holder ? 'k-holder' : null, victim === waiter ? 'k-waiter' : null,
      ...out.writesAfter.map(({error}, index) => (error?.startsWith('NotSettled') ? `k-after-${index}` : null))].filter(Boolean);
    const storedBeyondTold = Object.entries(told).filter(([id, ok]) => !ok && out.state.records[id].live).map(([id]) => id);
    out.verdict = {
      consistent: out.state.gapless && out.state.head === out.state.events,
      everyWriteToldOkIsStored: Object.entries(told).every(([id, ok]) => !ok || out.state.records[id].live),
      storedThoughNotToldOk: storedBeyondTold,
      explainedByAnOutcomeNotTold: storedBeyondTold.every((id) => notTold.includes(id)),
    };
  } catch (error) {
    out.stateError = String(error?.message ?? error).slice(0, 600);
  }
  return out;
}

// The killed node is started again on its own data directory, joins through a live node, and is
// asked for the Image's history and for one write.
async function startAgain(opts, peers, index, {configurations, ids, imageId, expected}) {
  const out = {case: `${NODES[index].name} is started again`, startedAt: Date.now()};
  try {
    await sleep(1500);
    if (peers[index].container) spawnSync('docker', ['rm', '-f', peers[index].container], {stdio: 'ignore'});
    const seed = configurations[(index + 1) % NODES.length].node.address;
    const again = launch(opts, NODES[index], configurations[index], seed);
    await within(again.request('start'), 120000, 'start of the killed node');
    await within(until(peers[(index + 1) % NODES.length], 'active', ids), 90000, 'three nodes active');
    await within(again.request('attach', {namespace: NAMESPACE}), 60000, 'attach');
    peers[index] = again;
    out.ms = Date.now() - out.startedAt;
    const state = await within(again.request('state', {imageId, ids: ['k-holder', 'k-waiter']}), 60000, 'state on the restarted node');
    out.seesSameHistory = expected ? state.head === expected.head && state.events === expected.events && state.gapless : null;
    out.state = {head: state.head, events: state.events, gapless: state.gapless};
    await again.request('begin', {id: 'after-restart', action: 'putObject', args: {imageId, id: 'k-after-restart', expectedVersion: 0}, implementation: HEAD_FIRST});
    const step = await again.request('finish', {id: 'after-restart', withinMs: 60000});
    out.writeAfterRestart = step.outcome.ok ? 'ok' : `${step.outcome.error.name}|${step.outcome.error.code ?? '-'}`;
    await again.request('quiet');
    out.ok = true;
  } catch (error) {
    out.ok = false;
    out.error = String(error?.message ?? error).slice(0, 1200);
  }
  return out;
}

const tablesOf = async (peer) => {
  const answer = await peer.request('facts', {sql: 'SELECT * FROM tables'});
  return Object.fromEntries((answer.rows ?? []).filter((row) => /lagrange_images/.test(row.table_name))
    .map((row) => [row.table_name.replace('lagrange_images_', ''), {partitions: row.partition_count, transition: row.partition_transition_state}]));
};

async function headFirstPlan(opts, peers, watchdog, {configurations, seedAddress, ids}) {
  report.plan = 'headfirst';
  const count = opts.count;
  const writtenTo = new Map();
  const keep = (perNode) => { for (const {imageId, result} of perNode) writtenTo.set(imageId, [...(writtenTo.get(imageId) ?? []), ...result.records]); };
  report.leaders = {before: await leadersOf(peers[0])};
  report.tables = {before: await tablesOf(peers[0])};

  // --only recovery skips to part 5 (a run made for the kills alone).
  let serial = 0;
  if (opts.only !== 'recovery') {
  // Part 1: the two-writer experiment with head-first on.
  await peers[0].request('setup', {imageId: 'hf-pairs'});
  const sets = [['n1', 'n2', 'n3'], ['n2', 'n3'], ['n1', 'n2'], ['n1', 'n3']];
  const pairPhases = [...sets.map((set) => ({set, round: 1})), ...[...sets].reverse().map((set) => ({set, round: 2}))]
    .flatMap(({set, round}) => [['head-first', HEAD_FIRST], ['head-first-held', HEAD_FIRST_HELD]].map(([label, implementation]) =>
      ({name: `p${round}-${label}-${set.join('')}`, config: `${label}:${set.join('+')}`, label, round, inFlight: 1, ...implementation, set, trace: 'all'})));
  report.pairs = [];
  for (const phase of pairPhases) {
    report.phaseReached = `pairs:${phase.name}`;
    const perNode = await loadTogether(peers.filter((peer) => phase.set.includes(peer.name)), 'hf-pairs', phase, count);
    keep(perNode);
    report.pairs.push({...summarizeFollowup(phase, perNode), label: phase.label, set: phase.set.join('+')});
    write();
  }

  // Part 2: load, three nodes writing.
  await peers[0].request('setup', {imageId: 'hf-load'});
  const configs = [
    {config: 'today\'s order', ...ORDER_TODAY},
    {config: 'head-first, plain re-read', ...HEAD_FIRST},
    {config: 'head-first, held re-read', ...HEAD_FIRST_HELD},
  ];
  const loadRound = (round) => [1, 3].flatMap((inFlight) => configs.map((config, index) => ({...config, inFlight, round, name: `l${round}-${index}-${inFlight}`})));
  report.load = [];
  for (const phase of [...loadRound(1), ...loadRound(2).reverse()]) {
    report.phaseReached = `load:${phase.name}`;
    const perNode = await loadTogether(peers, 'hf-load', {...phase, trace: true}, count);
    keep(perNode);
    const {failedWrites: _failedWrites, ...summary} = summarizeFollowup(phase, perNode);
    report.load.push(summary);
    write();
  }
  report.loadAggregate = configs.flatMap(({config}) => [1, 3].map((inFlight) => {
    const rows = report.load.filter((phase) => phase.config === config && phase.inFlight === inFlight);
    const sum = (key) => rows.reduce((total, row) => total + row[key], 0);
    const merged = (key) => rows.reduce((all, row) => { for (const [k, v] of Object.entries(row[key])) all[k] = (all[k] ?? 0) + v; return all; }, {});
    return {config, inFlight, attempts: sum('attempts'), ok: sum('ok'), failures: merged('failures'), failedAttemptSites: merged('failedAttemptSites'),
      okPerSecond: rows.map((row) => row.okPerSecond), okMsP50: rows.map((row) => row.okMsP50), okMsP95: rows.map((row) => row.okMsP95),
      fairness: rows.map((row) => row.fairnessMinOverMax)};
  }));
  report.phaseReached = 'audit';
  report.integrity = [];
  for (const [imageId, written] of writtenTo) report.integrity.push(auditImage(imageId, await peers[1].request('audit', {imageId}), written));
  report.tables.afterLoad = await tablesOf(peers[0]);
  write();

  // Part 3: staged scenarios, each in both flows, under today's order and under head-first.
  report.staged = [];
  for (const [implementationName, implementation] of [['today', ORDER_TODAY], ['head-first', HEAD_FIRST], ['head-first-held', HEAD_FIRST_HELD]]) {
    for (const item of STAGED) {
      for (const flow of item.overlapOnly ? ['overlap'] : ['overlap', 'before-begin']) {
        serial += 1;
        report.phaseReached = `staged:${serial}:${implementationName}:${flow}:${item.name}`;
        await runScenario(peers, {...item, flow, implementationName, implementation}, serial, report.staged);
        write();
      }
    }
  }

  // Part 4: visibility. The transaction that is waited for removes a record; the waiter reads it
  // right after its wait. setRoot writes no row of the records table, so nothing but its read
  // tells it the object is gone.
  report.visibility = [];
  const repeats = Math.max(1, Math.min(25, count));
  for (const [implementationName, implementation] of [['head-first', HEAD_FIRST], ['head-first-held', HEAD_FIRST_HELD]]) {
    for (const item of STAGED.slice(0, 2)) {
      const rows = [];
      for (let index = 0; index < repeats; index++) {
        serial += 1;
        report.phaseReached = `visibility:${implementationName}:${item.name}:${index}`;
        await runScenario(peers, {...item, flow: 'overlap', implementationName, implementation}, serial, rows);
      }
      const settled = rows.filter((row) => !row.scenarioError);
      const outcomes = {};
      for (const row of settled) { const key = row.second.ok ? 'ok' : `${row.second.error}: ${(row.second.message ?? '').replace(/image:h\d+/, 'image:*').slice(0, 60)}`; outcomes[key] = (outcomes[key] ?? 0) + 1; }
      report.visibility.push({implementation: implementationName, name: item.name, runs: rows.length, errors: rows.length - settled.length,
        broken: settled.filter((row) => row.verdict.broken).length, inconsistent: settled.filter((row) => !row.consistent).length,
        secondWaited: settled.filter((row) => row.secondSeenWhileFirstHeld?.inStatement).length, secondOutcomes: outcomes,
        brokenRows: settled.filter((row) => row.verdict.broken).slice(0, 5)});
      write();
    }
  }
  report.leaders.afterStaged = await leadersOf(peers[0]);
  report.tables.afterStaged = await tablesOf(peers[0]);

  }

  // Part 5: recovery. Roles are taken from Core's own account: L leads the stream-heads
  // partition, A and B are the others. Each case kills one node; the node is started again before
  // the next case. The same kill is made under today's order as a control.
  report.recovery = [];
  try {
    // The seed node (n1) carries the formation declaration and cannot be started again by this
    // harness, so it is never the victim, except as leader of the stream-heads partition, and
    // then in the last case only.
    const cases = [
      {label: 'the node holding the head is killed (head-first)', victim: 'holder', implementation: HEAD_FIRST},
      {label: 'the node holding the head is killed (today\'s order)', victim: 'holder', implementation: ORDER_TODAY},
      {label: 'the node waiting for the head is killed (head-first)', victim: 'waiter', implementation: HEAD_FIRST},
      {label: 'the leader of the stream-heads partition is killed (today\'s order)', victim: 'leader', implementation: ORDER_TODAY},
      {label: 'the leader of the stream-heads partition is killed (head-first)', victim: 'leader', implementation: HEAD_FIRST},
    ];
    let serialKill = 0;
    for (const item of cases) {
      serialKill += 1;
      report.phaseReached = `recovery:${serialKill}:${item.label}`;
      const leaderName = (await leadersOf(peers.find((peer) => !peer.exited))).stream_heads;
      const leader = peers.find((peer) => peer.name === leaderName);
      if (!leader) { report.recovery.push({case: item.label, skipped: `no node named as leader of stream_heads (${leaderName})`}); continue; }
      const others = peers.filter((peer) => peer !== leader);
      const expendable = others.find((peer) => peer.name !== 'n1');
      const kept = others.find((peer) => peer !== expendable);
      let roles;
      if (item.victim === 'holder') roles = {holder: expendable, waiter: kept, victim: expendable};
      else if (item.victim === 'waiter') roles = {holder: kept, waiter: expendable, victim: expendable};
      else roles = {holder: others[0], waiter: others[1], victim: leader};
      if (roles.victim.name === 'n1' && item.implementation !== HEAD_FIRST) {
        report.recovery.push({case: item.label, skipped: 'the leader is the seed node, which this harness cannot start again; only the last case kills it'});
        continue;
      }
      const imageId = `hf-kill-${serialKill}`;
      const result = await killCase(peers, {imageId, ...roles, implementation: item.implementation, windowMs: 150000});
      report.recovery.push({case: item.label, ...result});
      write();
      if (roles.victim.name === 'n1') { report.recovery.push({case: 'n1 is started again', skipped: 'the seed node cannot be started again by this harness'}); break; }
      const index = peers.indexOf(roles.victim);
      const restart = await startAgain(opts, peers, index, {configurations, ids, imageId, expected: result.state});
      report.recovery.push(restart);
      write();
      if (!restart.ok) { report.recovery.push({case: 'the remaining kills', skipped: 'the killed node did not come back, so two nodes would not remain'}); break; }
    }
  } catch (error) {
    report.recovery.push({case: 'recovery', error: String(error?.message ?? error).slice(0, 1500)});
  }
  write();

  report.phaseReached = 'stop';
  const stops = await Promise.allSettled(peers.map((peer) => within(peer.request('stop'), 30000, 'stop')));
  report.stopped = stops.map(({status}) => status);
  report.phaseReached = 'collected';
  report.endedAt = new Date().toISOString();
  clearTimeout(watchdog);
  write();
  process.stdout.write(`H-LEADERS ${JSON.stringify(report.leaders)}\n`);
  process.stdout.write(`H-TABLES ${JSON.stringify(report.tables)}\n`);
  for (const row of report.pairs ?? []) process.stdout.write(`H-PAIRS ${JSON.stringify({phase: row.phase, ok: row.ok, attempts: row.attempts, failures: row.failures, sites: row.failedAttemptSites})}\n`);
  for (const row of report.loadAggregate ?? []) process.stdout.write(`H-LOAD ${JSON.stringify(row)}\n`);
  for (const row of report.integrity ?? []) process.stdout.write(`H-INTEGRITY ${JSON.stringify({imageId: row.imageId, intact: row.intact, head: row.head, okChecked: row.okChecked, refusedChecked: row.refusedChecked, problemCount: row.problemCount})}\n`);
  for (const row of report.staged ?? []) process.stdout.write(`H-STAGED ${JSON.stringify(briefScenario(row))}\n`);
  for (const row of report.visibility ?? []) process.stdout.write(`H-VISIBILITY ${JSON.stringify({...row, brokenRows: row.brokenRows.length})}\n`);
  for (const row of report.recovery) process.stdout.write(`H-RECOVERY ${JSON.stringify({...row, state: undefined, writesAfter: row.writesAfter?.length})}\n`);
  process.stdout.write(`H-DONE formationMs=${report.formationMs} out=${opts.out}\n`);
  killAll();
  process.exit(0);
}

let report = null;
let write = () => {};
main().catch((error) => {
  if (report) { report.error = String(error?.message ?? error).slice(0, 6000); write(); }
  process.stdout.write(`C0-ERROR ${String(error?.stack ?? error).slice(0, 4000)}\n`);
  killAll();
  process.exit(1);
});
