import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

import {canonicalClone, canonicalJson, compareText} from '../src/graph/canonical-clone.js';
import {diffImageRecords, normalizeRecordForDiff} from '../src/graph/diff.js';
import {mergeImageRecords} from '../src/graph/merge.js';
import {integerValue, objectRef, textValue} from '../src/value/index.js';

// Graph diff and graph merge share one private canonicalization (bead lagrange-images-qoaw).
// These tests pin what it means, first directly and then through each operation that relies on
// it. If either operation stops using it, or if the shared rule changes, a named assertion below
// fails. They do not pin how a `__proto__` key is handled: that is the open defect
// lagrange-images-325e, which will be repaired here, in one place.

test('canonical clone: an absent field and an undefined field are the same; null, {} and [] are values', () => {
  assert.equal(canonicalJson({a: undefined}), canonicalJson({}));
  assert.equal(Object.hasOwn(canonicalClone({a: undefined, b: 1}), 'a'), false,
    'an undefined-valued key is left out of the copy, not kept with an undefined value');
  assert.equal(Object.hasOwn(canonicalClone({nested: {gone: undefined}}).nested, 'gone'), false,
    'the rule applies at every depth');

  const distinct = [{}, {a: null}, {a: {}}, {a: []}, {a: 0}, {a: ''}, {a: false}];
  const texts = distinct.map((value) => canonicalJson(value));
  assert.equal(new Set(texts).size, distinct.length, `each of these is a different structure: ${texts.join(' ')}`);
});

test('canonical clone: arrays keep their order and length; elements are canonicalized', () => {
  assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]), 'an array is a sequence, never a set');
  assert.equal(canonicalJson([{b: 1, a: 2}]), '[{"a":2,"b":1}]');
  const copy = canonicalClone([undefined, 1]);
  assert.equal(copy.length, 2, 'an undefined element keeps its position');
  assert.equal(canonicalJson([undefined]), '[null]');
});

test('canonical clone: keys are inserted in code-unit order', () => {
  assert.deepEqual(Object.keys(canonicalClone({b: 1, a: 2, B: 3, _: 4})), ['B', '_', 'a', 'b']);
  assert.equal(canonicalJson({b: 1, a: {d: 1, c: 2}}), '{"a":{"c":2,"d":1},"b":1}');
  assert.equal(canonicalJson({b: 1, a: 2}), canonicalJson({a: 2, b: 1}));
  // The engine itself lists integer-like own keys first, in numeric order, whatever order they
  // were inserted in. This is the canonical text today; a change to it changes every canonical
  // comparison, so it is pinned rather than assumed.
  assert.equal(canonicalJson({b: 1, 10: 2, 9: 3, B: 4}), '{"9":3,"10":2,"B":4,"b":1}');
  assert.equal(compareText('B', 'a'), -1);
  assert.equal(compareText('a', 'a'), 0);
  assert.equal(compareText('ab', 'a'), 1);
});

test('canonical clone: the copy is deeply frozen and the input is left alone', () => {
  const input = {b: [{y: 1, x: 2}], a: {c: 3}};
  const copy = canonicalClone(input);
  assert.notEqual(copy, input);
  assert.ok(Object.isFrozen(copy));
  assert.ok(Object.isFrozen(copy.a));
  assert.ok(Object.isFrozen(copy.b));
  assert.ok(Object.isFrozen(copy.b[0]));
  assert.equal(Object.isFrozen(input), false);
  assert.equal(Object.isFrozen(input.b[0]), false);
  assert.deepEqual(Object.keys(input.b[0]), ['y', 'x'], 'the input keeps its own key order');
  assert.equal(canonicalClone(null), null);
  assert.equal(canonicalClone(7), 7);
  assert.equal(canonicalClone('text'), 'text');
  assert.equal(canonicalClone(undefined), undefined);
});

