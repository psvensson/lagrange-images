import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_INSTALLATION_HEAD_SHAPE_ID,
  PROJECT_INSTALLATION_MEMBER_SHAPE_ID,
  PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID,
  RecordPublicationNotCommittedError,
  RecordPublicationOutcomeUnknownError,
  VersionConflictError,
  addProjectMember,
  authorizedUpgradeManagedProjectRelease,
  captureCurrentGraphProjectRelease,
  contentIdentityForBundle,
  createDeploymentProfile,
  createProject,
  createRuntime,
  installManagedProjectRelease,
  installationHeadObjectId,
  objectRef,
  objectResource,
  readProjectDescriptor,
  textValue,
  upgradeManagedProjectRelease,
} from '../src/runtime.js';
import {PUBLICATION_NON_COMMIT_SETTLEMENT} from '../src/backend/backend-contract.js';
import {OBJECT_EDGE_WRITE_OPERATION} from '../src/callable/image-creation-binding.js';
import {referencesOfRecord} from '../src/graph/references.js';
import {history, records} from '../src/image/storage-layout.js';
import {SHAPE_INDEXED} from '../src/object/model.js';
import {createProjectReleaseManifest} from '../src/project/model.js';
import {
  OwnerAllocationCollisionError,
  PROJECT_MATERIALIZE_OPERATION,
  projectMaterializeResource,
} from '../src/project/object-demands.js';
import {getDefaultCryptoProvider, setDefaultCryptoProvider} from '../src/support/default-crypto.js';
import {countingCrypto} from './support/managed-upgrade-grants.js';

// Audit of `authorizedUpgradeManagedProjectRelease` against the edge rule (owner decision
// 2026-12-12):
//
//   New caller-selected edges to existing records require `object/edge-write` on their targets.
//   Newly introduced or changed edges are distinguished from unchanged relationships. Where a
//   target record is read, the read authority is required separately. A canonical infrastructure
//   relationship may be justified by its owner's contract if the caller cannot steer it.
//
// The caller supplies a release (manifest and graph bundle). The upgrade creates the bundle's
// records, one member record per release member and a snapshot in ONE `createRecords` batch, then
// advances the installation head. Release material is fully closed and carries no durable
// reference, so a bundle record cannot NAME a record of the target Image. But with
// `reuseUnchangedMembers` (the default) a release member whose closure is content-identical to an
// installed member's is not imported again: its bundle records are bound to the installed
// records, and every other new record that references them is created with a reference to an
// EXISTING record. The caller selects those edges through the release content and the option.
// Today the seam demands `object/read` on those records (they are in the closure it reads) and
// `object/write` on the new records (ADR 0113). It demands nothing for the edge.
//
// Tests named "witness" assert the rule (bead lagrange-images-a3hj, ADR 0113 amendment): the seam
// demands `object/edge-write` on every non-fresh, non-exempt target of a newly stored edge,
// demands `project/materialize` on every created `(kind, representation?)`, and commits all fresh
// records + head update in ONE atomic `publishRecordChangesAtFrontier` transaction conditional on
// the target Image frontier observed before reading installation or reused records.
//
// Everything is observed at the backend, where the Image service's own reads and writes arrive.

const DST = 'edge-dst';
const PROJECT = 'edge-project';
const HEAD = installationHeadObjectId(PROJECT);
const EDGE_WRITE = OBJECT_EDGE_WRITE_OPERATION;
const INSTALLATION_SHAPES = [
  PROJECT_INSTALLATION_HEAD_SHAPE_ID,
  PROJECT_INSTALLATION_MEMBER_SHAPE_ID,
  PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID,
];

