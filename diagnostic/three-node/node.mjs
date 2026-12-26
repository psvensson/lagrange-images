// DIAGNOSTIC, never to merge (ADR 0118 step C0, bead lagrange-images-m0xr).
//
// One node of a three-node Lagrange cluster: an embedded Core runtime entered through the public
// package entry, an Images runtime attached to it through the unchanged LagrangeBackend, and a
// load worker. The coordinator (run.mjs) speaks to it in JSON lines: commands on stdin, answers on
// stdout behind a marker, so that the same file is the entry of a forked process or of
// `docker run -i`. Everything else Core prints stays on the same streams and is ignored.
//
// It measures; it asserts nothing and retries nothing. An error of a write is recorded as it came.
import {createInterface} from 'node:readline';
import {inspect} from 'node:util';
import {performance} from 'node:perf_hooks';
import {tryImportLagrange} from '../../src/backend/index.js';
import {LagrangeBackend, createRuntime} from '../../src/runtime.js';
import {integerValue, objectRef} from '../../src/value/scalars.js';
import {collectUnreachableImageRecords} from '../../src/graph/reachability.js';
import {referencesOfRecord} from '../../src/graph/references.js';

const MARK = '@@C0 ';
const READINESS_APPLICATION_ID = 'lagrange-images-core-readiness';
const FACT_SQL = Object.freeze({
  active: 'SELECT node_id, status FROM nodes',
  published: 'SELECT * FROM control_plane_publications',
});
const SHAPE_ID = 'c0-shape';
const ROOT_ID = 'c0-root';
const SHARED_ID = 'c0-shared';
const history = (imageId) => `image:${imageId}:history`;

const {configuration, lagrangeSpecifier = 'lagrange-server', name} = JSON.parse(process.argv[2]);
// The switches and probes of the diagnostic code in src/image/graph-image-service.js and
// src/backend/lagrange-backend.js. They are read at each write; a load phase or a scenario sets them.
const probe = globalThis.__lagrangeImagesDiagnostic = {headAppend: 'read', conditionalAppend: 'read', writeGuard: 'off',
  trace: false, traces: [], inStatement: null, beforeBegin: null, beforeCommit: null, guardAttempts: 0, guardIncompleteReads: 0, guardRefusals: []};
const useImplementation = ({headAppend = 'read', conditionalAppend = 'read', guard = 'off'} = {}) => {
  probe.headAppend = headAppend; probe.conditionalAppend = conditionalAppend; probe.writeGuard = guard;
};

const text = (value) => (value === null || value === undefined ? '' : String(value));
const describe = (error) => `${error?.code ?? error?.name}: ${String(error?.message).slice(0, 300)}`;

function nodeIdsOf(...values) {
  for (const value of values) {
    let parsed = value;
    if (typeof value === 'string') {
      try { parsed = JSON.parse(value); } catch { parsed = null; }
    }
    if (Array.isArray(parsed)) return parsed.map(text).filter(Boolean);
  }
  return [];
}

let core = null;
let coreModule = null;
let readiness = null;
let runtime = null;

// What a failed write looked like, in the terms the adapter itself offers. Nothing is inferred.
function classify(error) {
  let settlement = null;
  try { settlement = runtime.backend.nonCommitSettlement(error); } catch { settlement = 'unreadable'; }
  return {
    name: error?.name ?? null,
    code: error?.code ?? null,
    settlement: settlement === null ? null : (typeof settlement === 'object' ? settlement : String(settlement)),
    expectedRevision: error?.expectedRevision ?? null,
    actualRevision: error?.actualRevision ?? null,
    expectedVersion: error?.expectedVersion ?? null,
    actualVersion: error?.actualVersion ?? null,
    message: String(error?.message).slice(0, 240),
  };
}

async function oneWrite(imageId, write) {
  const images = runtime.images;
  const record = {id: write.id, kind: write.kind, at: Date.now(), frontierBefore: null, ms: null, ok: false, error: null, version: null};
  const startedAt = performance.now();
  try {
    if (write.probe !== false) record.frontierBefore = await runtime.backend.streamHead(history(imageId));
    const stored = write.kind === 'update'
      ? await images.putObject(imageId, {id: SHARED_ID, shape: objectRef(imageId, SHAPE_ID),
        slots: {next: integerValue(write.value)}}, {expectedVersion: (await images.getObject(imageId, SHARED_ID))._version})
      : await images.putObject(imageId, {id: write.id, shape: objectRef(imageId, SHAPE_ID),
        slots: {next: integerValue(write.value)}}, {expectedVersion: 0});
    record.ok = true;
    record.version = stored._version;
  } catch (error) {
    record.error = classify(error);
  }
  record.ms = Math.round(performance.now() - startedAt);
  // With one write in flight, the failed attempts kept since this write began are its own.
  if (write.own) record.traces = probe.traces.splice(0);
  return record;
}

