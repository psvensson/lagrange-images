// The real lane's Core composition owner (bead lagrange-images-f5kd): three OS processes on ONE
// physical host, each holding one embedded runtime entered only through the public package entry
// the adapter uses. Imported, this module forms the seed and joiner peers, waits on the Core-owned
// facts Core's own three-process proof waits on, and hands the caller the configuration with which
// the application process joins last through the unchanged adapter. Run directly, it IS one peer.
//
// Proof scope: source-checkout integration, three processes on one physical host with its truthful
// host identity. Not three physical hosts, not an installed package, not distributed recovery.
import {fork} from 'node:child_process';
import {mkdirSync, readFileSync, realpathSync, writeSync} from 'node:fs';
import {createServer} from 'node:net';
import {hostname} from 'node:os';
import {dirname, join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';
import {inspect} from 'node:util';
import {tryImportLagrange} from '../src/backend/index.js';

const PEER_PATH = fileURLToPath(import.meta.url);
const OUTPUT_TAIL_CHARS = 32 * 1024;
const READINESS_APPLICATION_ID = 'lagrange-images-core-readiness';
// Core's harness re-reads every 100 ms (test/integration/helpers/embedded-cluster-harness.js:70,338
// at 9a272404) and its proof requires replica operations quiet for TIMEOUTS.QUIET_WINDOW
// (test/distributed/harness/constants.js:53,69). Neither is a deadline: the wait has none of its
// own and is bounded only by the suite's existing setup phase watchdog.
const POLL_MS = 100;
const QUIET_WINDOW_MS = 5_000;
// The one truthful topology: every process runs on this machine. Core requires a declared host
// identity at boot (src/entrypoint-runtime-options.js:157-159, src/topology/node-host-identity.js);
// the seed declares one formation host (src/config/configuration-manager.js:175-201).
const HOST_ID = hostname();
const DECLARED_HOST_COUNT = 1;
const PEER_NODE_IDS = Object.freeze({
  seed: '550e8400-e29b-41d4-a716-446655440037',
  joiner: '550e8400-e29b-41d4-a716-446655440038',
});
export const CORE_READINESS_FACTS = Object.freeze({
  published: 'control_plane_publications has a PUBLISHED row whose published_active_node_ids ' +
    'contains every peer node id',
  quiet: `replica_operations has a terminal-success operation and none in flight, held for ${QUIET_WINDOW_MS} ms`,
});
const FACT_SQL = Object.freeze({
  published: 'SELECT * FROM control_plane_publications',
  quiet: 'SELECT * FROM replica_operations',
});
const livePeers = new Set();
let pendingReadiness = null;
let exitHookInstalled = false;

function writeRecord(record) {
  writeSync(2, `${JSON.stringify(record)}\n`);
}

function describeError(error) {
  return `${error?.code ?? error?.name}: ${error?.message}`;
}

function peerFailure(peer, what) {
  return new Error(`Core ${peer.role} peer (pid ${peer.pid}) ${what} ` +
    `(code ${peer.exit?.code ?? null}, signal ${peer.exit?.signal ?? null}); output tail:\n${peer.output}`);
}

// The suite's watchdog ends this process with process.exit; an uncaught setup failure ends it too.
// Neither may leave a peer running or hide which Core fact was still unmet. A parent killed outright
// is covered by each peer's own disconnect handler.
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    if (pendingReadiness) {
      writeRecord({type: 'IMAGES_REAL_LAGRANGE_CORE_READINESS_UNMET', ...pendingReadiness,
        elapsedMs: performance.now() - pendingReadiness.startedAt});
    }
    for (const peer of livePeers) {
      writeRecord({type: 'IMAGES_REAL_LAGRANGE_CORE_PEER_KILLED', role: peer.role, pid: peer.pid, output: peer.output});
      peer.child.kill('SIGKILL');
    }
  });
}

// Every listener of all three nodes. Fixed ports failed with EADDRINUSE whenever anything else held
// one (bead lagrange-images-90o); the OS hands out free ones, held open together so no two repeat.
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

