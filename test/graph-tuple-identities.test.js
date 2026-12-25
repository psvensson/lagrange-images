import assert from 'node:assert/strict';
import test from 'node:test';

import {MockBackend} from '../src/backend/mock-backend.js';
import {IMAGE_COLLECTION, records} from '../src/image/storage-layout.js';
import {
  ObjectLocator,
  PER_OBJECT_RESIDENCY,
  RELOCATED_RECORD_KIND,
  SWEPT_RECORD_KIND,
  backendForResidency,
} from '../src/graph/locator.js';
import {PlacementPolicy} from '../src/graph/placement.js';
import {buildImageGraphIndex, computeReachableImageClosure} from '../src/graph/reachability.js';
import {objectRef, textValue} from '../src/value/index.js';

// Bead lagrange-images-najk. An Image id and an object id are both arbitrary well-formed text
// (ADR 0108), so a NUL is no safer a separator than any other character. These two DIFFERENT
// identities join to the same NUL-separated string. The graph locator, placement and reachability
// owners must keep them apart: every collection here is keyed by the [imageId, objectId] tuple.
// Each test below fails if the site it names is reverted to a joined key.
const NUL = '\u0000';
const P1 = objectRef(`a${NUL}b`, 'c');
const P2 = objectRef('a', `b${NUL}c`);

test('premise: the two identities differ, yet join to the same NUL-separated key', () => {
  assert.notDeepEqual(P1, P2);
  assert.equal(`${P1.imageId}${NUL}${P1.objectId}`, `${P2.imageId}${NUL}${P2.objectId}`);
});

function objectRecord(ref, extra = {}) {
  return {
    kind: 'object',
    id: ref.objectId,
    imageId: ref.imageId,
    shape: objectRef(ref.imageId, 'shape/plain'),
    behavior: null,
    slots: {},
    metadata: {},
    ...extra,
  };
}

function codeArtifactRecord(ref, {representation = 'test/source-v0', dependencies = []} = {}) {
  return {
    kind: 'code-artifact',
    id: ref.objectId,
    imageId: ref.imageId,
    languageId: 'test',
    representation,
    content: textValue(`${ref.objectId} content`),
    dependencies,
    derivedFrom: [],
    metadata: {},
  };
}

async function put(backend, ref, record) {
  return await backend.put(records(ref.imageId), ref.objectId, record);
}

// Reachability (src/graph/reachability.js dedupeSortedObjectRefs).

// In Image 'a', `root` holds a LOCAL edge to record `b<NUL>c` and an EXTERNAL ref to Image
// `a<NUL>b`'s record `c`. A joined key keeps whichever edge comes first in slot order, so each
// order loses a different one: the external ref, or the local edge (its target then becomes
// unreachable, and GC would plan to sweep a live record).
for (const [label, slots] of [
  ['local edge first', {first: P2, second: P1}],
  ['external ref first', {first: P1, second: P2}],
]) {
  test(`reachability keeps both a local edge and a colliding external ref (${label})`, () => {
    const shape = objectRef('a', 'shape/plain');
    const recordsInImage = [
      objectRecord(objectRef('a', 'root'), {slots}),
      objectRecord(P2),
    ];
    const index = buildImageGraphIndex(recordsInImage, {imageId: 'a'});
    assert.deepEqual(index.outgoingRefsById.root, [P2, shape, P1], 'both refs survive deduplication, sorted');
    assert.deepEqual(index.outgoingLocalIdsById.root, [P2.objectId]);
    assert.deepEqual(index.outgoingExternalRefsById.root, [shape, P1]);
    assert.deepEqual(index.incomingLocalIdsById[P2.objectId], ['root']);

    const closure = computeReachableImageClosure({index, imageId: 'a', roots: ['root'], includeDefaultRoots: false});
    assert.deepEqual(closure.reachableIds, [P2.objectId, 'root']);
    assert.deepEqual(closure.unreachableIds, [], 'the local target is live, so nothing is swept');
    assert.deepEqual(closure.externalRefs, [shape, P1], 'the external ref is reported');
  });
}

// Object locator (src/graph/locator.js #objectResidencies).

async function twoPeerLocator() {
  const local = new MockBackend();
  const peer1 = new MockBackend();
  const peer2 = new MockBackend();
  await put(peer1, P1, objectRecord(P1));
  await put(peer2, P2, objectRecord(P2));
  const locator = new ObjectLocator({backend: local, peers: {'peer-1': peer1, 'peer-2': peer2}});
  return {locator, holders: new Map([[P1, peer1], [P2, peer2]])};
}

