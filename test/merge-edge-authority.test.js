import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceBranch,
  authorizedMergeBranches,
  branchObjectId,
  createBranch,
  createRuntime,
  forkImageFromBranch,
  objectRef,
  objectResource,
  textValue,
} from '../src/runtime.js';
import {OBJECT_EDGE_WRITE_OPERATION} from '../src/callable/image-creation-binding.js';
import {BRANCH_HEAD_SHAPE_ID, isBranchHeadRecord} from '../src/graph/branches.js';
import {referencesOfRecord} from '../src/graph/references.js';
import {history, records} from '../src/image/storage-layout.js';
import {SHAPE_INDEXED} from '../src/object/model.js';

// Audit of `authorizedMergeBranches` against the edge rule (owner decision 2026-12-12):
//
//   New caller-selected edges to existing records require `object/edge-write` on their targets.
//   Newly introduced or changed edges are distinguished from unchanged relationships. Where a
//   target record is read, the read authority is required separately.
//
// The caller of a merge selects the source branch (possibly in another Image) and may supply
// resolution records. The merge writes records into the target Image, and every reference such a
// record holds becomes an edge stored in the target Image. Today the seam demands
// `image-history/read`, `object/write` on the written and removed ids and `object/read` on
// third-Image records put validation resolves (ADR 0107). It demands nothing on the TARGET of an
// edge it stores.
//
// Tests named "witness" assert the rule (bead lagrange-images-rm0h, ADR 0107 amendment): the seam
// demands `object/edge-write` on every newly introduced or position-moved edge to a record not
// freshly created in this same atomic publication, and nothing for unchanged relationships or
// unsteerable branch-head infrastructure.
//
// Everything is observed at the backend: the Image service reads and writes through its own
// reference, so a Proxy over `runtime.images` would not see what a write resolves or stores.

const HOME = 'edge-home';
const SOURCE = 'edge-source';
const THIRD = 'edge-third';
const EDGE_WRITE = OBJECT_EDGE_WRITE_OPERATION;

const ref = (imageId, objectId) => objectRef(imageId, objectId);
const sameRef = (a, b) => a.imageId === b.imageId && a.objectId === b.objectId;
const edgeWrite = (target) => ({operation: EDGE_WRITE, resource: objectResource(target.imageId, target.objectId)});
const sameDemand = (a, b) => a.operation === b.operation && a.resource === b.resource;
const refText = (target) => `${target.imageId}/${target.objectId}`;

const SLOTS = [{id: 'label', name: 'label'}, {id: 'link', name: 'link'}];
const note = (imageId, id, link = textValue('-'), label = id) => ({
  id, shape: ref(imageId, 'note-shape'), slots: {label: textValue(label), link},
});
const source = (id) => ({id, representation: 'source', content: textValue(id)});

async function putNotes(images, imageId, ids) {
  for (const id of ids) await images.putObject(imageId, note(imageId, id));
}

// ── Scenarios ────────────────────────────────────────────────────────────────────────────────
//
// Each scenario builds its Images and returns the merge arguments. `edges` lists the edges the
// merge newly stores in the target Image, one row per reference position; `carried` lists the
// references a rewritten record already stored at the same position before the merge.

// SOURCE is a fork of HOME's branch `target`. Every record a new edge points at exists in HOME
// before the fork and is changed by neither side, so the merge does not write it: it is an
// existing record, not one the merge creates. The source branch then adds one record of every
// kind whose references name those records (rehomed from SOURCE to HOME by the merge), changes
// one stored reference, and names two records of a third Image.
const FORK_EDGES = [
  {position: 'Object shape', from: 'x-object', target: ref(HOME, 't-shape')},
  {position: 'Object behavior', from: 'x-object', target: ref(HOME, 't-behavior')},
  {position: 'Object slot reference', from: 'x-object', target: ref(HOME, 't-slot')},
  {position: 'Object indexed reference', from: 'x-object', target: ref(HOME, 't-indexed')},
  {position: 'CodeArtifact content reference', from: 'x-code', target: ref(HOME, 't-content')},
  {position: 'CodeArtifact dependency', from: 'x-code', target: ref(HOME, 't-dep')},
  {position: 'CodeArtifact derivedFrom', from: 'x-code', target: ref(HOME, 't-origin')},
  {position: 'LexicalEnvironment parent', from: 'x-env', target: ref(HOME, 't-parent')},
  {position: 'LexicalEnvironment binding value', from: 'x-env', target: ref(HOME, 't-binding')},
  {position: 'Block code', from: 'x-block', target: ref(HOME, 't-code')},
  {position: 'Block environment', from: 'x-block', target: ref(HOME, 't-env')},
  {position: 'Object slot reference changed on an existing record', from: 'c-object', target: ref(HOME, 'c-new')},
  {position: 'Object slot reference into a third Image', from: 'x-object', target: ref(THIRD, 'far-object')},
  {position: 'Object shape in a third Image', from: 'x-far', target: ref(THIRD, 'far-shape')},
];

