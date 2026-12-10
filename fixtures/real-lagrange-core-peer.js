// The real lane's Core composition owner (bead lagrange-images-f5kd): three OS processes on ONE
// physical host, each holding one embedded runtime entered only through the public package entry
// the adapter uses. Imported, this module forms the seed and joiner peers, waits on the Core-owned
// facts of a formed two-node cluster, and hands the caller the configuration with which the
// application process joins last through the unchanged adapter. Run directly, it IS one peer.
//
// Only peer facts are observed before the application node joins: no three-node fact exists then,
// and the application node's first DDL runs at once, without a wait or retry, inside the unchanged
// LagrangeBackend.start. Core's own three-process proof also reads replica_operations quiescence,
// but only after its harness has served an application CREATE TABLE (embedded-cluster-harness.js:
// 584-597,619-620 at 9a272404). On one host Core's placement creates no replica operation before a
// table exists (src/rebalancer/replica-placement-owner-deficits.js:515-518,569-574,601-605); table
// provisioning creates the first ones (src/query/sql-query-engine-provisioning-admission-methods.js:
// 671-676). So that fact is unmeetable for two peers and is deliberately not required of them.
//
// Proof scope: source-checkout integration, three processes on one physical host with its truthful
// host identity. Not three physical hosts, not an installed package, not distributed recovery.
import {execFileSync, fork} from 'node:child_process';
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
// Core's harness re-reads a visibility fact every 100 ms (test/integration/helpers/
// embedded-cluster-harness.js:70,338 at 9a272404). That is a cadence, not a deadline: the wait has
// none of its own and is bounded only by the suite's existing setup phase watchdog.
const POLL_MS = 100;
// The one truthful topology: every process runs on this machine. Core requires a declared host
// identity at boot (src/entrypoint-runtime-options.js:157-159, src/topology/node-host-identity.js);
// the seed declares one formation host (src/config/configuration-manager.js:175-201).
const HOST_ID = hostname();
const DECLARED_HOST_COUNT = 1;
export const PEER_NODE_IDS = Object.freeze({
  seed: '550e8400-e29b-41d4-a716-446655440037',
  joiner: '550e8400-e29b-41d4-a716-446655440038',
});
// In order: the harness's formation fact after each joiner (embedded-cluster-harness.js:89,568-578,
// 610-614), then the publication fact of Core's proof (fresh-formation-without-admin-polling
// .integration.test.js:41-45,92-94), both for the two peers only.
export const CORE_READINESS_FACTS = Object.freeze({
  active: 'nodes has a row with status active for every peer node id',
  published: 'control_plane_publications has a PUBLISHED row whose published_active_node_ids ' +
    'contains every peer node id',
});
const FACT_SQL = Object.freeze({
  active: 'SELECT node_id, status FROM nodes',
  published: 'SELECT * FROM control_plane_publications',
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
      const {startedAt, ...unmet} = pendingReadiness;
      writeRecord({type: 'IMAGES_REAL_LAGRANGE_CORE_READINESS_UNMET', ...unmet,
        elapsedMs: performance.now() - startedAt});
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
// directory differ; replication, logging and workers are the lane's unchanged settings. Only the
// diagnostic Core observation (fixtures/real-lagrange-core-observation.js) passes another level.
function nodeConfiguration({id, dataDir, ports: [restApiPort, wsPort, websocketPort], logLevel = 'error'}) {
  mkdirSync(dataDir, {recursive: true});
  return {
    admin: {websocketPort},
    logging: {level: logLevel, prettyPrint: false},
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
async function startCorePeer({role, configuration, seedNodeAddress = null, lagrangeSpecifier, environment = null}) {
  installExitHook();
  const env = {...process.env};
  delete env.SEED_NODE_ADDRESS;
  if (seedNodeAddress) env.SEED_NODE_ADDRESS = seedNodeAddress;
  if (environment) Object.assign(env, environment);
  const child = fork(PEER_PATH, [JSON.stringify(configuration), lagrangeSpecifier], {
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
async function waitForFact(seed, fact, nodeIds, metBefore) {
  const startedAt = performance.now();
  pendingReadiness = {fact: CORE_READINESS_FACTS[fact], metBefore, startedAt, reads: 0, last: null};
  for (;;) {
    const answer = await seed.read(fact, nodeIds);
    pendingReadiness.reads++;
    pendingReadiness.last = answer;
    if (seed.exit) throw new Error(`Core readiness fact unmet: ${CORE_READINESS_FACTS[fact]}; ` +
      `${peerFailure(seed, 'exited while it was observed').message}`);
    if (answer.holds === true) {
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
  const facts = [];
  for (const fact of ['active', 'published']) {
    facts.push(await waitForFact(seed, fact, nodeIds, facts.map((met) => met.fact)));
  }
  return {observedThrough: 'seed public session', scope: 'seed and joiner peers, before the application node joined',
    facts, elapsedMs: performance.now() - startedAt};
}

// The exact Core source this process loads. CI links a git checkout of the pinned revision as
// node_modules/lagrange-server, so the revision is read from that checkout itself (git rev-parse,
// else its detached .git/HEAD), never from the package version; tracked modifications are counted so
// a locally edited checkout cannot pass as the revision. A root without .git is an installed package.
function describeCoreSource() {
  let root;
  let packageVersion = null;
  try {
    root = realpathSync(dirname(fileURLToPath(import.meta.resolve('lagrange-server/package.json'))));
    packageVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? null;
  } catch (error) {
    return {kind: 'unresolved', packageVersion, revision: null, revisionSource: `unavailable: ${error.message}`};
  }
  const git = (...args) => execFileSync('git', ['-C', root, ...args], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
  let revision = null;
  let revisionSource = 'unavailable';
  let trackedModifications = null;
  try {
    // An installed package nested in some other repository must not report that repository's HEAD.
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== root) throw new Error('not a checkout root');
    revision = git('rev-parse', '--verify', 'HEAD^{commit}');
    revisionSource = 'git rev-parse HEAD in the package checkout';
    trackedModifications = git('status', '--porcelain', '--untracked-files=no').split('\n').filter(Boolean).length;
  } catch {
    try {
      const head = readFileSync(join(root, '.git', 'HEAD'), 'utf8').trim();
      if (/^[0-9a-f]{40}$/.test(head)) {
        revision = head;
        revisionSource = 'package checkout .git/HEAD';
      }
    } catch {}
  }
  if (revision !== null && !/^[0-9a-f]{40}$/.test(revision)) revision = null;
  return {kind: revision ? 'source checkout' : 'installed package or unidentified tree', root, packageVersion,
    revision, revisionSource, trackedModifications};
}

// Forms the seed and joiner peers under <dataDir>/core-seed and <dataDir>/core-joiner and observes
// them ready. The caller's process is the application node: it joins last, under
// <dataDir>/application, with the returned configuration and with SEED_NODE_ADDRESS set here. On a
// rejected composition every started peer is stopped before the original error is rethrown.
// lagrangeSpecifier is the module the peers enter; only the composition's own unit test replaces the
// public package with a stub (test/real-lagrange-core-peer.test.js), and the application node always
// enters the adapter's default.
// `observation` is the DIAGNOSTIC Core observation's input and is absent everywhere else: a logging
// level for all three nodes (null keeps 'error') and `environmentFor(role)`, the extra environment
// of each Core process (the application process's own is set beside SEED_NODE_ADDRESS below).
export async function composeCoreFormation({dataDir, applicationNodeId, lagrangeSpecifier = 'lagrange-server',
  observation = null}) {
  const ports = await freePorts(9);
  const logLevel = observation?.logLevel || 'error';
  const seedConfiguration = {
    ...nodeConfiguration({id: PEER_NODE_IDS.seed, dataDir: join(dataDir, 'core-seed'), ports: ports.slice(0, 3),
      logLevel}),
    formation: {declaredHostCount: DECLARED_HOST_COUNT},
  };
  const joinerConfiguration = nodeConfiguration({
    id: PEER_NODE_IDS.joiner, dataDir: join(dataDir, 'core-joiner'), ports: ports.slice(3, 6), logLevel});
  const applicationConfiguration = nodeConfiguration({
    id: applicationNodeId, dataDir: join(dataDir, 'application'), ports: ports.slice(6, 9), logLevel});
  const seedNodeAddress = seedConfiguration.node.address;
  const peers = [];
  let readiness;
  try {
    peers.push(await startCorePeer({role: 'seed', configuration: seedConfiguration, lagrangeSpecifier,
      environment: observation?.environmentFor('seed') ?? null}));
    peers.push(await startCorePeer({role: 'joiner', configuration: joinerConfiguration, seedNodeAddress,
      lagrangeSpecifier, environment: observation?.environmentFor('joiner') ?? null}));
    readiness = await waitForPeerFormation(peers[0], peers.map(({nodeId}) => nodeId));
  } catch (error) {
    pendingReadiness = null;
    // Written before any cleanup: a peer stop that hangs until the watchdog must not erase it.
    writeRecord({type: 'IMAGES_REAL_LAGRANGE_CORE_FORMATION_FAILED', error: describeError(error)});
    // A peer that already exited was reported by its close handler; stop the others.
    try { await stopPeers(peers.filter((peer) => !peer.exit)); } catch (stopError) {
      throw new AggregateError([error, stopError], 'Core formation and peer cleanup both failed');
    }
    throw error;
  }
  process.env.SEED_NODE_ADDRESS = seedNodeAddress;
  // Before the application process creates its embedded runtime, which snapshots the environment.
  if (observation) Object.assign(process.env, observation.environmentFor('application'));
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
    // Evidence after a rejected application join, never a gate: one read of each fact through the
    // seed, now asked of all three nodes.
    observeAfterFailure: async () => {
      const nodeIds = topology.nodes.map(({nodeId}) => nodeId);
      return {active: await peers[0].read('active', nodeIds), published: await peers[0].read('published', nodeIds)};
    },
    stop: () => stopPeers(peers),
  };
}

// ---- Raw-row re-expression of Core's readiness predicates (private Core modules, 9a272404) ----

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

// The harness's own reading of the nodes rows: status exactly 'active' (embedded-cluster-harness.js:
// 75,573-576).
function answerActive(rows, nodeIds) {
  const statuses = rows.map((row) => ({nodeId: readText(row.node_id), status: readText(row.status)}));
  return {holds: nodeIds.every((id) => statuses.some(({nodeId, status}) => nodeId === id && status === 'active')),
    observation: {rows: rows.length, nodes: statuses.slice(0, 8)}};
}

// ---- The peer process ----

function runPeer(configuration, lagrangeSpecifier) {
  let stopped = false;
  // The parent owns this process: losing it ends the peer, whatever the runtime's state.
  process.on('disconnect', () => process.exit(stopped ? (process.exitCode ?? 0) : 1));
  const created = tryImportLagrange(lagrangeSpecifier).then((loaded) => {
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
        return fact === 'published' ? answerPublished(rows, nodeIds) : answerActive(rows, nodeIds);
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
  runPeer(JSON.parse(process.argv[2]), process.argv[3]);
}