for (const [first, second] of [[P1, P2], [P2, P1]]) {
  const name = (ref) => (ref === P1 ? 'P1' : 'P2');
  test(`the locator caches one per-object residency per identity on two peers (${name(first)} first)`, async () => {
    const {locator, holders} = await twoPeerLocator();
    const firstResidency = await locator.locate(first);
    const secondResidency = await locator.locate(second);
    for (const [ref, residency] of [[first, firstResidency], [second, secondResidency]]) {
      assert.equal(residency.kind, PER_OBJECT_RESIDENCY);
      assert.equal(residency.imageId, ref.imageId, `${name(ref)} is located at its own Image`);
      assert.equal(residency.objectId, ref.objectId, `${name(ref)} is located as its own object`);
      assert.equal(backendForResidency(residency), holders.get(ref), `${name(ref)} resolves to the peer that holds it`);
    }
    assert.equal(await locator.locate(first), firstResidency, 'a repeated locate is answered from the cache');
    assert.equal(await locator.locate(second), secondResidency);

    // Both records go away without the locator being told, then exactly one identity is
    // invalidated. Only that one is looked up again; the other is still answered from its own
    // cache entry.
    for (const [ref, holder] of holders) {
      await put(holder, ref, {kind: SWEPT_RECORD_KIND, id: ref.objectId, imageId: ref.imageId});
    }
    locator.invalidate(first);
    assert.equal(await locator.locate(second), secondResidency, 'invalidating one identity leaves the other cached');
    assert.equal(await locator.locate(first), null, 'the invalidated identity is looked up again and is gone');
  });
}

// Placement (src/graph/placement.js).

async function splitBrain(refs) {
  const nodeA = new MockBackend();
  const nodeB = new MockBackend();
  for (const ref of refs) {
    await put(nodeA, ref, objectRecord(ref, {updatedAt: '2026-01-02T00:00:00.000Z'}));
    await put(nodeB, ref, objectRecord(ref, {updatedAt: '2026-01-01T00:00:00.000Z'}));
  }
  const placement = new PlacementPolicy({nodes: {'node-a': nodeA, 'node-b': nodeB}});
  return {placement, nodeA, nodeB};
}

for (const refs of [[P1, P2], [P2, P1]]) {
  test(`reconcileInterruptedRelocations heals each colliding identity, in the order named (${refs.map((ref) => (ref === P1 ? 'P1' : 'P2')).join(', ')})`, async () => {
    const {placement, nodeA, nodeB} = await splitBrain(refs);
    const report = await placement.reconcileInterruptedRelocations({refs});
    assert.equal(report.healedCount, 2);
    assert.deepEqual(report.healed.map(({ref}) => ref), refs);
    for (const [index, ref] of refs.entries()) {
      assert.equal(report.healed[index].fromNode, 'node-b');
      assert.equal(report.healed[index].toNode, 'node-a');
      assert.equal((await nodeB.get(records(ref.imageId), ref.objectId)).kind, RELOCATED_RECORD_KIND);
      assert.equal((await nodeA.get(records(ref.imageId), ref.objectId)).kind, 'object');
    }
  });
}

test('reconcileInterruptedRelocations keeps the order it was given, not an order grouped by Image', async () => {
  const refs = [objectRef('img-1', 'x'), objectRef('img-2', 'y'), objectRef('img-1', 'z')];
  const {placement} = await splitBrain(refs);
  const report = await placement.reconcileInterruptedRelocations({refs});
  assert.deepEqual(report.healed.map(({ref}) => ref), refs);
});

test('reconcileInterruptedRelocations finds both colliding identities when it scans every Image', async () => {
  const {placement, nodeA} = await splitBrain([P1, P2]);
  await nodeA.put(IMAGE_COLLECTION, P1.imageId, {id: P1.imageId});
  await nodeA.put(IMAGE_COLLECTION, P2.imageId, {id: P2.imageId});
  const report = await placement.reconcileInterruptedRelocations();
  assert.equal(report.healedCount, 2);
  const healed = report.healed.map(({ref}) => ref);
  assert.ok(healed.some((ref) => ref.imageId === P1.imageId && ref.objectId === P1.objectId));
  assert.ok(healed.some((ref) => ref.imageId === P2.imageId && ref.objectId === P2.objectId));
});

// K1 depends on K2, and their identities collide when joined. The dependency walk
// (#collectCodeArtifactDependencyClosureOnNode) and each closure's own `seenKeys` must both let K2
// through.
const K1 = P1;
const K2 = P2;

async function artifactPair() {
  const from = new MockBackend();
  const to = new MockBackend();
  await put(from, K1, codeArtifactRecord(K1, {dependencies: [{role: 'library', artifact: K2}]}));
  await put(from, K2, codeArtifactRecord(K2));
  const placement = new PlacementPolicy({nodes: {'node-from': from, 'node-to': to}});
  return {placement, from, to};
}