const handlers = {
  async start() {
    const loaded = await tryImportLagrange(lagrangeSpecifier);
    if (!loaded.available) throw loaded.error;
    coreModule = loaded.module;
    core = coreModule.createEmbeddedLagrange({configuration});
    await core.start();
    return {pid: process.pid};
  },

  async fact({fact, nodeIds}) {
    try {
      readiness ??= core.openApplicationDatabase({applicationId: READINESS_APPLICATION_ID});
      const rows = (await readiness.query(FACT_SQL[fact])).rows ?? [];
      if (fact === 'active') {
        const statuses = rows.map((row) => ({nodeId: text(row.node_id), status: text(row.status)}));
        return {holds: nodeIds.every((id) => statuses.some((s) => s.nodeId === id && s.status === 'active')),
          observation: statuses.slice(0, 8)};
      }
      const published = rows.filter((row) => text(row.status).toUpperCase() === 'PUBLISHED')
        .map((row) => nodeIdsOf(row.published_active_node_ids, row.publishedActiveNodeIds));
      return {holds: published.some((ids) => nodeIds.every((id) => ids.includes(id))), observation: published.slice(-2)};
    } catch (error) {
      return {holds: false, observation: {rejected: describe(error)}};
    }
  },

  async attach({namespace}) {
    runtime = await createRuntime({
      backend: {
        instance: new LagrangeBackend({
          runtime: core,
          ownsRuntime: false,
          namespace,
          ...(coreModule.ApplicationDatabaseError ? {ApplicationDatabaseError: coreModule.ApplicationDatabaseError} : {}),
          ...(coreModule.recoverApplicationCallbackError
            ? {recoverApplicationCallbackError: coreModule.recoverApplicationCallbackError} : {}),
        }),
      },
    });
    return {};
  },

  // The one Image every node writes: a Shape, a root, and one object all nodes update.
  async setup({imageId}) {
    const images = runtime.images;
    await images.createImage({id: imageId});
    await images.putShape(imageId, {id: SHAPE_ID, slots: [{id: 'next', name: 'next'}]});
    for (const id of [ROOT_ID, SHARED_ID]) {
      await images.putObject(imageId, {id, shape: objectRef(imageId, SHAPE_ID), slots: {next: integerValue(0)}});
    }
    await images.setRoot(imageId, ROOT_ID);
    return {frontier: await runtime.backend.streamHead(history(imageId))};
  },

  // `count` writes, `inFlight` at a time, begun at `startAt` (epoch ms) so the nodes begin together.
  // kind 'create': a new object of this node's own, at version 0: shares nothing with another write
  // but the Image. kind 'update': the shared object at the version just read.
  async load({imageId, phase, kind, count, inFlight, startAt, guarded = false, guard = guarded ? 'once' : 'off',
    headAppend = 'read', conditionalAppend = 'read', probe: probeFrontier = true, trace = false}) {
    useImplementation({headAppend, conditionalAppend, guard});
    probe.trace = trace; probe.traces.length = 0; probe.guardAttempts = 0; probe.guardIncompleteReads = 0; probe.guardRefusals.length = 0;
    const before = runtime.backend.transactionRetryStats();
    const wait = startAt - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const startedAt = Date.now();
    const records = [];
    let next = 0;
    const lane = async () => {
      for (;;) {
        const index = next++;
        if (index >= count) return;
        records[index] = await oneWrite(imageId, {id: `${phase}-${name}-${index}`, kind, value: index, probe: probeFrontier,
          own: trace && inFlight === 1});
      }
    };
    await Promise.all(Array.from({length: inFlight}, lane));
    const endedAt = Date.now();
    const failedAttempts = probe.traces.splice(0);
    const guardStats = {attempts: probe.guardAttempts, incompleteReads: probe.guardIncompleteReads, refusals: probe.guardRefusals.length};
    useImplementation();
    probe.trace = false;
    const after = runtime.backend.transactionRetryStats();
    return {startedAt, endedAt, records, failedAttempts, guardStats,
      reruns: {before: {reruns: before.reruns, recovered: before.recovered, abandoned: before.abandoned},
        after: {reruns: after.reruns, recovered: after.recovered, abandoned: after.abandoned}}};
  },

  // The revision at which each object's put landed, for the coordinator to set beside the frontier
  // each write read first. Only ids and revisions leave the node.
  async history({imageId}) {
    const events = await runtime.backend.readStream(history(imageId));
    return {head: await runtime.backend.streamHead(history(imageId)),
      events: events.map((event) => [event.revision, event.type, event.objectId ?? event.shapeId ?? null, event.objectVersion ?? null])};
  },

  // What the store holds for one Image, for the integrity check: the head, every event's revision,
  // type, record id and version, and every stored object's id and version.
  async audit({imageId}) {
    const events = await runtime.backend.readStream(history(imageId));
    const stored = await runtime.backend.scan(`image:${imageId}:objects`);
    return {head: await runtime.backend.streamHead(history(imageId)),
      events: events.map((event) => [event.revision, event.type, event.objectId ?? event.shapeId ?? null, event.objectVersion ?? null]),
      objects: stored.map(({key, value}) => [key, value?._version ?? null])};
  },

  // Core's own account of its partitions, as rows of text, for the report. Nothing is inferred.
  async facts({sql}) {
    try {
      readiness ??= core.openApplicationDatabase({applicationId: READINESS_APPLICATION_ID});
      const rows = (await readiness.query(sql)).rows ?? [];
      return {rows: rows.slice(0, 200).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, text(value).slice(0, 120)])))};
    } catch (error) {
      return {rejected: describe(error)};
    }
  },

  // A scenario step: one service call begun here and not awaited, optionally held either before its
  // transaction begins or with its writes staged and its commit not yet asked for.
  async begin({id, action, args = {}, hold = null, implementation = {}}) {
    useImplementation(implementation);
    probe.trace = 'all'; probe.guardRefusals.length = 0;
    const step = {id, action, hold, beganAt: Date.now(), reachedAt: null, releasedAt: null, settledAt: null, outcome: null, traces: null};
    let release; let reached;
    step.release = new Promise((resolve) => { release = resolve; });
    step.reached = new Promise((resolve) => { reached = resolve; });
    step.doRelease = (fail = false) => { step.releasedAt = Date.now(); step.fail = fail; release(); };
    if (hold) {
      probe[hold === 'begin' ? 'beforeBegin' : 'beforeCommit'] = async () => {
        probe[hold === 'begin' ? 'beforeBegin' : 'beforeCommit'] = null;
        step.reachedAt = Date.now();
        reached();
        await step.release;
        // A step released to fail: its work ends here, with its writes staged and no commit asked.
        if (step.fail) throw new Error('scenario: this transaction is abandoned before its commit');
      };
    }
    step.done = (async () => {
      try {
        step.outcome = {ok: true, result: await ACTIONS[action](args)};
      } catch (error) {
        step.outcome = {ok: false, error: classify(error)};
      }
      step.settledAt = Date.now();
      reached();
    })();
    steps.set(id, step);
    return {beganAt: step.beganAt};
  },
  async reached({id, withinMs = 15000}) {
    const step = steps.get(id);
    await Promise.race([step.reached, new Promise((resolve) => setTimeout(resolve, withinMs))]);
    return {reachedAt: step.reachedAt, settled: step.settledAt !== null};
  },
  async peek({id}) {
    const now = Date.now();
    const statement = probe.inStatement ?? null;
    return {settled: steps.get(id).settledAt !== null, at: now,
      inStatement: statement ? {label: statement.label, forMs: now - statement.at} : null};
  },
  async release({id, fail = false}) {
    steps.get(id).doRelease(fail);
    return {releasedAt: steps.get(id).releasedAt};
  },
  async finish({id, withinMs = 30000}) {
    const step = steps.get(id);
    await Promise.race([step.done, new Promise((resolve) => setTimeout(resolve, withinMs))]);
    const {beganAt, reachedAt, releasedAt, settledAt, outcome} = step;
    return {beganAt, reachedAt, releasedAt, settledAt, outcome: outcome ?? {ok: false, error: {name: 'NotSettled', message: `not settled within ${withinMs} ms`}},
      guardRefusals: [...probe.guardRefusals],
      attempts: probe.traces.splice(0).map(({begunAt, endedAt, site, error, statements}) => ({begunAt, endedAt, site, error,
        statements: statements.map(({label, at, ms, failed}) => ({label, at, ms, failed}))}))};
  },
  async quiet() {
    useImplementation(); probe.trace = false; probe.beforeBegin = null; probe.beforeCommit = null; probe.traces.length = 0;
    return {};
  },

  // What is stored now, for a scenario's verdict: the Image's root, its head, and each named
  // record as stored (a swept record is stored as its tombstone).
  async state({imageId, ids}) {
    const image = await runtime.images.getImage(imageId);
    const stored = new Map((await runtime.backend.scan(`image:${imageId}:objects`)).map(({key, value}) => [key, value]));
    const live = new Map();
    for (const id of ids) {
      const record = await runtime.images.getRecord(imageId, id);
      if (record) live.set(id, record);
    }
    const events = await runtime.backend.readStream(history(imageId));
    return {rootObjectId: image.rootObjectId ?? null, imageVersion: image._version, head: await runtime.backend.streamHead(history(imageId)),
      gapless: events.every((event, index) => event.revision === index + 1), events: events.length,
      records: Object.fromEntries(ids.map((id) => [id, {live: live.has(id), storedKind: stored.get(id)?.kind ?? null,
        version: stored.get(id)?._version ?? null,
        names: live.has(id) ? referencesOfRecord(live.get(id)).map((ref) => ref.objectId) : null}]))};
  },

  async stop() {
    try { if (runtime) await runtime.close(); } catch (error) { process.stderr.write(`${inspect(error, {depth: 4})}\n`); }
    await core.stop();
    return {};
  },
};