// The one configuration of every node in the formation. Only identity, listeners and data
// directory differ; replication, logging and workers are the lane's unchanged settings.
function nodeConfiguration({id, dataDir, ports: [restApiPort, wsPort, websocketPort]}) {
  mkdirSync(dataDir, {recursive: true});
  return {
    admin: {websocketPort},
    logging: {level: 'error', prettyPrint: false},
    messageGroup: {replicaCount: 3},
    node: {id, address: `localhost:${restApiPort}`, hostId: HOST_ID, restApiPort, wsPort},
    partition: {defaultReplicaCount: 3},
    storage: {dataDir},
    worker: {maxThreads: 2, minThreads: 2},
  };
}

// A fresh node joins only through SEED_NODE_ADDRESS in the environment Core snapshots at
// createEmbeddedLagrange (src/entrypoint-runtime-join-decision.js:396-397; config
// node.seedNodeAddress does not decide it), so the seed must not inherit one.
async function startCorePeer({role, configuration, seedNodeAddress = null}) {
  installExitHook();
  const env = {...process.env};
  delete env.SEED_NODE_ADDRESS;
  if (seedNodeAddress) env.SEED_NODE_ADDRESS = seedNodeAddress;
  const child = fork(PEER_PATH, [JSON.stringify(configuration)], {
    env, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const peer = {role, pid: child.pid, nodeId: configuration.node.id, child, output: '',
    exit: null, started: false, stopping: false};
  livePeers.add(peer);
  const append = (chunk) => { peer.output = (peer.output + chunk).slice(-OUTPUT_TAIL_CHARS); };
  child.stdout.setEncoding('utf8').on('data', append);
  child.stderr.setEncoding('utf8').on('data', append);
  child.on('error', (error) => append(`\n[parent] ${describeError(error)}\n`));
  const closed = new Promise((resolve) => child.once('close', (code, signal) => {
    peer.exit = {code, signal};
    livePeers.delete(peer);
    if (peer.started && !peer.stopping) {
      writeRecord({type: 'IMAGES_REAL_LAGRANGE_CORE_PEER_EXITED', role, pid: peer.pid, ...peer.exit, output: peer.output});
    }
    resolve();
  }));
  let nextRequest = 1;
  const pending = new Map();
  child.on('message', (message) => {
    pending.get(message?.request)?.(message);
    pending.delete(message?.request);
  });
  closed.then(() => {
    for (const settle of pending.values()) settle({error: peerFailure(peer, 'exited').message});
    pending.clear();
  });
  const request = (body) => new Promise((resolve) => {
    if (peer.exit) {
      resolve({error: peerFailure(peer, 'exited').message});
      return;
    }
    const id = nextRequest++;
    pending.set(id, resolve);
    child.send({...body, request: id}, (error) => {
      if (error && pending.delete(id)) resolve({error: describeError(error)});
    });
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    closed.then(() => reject(peerFailure(peer, 'exited before its public start() resolved')));
    request({op: 'start'}).then((answer) => (answer.error ? reject(peerFailure(peer, answer.error)) : resolve()));
  });
  peer.started = true;
  peer.read = (fact, nodeIds) => request({op: 'read', fact, nodeIds});
  peer.stop = async () => {
    if (peer.exit) throw peerFailure(peer, 'exited before cleanup');
    peer.stopping = true;
    const answer = await request({op: 'stop'});
    await closed;
    if (answer.error || peer.exit.code !== 0) throw peerFailure(peer, `did not stop cleanly: ${answer.error ?? 'nonzero exit'}`);
  };
  return peer;
}

async function stopPeers(peers) {
  const results = await Promise.allSettled([...peers].reverse().map((peer) => peer.stop()));
  const failures = results.filter(({status}) => status === 'rejected').map(({reason}) => reason);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Core peers did not stop cleanly');
}

// One Core-owned fact, re-read through the seed's public session until it holds. Core's proof
// reads the same tables through the seed (fresh-formation-without-admin-polling.integration.test.js:92-100).
async function waitForFact(seed, fact, nodeIds, satisfied) {
  const startedAt = performance.now();
  pendingReadiness = {fact: CORE_READINESS_FACTS[fact], startedAt, reads: 0, last: null};
  for (;;) {
    const answer = await seed.read(fact, nodeIds);
    pendingReadiness.reads++;
    pendingReadiness.last = answer;
    if (seed.exit) throw new Error(`Core readiness fact unmet: ${CORE_READINESS_FACTS[fact]}; ` +
      `${peerFailure(seed, 'exited while it was observed').message}`);
    if (satisfied(answer)) {
      const observed = {fact: CORE_READINESS_FACTS[fact], reads: pendingReadiness.reads,
        elapsedMs: performance.now() - startedAt, observation: answer.observation};
      pendingReadiness = null;
      return observed;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function waitForPeerFormation(seed, nodeIds) {
  const startedAt = performance.now();
  const published = await waitForFact(seed, 'published', nodeIds, (answer) => answer.holds === true);
  let quietSince = null;
  const quiet = await waitForFact(seed, 'quiet', nodeIds, (answer) => {
    quietSince = answer.holds === true ? quietSince ?? performance.now() : null;
    return quietSince !== null && performance.now() - quietSince >= QUIET_WINDOW_MS;
  });
  return {observedThrough: 'seed public session', facts: [published, quiet],
    elapsedMs: performance.now() - startedAt};
}

// The checked-out Core source this process loads, when the package is a git checkout (CI's is).
function describeCoreSource() {
  try {
    const root = dirname(fileURLToPath(import.meta.resolve('lagrange-server/package.json')));
    const packageVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? null;
    let revision = null;
    try {
      const head = readFileSync(join(root, '.git', 'HEAD'), 'utf8').trim();
      if (/^[0-9a-f]{40}$/.test(head)) revision = head;
    } catch {}
    return {packageVersion, revision, revisionSource: revision ? 'package checkout .git/HEAD' : 'unavailable'};
  } catch (error) {
    return {packageVersion: null, revision: null, revisionSource: `unavailable: ${error.message}`};
  }
}

// Forms the seed and joiner peers under <dataDir>/core-seed and <dataDir>/core-joiner and observes
// them ready. The caller's process is the application node: it joins last, under
// <dataDir>/application, with the returned configuration and with SEED_NODE_ADDRESS set here. On a
// rejected composition every started peer is stopped before the original error is rethrown.
export async function composeCoreFormation({dataDir, applicationNodeId}) {
  const ports = await freePorts(9);
  const seedConfiguration = {
    ...nodeConfiguration({id: PEER_NODE_IDS.seed, dataDir: join(dataDir, 'core-seed'), ports: ports.slice(0, 3)}),
    formation: {declaredHostCount: DECLARED_HOST_COUNT},
  };
  const joinerConfiguration = nodeConfiguration({
    id: PEER_NODE_IDS.joiner, dataDir: join(dataDir, 'core-joiner'), ports: ports.slice(3, 6)});
  const applicationConfiguration = nodeConfiguration({
    id: applicationNodeId, dataDir: join(dataDir, 'application'), ports: ports.slice(6, 9)});
  const seedNodeAddress = seedConfiguration.node.address;
  const peers = [];
  let readiness;
  try {
    peers.push(await startCorePeer({role: 'seed', configuration: seedConfiguration}));
    peers.push(await startCorePeer({role: 'joiner', configuration: joinerConfiguration, seedNodeAddress}));
    readiness = await waitForPeerFormation(peers[0], peers.map(({nodeId}) => nodeId));
  } catch (error) {
    pendingReadiness = null;
    // A peer that already exited was reported by its close handler; stop the others.
    try { await stopPeers(peers.filter((peer) => !peer.exit)); } catch (stopError) {
      throw new AggregateError([error, stopError], 'Core formation and peer cleanup both failed');
    }
    throw error;
  }
  process.env.SEED_NODE_ADDRESS = seedNodeAddress;
  const topology = {
    processes: 3,
    physicalHosts: 1,
    hostIdentity: {mode: 'os.hostname()', hostId: HOST_ID, declaredHostCount: DECLARED_HOST_COUNT},
    core: describeCoreSource(),
    seedNodeAddress,
    nodes: [...peers.map(({role, pid, nodeId}) => ({role, pid, nodeId})),
      {role: 'application', pid: process.pid, nodeId: applicationNodeId}],
    readiness,
  };
  return {
    applicationConfiguration,
    topology,
    // Evidence after a rejected application join, never a gate: one read through the seed.
    observeAfterFailure: async () => (await peers[0].read('published', [...topology.nodes.map(({nodeId}) => nodeId)])),
    stop: () => stopPeers(peers),
  };
}

// ---- Raw-row re-expression of Core's readiness predicates (private Core modules, 9a272404) ----

function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value.length > 0) return value;
  return '';
}

function readText(value) {
  return value === null || value === undefined ? '' : String(value);
}

// normalizeControlPlanePublicationRow (src/control-plane/system-row-normalizers.js:190-230, readArrayValue
// :57-65) and MEMBERSHIP_PUBLICATION_STATUS.PUBLISHED (src/control-plane/publication-owner-constants.js:3-9).
function readNodeIds(...values) {
  for (const value of values) {
    let parsed = value;
    if (typeof value === 'string') {
      try { parsed = JSON.parse(value); } catch { parsed = null; }
    }
    if (Array.isArray(parsed)) return parsed.map(readText).filter(Boolean);
  }
  return [];
}

function answerPublished(rows, nodeIds) {
  const publications = rows.map((row) => ({
    status: readText(row.status).toUpperCase(),
    nodeIds: readNodeIds(row.published_active_node_ids, row.publishedActiveNodeIds),
  }));
  const holds = publications.some(({status, nodeIds: published}) =>
    status === 'PUBLISHED' && nodeIds.every((id) => published.includes(id)));
  return {holds, observation: {rows: rows.length, published: publications.filter(({status}) => status === 'PUBLISHED')
    .map(({nodeIds: published}) => published).slice(-3)}};
}

// isReplicaOperationTerminalSuccess and isReplicaOperationInFlight over normalizeReplicaOperationRecord
// (src/rebalancer/replica-operation-liveness.js:292-437,439-455,517-536) with the phase rules and
// terminal steps of src/rebalancer/replica-operation-progress.js:168-234,268-314,434-439,624-673.
// Core's proof passes no service rows, so its observed-completion fallback
// (src/rebalancer/replica-operation-observed-completion.js:89-171,239-247) never completes a record.
const BUILD_STEPS = ['PENDING', 'SENDING', 'CREATING', 'SYNCING'];
const BUILD_STATUSES = ['pending', 'creating', 'syncing'];
const PHASE_RULES = Object.freeze({
  ADD: [['settled', ['ACTIVE'], ['active']], ['accepted', BUILD_STEPS, BUILD_STATUSES]],
  REMOVE: [['superseded', ['SUPERSEDED'], ['superseded']], ['settled', ['REMOVED'], ['removed']],
    ['source_retiring', ['PENDING', 'SENDING', 'STOPPING'], ['pending', 'removing']]],
  REPLACE: [['settled', ['REMOVED'], ['removed']], ['source_retiring', ['STOPPING'], ['removing']],
    ['target_ready', ['ACTIVE'], ['active']], ['accepted', BUILD_STEPS, BUILD_STATUSES]],
  GROWTH_PROMOTE: [['settled', ['ACTIVE'], ['active']], ['accepted', BUILD_STEPS, BUILD_STATUSES]],
});
const TERMINAL_STEPS = Object.freeze({
  ADD: ['ACTIVE', 'FAILED'], REMOVE: ['REMOVED', 'SUPERSEDED', 'FAILED'],
  REPLACE: ['REMOVED', 'FAILED'], GROWTH_PROMOTE: ['ACTIVE', 'FAILED'],
});

function operationRecord(row) {
  const record = {
    type: firstString(row.type, row.operation_type, row.operationType).toUpperCase(),
    status: firstString(row.status).toLowerCase(),
    workflowStep: firstString(row.workflow_step, row.workflowStep).toUpperCase(),
    hasCompletedAt: Number.isFinite(row.completed_at ?? row.completedAt),
  };
  record.phase = record.workflowStep === 'FAILED' || record.status === 'failed' ? 'failed' :
    PHASE_RULES[record.type]?.find(([, steps, statuses]) =>
      steps.includes(record.workflowStep) || statuses.includes(record.status))?.[0] ?? 'unknown';
  return record;
}

function isTerminalSuccess(record) {
  if (!record.type || !record.status) return false;
  if (record.phase === 'failed' || record.status === 'failed' || record.workflowStep === 'FAILED') return false;
  if (record.phase === 'settled') return true;
  if (record.workflowStep && TERMINAL_STEPS[record.type]?.includes(record.workflowStep)) return true;
  if (!record.hasCompletedAt) return false;
  if (record.type === 'ADD' || record.type === 'MOVE_ASSIGNMENT') return record.status === 'active';
  return record.status === 'removed';
}

function isInFlight(record) {
  if (['removed', 'failed'].includes(record.status) || ['failed', 'settled'].includes(record.phase)) return false;
  if (record.status === 'active' && record.type !== 'MOVE_ASSIGNMENT' &&
      !(record.type === 'REPLACE' && ['ACTIVE', 'STOPPING'].includes(record.workflowStep))) return false;
  return !isTerminalSuccess(record);
}

function answerQuiet(rows) {
  const records = rows.map(operationRecord);
  const inFlight = records.filter(isInFlight);
  return {holds: records.some(isTerminalSuccess) && inFlight.length === 0,
    observation: {rows: rows.length, terminalSuccess: records.filter(isTerminalSuccess).length,
      inFlight: inFlight.length, inFlightSample: inFlight.slice(0, 5)
        .map(({type, status, workflowStep}) => ({type, status, workflowStep}))}};
}

// ---- The peer process ----

function runPeer(configuration) {
  let stopped = false;
  // The parent owns this process: losing it ends the peer, whatever the runtime's state.
  process.on('disconnect', () => process.exit(stopped ? (process.exitCode ?? 0) : 1));
  const created = tryImportLagrange().then((loaded) => {
    if (!loaded.available) throw loaded.error;
    return loaded.module.createEmbeddedLagrange({configuration});
  });
  let runtime = null;
  let database = null;
  const handlers = {
    async start() {
      try {
        await runtime.start();
      } catch (error) {
        process.stderr.write(`${inspect(error, {depth: 8})}\n`);
        process.exit(1);
      }
      return {};
    },
    async read({fact, nodeIds}) {
      try {
        database ??= runtime.openApplicationDatabase({applicationId: READINESS_APPLICATION_ID});
        const rows = (await database.query(FACT_SQL[fact])).rows ?? [];
        return fact === 'published' ? answerPublished(rows, nodeIds) : answerQuiet(rows);
      } catch (error) {
        return {holds: false, observation: {rejected: describeError(error)}};
      }
    },
    async stop() {
      try {
        await runtime.stop();
      } catch (error) {
        process.stderr.write(`${inspect(error, {depth: 8})}\n`);
        process.exitCode = 1;
        return {error: describeError(error)};
      }
      return {};
    },
  };
  // Registered before any await: a message that arrives with no listener is lost.
  process.on('message', async (message) => {
    runtime ??= await created;
    const answer = await handlers[message.op](message);
    if (message.op === 'stop') stopped = true;
    process.send({...answer, request: message.request}, () => {
      if (stopped) process.exit(process.exitCode ?? 0);
    });
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === PEER_PATH) {
  runPeer(JSON.parse(process.argv[2]));
}
