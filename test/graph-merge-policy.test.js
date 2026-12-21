import assert from 'node:assert/strict';
import test from 'node:test';

import {mergesIndexedAsObjectRefSet} from '../src/graph/merge-policy.js';
import {mergeImageRecords} from '../src/graph/merge.js';
import {objectRef, pinnedRef} from '../src/value/index.js';

// The contract of graph merge's indexed-part policy (bead lagrange-images-z0jr). Only a Project
// object's indexed part (its member links) merges as a ref set. Every other indexed part merges
// position by position. The rule is decided from the base record's Shape.

const IMAGE = 'img';
const PROJECT_SHAPE = 'lagrange-project/project/v1';
const member = (key) => objectRef(IMAGE, `project/app/member/${key}`);

function object(shapeId, indexed, id = 'project/app') {
  return {kind: 'object', id, imageId: IMAGE, shape: objectRef(IMAGE, shapeId), behavior: null, slots: {}, indexed, metadata: {}};
}

test('merge policy: an object whose base Shape is the Project Shape merges its indexed part as a ref set', () => {
  assert.equal(mergesIndexedAsObjectRefSet(object(PROJECT_SHAPE, [])), true);
  assert.equal(mergesIndexedAsObjectRefSet({...object(PROJECT_SHAPE, []), shape: objectRef('another-image', PROJECT_SHAPE)}), true,
    'the Shape ref\'s Image is not checked');
});

test('merge policy: every other record merges its indexed part position by position', () => {
  for (const shapeId of [
    'lagrange-project/member/v1',
    'lagrange-project/project/v2',
    'lagrange-project-installation/head-shape/v1',
    'lagrange-branch/head-shape/v1',
    'shape/list',
  ]) {
    assert.equal(mergesIndexedAsObjectRefSet(object(shapeId, [])), false, shapeId);
  }
  assert.equal(mergesIndexedAsObjectRefSet({...object(PROJECT_SHAPE, []), shape: pinnedRef(IMAGE, PROJECT_SHAPE, 3)}), false,
    'a pinned Shape ref is not the Project Shape');
  assert.equal(mergesIndexedAsObjectRefSet({kind: 'object', id: 'x', imageId: IMAGE}), false);
  assert.equal(mergesIndexedAsObjectRefSet(null), false);
});

function merge(baseShape, base, left, right, {leftShape = baseShape, rightShape = baseShape} = {}) {
  return mergeImageRecords({
    baseRecords: [object(baseShape, base)],
    leftRecords: [object(leftShape, left)],
    rightRecords: [object(rightShape, right)],
    baseImageId: IMAGE,
  });
}

test('merge policy in a merge: Project member links added and removed on both sides combine as a set', () => {
  const [m0, m1, m2] = [member('k0'), member('k1'), member('k2')];
  const added = merge(PROJECT_SHAPE, [m0], [m0, m1], [m0, m2]);
  assert.equal(added.clean, true);
  assert.deepEqual(added.mergedRecords[0].indexed, [m0, m1, m2], 'a link added on either side is kept');

  const removed = merge(PROJECT_SHAPE, [m0, m1], [m0], [m0, m1, m2]);
  assert.equal(removed.clean, true);
  assert.deepEqual(removed.mergedRecords[0].indexed, [m0, m2], 'a base link removed on one side is gone');
});

test('merge policy in a merge: the same divergent links on any other object conflict by position', () => {
  const [m0, m1, m2] = [member('k0'), member('k1'), member('k2')];
  const result = merge('shape/list', [m0], [m0, m1], [m0, m2]);
  assert.equal(result.clean, false);
  assert.equal(result.conflicts.length, 1);
  assert.ok(result.conflicts[0].indexedConflict, 'the indexed part is the conflict');
  assert.deepEqual(result.mergedRecords[0].indexed, [m0], 'the base indexed part is kept while in conflict');

  // The base record decides: a Project Shape on one side only does not make the links a set.
  const sideOnly = merge('shape/list', [m0], [m0, m1], [m0, m2], {leftShape: PROJECT_SHAPE});
  assert.equal(sideOnly.clean, false);
  assert.ok(sideOnly.conflicts[0].indexedConflict);
});