async function assertMoved(from, to, refs) {
  for (const ref of refs) {
    assert.equal((await to.get(records(ref.imageId), ref.objectId)).kind, 'code-artifact');
    assert.equal((await from.get(records(ref.imageId), ref.objectId)).kind, RELOCATED_RECORD_KIND);
  }
}

test('relocateBlockClosure moves a code-artifact dependency whose identity collides with its dependent', async () => {
  const {placement, from, to} = await artifactPair();
  const block = objectRef('img-block', 'block-1');
  await put(from, block, {kind: 'block', id: block.objectId, imageId: block.imageId, code: K1, metadata: {}});
  const receipt = await placement.relocateBlockClosure({
    block,
    fromNode: 'node-from',
    toNode: 'node-to',
    includeCodeArtifactClosure: true,
  });
  assert.deepEqual(receipt.relocatedRefs, [block, K1, K2]);
  await assertMoved(from, to, [K1, K2]);
});

test('relocateWasmArtifactClosure moves a code-artifact dependency whose identity collides with its dependent', async () => {
  const {placement, from, to} = await artifactPair();
  const receipt = await placement.relocateWasmArtifactClosure({target: K1, fromNode: 'node-from', toNode: 'node-to'});
  assert.equal(receipt.targetKind, 'code-artifact');
  assert.deepEqual(receipt.relocatedRefs, [K1, K2]);
  await assertMoved(from, to, [K1, K2]);
});

test('reconcileForeignRuntimePlacement resolves the colliding runtime definition, not its dependent', async () => {
  const nodeX = new MockBackend();
  const nodeY = new MockBackend();
  await put(nodeX, K1, codeArtifactRecord(K1, {
    representation: 'test/callable-v0',
    dependencies: [{role: 'runtime-definition', artifact: K2}],
  }));
  await put(nodeY, K2, codeArtifactRecord(K2, {representation: 'test/runtime-definition-v0'}));
  const placement = new PlacementPolicy({nodes: {'node-x': nodeX, 'node-y': nodeY}});
  const receipt = await placement.reconcileForeignRuntimePlacement({definitionOrBlock: K1});
  assert.deepEqual(receipt.definitionRef, K2);
  assert.equal(receipt.representation, 'test/runtime-definition-v0');
  assert.equal(receipt.selectedNode, 'node-y', 'with no capable provider the definition stays where it is');
  assert.deepEqual(receipt.relocatedRefs, [K1], 'the rest of the closure joins the definition');
});

test('selectBlockExecutionNode counts two colliding argument objects as two', async () => {
  const blockNode = new MockBackend();
  const pairNode = new MockBackend();
  const singleNode = new MockBackend();
  const block = objectRef('img-block', 'block-1');
  await put(blockNode, block, {kind: 'block', id: block.objectId, imageId: block.imageId, code: objectRef('img-block', 'code-1'), metadata: {}});
  await put(pairNode, P1, objectRecord(P1));
  await put(pairNode, P2, objectRecord(P2));
  const single = objectRef('img-q', 'q');
  await put(singleNode, single, objectRecord(single));
  // On a tie the node names decide, and 'node-b' sorts first: only a correct count of two objects
  // on 'node-z' selects it.
  const placement = new PlacementPolicy({nodes: {'node-block': blockNode, 'node-z': pairNode, 'node-b': singleNode}});
  assert.equal(await placement.selectBlockExecutionNode(block, {arguments: [P1, P2, single]}), 'node-z');
  assert.equal(await placement.selectBlockExecutionNode(block, {arguments: [single, P2, P1]}), 'node-z');
});

test('selectBlockExecutionNode follows a parent environment whose identity collides with its child', async () => {
  const blockNode = new MockBackend();
  const objectNode = new MockBackend();
  const captured = objectRef('img-o', 'o');
  const block = objectRef('img-block', 'block-1');
  await put(blockNode, block, {kind: 'block', id: block.objectId, imageId: block.imageId, code: objectRef('img-block', 'code-1'), environment: P1, metadata: {}});
  await put(blockNode, P1, {kind: 'lexical-environment', id: P1.objectId, imageId: P1.imageId, parent: P2, bindings: {}, metadata: {}});
  await put(blockNode, P2, {
    kind: 'lexical-environment',
    id: P2.objectId,
    imageId: P2.imageId,
    parent: null,
    bindings: {x: {name: 'x', value: captured}},
    metadata: {},
  });
  await put(objectNode, captured, objectRecord(captured));
  const placement = new PlacementPolicy({nodes: {'node-block': blockNode, 'node-object': objectNode}});
  assert.equal(await placement.selectBlockExecutionNode(block), 'node-object',
    'the object captured in the parent environment draws execution to its node');
});