const ref = (imageId, objectId) => objectRef(imageId, objectId);
const edgeWrite = (objectId) => ({operation: EDGE_WRITE, resource: objectResource(DST, objectId)});
const sameDemand = (a, b) => a.operation === b.operation && a.resource === b.resource;
const byText = (a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

// ── The releases ─────────────────────────────────────────────────────────────────────────────
//
// Every record carries its own name, so a stored copy can be found whatever id it was given: an
// Object in its `label` slot, a CodeArtifact as its content, a LexicalEnvironment in its `tag`
// binding, a Shape as the id of its first slot.

const shape = (name, {link = true, indexed = false} = {}) => ({
  id: name,
  slots: [{id: name, name: 'marker'}, {id: 'label', name: 'label'}, ...(link ? [{id: 'link', name: 'link'}] : [])],
  ...(indexed ? {indexed: SHAPE_INDEXED.VALUES} : {}),
});
const object = (imageId, name, shapeName, extra = {}) => ({
  id: name,
  shape: ref(imageId, shapeName),
  ...extra,
  slots: {[shapeName]: textValue('-'), label: textValue(name), ...(extra.slots ?? {})},
});
const note = (imageId, name, link = textValue('-')) => object(imageId, name, 'note-shape', {slots: {link}});
const code = (name, extra = {}) => ({id: name, representation: 'source', content: textValue(name), ...extra});
const environment = (name, extra = {}) => ({
  id: name, ...extra, bindings: {tag: {name: 'tag', value: textValue(name)}, ...(extra.bindings ?? {})},
});
function nameOf(record) {
  switch (record?.kind) {
    case 'shape': return record.slots[0]?.id ?? null;
    case 'object': return record.slots.label?.value ?? null;
    case 'code-artifact': return record.content?.kind === 'text' ? record.content.value : 'x-code';
    case 'lexical-environment': return record.bindings.tag?.value?.value ?? null;
    case 'block': return 'x-block';
    default: return null;
  }
}

// The reused member `lib/base`: `base` holds, in its indexed part, a reference to one record for
// every reference position a new record can hold.
const BASE_TARGETS = [
  't-shape', 't-behavior', 't-slot', 't-indexed', 't-content', 't-dep', 't-origin', 't-parent', 't-binding', 't-code', 't-env',
  't-member',
];
async function putBase(images, imageId) {
  await images.putShape(imageId, shape('note-shape'));
  await images.putShape(imageId, shape('t-shape', {indexed: true}));
  await images.putShape(imageId, shape('base-shape', {link: false, indexed: true}));
  for (const name of ['t-behavior', 't-slot', 't-indexed', 't-content', 't-binding', 't-member']) {
    await images.putObject(imageId, note(imageId, name));
  }
  for (const name of ['t-dep', 't-origin', 't-code']) await images.putCodeArtifact(imageId, code(name));
  for (const name of ['t-parent', 't-env']) await images.putLexicalEnvironment(imageId, environment(name));
  await images.putObject(imageId, object(imageId, 'base', 'base-shape', {
    indexed: BASE_TARGETS.map((name) => ref(imageId, name)),
  }));
}
async function putConfig(images, imageId, version) {
  await images.putShape(imageId, shape('cfg-shape', {link: false}));
  await images.putObject(imageId, {...object(imageId, 'cfg', 'cfg-shape'), slots: {'cfg-shape': textValue(version), label: textValue('cfg')}});
}
// The new member `app/extra`: one new record of every kind, each reference of which names a
// record of `lib/base`'s closure.
async function putExtra(images, imageId) {
  await images.putShape(imageId, shape('extra-shape', {link: false, indexed: true}));
  await images.putObject(imageId, object(imageId, 'x-object', 't-shape', {
    behavior: ref(imageId, 't-behavior'),
    slots: {link: ref(imageId, 't-slot')},
    indexed: [ref(imageId, 't-indexed')],
  }));
  await images.putCodeArtifact(imageId, {
    id: 'x-code', representation: 'source', content: ref(imageId, 't-content'),
    dependencies: [{role: 'uses', artifact: ref(imageId, 't-dep')}],
    derivedFrom: [ref(imageId, 't-origin')],
  });
  await images.putLexicalEnvironment(imageId, environment('x-env', {
    parent: ref(imageId, 't-parent'), bindings: {b: {name: 'b', value: ref(imageId, 't-binding')}},
  }));
  await images.putBlock(imageId, {id: 'x-block', code: ref(imageId, 't-code'), environment: ref(imageId, 't-env')});
  await images.putObject(imageId, object(imageId, 'extra', 'extra-shape', {
    indexed: ['x-object', 'x-code', 'x-env', 'x-block'].map((name) => ref(imageId, name)),
  }));
}

async function capture(images, imageId, members) {
  await createProject({images, imageId, projectId: PROJECT, name: PROJECT});
  for (const [key, objectId] of members) {
    await addProjectMember({images, imageId, projectId: PROJECT, key, role: 'source', target: ref(imageId, objectId)});
  }
  const project = await readProjectDescriptor({images, imageId, projectId: PROJECT});
  const profile = createDeploymentProfile({project, profileId: 'p', members: members.map(([key]) => key)});
  const captured = await captureCurrentGraphProjectRelease({images, projectImageId: imageId, projectId: PROJECT, profile});
  return {...captured, project, profile};
}

// Release 1 is installed: `app/config` and `lib/base`. Three next releases:
//   edges      changes `app/config`, keeps `lib/base`, adds `app/extra` (references into the
//              closure of `lib/base`) and `app/alias`, whose target IS a record of that closure;
//   unchanged  changes `app/config` and keeps `lib/base`: no new record references an installed one
//              except the member record of the kept member.
const NEXT = {
  edges: async (images, imageId) => {
    await putBase(images, imageId);
    await putConfig(images, imageId, 'v2');
    await putExtra(images, imageId);
    return [['app/alias', 't-member'], ['app/config', 'cfg'], ['app/extra', 'extra'], ['lib/base', 'base']];
  },
  unchanged: async (images, imageId) => {
    await putBase(images, imageId);
    await putConfig(images, imageId, 'v2');
    return [['app/config', 'cfg'], ['lib/base', 'base']];
  },
};

// New edges of the `edges` release onto installed records, one row per reference position:
// the new record (by name, or the member record of a key) and the installed record it references.
const EDGES = [
  {position: 'Object shape', from: 'x-object', target: 't-shape'},
  {position: 'Object behavior', from: 'x-object', target: 't-behavior'},
  {position: 'Object slot reference', from: 'x-object', target: 't-slot'},
  {position: 'Object indexed reference', from: 'x-object', target: 't-indexed'},
  {position: 'CodeArtifact content reference', from: 'x-code', target: 't-content'},
  {position: 'CodeArtifact dependency', from: 'x-code', target: 't-dep'},
  {position: 'CodeArtifact derivedFrom', from: 'x-code', target: 't-origin'},
  {position: 'LexicalEnvironment parent', from: 'x-env', target: 't-parent'},
  {position: 'LexicalEnvironment binding value', from: 'x-env', target: 't-binding'},
  {position: 'Block code', from: 'x-block', target: 't-code'},
  {position: 'Block environment', from: 'x-block', target: 't-env'},
  {position: 'installation member target of a new member key', from: 'member app/alias', target: 't-member'},
];
const KEPT_MEMBER = {from: 'member lib/base', target: 'base'};

// ── One run: a fresh runtime, the installed release, the upgrade, observed at the backend ────

const BACKEND_METHODS = ['get', 'put', 'scan', 'append', 'appendAtRevision', 'readStream', 'streamHead', 'delete'];
const WRITES = /^(put|append|delete)/;

function tapBackend(backend, events) {
  const restore = [];
  let transactions = 0;
  const log = (name, args, transaction) => events.push({
    kind: 'backend', name, collection: args[0], key: typeof args[1] === 'string' ? args[1] : null, transaction,
  });
  for (const name of BACKEND_METHODS) {
    const original = backend[name];
    if (typeof original !== 'function') continue;
    const hadOwn = Object.hasOwn(backend, name);
    backend[name] = function tapped(...args) { log(name, args, null); return original.apply(this, args); };
    restore.push(() => { if (hadOwn) backend[name] = original; else delete backend[name]; });
  }
  const originalTransaction = backend.transaction;
  const hadOwnTransaction = Object.hasOwn(backend, 'transaction');
  backend.transaction = function tappedTransaction(work) {
    const transaction = ++transactions;
    // The transaction handle is frozen, so it is wrapped in a plain object, not patched.
    return originalTransaction.call(this, (handle) => work(Object.fromEntries(Object.keys(handle).map((property) => {
      const value = handle[property];
      if (typeof value !== 'function') return [property, value];
      return [property, (...args) => {
        if (BACKEND_METHODS.includes(property)) log(property, args, transaction);
        return value.apply(handle, args);
      }];
    }))));
  };
  restore.push(() => { if (hadOwnTransaction) backend.transaction = originalTransaction; else delete backend.transaction; });
  return () => { for (const undo of restore.reverse()) undo(); };
}

async function rawRecords(backend) {
  const entries = await backend.scan(records(DST));
  return new Map(entries.map(({key, value}) => [key, value]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
const rawState = async (backend) => JSON.stringify({
  records: [...await rawRecords(backend)],
  history: await backend.streamHead(history(DST)),
});

// `forge(next)` may replace the release and material handed to the seam. `grants` null admits
// every demand.
async function runUpgrade(release, {grants = null, options = {}, forge = null} = {}) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const backend = images.backend;
    for (const id of ['src-1', 'src-2', DST]) await images.createImage({id});
    await putBase(images, 'src-1');
    await putConfig(images, 'src-1', 'v1');
    const first = await capture(images, 'src-1', [['app/config', 'cfg'], ['lib/base', 'base']]);
    const captured = await capture(images, 'src-2', await NEXT[release](images, 'src-2'));
    const next = forge ? forge(captured) : captured;
    await installManagedProjectRelease({
      images, targetImageId: DST, release: first.release, material: first.material, crypto: countingCrypto('installed'),
    });

    const context = grants === null ? null : runtime.authority.issue({principal: 'deployer', grants});
    const before = {records: await rawRecords(backend), state: await rawState(backend)};
    const events = [];
    const stop = tapBackend(backend, events);
    let outcome;
    try {
      const result = await authorizedUpgradeManagedProjectRelease({
        images,
        targetImageId: DST,
        release: next.release,
        material: next.material,
        crypto: countingCrypto('new'),
        ...options,
        require: (demand) => {
          events.push({kind: 'demand', operation: demand.operation, resource: demand.resource});
          if (context !== null) runtime.authority.require(context, demand);
        },
      });
      outcome = {upgraded: result.upgraded, reusedMemberKeys: [...result.reusedMemberKeys], createdRecordCount: result.createdRecordCount};
    } catch (error) {
      outcome = {error: {name: error.name, operation: error.operation ?? null, resource: error.resource ?? null, message: error.message}};
    } finally {
      stop();
    }
    const after = {records: await rawRecords(backend), state: await rawState(backend)};
    return {
      outcome,
      events,
      before,
      after,
      demands: events.filter(({kind}) => kind === 'demand').map(({operation, resource}) => ({operation, resource})),
      writes: events.filter((event) => event.kind === 'backend' && WRITES.test(event.name)
        && [records(DST), history(DST)].includes(event.collection)),
    };
  } finally {
    await runtime.close();
  }
}

const recorded = new Map();
function permissive(release) {
  if (!recorded.has(release)) recorded.set(release, runUpgrade(release));
  return recorded.get(release);
}

// Names for stored records. An installed record (present before the upgrade) is named by what it
// carries; so is a record the upgrade created. A member record is `member <key>`.
function describe(record) {
  if (record.kind === 'object' && record.shape.objectId === PROJECT_INSTALLATION_MEMBER_SHAPE_ID) {
    return `member ${record.slots['installation-member-key'].value}`;
  }
  if (record.kind === 'object' && record.shape.objectId === PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID) return 'snapshot';
  if (record.id === HEAD) return 'head';
  if (INSTALLATION_SHAPES.includes(record.id)) return record.id;
  return nameOf(record);
}
function installedId(run, name) {
  const found = [...run.before.records.values()].filter((record) => describe(record) === name);
  assert.equal(found.length, 1, `exactly one installed record is ${name}`);
  return found[0].id;
}

// The canonical enumeration applied to raw storage before and after: every reference held by a
// record the upgrade created or rewrote, classified by its target.
//   created         the upgrade created the target too;
//   infrastructure  the target is one of the three installation Shapes;
//   kept            the record is the member record of a key the installed snapshot also had,
//                   and it names the target that key had (the relationship is re-recorded);
//   unchanged       the rewritten record (the head) held that reference before;
//   existing        anything else: a new edge to a record that existed before the upgrade.
function edgesOf(run) {
  const installedTargets = new Map([...run.before.records.values()]
    .filter((record) => describe(record).startsWith('member '))
    .map((record) => [describe(record), record.slots['installation-member-target'].objectId]));
  const edges = [];
  for (const [id, record] of run.after.records) {
    const previous = run.before.records.get(id) ?? null;
    if (JSON.stringify(previous) === JSON.stringify(record)) continue;
    const held = previous ? referencesOfRecord(previous) : [];
    for (const target of referencesOfRecord(record)) {
      assert.equal(target.imageId, DST, 'every stored reference stays inside the target Image');
      const targetRecord = run.after.records.get(target.objectId);
      let type = 'existing';
      if (held.some((other) => other.objectId === target.objectId)) type = 'unchanged';
      else if (!run.before.records.has(target.objectId)) type = 'created';
      else if (INSTALLATION_SHAPES.includes(target.objectId)) type = 'infrastructure';
      else if (installedTargets.get(describe(record)) === target.objectId) type = 'kept';
      edges.push({from: describe(record), target: describe(targetRecord), type});
    }
  }
  return edges.sort(byText);
}
const ofType = (edges, type) => edges.filter((edge) => edge.type === type).map(({from, target}) => ({from, target})).sort(byText);

function storedReference(run, {from, target}) {
  const holder = [...run.after.records.values()].find((record) => !run.before.records.has(record.id) && describe(record) === from);
  assert.ok(holder, `the upgrade created ${from}`);
  const targetId = installedId(run, target);
  assert.ok(
    referencesOfRecord(holder).some((held) => held.imageId === DST && held.objectId === targetId),
    `${from} holds a reference to the installed ${target} in storage`,
  );
  return {holder, targetId};
}

// The rule, for one new edge onto an installed record: with everything the seam demands today and
// `object/edge-write` on every other such target, but not on this one, the upgrade is refused
// before any write, naming the operation and the target, and the target Image is as it was.
async function assertEdgeWriteRequired(release, edges, edge) {
  const reference = await permissive(release);
  const withheld = edgeWrite(installedId(reference, edge.target));
  const grants = [
    ...reference.demands.filter((demand) => !sameDemand(demand, withheld)),
    ...edges.filter(({target}) => target !== edge.target).map(({target}) => edgeWrite(installedId(reference, target))),
  ];
  const run = await runUpgrade(release, {grants});
  assert.deepEqual(
    {name: run.outcome.error?.name ?? null, operation: run.outcome.error?.operation ?? null, resource: run.outcome.error?.resource ?? null},
    {name: 'AuthorityError', ...withheld},
    run.outcome.error
      ? `refused for another reason: ${run.outcome.error.name}: ${run.outcome.error.message}`
      : `the upgrade completed without ${EDGE_WRITE} on the installed ${edge.target} and stored the edge ${edge.from} -> ${edge.target}`,
  );
  assert.deepEqual(run.writes, [], 'nothing was written to the target Image before the refusal');
  assert.equal(run.after.state, run.before.state, 'the target Image is unchanged');
}

// ── New edges onto installed records ─────────────────────────────────────────────────────────

test('control: the canonical enumeration classifies every reference the upgrade stores', async () => {
  const run = await permissive('edges');
  assert.equal(run.outcome.error, undefined, JSON.stringify(run.outcome));
  assert.equal(run.outcome.upgraded, true);
  assert.deepEqual(run.outcome.reusedMemberKeys, ['app/alias', 'lib/base']);
  const edges = edgesOf(run);
  // New edges to records that existed before the upgrade, chosen through the release content.
  assert.deepEqual(ofType(edges, 'existing'), EDGES.map(({from, target}) => ({from, target})).sort(byText));
  // The kept member's relationship, recorded again in a new member record.
  assert.deepEqual(ofType(edges, 'kept'), [KEPT_MEMBER]);
  // The installation Shapes.
  assert.deepEqual(ofType(edges, 'infrastructure'), [
    {from: 'member app/alias', target: PROJECT_INSTALLATION_MEMBER_SHAPE_ID},
    {from: 'member app/config', target: PROJECT_INSTALLATION_MEMBER_SHAPE_ID},
    {from: 'member app/extra', target: PROJECT_INSTALLATION_MEMBER_SHAPE_ID},
    {from: 'member lib/base', target: PROJECT_INSTALLATION_MEMBER_SHAPE_ID},
    {from: 'snapshot', target: PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID},
  ].sort(byText));
  // The head keeps its Shape; its snapshot reference changes to the snapshot this upgrade created.
  assert.deepEqual(ofType(edges, 'unchanged'), [{from: 'head', target: PROJECT_INSTALLATION_HEAD_SHAPE_ID}]);
  assert.deepEqual(ofType(edges, 'created'), [
    {from: 'cfg', target: 'cfg-shape'},
    {from: 'extra', target: 'extra-shape'},
    {from: 'extra', target: 'x-block'},
    {from: 'extra', target: 'x-code'},
    {from: 'extra', target: 'x-env'},
    {from: 'extra', target: 'x-object'},
    {from: 'head', target: 'snapshot'},
    {from: 'member app/config', target: 'cfg'},
    {from: 'member app/extra', target: 'extra'},
    {from: 'snapshot', target: 'member app/alias'},
    {from: 'snapshot', target: 'member app/config'},
    {from: 'snapshot', target: 'member app/extra'},
    {from: 'snapshot', target: 'member lib/base'},
  ].sort(byText));
  // No installed record was rewritten except the head.
  for (const [id, record] of run.before.records) {
    if (id !== HEAD) assert.deepEqual(run.after.records.get(id), record, id);
  }
});

test('positive control: a caller holding exactly what the seam demands upgrades, and every listed edge onto an installed record is in storage', async () => {
  const {demands} = await permissive('edges');
  assert.ok(demands.length > 0, 'the seam demands something');
  const run = await runUpgrade('edges', {grants: demands});
  assert.equal(run.outcome.error, undefined, JSON.stringify(run.outcome));
  assert.equal(run.outcome.upgraded, true);
  assert.deepEqual(run.demands, demands, 'the demands do not depend on who asks');
  for (const edge of EDGES) {
    const {holder} = storedReference(run, edge);
    assert.ok(
      run.writes.some((event) => event.name === 'put' && event.collection === records(DST) && event.key === holder.id),
      `the upgrade wrote ${edge.from} at the backend`,
    );
  }
});

for (const edge of EDGES) {
  test(`witness: the upgrade needs ${EDGE_WRITE} on the installed record its new record names as ${edge.position}`, async () => {
    await assertEdgeWriteRequired('edges', EDGES, edge);
  });
}

// ── The unchanged relationship ───────────────────────────────────────────────────────────────

test('unchanged-edge control: an upgrade that keeps a member records its target again and needs no object/edge-write', async () => {
  const reference = await permissive('unchanged');
  assert.equal(reference.outcome.error, undefined, JSON.stringify(reference.outcome));
  assert.deepEqual(reference.demands.filter(({operation}) => operation === EDGE_WRITE), [], 'no edge is new, so none is demanded');

  const run = await runUpgrade('unchanged', {grants: reference.demands});
  assert.equal(run.outcome.error, undefined, JSON.stringify(run.outcome));
  assert.equal(run.outcome.upgraded, true);
  assert.deepEqual(run.outcome.reusedMemberKeys, ['lib/base']);
  const edges = edgesOf(run);
  assert.deepEqual(ofType(edges, 'existing'), [], 'no new edge onto an installed record');
  assert.deepEqual(ofType(edges, 'kept'), [KEPT_MEMBER]);
  // Non-vacuity: the member record is a new record, written by this upgrade, and it names the
  // very record the installed member record of that key names.
  const {holder, targetId} = storedReference(run, KEPT_MEMBER);
  assert.ok(run.writes.some((event) => event.name === 'put' && event.key === holder.id));
  const installedMember = [...run.before.records.values()].find((record) => describe(record) === KEPT_MEMBER.from);
  assert.notEqual(installedMember.id, holder.id);
  assert.equal(installedMember.slots['installation-member-target'].objectId, targetId);
  // The kept member's closure, references included, was not rewritten.
  assert.deepEqual(run.after.records.get(targetId), run.before.records.get(targetId));
});

// ── Characterisations ────────────────────────────────────────────────────────────────────────

test('characterisation: the caller chooses those edges; with reuseUnchangedMembers false every new record references fresh copies', async () => {
  const run = await runUpgrade('edges', {options: {reuseUnchangedMembers: false}});
  assert.equal(run.outcome.error, undefined, JSON.stringify(run.outcome));
  assert.deepEqual(run.outcome.reusedMemberKeys, []);
  const edges = edgesOf(run);
  assert.deepEqual(ofType(edges, 'existing'), []);
  assert.deepEqual(ofType(edges, 'kept'), []);
  // The same references are there, each to a record created in the same batch.
  const created = ofType(edges, 'created');
  for (const {from, target} of EDGES) assert.ok(created.some((edge) => edge.from === from && edge.target === target), `${from} -> ${target}`);
});

test('characterisation: every new record, every edge among them, and the head update commit in ONE atomic backend transaction', async () => {
  const run = await permissive('edges');
  const created = [...run.after.records.keys()].filter((id) => !run.before.records.has(id));
  const puts = run.writes.filter((event) => event.name === 'put' && event.collection === records(DST));
  assert.deepEqual(puts.map(({key}) => key).sort(), [...created, HEAD].sort(), 'the upgrade writes the new records and the head, nothing else');
  const transactions = new Set(puts.map(({transaction}) => transaction));
  assert.equal(transactions.size, 1, 'ONE single backend transaction holds every new record and the head update');
  assert.ok(![...transactions].includes(null));
  const head = puts.find(({key}) => key === HEAD);
  assert.equal(puts.at(-1), head, 'the head update is the final change of the same atomic publication');
});

test('characterisation: every installed record a new record references was demanded for object/read before it was read, and before the first write', async () => {
  const run = await permissive('edges');
  const firstWrite = run.events.findIndex((event) => event.kind === 'backend' && WRITES.test(event.name));
  assert.ok(firstWrite >= 0);
  for (const {target} of EDGES) {
    const id = installedId(run, target);
    const demanded = run.events.findIndex((event) => event.kind === 'demand' && event.operation === 'object/read'
      && event.resource === objectResource(DST, id));
    const read = run.events.findIndex((event) => event.kind === 'backend' && event.name === 'get'
      && event.collection === records(DST) && event.key === id);
    assert.ok(demanded >= 0 && demanded < firstWrite, `object/read on ${target} precedes the first write`);
    assert.ok(read > demanded, `${target} is read, after its demand`);
  }
  // No record of the target Image is read at the backend without an earlier object/read on it.
  run.events.forEach((event, index) => {
    if (event.kind !== 'backend' || event.name !== 'get' || event.collection !== records(DST)) return;
    assert.ok(
      run.events.slice(0, index).some((earlier) => earlier.kind === 'demand' && earlier.operation === 'object/read'
        && earlier.resource === objectResource(DST, event.key)),
      `read without a demand: ${event.key}`,
    );
  });
  assert.deepEqual(run.events.filter((event) => event.kind === 'backend' && event.name === 'scan'), []);
});

// ── Steering attempts: can release content or an option name a record of the caller's choice? ─

// A release whose bundle was edited after capture, with every identity recomputed so that the
// manifest, the material and the bundle agree. `edit(bundle, localId)` changes the bundle; the
// local id is that of the bundle's `x-object`.
const forged = (edit) => (captured) => {
  const bundle = structuredClone(captured.material.bundle);
  const localId = Object.keys(bundle.records).find((id) => bundle.records[id].kind === 'object'
    && bundle.records[id].slots.label?.value === 'x-object');
  edit(bundle, localId);
  const contentIdentity = contentIdentityForBundle(bundle);
  const release = createProjectReleaseManifest({
    project: captured.project,
    profile: captured.profile,
    materializations: Object.fromEntries(captured.release.members.map(({key, representation}) => [key, {representation, contentIdentity}])),
  });
  return {release, material: {...captured.material, releaseId: release.releaseId, contentIdentity, bundle}};
};

for (const [name, edit] of [
  ['a durable reference written into a bundle record', (bundle, localId) => {
    bundle.records[localId].slots.link = ref(DST, HEAD);
  }],
  ['an external requirement naming a record of the target Image', (bundle, localId) => {
    bundle.externals = {e0: {pinned: false, imageId: DST, objectId: HEAD}};
    bundle.records[localId].slots.link = {kind: 'external-ref', externalKey: 'e0'};
  }],
]) {
  test(`steering: ${name} is refused before any demand, read or write`, async () => {
    const run = await runUpgrade('edges', {forge: forged(edit)});
    assert.equal(run.outcome.error?.name, 'ProjectGraphReleaseMaterializationError', JSON.stringify(run.outcome));
    assert.deepEqual(run.demands, []);
    assert.deepEqual(run.events.filter(({kind}) => kind === 'backend'), []);
    assert.equal(run.after.state, run.before.state);
  });
}

test('steering control: the same forgery with no edit upgrades, so the refusals above are of the edit', async () => {
  const run = await runUpgrade('edges', {forge: forged(() => {})});
  assert.equal(run.outcome.error, undefined, JSON.stringify(run.outcome));
  assert.equal(run.outcome.upgraded, true);
});

test('steering: a reference in the caller\'s provenance is refused by the record model, and nothing is written', async () => {
  const reference = await permissive('edges');
  const victim = installedId(reference, 'cfg');
  const run = await runUpgrade('edges', {options: {provenance: {note: 'p', pointer: ref(DST, victim)}}});
  // The provenance becomes snapshot metadata, and metadata may not hold a reference. The refusal
  // comes from `createRecords` while it prepares the batch: after the demands, before any write.
  assert.equal(run.outcome.error?.name, 'TypeError', JSON.stringify(run.outcome));
  assert.match(run.outcome.error.message, /metadata\.provenance\.sourceReleaseProvenance\.pointer must not contain object references/);
  assert.deepEqual(run.demands, reference.demands);
  assert.deepEqual(run.writes, []);
  assert.equal(run.after.state, run.before.state);
});

test('infrastructure: the member records, the snapshot and the head name the three fixed installation Shapes and each was demanded for object/read', async () => {
  const run = await permissive('edges');
  for (const [id, record] of run.after.records) {
    if (run.before.records.has(id) && id !== HEAD) continue;
    const kind = describe(record);
    const expected = kind === 'head' ? PROJECT_INSTALLATION_HEAD_SHAPE_ID
      : kind === 'snapshot' ? PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID
        : kind.startsWith('member ') ? PROJECT_INSTALLATION_MEMBER_SHAPE_ID : null;
    if (expected === null) {
      assert.ok(!INSTALLATION_SHAPES.includes(record.shape?.objectId), `${kind} does not use an installation Shape`);
      for (const held of referencesOfRecord(record)) {
        assert.ok(!INSTALLATION_SHAPES.includes(held.objectId) && held.objectId !== HEAD, `${kind} names no installation record`);
      }
    } else {
      assert.deepEqual(record.shape, ref(DST, expected));
    }
  }
  for (const id of INSTALLATION_SHAPES) {
    assert.ok(run.demands.some((demand) => demand.operation === 'object/read' && demand.resource === objectResource(DST, id)), id);
    assert.deepEqual(run.after.records.get(id), run.before.records.get(id), 'the Shape was not rewritten');
  }
});

// ── Bounded creation admission (`project/materialize`) and frontier-fenced atomicity (a3hj) ──

for (const entry of [
  {label: 'block', kind: 'block'},
  {label: 'code-artifact (source)', kind: 'code-artifact', representation: 'source'},
  {label: 'lexical-environment', kind: 'lexical-environment'},
  {label: 'object', kind: 'object'},
  {label: 'shape', kind: 'shape'},
]) {
  test(`witness: the upgrade needs ${PROJECT_MATERIALIZE_OPERATION} for freshly created ${entry.label} records before APPLY`, async () => {
    const reference = await permissive('edges');
    const withheld = {
      operation: PROJECT_MATERIALIZE_OPERATION,
      resource: projectMaterializeResource(
        DST,
        PROJECT,
        entry.kind,
        entry.kind === 'code-artifact' ? {representation: entry.representation} : {},
      ),
    };
    assert.ok(
      reference.demands.some((demand) => sameDemand(demand, withheld)),
      `permissive upgrade demands ${withheld.operation} on ${entry.label}`,
    );
    const grants = reference.demands.filter((demand) => !sameDemand(demand, withheld));
    const run = await runUpgrade('edges', {grants});
    assert.deepEqual(
      {name: run.outcome.error?.name ?? null, operation: run.outcome.error?.operation ?? null, resource: run.outcome.error?.resource ?? null},
      {name: 'AuthorityError', ...withheld},
    );
    assert.deepEqual(run.writes, [], 'nothing was written to the target Image before the refusal');
    assert.equal(run.after.state, run.before.state, 'the target Image is unchanged');
  });
}

test('witness: a reused installed record modified after observation refuses the upgrade atomically at expectedFrontier with zero writes', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const backend = images.backend;
    for (const id of ['src-1', 'src-2', DST]) await images.createImage({id});
    await putBase(images, 'src-1');
    await putConfig(images, 'src-1', 'v1');
    const first = await capture(images, 'src-1', [['app/config', 'cfg'], ['lib/base', 'base']]);
    const next = await capture(images, 'src-2', await NEXT.edges(images, 'src-2'));
    await installManagedProjectRelease({
      images, targetImageId: DST, release: first.release, material: first.material, crypto: countingCrypto('installed'),
    });

    const reference = await permissive('edges');
    const reusedSlotTargetId = installedId(reference, 't-slot');
    const context = runtime.authority.issue({principal: 'deployer', grants: reference.demands});

    // Mutate the reused installed record `t-slot` immediately after it is observed during closure
    // discovery (BEFORE `publishRecordChangesAtFrontier` is called, without touching the head).
    let mutated = false;
    const racingImages = new Proxy(images, {
      get(target, property) {
        const value = target[property];
        if (property !== 'getRecord') {
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return async (imageId, objectId) => {
          const record = await value.call(target, imageId, objectId);
          if (!mutated && imageId === DST && objectId === reusedSlotTargetId) {
            mutated = true;
            await images.putObject(DST, {
              id: record.id,
              shape: record.shape,
              slots: {...record.slots, label: textValue('mutated-concurrently')},
            }, {expectedVersion: record._version});
          }
          return record;
        };
      },
    });

    const beforeIds = new Set((await rawRecords(backend)).keys());
    const beforeHead = await images.getObject(DST, HEAD);
    await assert.rejects(
      authorizedUpgradeManagedProjectRelease({
        images: racingImages,
        targetImageId: DST,
        release: next.release,
        material: next.material,
        crypto: countingCrypto('new'),
        require: (demand) => {
          runtime.authority.require(context, demand);
        },
      }),
      (error) => error.name === 'ManagedProjectInstallationError' && /changed while preparing/i.test(error.message),
    );
    assert.equal(mutated, true);
    const afterRecords = await rawRecords(backend);
    assert.deepEqual([...afterRecords.keys()].sort(), [...beforeIds].sort(), 'zero new records written on stale frontier');
    assert.deepEqual(await images.getObject(DST, HEAD), beforeHead, 'installation head unchanged');
    assert.equal((await images.getObject(DST, reusedSlotTargetId)).slots.label.value, 'mutated-concurrently');
  } finally {
    await runtime.close();
  }
});

test('witness: a mid-transaction backend failure during upgrade publication leaves zero new records and unchanged head/frontier', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const backend = images.backend;
    for (const id of ['src-1', 'src-2', DST]) await images.createImage({id});
    await putBase(images, 'src-1');
    await putConfig(images, 'src-1', 'v1');
    const first = await capture(images, 'src-1', [['app/config', 'cfg'], ['lib/base', 'base']]);
    const next = await capture(images, 'src-2', await NEXT.edges(images, 'src-2'));
    await installManagedProjectRelease({
      images, targetImageId: DST, release: first.release, material: first.material, crypto: countingCrypto('installed'),
    });

    const reference = await permissive('edges');
    const context = runtime.authority.issue({principal: 'deployer', grants: reference.demands});
    const beforeState = await rawState(backend);
    const originalTx = backend.transaction;
    backend.confirmsNoCommit = () => true;
    backend.transaction = function failingTx(work) {
      return originalTx.call(this, async (handle) => {
        let puts = 0;
        const wrapped = Object.fromEntries(Object.keys(handle).map((prop) => {
          const val = handle[prop];
          if (typeof val !== 'function') return [prop, val];
          return [prop, (...args) => {
            if (prop === 'put' && ++puts === 3) {
              throw new Error('simulated mid-tx failure: internal backend detail');
            }
            return val.apply(handle, args);
          }];
        }));
        return await work(wrapped);
      });
    };
    try {
      await assert.rejects(
        authorizedUpgradeManagedProjectRelease({
          images,
          targetImageId: DST,
          release: next.release,
          material: next.material,
          crypto: countingCrypto('new'),
          require: (demand) => {
            runtime.authority.require(context, demand);
          },
        }),
        (error) => error.name === 'RecordPublicationNotCommittedError' && error.cause === undefined,
      );
    } finally {
      backend.transaction = originalTx;
      delete backend.confirmsNoCommit;
    }
    assert.equal(await rawState(backend), beforeState, 'mid-tx failure leaves zero records and unchanged head/frontier');
  } finally {
    await runtime.close();
  }
});