async function forkScenario(images) {
  await images.createImage({id: HOME});
  await images.createImage({id: THIRD});
  await images.putShape(THIRD, {id: 'far-shape', slots: SLOTS});
  await images.putShape(THIRD, {id: 'note-shape', slots: SLOTS});
  await images.putObject(THIRD, note(THIRD, 'far-object'));

  await images.putShape(HOME, {id: 'note-shape', slots: SLOTS});
  await images.putShape(HOME, {
    id: 't-shape', slots: [...SLOTS, {id: 'far', name: 'far'}], indexed: SHAPE_INDEXED.VALUES,
  });
  await putNotes(images, HOME, ['t-behavior', 't-slot', 't-indexed', 't-content', 't-binding', 'c-old', 'c-new']);
  for (const id of ['t-dep', 't-origin', 't-code']) await images.putCodeArtifact(HOME, source(id));
  for (const id of ['t-parent', 't-env']) await images.putLexicalEnvironment(HOME, {id});
  await images.putObject(HOME, note(HOME, 'c-object', ref(HOME, 'c-old')));
  await createBranch({images, imageId: HOME, name: 'target'});
  await createBranch({images, imageId: HOME, name: 'base'});
  await forkImageFromBranch({
    images, imageId: HOME, branchName: 'target', targetImageId: SOURCE, createBranchName: 'source',
  });

  await images.putObject(SOURCE, {
    id: 'x-object',
    shape: ref(SOURCE, 't-shape'),
    behavior: ref(SOURCE, 't-behavior'),
    slots: {label: textValue('x'), link: ref(SOURCE, 't-slot'), far: ref(THIRD, 'far-object')},
    indexed: [ref(SOURCE, 't-indexed')],
  });
  await images.putObject(SOURCE, {
    id: 'x-far', shape: ref(THIRD, 'far-shape'), slots: {label: textValue('x'), link: textValue('-')},
  });
  await images.putCodeArtifact(SOURCE, {
    id: 'x-code', representation: 'source', content: ref(SOURCE, 't-content'),
    dependencies: [{role: 'uses', artifact: ref(SOURCE, 't-dep')}],
    derivedFrom: [ref(SOURCE, 't-origin')],
  });
  await images.putLexicalEnvironment(SOURCE, {
    id: 'x-env', parent: ref(SOURCE, 't-parent'), bindings: {b: {name: 'b', value: ref(SOURCE, 't-binding')}},
  });
  await images.putBlock(SOURCE, {id: 'x-block', code: ref(SOURCE, 't-code'), environment: ref(SOURCE, 't-env')});
  const changed = await images.getObject(SOURCE, 'c-object');
  await images.putObject(SOURCE, note(SOURCE, 'c-object', ref(SOURCE, 'c-new')), {expectedVersion: changed._version});
  await advanceBranch({images, imageId: SOURCE, name: 'source'});
  return {
    merge: {imageId: HOME, baseBranch: 'base', sourceBranch: 'source', sourceImageId: SOURCE, targetBranch: 'target'},
    edges: FORK_EDGES,
    // c-object keeps its Shape; nothing else the merge rewrites existed before.
    carried: [{from: 'c-object', target: ref(HOME, 'note-shape')}],
  };
}

// The same fork, but the source branch only changes a text slot and a text binding of records
// whose references all stay as they are stored. The merge rewrites both records, references
// included.
const CARRY_EDGES = [
  {from: 'u-env', target: ref(HOME, 'u-parent')},
  {from: 'u-env', target: ref(HOME, 'u-binding')},
  {from: 'u-object', target: ref(HOME, 'u-shape')},
  {from: 'u-object', target: ref(HOME, 'u-behavior')},
  {from: 'u-object', target: ref(HOME, 'u-slot')},
  {from: 'u-object', target: ref(HOME, 'u-indexed')},
  {from: 'u-object', target: ref(THIRD, 'far-object')},
];

async function carryScenario(images) {
  await images.createImage({id: HOME});
  await images.createImage({id: THIRD});
  await images.putShape(THIRD, {id: 'note-shape', slots: SLOTS});
  await images.putObject(THIRD, note(THIRD, 'far-object'));
  await images.putShape(HOME, {id: 'note-shape', slots: SLOTS});
  await images.putShape(HOME, {id: 'u-shape', slots: [...SLOTS, {id: 'far', name: 'far'}], indexed: SHAPE_INDEXED.VALUES});
  await putNotes(images, HOME, ['u-behavior', 'u-slot', 'u-indexed', 'u-binding', 'l-target']);
  await images.putLexicalEnvironment(HOME, {id: 'u-parent'});
  const object = (imageId, label) => ({
    id: 'u-object',
    shape: ref(imageId, 'u-shape'),
    behavior: ref(imageId, 'u-behavior'),
    slots: {label: textValue(label), link: ref(imageId, 'u-slot'), far: ref(THIRD, 'far-object')},
    indexed: [ref(imageId, 'u-indexed')],
  });
  const environment = (imageId, value) => ({
    id: 'u-env',
    parent: ref(imageId, 'u-parent'),
    bindings: {change: {name: 'change', value: textValue(value)}, keep: {name: 'keep', value: ref(imageId, 'u-binding')}},
  });
  await images.putObject(HOME, object(HOME, 'base'));
  await images.putLexicalEnvironment(HOME, environment(HOME, 'base'));
  await createBranch({images, imageId: HOME, name: 'target'});
  await createBranch({images, imageId: HOME, name: 'base'});
  await forkImageFromBranch({
    images, imageId: HOME, branchName: 'target', targetImageId: SOURCE, createBranchName: 'source',
  });
  const stored = await images.getObject(SOURCE, 'u-object');
  await images.putObject(SOURCE, object(SOURCE, 'source'), {expectedVersion: stored._version});
  await images.putLexicalEnvironment(SOURCE, environment(SOURCE, 'source'));
  await advanceBranch({images, imageId: SOURCE, name: 'source'});
  // The target side adds a record with a reference of its own. The plan lists it; the Image
  // already stores it.
  await images.putObject(HOME, note(HOME, 'l-object', ref(HOME, 'l-target')));
  await advanceBranch({images, imageId: HOME, name: 'target'});
  return {
    merge: {imageId: HOME, baseBranch: 'base', sourceBranch: 'source', sourceImageId: SOURCE, targetBranch: 'target'},
    edges: [],
    carried: CARRY_EDGES,
  };
}