const steps = new Map();
const cell = (imageId, value) => (typeof value === 'string' ? objectRef(imageId, value) : integerValue(value ?? 0));
// The service calls a scenario makes. Each is the public operation, with nothing around it.
const ACTIONS = {
  putObject: ({imageId, id, shapeId = SHAPE_ID, next = 0, expectedVersion}) => runtime.images.putObject(imageId,
    {id, shape: objectRef(imageId, shapeId), slots: {next: cell(imageId, next)}}, expectedVersion === undefined ? {} : {expectedVersion})
    .then((stored) => ({id: stored.id, version: stored._version})),
  putShape: ({imageId, id}) => runtime.images.putShape(imageId, {id, slots: [{id: 'next', name: 'next'}]})
    .then((stored) => ({id: stored.id, version: stored._version})),
  setRoot: ({imageId, rootObjectId}) => runtime.images.setRoot(imageId, rootObjectId)
    .then((stored) => ({rootObjectId: stored.rootObjectId, version: stored._version})),
  sweep: ({imageId, ids}) => runtime.images.sweepRecords(imageId, ids).then((receipts) => ({swept: receipts.length})),
  collect: ({imageId}) => collectUnreachableImageRecords({images: runtime.images, imageId})
    .then((receipt) => ({sweptIds: receipt.sweptIds, beforeFrontier: receipt.beforeFrontier, afterFrontier: receipt.afterFrontier})),
  publish: ({imageId, ids, frontier}) => runtime.images.publishRecordChangesAtFrontier(imageId,
    ids.map((id) => ({insert: {kind: 'object', id, shape: objectRef(imageId, SHAPE_ID), slots: {next: integerValue(1)}}})), frontier)
    .then((published) => ({frontier: published?.frontier ?? null})),
  createAtFrontier: ({imageId, ids, frontier}) => runtime.images.createRecordsAtFrontier(imageId,
    ids.map((id) => ({kind: 'object', id, shape: objectRef(imageId, SHAPE_ID), slots: {next: integerValue(1)}})), frontier)
    .then((created) => ({count: created?.records?.length ?? created?.length ?? null})),
  publishRemove: ({imageId, ids, frontier}) => runtime.images.publishRecordChangesAtFrontier(imageId,
    ids.map((id) => ({remove: id, expectedVersion: 1, reason: 'scenario'})), frontier)
    .then((published) => ({frontier: published?.frontier ?? null})),
  getObject: ({imageId, id}) => runtime.images.getObject(imageId, id).then((stored) => ({version: stored?._version ?? null})),
  frontier: ({imageId}) => runtime.images.frontier(imageId),
};

const answer = (body) => process.stdout.write(`${MARK}${JSON.stringify(body)}\n`);
let chain = Promise.resolve();
// A hard lifetime, so a node whose coordinator was killed cannot linger in its container.
if (Number(process.env.C0_MAX_SECONDS) > 0) setTimeout(() => process.exit(3), Number(process.env.C0_MAX_SECONDS) * 1000).unref();
createInterface({input: process.stdin}).on('line', (line) => {
  if (!line.startsWith(MARK)) return;
  const message = JSON.parse(line.slice(MARK.length));
  // One command at a time, in the order they came.
  chain = chain.then(async () => {
    try {
      answer({request: message.request, result: await handlers[message.op](message)});
    } catch (error) {
      answer({request: message.request, error: describe(error), detail: inspect(error, {depth: 3}).slice(0, 2000)});
    }
    if (message.op === 'stop') process.exit(0);
  });
}).on('close', () => {
  // The coordinator owns this process: losing it ends the node.
  chain.then(() => process.exit(1));
  setTimeout(() => process.exit(1), 5000);
});