test('witness & control: non-instanceof embedder VersionConflictError translates to OwnerAllocationCollisionError on owner-allocated ids and propagates on caller-selected ids', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const backend = images.backend;
    for (const id of ['src-1', 'src-2', DST]) await images.createImage({id});
    await putBase(images, 'src-1');
    await putConfig(images, 'src-1', 'v1');
    const first = await capture(images, 'src-1', [['app/config', 'cfg'], ['lib/base', 'base']]);
    const next = await capture(images, 'src-2', await NEXT.unchanged(images, 'src-2'));
    await installManagedProjectRelease({
      images, targetImageId: DST, release: first.release, material: first.material, crypto: countingCrypto('installed'),
    });

    const beforeState = await rawState(backend);
    const makeEmbedderConflict = (key) => {
      const foreign = new Error(`embedder version conflict on ${key}`);
      foreign.name = 'VersionConflictError';
      foreign.key = key;
      foreign.expectedVersion = 0;
      foreign.actualVersion = 1;
      assert.equal(foreign instanceof VersionConflictError, false, 'non-instanceof embedder error');
      return foreign;
    };

    // 1. Witness (owner-allocated id): must translate to static OwnerAllocationCollisionError
    //    (not ManagedProjectInstallationError) with zero leaked id/cause and zero writes.
    const originalDefault = getDefaultCryptoProvider();
    let idx = 0;
    const ownerIds = ['embedder-owner-1', 'embedder-owner-2', 'embedder-owner-3', 'embedder-owner-4', 'embedder-owner-5'];
    setDefaultCryptoProvider({
      secureRandomBytes: (n) => originalDefault.secureRandomBytes(n),
      sha256: (bytes) => originalDefault.sha256(bytes),
      aes256gcmEncrypt: (input) => originalDefault.aes256gcmEncrypt(input),
      aes256gcmDecrypt: (input) => originalDefault.aes256gcmDecrypt(input),
      uuid: () => ownerIds[idx++],
    });
    const proxyWithConflict = (collidingKey) => new Proxy(images, {
      get(target, property) {
        const value = target[property];
        if (property !== 'publishRecordChangesAtFrontier') {
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return async () => {
          throw makeEmbedderConflict(collidingKey);
        };
      },
    });
    try {
      const ownerErr = await upgradeManagedProjectRelease({
        images: proxyWithConflict('embedder-owner-1'),
        targetImageId: DST,
        release: next.release,
        material: next.material,
      }).then(() => null, (error) => error);
      assert.ok(
        ownerErr instanceof OwnerAllocationCollisionError,
        `expected OwnerAllocationCollisionError, got ${ownerErr?.name}: ${ownerErr?.message}`,
      );
      assert.equal(ownerErr.cause, undefined);
      assert.ok(!ownerErr.message.includes('embedder-owner-1'));
      assert.equal(await rawState(backend), beforeState, 'zero writes on owner-allocated conflict');
    } finally {
      setDefaultCryptoProvider(originalDefault);
    }

    // 2. Positive control (caller-selected id): non-instanceof VersionConflictError propagates as
    //    VersionConflictError (not swallowed as ManagedProjectInstallationError) with zero writes.
    const callerErr = await upgradeManagedProjectRelease({
      images: proxyWithConflict('caller-1'),
      targetImageId: DST,
      release: next.release,
      material: next.material,
      crypto: countingCrypto('caller'),
    }).then(() => null, (error) => error);
    assert.equal(callerErr?.name, 'VersionConflictError', `got ${callerErr?.name}: ${callerErr?.message}`);
    assert.equal(callerErr?.key, 'caller-1');
    assert.equal(await rawState(backend), beforeState, 'zero writes on caller-selected conflict');
  } finally {
    await runtime.close();
  }
});

