import assert from 'node:assert/strict';
import test from 'node:test';

import {discoverDefaultImageRoots} from '../src/graph/reachability.js';
import {
  isDesignatedImageRoot,
  isIntrinsicRootRecord,
  isNamespaceOrSystemDescriptorRoot,
  isProjectOrBranchIntrinsicRoot,
  isSmalltalkIntrinsicRoot,
  isVersionedSystemShape,
} from '../src/graph/root-policy.js';
import {objectRef} from '../src/value/index.js';

// The contract of the graph's intrinsic-root policy (bead lagrange-images-z0jr). Each current rule
// is written out here one row at a time, independently of the module's own tables. Deleting or
// narrowing any id, prefix, role, protocol or Shape in `src/graph/root-policy.js` therefore turns
// that rule's row red. That is a retention decision, not a refactor: GC would stop keeping those
// records. Each positive row fires exactly one named rule, so a rule that moves into the wrong
// predicate also turns red.

const IMAGE = 'img';
const ROOT_ID = 'app/root';

function object(id, {shape = 'shape/plain', metadata = {}} = {}) {
  return {kind: 'object', id, imageId: IMAGE, shape: objectRef(IMAGE, shape), behavior: null, slots: {}, metadata};
}

function shape(id) {
  return {kind: 'shape', id, imageId: IMAGE, slots: [], metadata: {}};
}

const RULES = Object.freeze({
  designated: (record) => isDesignatedImageRoot(record, ROOT_ID),
  'system-shape': isVersionedSystemShape,
  smalltalk: isSmalltalkIntrinsicRoot,
  'namespace-or-system': isNamespaceOrSystemDescriptorRoot,
  'project-or-branch': isProjectOrBranchIntrinsicRoot,
});

// [rule, record]: every record here is an intrinsic root by that rule and by no other.
const POSITIVE = [
  ['designated', object(ROOT_ID)],

  ['system-shape', shape('smalltalk/point-shape')],
  ['system-shape', shape('lagrange-project/custom')],
  ['system-shape', shape('lagrange-project-installation/snapshot')],
  ['system-shape', shape('my-language/widget/v12')],

  ...[
    'smalltalk-kernel/v1',
    'smalltalk/kernel',
    'smalltalk-global-namespace/v1',
    'smalltalk/globals',
    'smalltalk-block-protocol/v1',
    'smalltalk/block-protocol',
    'smalltalk-block-unwind/v1',
    'smalltalk/block-unwind',
    'smalltalk/symbol-table',
    'smalltalk/subclasses',
    'smalltalk/symbol/foo:bar:',
    'smalltalk/char/97',
  ].map((id) => ['smalltalk', object(id)]),
  ...['behavior', 'singleton', 'class-state', 'subclass-registry', 'kernel-primitive']
    .map((role) => ['smalltalk', object(`st-role/${role}`, {metadata: {smalltalk: role}})]),
  ...[
    'smalltalk-kernel/v1',
    'smalltalk-kernel-protocol/v1',
    'smalltalk-global-namespace/v1',
    'smalltalk-block-protocol/v1',
    'smalltalk-block-unwind/v1',
    'smalltalk-block-unwind-protocol/v1',
  ].map((protocol) => ['smalltalk', object(`st-protocol/${protocol}`, {metadata: {protocol}})]),
  ['smalltalk', object('st-namespace/a', {shape: 'smalltalk/global-namespace-shape/v2'})],
  ['smalltalk', object('st-namespace/b', {shape: 'smalltalk/global-namespace-shape/v1'})],

  ['namespace-or-system', object('common-lisp/namespace/v1')],
  ['namespace-or-system', object('any-language/namespace/v1')],
  ['namespace-or-system', object('cl/sentinel', {metadata: {commonLisp: 'sentinel'}})],
  ['namespace-or-system', object('cl/system', {metadata: {commonLisp: 'defsystem', systemName: 'app'}})],
  ['namespace-or-system', object('other/sentinel', {metadata: {anyField: 'sentinel'}})],

  ['project-or-branch', object('lagrange-project/none/v1')],
  ['project-or-branch', object('lagrange-branch/head/main')],
  ['project-or-branch', object('lagrange-project-installation/app/head')],
  ['project-or-branch', object('project/app', {shape: 'lagrange-project/project/v1'})],
  ['project-or-branch', object('installation/app', {shape: 'lagrange-project-installation/head-shape/v1'})],
  ['project-or-branch', object('branch/main', {shape: 'lagrange-branch/head-shape/v1'})],
  ['project-or-branch', object('working/app', {metadata: {project: 'working-state'}})],
  ['project-or-branch', object('branch-meta/main', {metadata: {branch: 'head'}})],
];