// One Image. `contested` is changed differently on the target and the source branch, so the
// merge has a conflict on it and what is written is the caller's resolution record.
const resolutionScenario = (link) => async (images) => {
  await images.createImage({id: HOME});
  await images.putShape(HOME, {id: 'note-shape', slots: SLOTS});
  await putNotes(images, HOME, ['kept-target', 'r-target']);
  const put = (label, expectedVersion) => images.putObject(
    HOME,
    note(HOME, 'contested', ref(HOME, 'kept-target'), label),
    expectedVersion === undefined ? {} : {expectedVersion},
  );
  const base = await put('base');
  const baseFrontier = await images.frontier(HOME);
  const left = await put('left', base._version);
  await createBranch({images, imageId: HOME, name: 'target'});
  await put('right', left._version);
  await createBranch({images, imageId: HOME, name: 'source'});
  return {
    merge: {
      imageId: HOME,
      baseFrontier,
      sourceBranch: 'source',
      targetBranch: 'target',
      resolutions: {
        contested: {
          kind: 'object',
          imageId: HOME,
          behavior: null,
          metadata: {},
          ...note(HOME, 'contested', ref(HOME, link), 'resolved'),
        },
      },
    },
    edges: link === 'kept-target' ? [] : [{
      position: 'slot reference of a caller-supplied resolution record', from: 'contested', target: ref(HOME, link),
    }],
    carried: [
      {from: 'contested', target: ref(HOME, 'note-shape')},
      ...(link === 'kept-target' ? [{from: 'contested', target: ref(HOME, 'kept-target')}] : []),
    ],
  };
};

// One Image. `hist` referenced `h-target` at the source branch's frontier. With `removedAtHead`
// the Image head has since replaced that reference, so merging the source branch stores it again.
const historicScenario = (removedAtHead) => async (images) => {
  await images.createImage({id: HOME});
  await images.putShape(HOME, {id: 'note-shape', slots: SLOTS});
  await putNotes(images, HOME, ['h-target']);
  const first = await images.putObject(HOME, note(HOME, 'hist'));
  await createBranch({images, imageId: HOME, name: 'target'});
  const second = await images.putObject(HOME, note(HOME, 'hist', ref(HOME, 'h-target')), {expectedVersion: first._version});
  await createBranch({images, imageId: HOME, name: 'source'});
  if (removedAtHead) await images.putObject(HOME, note(HOME, 'hist'), {expectedVersion: second._version});
  return {
    merge: {imageId: HOME, sourceBranch: 'source', targetBranch: 'target'},
    edges: removedAtHead ? [{
      position: 'reference the Image head no longer stores, reintroduced from the source frontier',
      from: 'hist',
      target: ref(HOME, 'h-target'),
    }] : [],
    carried: removedAtHead ? [{from: 'hist', target: ref(HOME, 'note-shape')}] : [],
  };
};

// SOURCE adds a record and, in the same branch, the record it references.
async function freshTargetScenario(images) {
  await images.createImage({id: HOME});
  await images.putShape(HOME, {id: 'note-shape', slots: SLOTS});
  await createBranch({images, imageId: HOME, name: 'target'});
  await createBranch({images, imageId: HOME, name: 'base'});
  await forkImageFromBranch({
    images, imageId: HOME, branchName: 'target', targetImageId: SOURCE, createBranchName: 'source',
  });
  await images.putObject(SOURCE, note(SOURCE, 'b-target'));
  await images.putObject(SOURCE, note(SOURCE, 'b-holder', ref(SOURCE, 'b-target')));
  await advanceBranch({images, imageId: SOURCE, name: 'source'});
  return {
    merge: {imageId: HOME, baseBranch: 'base', sourceBranch: 'source', sourceImageId: SOURCE, targetBranch: 'target'},
    edges: [],
    carried: [],
  };
}

// ── One run: a fresh runtime, the scenario, the merge, everything observed at the backend ────

const BACKEND_METHODS = ['get', 'put', 'scan', 'append', 'appendAtRevision', 'readStream', 'streamHead', 'delete'];
const WRITES = /^(put|append|delete)/;

// Replaces the backend's methods in place and wraps the frozen transaction handle in a plain
// object, so every operation that reaches the backend is logged with the transaction it ran in
// (null outside one). Returns a function that undoes it.
function tapBackend(backend, events) {
  const restore = [];
  let transactions = 0;
  for (const name of BACKEND_METHODS) {
    const original = backend[name];
    if (typeof original !== 'function') continue;
    const hadOwn = Object.hasOwn(backend, name);
    backend[name] = function tapped(...args) {
      events.push({kind: 'backend', name, collection: args[0], key: typeof args[1] === 'string' ? args[1] : null, transaction: null});
      return original.apply(this, args);
    };
    restore.push(() => { if (hadOwn) backend[name] = original; else delete backend[name]; });
  }
  const originalTransaction = backend.transaction;
  const hadOwnTransaction = Object.hasOwn(backend, 'transaction');
  backend.transaction = function tappedTransaction(work) {
    const transaction = ++transactions;
    return originalTransaction.call(this, (handle) => work(Object.fromEntries(Object.keys(handle).map((property) => {
      const value = handle[property];
      if (typeof value !== 'function') return [property, value];
      return [property, (...args) => {
        if (BACKEND_METHODS.includes(property)) {
          events.push({kind: 'backend', name: property, collection: args[0], key: typeof args[1] === 'string' ? args[1] : null, transaction});
        }
        return value.apply(handle, args);
      }];
    }))));
  };
  restore.push(() => { if (hadOwnTransaction) backend.transaction = originalTransaction; else delete backend.transaction; });
  return () => { for (const undo of restore.reverse()) undo(); };
}