test('canonical clone: names that exist on Object.prototype are ordinary keys', () => {
  const copy = canonicalClone({valueOf: 4, toString: 2, hasOwnProperty: 3, constructor: 1});
  for (const name of ['constructor', 'hasOwnProperty', 'toString', 'valueOf']) {
    assert.ok(Object.hasOwn(copy, name), `${name} is an own data property of the copy`);
  }
  assert.equal(canonicalJson(copy), '{"constructor":1,"hasOwnProperty":3,"toString":2,"valueOf":4}');
  assert.notEqual(canonicalJson({toString: 1}), canonicalJson({}));
});

test('canonical clone removes no field itself; normalizeRecordForDiff strips transient fields at the top level only', () => {
  const record = {
    id: 'obj/a',
    kind: 'object',
    _version: 3,
    createdAt: 't0',
    updatedAt: 't1',
    metadata: {createdAt: 'kept', _version: 'kept'},
  };
  assert.ok(Object.hasOwn(canonicalClone(record), '_version'));
  const normalized = normalizeRecordForDiff(record);
  assert.deepEqual(Object.keys(normalized), ['id', 'kind', 'metadata']);
  assert.deepEqual(normalized.metadata, {_version: 'kept', createdAt: 'kept'});
  assert.ok(Object.isFrozen(normalized.metadata));
});

function objectRecord(overrides = {}) {
  return {
    id: 'obj/o',
    imageId: 'app',
    kind: 'object',
    shape: objectRef('app', 'shape/s'),
    behavior: null,
    slots: {a: integerValue(1n), b: textValue('x')},
    indexed: [integerValue(1n), integerValue(2n)],
    metadata: {tag: 'v0'},
    ...overrides,
  };
}

// The same content written differently: keys in reverse order at every level, undefined-valued
// fields, and the three transient storage fields.
function sameContentWrittenDifferently() {
  return {
    metadata: {gone: undefined, tag: 'v0'},
    indexed: [integerValue(1n), integerValue(2n)],
    slots: {b: textValue('x'), a: integerValue(1n)},
    behavior: null,
    shape: objectRef('app', 'shape/s'),
    note: undefined,
    kind: 'object',
    imageId: 'app',
    id: 'obj/o',
    _version: 9,
    createdAt: 'then',
    updatedAt: 'now',
  };
}

test('graph diff uses the shared rule: order, undefined and transient fields are no change; null, empty and order of elements are', () => {
  const unchanged = diffImageRecords({fromRecords: [objectRecord()], toRecords: [sameContentWrittenDifferently()]});
  assert.equal(unchanged.identical, true);
  assert.equal(unchanged.unchangedCount, 1);

  const added = diffImageRecords({fromRecords: [], toRecords: [sameContentWrittenDifferently()]});
  assert.equal(Object.hasOwn(added.added[0].record, 'note'), false);
  assert.equal(Object.hasOwn(added.added[0].record.metadata, 'gone'), false,
    'a nested undefined field is not carried into the diff result');
  assert.deepEqual(Object.keys(added.added[0].record.slots), ['a', 'b']);
  assert.ok(Object.isFrozen(added.added[0].record.slots));

  const cases = [
    ['null is not absence', objectRecord({metadata: {tag: 'v0', extra: null}}), ['metadata']],
    ['an empty object is not absence', objectRecord({metadata: {tag: 'v0', extra: {}}}), ['metadata']],
    ['an empty array is not an empty object', objectRecord({metadata: {tag: 'v0', extra: []}}), ['metadata']],
    ['element order is content', objectRecord({indexed: [integerValue(2n), integerValue(1n)]}), ['indexed']],
    ['a nested timestamp is content', objectRecord({metadata: {tag: 'v0', updatedAt: 'x'}}), ['metadata']],
  ];
  for (const [label, after, fields] of cases) {
    const result = diffImageRecords({fromRecords: [objectRecord()], toRecords: [after]});
    assert.equal(result.modified.length, 1, label);
    assert.deepEqual(result.modified[0].changedFields, fields, label);
  }
  const emptyVsArray = diffImageRecords({
    fromRecords: [objectRecord({metadata: {tag: 'v0', extra: {}}})],
    toRecords: [objectRecord({metadata: {tag: 'v0', extra: []}})],
  });
  assert.deepEqual(emptyVsArray.modified[0].changedFields, ['metadata'], '{} and [] differ');
});