test('a3hj: authorizedUpgradeManagedProjectRelease strips backend cause and preserves closed settlement on publication failures', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    for (const id of ['src-1', 'src-2', DST]) await images.createImage({id});
    await putBase(images, 'src-1');
    await putConfig(images, 'src-1', 'v1');
    const first = await capture(images, 'src-1', [['app/config', 'cfg'], ['lib/base', 'base']]);
    const next = await capture(images, 'src-2', await NEXT.unchanged(images, 'src-2'));
    await installManagedProjectRelease({
      images, targetImageId: DST, release: first.release, material: first.material, crypto: countingCrypto('installed'),
    });

    const secretBackendText = 'SECRET_UPGRADE_BACKEND_DIAGNOSTIC_TOKEN_44321';
    const cases = [
      {
        label: 'not-committed cleanup-pending',
        err: new RecordPublicationNotCommittedError(
          {imageId: DST, expectedFrontier: 7, changeCount: 3, settlement: PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING},
          {cause: new Error(secretBackendText)},
        ),
        expectedClass: RecordPublicationNotCommittedError,
        expectedSettlement: PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING,
      },
      {
        label: 'not-committed rolled-back',
        err: new RecordPublicationNotCommittedError(
          {imageId: DST, expectedFrontier: 7, changeCount: 3, settlement: PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK},
          {cause: new Error(secretBackendText)},
        ),
        expectedClass: RecordPublicationNotCommittedError,
        expectedSettlement: PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK,
      },
      {
        label: 'outcome-unknown',
        err: new RecordPublicationOutcomeUnknownError(
          {imageId: DST, expectedFrontier: 7, changeCount: 3},
          {cause: new Error(secretBackendText)},
        ),
        expectedClass: RecordPublicationOutcomeUnknownError,
        expectedSettlement: undefined,
      },
    ];
    for (const c of cases) {
      const wrappedImages = Object.create(images);
      wrappedImages.publishRecordChangesAtFrontier = async () => { throw c.err; };
      const caught = await authorizedUpgradeManagedProjectRelease({
        images: wrappedImages,
        targetImageId: DST,
        release: next.release,
        material: next.material,
        crypto: countingCrypto('sanitized'),
        require: () => {},
      }).then(() => null, (error) => error);
      assert.ok(caught instanceof c.expectedClass, `${c.label}: expected ${c.expectedClass.name}`);
      assert.equal(caught.cause, undefined, `${c.label}: cause must be stripped across authorized seam`);
      assert.equal(caught.message.includes(secretBackendText), false, `${c.label}: must not leak backend cause`);
      assert.equal(caught.imageId, DST);
      assert.equal(caught.expectedFrontier, 7);
      assert.equal(caught.changeCount, 3);
      if (c.expectedSettlement !== undefined) {
        assert.equal(caught.settlement, c.expectedSettlement);
      }
    }
  } finally {
    await runtime.close();
  }
});