// The raw records of an Image, by id, exactly as stored.
async function rawRecords(backend, imageId) {
  const entries = await backend.scan(records(imageId));
  return new Map(entries.map(({key, value}) => [key, value]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
const rawState = async (backend, imageId) => JSON.stringify({
  records: [...await rawRecords(backend, imageId)],
  history: await backend.streamHead(history(imageId)),
});

// `grants` are issued to the caller whose demands are checked; with `grants` null every demand is
// admitted. Every demand is logged either way.
async function runMerge(scenario, {grants = null} = {}) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const backend = images.backend;
    const built = await scenario(images);
    const context = grants === null ? null : runtime.authority.issue({principal: 'caller', grants});
    const before = {records: await rawRecords(backend, HOME), state: await rawState(backend, HOME)};
    const events = [];
    const stop = tapBackend(backend, events);
    let outcome;
    try {
      const result = await authorizedMergeBranches({
        images,
        ...built.merge,
        require: (demand) => {
          events.push({kind: 'demand', operation: demand.operation, resource: demand.resource});
          if (context !== null) runtime.authority.require(context, demand);
        },
      });
      outcome = {applied: result.applied, clean: result.clean, fastForward: result.fastForward};
    } catch (error) {
      outcome = {error: {name: error.name, operation: error.operation ?? null, resource: error.resource ?? null, message: error.message}};
    } finally {
      stop();
    }
    const after = {records: await rawRecords(backend, HOME), state: await rawState(backend, HOME)};
    const homeCollections = [records(HOME), history(HOME)];
    return {
      built,
      outcome,
      events,
      before,
      after,
      demands: events.filter(({kind}) => kind === 'demand').map(({operation, resource}) => ({operation, resource})),
      homeWrites: events.filter((event) => event.kind === 'backend' && WRITES.test(event.name)
        && homeCollections.includes(event.collection)),
    };
  } finally {
    await runtime.close();
  }
}

// What the seam demands for a scenario: read from the seam in a run that admits everything.
const recorded = new Map();
function permissive(scenario) {
  if (!recorded.has(scenario)) recorded.set(scenario, runMerge(scenario));
  return recorded.get(scenario);
}

// The canonical enumeration applied to raw storage before and after a merge: for every record of
// the target Image whose stored form changed, the references it now holds that it did not hold
// (`introduced`) and the ones it held before and still holds (`carried`). Each introduced edge
// says whether the merge also created its target. Branch heads are left out; they are examined on
// their own below.
function edgesOf(run) {
  const introduced = [];
  const carried = [];
  for (const [id, record] of run.after.records) {
    const previous = run.before.records.get(id) ?? null;
    if (isBranchHeadRecord(record) || id === BRANCH_HEAD_SHAPE_ID) continue;
    if (JSON.stringify(previous) === JSON.stringify(record)) continue;
    const held = previous ? referencesOfRecord(previous) : [];
    for (const target of referencesOfRecord(record)) {
      const edge = {from: id, target: ref(target.imageId, target.objectId)};
      if (held.some((other) => sameRef(other, target))) carried.push(edge);
      else {
        introduced.push({
          ...edge,
          targetCreatedByMerge: target.imageId === HOME && !run.before.records.has(target.objectId)
            && run.after.records.has(target.objectId),
        });
      }
    }
  }
  const order = (a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);
  return {introduced: introduced.sort(order), carried: carried.sort(order)};
}
const plain = (edges) => edges.map(({from, target}) => ({from, target})).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

// The grants of a caller that holds everything the seam demands today and `object/edge-write` on
// every newly stored edge's target except `withheld`.
async function grantsWithout(scenario, withheld) {
  const run = await permissive(scenario);
  const denied = edgeWrite(withheld);
  return [
    ...run.demands.filter((demand) => !sameDemand(demand, denied)),
    ...run.built.edges.filter(({target}) => !sameRef(target, withheld)).map(({target}) => edgeWrite(target)),
  ];
}

function assertStoresEdge(run, {from, target}) {
  const record = run.after.records.get(from);
  assert.ok(record, `${from} is stored in the target Image`);
  assert.ok(
    referencesOfRecord(record).some((held) => sameRef(held, target)),
    `${from} holds a reference to ${refText(target)} in storage`,
  );
  assert.ok(
    run.homeWrites.some((event) => event.name === 'put' && event.collection === records(HOME) && event.key === from),
    `the merge wrote ${from} at the backend`,
  );
}

// The rule, for one newly stored edge: without `object/edge-write` on its target the merge is
// refused before any write, naming the operation and the target, and the target Image is as it was.
async function assertEdgeWriteRequired(scenario, edge) {
  const run = await runMerge(scenario, {grants: await grantsWithout(scenario, edge.target)});
  const expected = edgeWrite(edge.target);
  assert.deepEqual(
    {name: run.outcome.error?.name ?? null, operation: run.outcome.error?.operation ?? null, resource: run.outcome.error?.resource ?? null},
    {name: 'AuthorityError', ...expected},
    run.outcome.error
      ? `refused for another reason: ${run.outcome.error.name}: ${run.outcome.error.message}`
      : `the merge completed without ${EDGE_WRITE} on ${refText(edge.target)} and stored the edge ${edge.from} -> ${refText(edge.target)}`,
  );
  assert.deepEqual(run.homeWrites, [], 'nothing was written to the target Image before the refusal');
  assert.equal(run.after.state, run.before.state, 'the target Image is unchanged');
}

// ── A fork's source branch: one record of every kind, every reference position ───────────────

test('control: the canonical enumeration finds exactly the listed new edges, each to a record the merge did not create', async () => {
  const run = await permissive(forkScenario);
  assert.deepEqual(run.outcome, {applied: true, clean: true, fastForward: false});
  const {introduced, carried} = edgesOf(run);
  assert.deepEqual(plain(introduced), plain(FORK_EDGES));
  assert.deepEqual(introduced.filter(({targetCreatedByMerge}) => targetCreatedByMerge), []);
  assert.deepEqual(plain(carried), plain(run.built.carried));
  // Every target inside the target Image existed before the merge and was not rewritten by it.
  for (const {target} of FORK_EDGES.filter(({target: {imageId}}) => imageId === HOME)) {
    assert.deepEqual(run.after.records.get(target.objectId), run.before.records.get(target.objectId), target.objectId);
    assert.ok(run.before.records.has(target.objectId), `${target.objectId} existed before the merge`);
  }
});

test('positive control: a caller holding exactly what the seam demands merges the fork, and every listed edge is in storage', async () => {
  const {demands} = await permissive(forkScenario);
  assert.ok(demands.length > 0, 'the seam demands something');
  const run = await runMerge(forkScenario, {grants: demands});
  assert.deepEqual(run.outcome, {applied: true, clean: true, fastForward: false});
  assert.deepEqual(run.demands, demands, 'the demands do not depend on who asks');
  for (const edge of FORK_EDGES) assertStoresEdge(run, edge);
});

for (const edge of FORK_EDGES) {
  test(`witness: merging a source record needs ${EDGE_WRITE} on the target of its new ${edge.position}`, async () => {
    await assertEdgeWriteRequired(forkScenario, edge);
  });
}

// ── Unchanged references, carried through a rewrite ──────────────────────────────────────────

test('unchanged-edge control: a merge that rewrites records whose references all stay as stored needs no object/edge-write', async () => {
  const recordedRun = await permissive(carryScenario);
  assert.deepEqual(recordedRun.outcome, {applied: true, clean: true, fastForward: false});
  assert.deepEqual(recordedRun.demands.filter(({operation}) => operation === EDGE_WRITE), [], 'no edge is new, so none is demanded');

  const run = await runMerge(carryScenario, {grants: recordedRun.demands});
  assert.deepEqual(run.outcome, {applied: true, clean: true, fastForward: false});
  const {introduced, carried} = edgesOf(run);
  assert.deepEqual(introduced, [], 'the merge stored no new edge');
  assert.deepEqual(plain(carried), plain(CARRY_EDGES));
  // Non-vacuity: both records were rewritten at the backend, with their references.
  for (const id of ['u-object', 'u-env']) {
    assert.ok(run.homeWrites.some((event) => event.name === 'put' && event.key === id), `${id} was rewritten`);
    assert.notDeepEqual(run.after.records.get(id), run.before.records.get(id));
  }
  assert.equal(run.after.records.get('u-object').slots.label.value, 'source');
  // The record only the target side added is listed by the plan and already stored: not rewritten.
  assert.ok(run.demands.some((demand) => demand.resource === objectResource(HOME, 'l-object')), 'the plan lists l-object');
  assert.deepEqual(run.homeWrites.filter((event) => event.key === 'l-object'), []);
  assert.deepEqual(run.after.records.get('l-object'), run.before.records.get('l-object'));
});

// ── A caller-supplied resolution record ──────────────────────────────────────────────────────

const resolveToNew = resolutionScenario('r-target');
const resolveToKept = resolutionScenario('kept-target');

test('positive control: a caller holding exactly what the seam demands merges a resolution record, and its new slot reference is in storage', async () => {
  const {demands, built} = await permissive(resolveToNew);
  const run = await runMerge(resolveToNew, {grants: demands});
  assert.equal(run.outcome.applied, true, JSON.stringify(run.outcome));
  const {introduced, carried} = edgesOf(run);
  assert.deepEqual(plain(introduced), plain(built.edges));
  assert.deepEqual(plain(carried), plain(built.carried));
  assertStoresEdge(run, built.edges[0]);
  assert.equal(run.after.records.get('contested').slots.label.value, 'resolved');
});

test(`witness: a resolution record needs ${EDGE_WRITE} on the target of a slot reference the stored record did not hold`, async () => {
  const {built} = await permissive(resolveToNew);
  await assertEdgeWriteRequired(resolveToNew, built.edges[0]);
});

test('unchanged-edge control: a resolution record that keeps the stored slot reference needs no object/edge-write', async () => {
  const recordedRun = await permissive(resolveToKept);
  assert.deepEqual(recordedRun.demands.filter(({operation}) => operation === EDGE_WRITE), []);
  const run = await runMerge(resolveToKept, {grants: recordedRun.demands});
  assert.equal(run.outcome.applied, true, JSON.stringify(run.outcome));
  const {introduced, carried} = edgesOf(run);
  assert.deepEqual(introduced, []);
  assert.deepEqual(plain(carried), plain(recordedRun.built.carried));
  assert.ok(run.homeWrites.some((event) => event.name === 'put' && event.key === 'contested'), 'the resolution was written');
  assert.equal(run.after.records.get('contested').slots.label.value, 'resolved');
});

// ── A source branch in the same Image ────────────────────────────────────────────────────────

const reintroduced = historicScenario(true);
const stillStored = historicScenario(false);

test('positive control: merging a same-Image source branch stores again a reference the Image head had replaced', async () => {
  const {demands, built} = await permissive(reintroduced);
  const run = await runMerge(reintroduced, {grants: demands});
  assert.equal(run.outcome.applied, true, JSON.stringify(run.outcome));
  assert.deepEqual(referencesOfRecord(run.before.records.get('hist')).filter((held) => held.objectId === 'h-target'), []);
  const {introduced, carried} = edgesOf(run);
  assert.deepEqual(plain(introduced), plain(built.edges));
  assert.deepEqual(plain(carried), plain(built.carried));
  assertStoresEdge(run, built.edges[0]);
});

test(`witness: merging a same-Image source branch needs ${EDGE_WRITE} on the target of a reference the Image head no longer stores`, async () => {
  const {built} = await permissive(reintroduced);
  await assertEdgeWriteRequired(reintroduced, built.edges[0]);
});

test('unchanged-edge control: a same-Image source reference the Image head still stores is not rewritten and needs no object/edge-write', async () => {
  const recordedRun = await permissive(stillStored);
  assert.deepEqual(recordedRun.demands.filter(({operation}) => operation === EDGE_WRITE), []);
  const run = await runMerge(stillStored, {grants: recordedRun.demands});
  assert.equal(run.outcome.applied, true, JSON.stringify(run.outcome));
  assert.ok(run.demands.some((demand) => demand.resource === objectResource(HOME, 'hist')), 'the plan lists hist');
  assert.deepEqual(run.homeWrites.filter((event) => event.key === 'hist'), [], 'hist is already what the plan holds');
  assert.deepEqual(run.after.records.get('hist'), run.before.records.get('hist'));
  assert.ok(referencesOfRecord(run.after.records.get('hist')).some((held) => held.objectId === 'h-target'));
});

// ── Characterisations: facts about today's merge the rule leaves to the owner ────────────────

test('characterisation: an edge to a record the same merge creates is committed in the same atomic transaction and needs no object/edge-write on the fresh target', async () => {
  const run = await permissive(freshTargetScenario);
  assert.deepEqual(run.outcome, {applied: true, clean: true, fastForward: false});
  // By the canonical enumeration: b-holder -> b-target is a new edge to a record this merge created.
  assert.deepEqual(
    edgesOf(run).introduced.filter(({from}) => from === 'b-holder'),
    [
      {from: 'b-holder', target: ref(HOME, 'b-target'), targetCreatedByMerge: true},
      {from: 'b-holder', target: ref(HOME, 'note-shape'), targetCreatedByMerge: false},
    ],
  );
  // Fresh target `b-target` is created atomically in the same publication -> no edge-write demand on it;
  // pre-existing `note-shape` IS demanded for `object/edge-write`.
  assert.deepEqual(
    run.demands.filter(({operation}) => operation === EDGE_WRITE),
    [edgeWrite(ref(HOME, 'note-shape'))],
  );
  const puts = run.homeWrites.filter((event) => event.name === 'put' && event.collection === records(HOME));
  const holder = puts.findIndex((event) => event.key === 'b-holder');
  const target = puts.findIndex((event) => event.key === 'b-target');
  assert.ok(holder >= 0 && target >= 0, 'both records were written');
  // ADR 0109: ONE atomic publication holds every record write and the branch head advance.
  assert.notEqual(puts[holder].transaction, null);
  assert.equal(puts[holder].transaction, puts[target].transaction, 'holder and fresh target share one backend transaction');
  assert.equal(new Set(puts.map((event) => event.transaction)).size, 1, 'all record writes and branch advance commit in one transaction');
});

test('characterisation: a written record\'s Shape in the target Image is read with no object/read of its own; one in a third Image is demanded; a slot target is never read', async () => {
  const run = await permissive(forkScenario);
  const isRead = (imageId, objectId) => (event) => event.kind === 'backend' && event.name === 'get'
    && event.collection === records(imageId) && event.key === objectId;
  const lastDemand = run.events.findLastIndex(({kind}) => kind === 'demand');
  const firstWrite = run.events.findIndex((event) => event.kind === 'backend' && WRITES.test(event.name));
  const readDemand = (imageId, objectId) => (event) => event.kind === 'demand' && event.operation === 'object/read'
    && event.resource === objectResource(imageId, objectId);

  // Target Image: x-object's Shape is resolved by put validation after every demand was made,
  // under the history demand alone (ADR 0107, amendment: "not established").
  assert.ok(run.events.findLastIndex(isRead(HOME, 't-shape')) > lastDemand, 'the validation read of t-shape follows the demands');
  assert.deepEqual(run.events.filter(readDemand(HOME, 't-shape')), []);

  // Third Image, a reference validation resolves: demanded before the first write, then read.
  const demanded = run.events.findIndex(readDemand(THIRD, 'far-shape'));
  assert.ok(demanded >= 0 && demanded < firstWrite, 'object/read on the third-Image Shape precedes the first write');
  assert.ok(run.events.findIndex(isRead(THIRD, 'far-shape')) > demanded, 'and precedes its read');

  // Third Image, a reference validation does not resolve: stored as an identity, never read.
  assert.deepEqual(run.events.filter(isRead(THIRD, 'far-object')), []);
  assert.deepEqual(run.events.filter(readDemand(THIRD, 'far-object')), []);
});

// A fork whose two sides change the same slot differently, resolved by a record whose Shape names
// the SOURCE Image (a resolution is not rehomed when it says it belongs to the target Image).
async function sourceNamedScenario(images) {
  await images.createImage({id: HOME});
  await images.putShape(HOME, {id: 'note-shape', slots: SLOTS});
  const base = await images.putObject(HOME, note(HOME, 'contested', textValue('-'), 'base'));
  await createBranch({images, imageId: HOME, name: 'target'});
  await createBranch({images, imageId: HOME, name: 'base'});
  await forkImageFromBranch({
    images, imageId: HOME, branchName: 'target', targetImageId: SOURCE, createBranchName: 'source',
  });
  const forked = await images.getObject(SOURCE, 'contested');
  await images.putObject(SOURCE, note(SOURCE, 'contested', textValue('-'), 'right'), {expectedVersion: forked._version});
  await advanceBranch({images, imageId: SOURCE, name: 'source'});
  await images.putObject(HOME, note(HOME, 'contested', textValue('-'), 'left'), {expectedVersion: base._version});
  await advanceBranch({images, imageId: HOME, name: 'target'});
  return {
    merge: {
      imageId: HOME,
      baseBranch: 'base',
      sourceBranch: 'source',
      sourceImageId: SOURCE,
      targetBranch: 'target',
      resolutions: {
        contested: {
          kind: 'object', imageId: HOME, behavior: null, metadata: {}, ...note(SOURCE, 'contested', textValue('-'), 'resolved'),
        },
      },
    },
    edges: [],
    carried: [],
  };
}

test('characterisation: a resolution reference that still names the source Image is demanded for object/read on its own, besides that Image\'s history', async () => {
  const run = await permissive(sourceNamedScenario);
  assert.equal(run.outcome.applied, true, JSON.stringify(run.outcome));
  assert.deepEqual(run.after.records.get('contested').shape, ref(SOURCE, 'note-shape'), 'the stored record names the source Image');
  const demanded = run.events.findIndex((event) => event.kind === 'demand' && event.operation === 'object/read'
    && event.resource === objectResource(SOURCE, 'note-shape'));
  const firstWrite = run.events.findIndex((event) => event.kind === 'backend' && WRITES.test(event.name));
  assert.ok(demanded >= 0 && demanded < firstWrite, 'object/read on the source-Image Shape precedes the first write');
  assert.ok(run.demands.some(({operation}) => operation === 'image-history/read'), 'the history demands are made as well');
});

// ── The one infrastructure relationship: the target branch head and its Shape ────────────────

test('infrastructure: the advanced branch head references only the branch-head Shape, and source content or a resolution cannot steer it', async () => {
  const headId = branchObjectId('target');
  const decoyId = branchObjectId('decoy');
  // The fork scenario, with a source Image that also holds a record at the target branch's head
  // id (its own branch `target`), a record at another branch-head id that references t-slot, and
  // a record with an ordinary id whose Shape is the branch-head Shape.
  const steering = async (images) => {
    const built = await forkScenario(images);
    await createBranch({images, imageId: SOURCE, name: 'target', description: 'from the source Image'});
    await images.putObject(SOURCE, note(SOURCE, decoyId, ref(SOURCE, 't-slot')));
    const sourceHead = await images.getObject(SOURCE, branchObjectId('source'));
    await images.putObject(SOURCE, {id: 'looks-like-a-head', shape: sourceHead.shape, slots: sourceHead.slots});
    await advanceBranch({images, imageId: SOURCE, name: 'source'});
    return {
      ...built,
      merge: {
        ...built.merge,
        resolutions: {[headId]: {kind: 'object', imageId: HOME, behavior: null, metadata: {}, ...note(HOME, headId, ref(HOME, 't-slot'))}},
      },
    };
  };
  const run = await runMerge(steering);
  assert.deepEqual(run.outcome, {applied: true, clean: true, fastForward: false});

  const before = run.before.records.get(headId);
  const after = run.after.records.get(headId);
  assert.notDeepEqual(after, before, 'the merge advanced the target branch head');
  assert.deepEqual(referencesOfRecord(after), [ref(HOME, BRANCH_HEAD_SHAPE_ID)]);
  assert.deepEqual(referencesOfRecord(after), referencesOfRecord(before), 'the head holds the reference it held');
  assert.equal(JSON.stringify(after).includes('from the source Image'), false, 'nothing of the source Image\'s head reached it');

  // Neither branch-head-like source record was written, and the same new edges were stored.
  assert.equal(run.after.records.has(decoyId), false);
  assert.equal(run.after.records.has('looks-like-a-head'), false);
  assert.deepEqual(plain(edgesOf(run).introduced), plain(FORK_EDGES));
  // The branch-head Shape itself was not rewritten.
  assert.deepEqual(run.after.records.get(BRANCH_HEAD_SHAPE_ID), run.before.records.get(BRANCH_HEAD_SHAPE_ID));
});

// ── Structural position sensitivity (addedReferencesOfRecord) ────────────────────────────────

async function positionMoveScenario(images) {
  await images.createImage({id: HOME});
  await images.putShape(HOME, {
    id: 'move-shape',
    slots: [{id: 'slotA', name: 'slotA'}, {id: 'slotB', name: 'slotB'}],
  });
  await images.putShape(HOME, {id: 'note-shape', slots: SLOTS});
  await putNotes(images, HOME, ['moved-target']);
  await images.putObject(HOME, {
    id: 'mover',
    shape: ref(HOME, 'move-shape'),
    behavior: null,
    slots: {slotA: ref(HOME, 'moved-target'), slotB: textValue('-')},
  });
  await createBranch({images, imageId: HOME, name: 'target'});
  await createBranch({images, imageId: HOME, name: 'base'});
  await forkImageFromBranch({
    images, imageId: HOME, branchName: 'target', targetImageId: SOURCE, createBranchName: 'source',
  });
  const stored = await images.getObject(SOURCE, 'mover');
  // Move the reference from slotA -> slotB and also into behavior: same target, NEW positions.
  await images.putObject(SOURCE, {
    id: 'mover',
    shape: ref(SOURCE, 'move-shape'),
    behavior: ref(SOURCE, 'moved-target'),
    slots: {slotA: textValue('-'), slotB: ref(SOURCE, 'moved-target')},
  }, {expectedVersion: stored._version});
  await advanceBranch({images, imageId: SOURCE, name: 'source'});
  return {
    merge: {imageId: HOME, baseBranch: 'base', sourceBranch: 'source', sourceImageId: SOURCE, targetBranch: 'target'},
    edges: [{position: 'moved reference (slotA -> slotB / behavior)', from: 'mover', target: ref(HOME, 'moved-target')}],
    carried: [{from: 'mover', target: ref(HOME, 'move-shape')}],
  };
}

test(`witness: moving an existing reference to another structural position on the same record requires ${EDGE_WRITE}`, async () => {
  const {built} = await permissive(positionMoveScenario);
  await assertEdgeWriteRequired(positionMoveScenario, built.edges[0]);
});

// ── Resolution steering via branch bookkeeping records (rawWorkingRecords) ───────────────────

// Two conflicting objects `c1` and `c2`. The caller resolves `c1` with the EXACT stored copy of a
// pre-existing branch bookkeeping record (`branchObjectId('target')` or `BRANCH_HEAD_SHAPE_ID`)
// while resolving `c2` with a new slot reference pointing to that bookkeeping record. Because
// `applyImageMerge` skips writing `c1` (identical to storage), passing branch-filtered working
// records to `mergePlanEdgeWriteTargets` would misclassify the bookkeeping record as freshly
// created and exempt `c2`'s new edge to it.
function bookkeepingResolutionScenario(bookkeepingId) {
  return async (images) => {
    await images.createImage({id: HOME});
    await images.putShape(HOME, {id: 'note-shape', slots: SLOTS});
    const base1 = await images.putObject(HOME, note(HOME, 'c1', textValue('-'), 'base1'));
    const base2 = await images.putObject(HOME, note(HOME, 'c2', textValue('-'), 'base2'));
    await createBranch({images, imageId: HOME, name: 'target'});
    await createBranch({images, imageId: HOME, name: 'base'});
    await forkImageFromBranch({
      images, imageId: HOME, branchName: 'target', targetImageId: SOURCE, createBranchName: 'source',
    });
    const src1 = await images.getObject(SOURCE, 'c1');
    const src2 = await images.getObject(SOURCE, 'c2');
    await images.putObject(SOURCE, note(SOURCE, 'c1', textValue('-'), 'source1'), {expectedVersion: src1._version});
    await images.putObject(SOURCE, note(SOURCE, 'c2', textValue('-'), 'source2'), {expectedVersion: src2._version});
    await advanceBranch({images, imageId: SOURCE, name: 'source'});

    await images.putObject(HOME, note(HOME, 'c1', textValue('-'), 'target1'), {expectedVersion: base1._version});
    await images.putObject(HOME, note(HOME, 'c2', textValue('-'), 'target2'), {expectedVersion: base2._version});
    await advanceBranch({images, imageId: HOME, name: 'target'});

    const storedBookkeeping = await images.getRecord(HOME, bookkeepingId);
    assert.ok(storedBookkeeping, `pre-existing bookkeeping record ${bookkeepingId} exists`);
    return {
      merge: {
        imageId: HOME,
        baseBranch: 'base',
        sourceBranch: 'source',
        sourceImageId: SOURCE,
        targetBranch: 'target',
        resolutions: {
          c1: storedBookkeeping,
          c2: {
            kind: 'object',
            imageId: HOME,
            behavior: null,
            metadata: {},
            ...note(HOME, 'c2', ref(HOME, bookkeepingId), 'resolved'),
          },
        },
      },
      edges: [{position: `resolution edge to pre-existing ${bookkeepingId}`, from: 'c2', target: ref(HOME, bookkeepingId)}],
      carried: [{from: 'c2', target: ref(HOME, 'note-shape')}],
    };
  };
}

for (const [label, bookkeepingId] of [
  ['target branch head', branchObjectId('target')],
  ['branch-head Shape', BRANCH_HEAD_SHAPE_ID],
]) {
  const scenario = bookkeepingResolutionScenario(bookkeepingId);

  test(`witness: resolving a conflict with stored ${label} cannot exempt a new edge to it from ${EDGE_WRITE}`, async () => {
    const {built} = await permissive(scenario);
    await assertEdgeWriteRequired(scenario, built.edges[0]);
  });

  test(`positive control: with ${EDGE_WRITE} on ${label}, the bookkeeping-resolution merge succeeds and stores the edge`, async () => {
    const {demands, built} = await permissive(scenario);
    const run = await runMerge(scenario, {grants: demands});
    assert.deepEqual(run.outcome, {applied: true, clean: true, fastForward: false});
    assertStoresEdge(run, built.edges[0]);
  });
}