// Near misses: records no rule keeps.
const NEGATIVE = [
  object('app/other-root'),
  shape('widget-v1'),
  shape('my-language/widget/v'),
  shape('my-language/widget/v1-beta'),
  object('my-language/widget/v1'),
  object('smalltalk/symbol'),
  object('smalltalk/kernel2'),
  object('smalltalk/class/Point'),
  object('st-role/method-dictionary', {metadata: {smalltalk: 'method-dictionary'}}),
  object('st-role/class', {metadata: {smalltalk: 'class'}}),
  object('st-protocol/v2', {metadata: {protocol: 'smalltalk-kernel/v2'}}),
  object('st-namespace/v3', {shape: 'smalltalk/global-namespace-shape/v3'}),
  object('common-lisp/namespace/v2'),
  object('cl/case', {metadata: {commonLisp: 'Sentinel'}}),
  object('cl/nested', {metadata: {commonLisp: ['sentinel']}}),
  object('lagrange-project/member/core'),
  object('lagrange-project-installation/app/snapshot'),
  object('lagrange-branch/heads'),
  object('member/app/core', {shape: 'lagrange-project/member/v1'}),
  {kind: 'block', id: 'block/branch-meta', imageId: IMAGE, metadata: {branch: 'head'}},
];

test('root policy: every current intrinsic-root rule keeps its records, each through its own named rule', () => {
  for (const [rule, record] of POSITIVE) {
    const firing = Object.entries(RULES).filter(([, predicate]) => predicate(record)).map(([name]) => name);
    assert.deepEqual(firing, [rule], `${record.id} is kept by exactly the ${rule} rule`);
    assert.equal(isIntrinsicRootRecord(record, {imageRootObjectId: ROOT_ID}), true, `${record.id} is an intrinsic root`);
  }
});

test('root policy: near misses are not intrinsic roots', () => {
  for (const record of NEGATIVE) {
    for (const [name, predicate] of Object.entries(RULES)) {
      assert.equal(predicate(record), false, `${record.id} is not kept by the ${name} rule`);
    }
    assert.equal(isIntrinsicRootRecord(record, {imageRootObjectId: ROOT_ID}), false, `${record.id} is not an intrinsic root`);
  }
});

test('root policy: the designated Image root counts only when there is one', () => {
  assert.equal(isIntrinsicRootRecord(object(ROOT_ID)), false, 'no designated root by default');
  assert.equal(isIntrinsicRootRecord(object(ROOT_ID), {imageRootObjectId: null}), false);
  assert.equal(isIntrinsicRootRecord(object(ROOT_ID), {imageRootObjectId: ''}), false);
  assert.equal(isIntrinsicRootRecord(object(ROOT_ID), {imageRootObjectId: 'app/other'}), false);
  assert.equal(isIntrinsicRootRecord(shape(ROOT_ID), {imageRootObjectId: ROOT_ID}), true, 'whatever the record kind');
});

test('root policy: preserveSystemShapes gates only the versioned system Shape rule', () => {
  const versioned = shape('my-language/widget/v1');
  assert.equal(isIntrinsicRootRecord(versioned), true, 'preserved by default');
  assert.equal(isIntrinsicRootRecord(versioned, {preserveSystemShapes: false}), false);
  assert.equal(isIntrinsicRootRecord(shape('smalltalk/kernel'), {preserveSystemShapes: false}), true,
    'a kernel id is a Smalltalk root whatever its kind');
  assert.equal(isIntrinsicRootRecord(shape('common-lisp/namespace/v1'), {preserveSystemShapes: false}), true);
  assert.equal(isIntrinsicRootRecord(object('project/x', {shape: 'lagrange-project/project/v1'}), {preserveSystemShapes: false}), true);
});

test('root policy: a value that is not a record with a non-empty text id is never a root', () => {
  for (const value of [null, undefined, 'smalltalk/kernel', 7, {}, {id: ''}, {id: 7}, {kind: 'object', metadata: {smalltalk: 'behavior'}}]) {
    assert.equal(isIntrinsicRootRecord(value, {imageRootObjectId: ROOT_ID}), false);
    for (const predicate of Object.values(RULES)) assert.equal(predicate(value), false);
  }
});

test('root policy: reachability discovers exactly these default roots in an Image', () => {
  const records = [...POSITIVE.map(([, record]) => record), ...NEGATIVE.filter((record) => record.kind !== 'block')];
  const roots = discoverDefaultImageRoots(records, {imageId: IMAGE, imageRootObjectId: ROOT_ID});
  const expected = POSITIVE.map(([, record]) => record.id).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(roots, expected);
  const withoutShapes = discoverDefaultImageRoots(records, {imageId: IMAGE, imageRootObjectId: ROOT_ID, preserveSystemShapes: false});
  assert.deepEqual(withoutShapes, expected.filter((id) => !POSITIVE.some(([rule, record]) => rule === 'system-shape' && record.id === id)));
});