test('graph merge uses the same rule: a side that only rewrote a record differently is unchanged', () => {
  const right = objectRecord({slots: {a: integerValue(2n), b: textValue('x')}});
  const result = mergeImageRecords({
    baseRecords: [objectRecord()],
    leftRecords: [sameContentWrittenDifferently()],
    rightRecords: [right],
    baseImageId: 'app',
  });
  assert.equal(result.clean, true);
  assert.deepEqual(result.appliedChanges.map(({action}) => action), ['modified-right'],
    'key order, undefined and transient fields on the left are not a change, so the right edit wins outright');
  assert.deepEqual(result.mergedRecords[0].slots.a, integerValue(2n));

  const bothUnchanged = mergeImageRecords({
    baseRecords: [objectRecord()],
    leftRecords: [sameContentWrittenDifferently()],
    rightRecords: [sameContentWrittenDifferently()],
    baseImageId: 'app',
  });
  assert.equal(bothUnchanged.unchangedCount, 1);
  assert.equal(bothUnchanged.appliedChanges.length, 0);
});

test('graph merge uses the same rule: null, empty values and element order are changes', () => {
  const reordered = mergeImageRecords({
    baseRecords: [objectRecord()],
    leftRecords: [objectRecord({indexed: [integerValue(2n), integerValue(1n)]})],
    rightRecords: [objectRecord()],
    baseImageId: 'app',
  });
  assert.deepEqual(reordered.appliedChanges.map(({action}) => action), ['modified-left']);
  assert.deepEqual(reordered.mergedRecords[0].indexed, [integerValue(2n), integerValue(1n)]);

  // Both sides change different parts, so the per-field three-way merge runs.
  const merged = mergeImageRecords({
    baseRecords: [objectRecord()],
    leftRecords: [objectRecord({metadata: {tag: 'v0', extra: null, gone: undefined}})],
    rightRecords: [objectRecord({slots: {a: integerValue(5n), b: textValue('x')}})],
    baseImageId: 'app',
  });
  assert.equal(merged.clean, true);
  assert.deepEqual(merged.appliedChanges.map(({action}) => action), ['merged-object']);
  const record = merged.mergedRecords[0];
  assert.deepEqual(record.slots.a, integerValue(5n));
  assert.equal(Object.hasOwn(record.metadata, 'extra'), true, 'a null written on one side is kept as a value');
  assert.equal(record.metadata.extra, null);
  assert.equal(Object.hasOwn(record.metadata, 'gone'), false, 'an undefined written on one side is absence');
  assert.deepEqual(Object.keys(record), [...Object.keys(record)].sort(compareText), 'the merged record is canonical');
  assert.ok(Object.isFrozen(record) && Object.isFrozen(record.metadata));

  const emptyBoth = mergeImageRecords({
    baseRecords: [objectRecord()],
    leftRecords: [objectRecord({metadata: {tag: 'v0', extra: {}}})],
    rightRecords: [objectRecord({metadata: {tag: 'v0', extra: []}})],
    baseImageId: 'app',
  });
  assert.equal(emptyBoth.clean, false, '{} on one side and [] on the other is a conflict, not an agreement');
  assert.deepEqual(emptyBoth.conflicts[0].metadataConflicts.map(({key}) => key), ['extra']);
});

test('graph diff and graph merge keep no canonicalization of their own and do not publish the shared one', async () => {
  for (const file of ['diff.js', 'merge.js']) {
    const source = await readFile(new URL(`../src/graph/${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /function (canonicalClone|canonicalJson|compareText)\b/,
      `src/graph/${file} must use the shared canonicalization, not a copy of it`);
    assert.match(source, /from '\.\/canonical-clone\.js'/);
  }
  const graph = await import('../src/graph/index.js');
  for (const name of ['canonicalClone', 'canonicalJson', 'compareText']) {
    assert.equal(Object.hasOwn(graph, name), false, `${name} is private to the graph diff and merge owner`);
  }
});
