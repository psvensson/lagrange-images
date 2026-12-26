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
// The S4 prototype switch in src/image/graph-image-service.js is read at each write.
process.env.S4_PROTOTYPE = 'off';
// So is the head-append switch in src/backend/lagrange-backend.js, at each unconditional append.
process.env.C0_HEAD_APPEND = 'read';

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
  const record = {id: write.id, kind: write.kind, frontierBefore: null, ms: null, ok: false, error: null, version: null};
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
  async load({imageId, phase, kind, count, inFlight, startAt, guarded, headAppend = 'read', probe = true}) {
    process.env.S4_PROTOTYPE = guarded ? 'on' : 'off';
    process.env.C0_HEAD_APPEND = headAppend;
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
        records[index] = await oneWrite(imageId, {id: `${phase}-${name}-${index}`, kind, value: index, probe});
      }
    };
    await Promise.all(Array.from({length: inFlight}, lane));
    process.env.S4_PROTOTYPE = 'off';
    process.env.C0_HEAD_APPEND = 'read';
    const after = runtime.backend.transactionRetryStats();
    return {startedAt, endedAt: Date.now(), records,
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

  async stop() {
    try { if (runtime) await runtime.close(); } catch (error) { process.stderr.write(`${inspect(error, {depth: 4})}\n`); }
    await core.stop();
    return {};
  },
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
