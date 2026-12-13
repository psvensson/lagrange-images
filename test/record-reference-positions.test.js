import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBlockRecord,
  createCodeArtifactRecord,
  createLexicalEnvironmentRecord,
  createObjectRecord,
  createShapeRecord,
  integerValue,
  objectRef,
  pinnedRef,
  textValue,
} from '../src/runtime.js';
import {
  addedReferencesOfRecord,
  positionedReferencesOfRecord,
  referencesOfRecord,
} from '../src/graph/references.js';

// The references owner (`src/graph/references.js`) enumerates a record's references with the
// structural position that holds each, and says which references a write adds. The authorized
// file-projection import demands `object/edge-write` for exactly those (ADR 0110).

const IMG = 'img';
const ref = (id) => objectRef(IMG, id);
const object = (fields = {}) => createObjectRecord({id: 'o', imageId: IMG, shape: ref('shape'), slots: {}, ...fields});
const artifact = (fields = {}) => createCodeArtifactRecord({id: 'a', imageId: IMG, representation: 'r/v0', content: textValue('c'), ...fields});
const environment = (fields = {}) => createLexicalEnvironmentRecord({id: 'e', imageId: IMG, bindings: {}, ...fields});
const block = (fields = {}) => createBlockRecord({id: 'b', imageId: IMG, code: ref('code'), ...fields});
const binding = (name, value) => ({name, value});
const dependency = (role, id) => ({role, artifact: ref(id)});

// One record of every kind, holding a reference at every position the kind has.
const EVERY_KIND = Object.freeze({
  shape: {
    record: createShapeRecord({id: 's', imageId: IMG, slots: [{id: 'a', name: 'a'}]}),
    expected: [],
  },
  object: {
    record: object({
      behavior: ref('behavior'),
      // Inserted out of slot-id order: the enumeration goes by slot id.
      slots: {zeta: ref('z'), alpha: ref('a'), text: textValue('t')},
      indexed: [ref('i0'), integerValue(1), pinnedRef(IMG, 'i2', 7), ref('i0')],
    }),
    expected: [
      ['shape', 'shape'], ['behavior', 'behavior'], ['slot alpha', 'a'], ['slot zeta', 'z'],
      ['indexed', 'i0'], ['indexed', 'i2'], ['indexed', 'i0'],
    ],
  },
  'code-artifact': {
    record: artifact({
      content: ref('content'),
      dependencies: [dependency('component:x', 'd1'), dependency('component:x', 'd2'), dependency('test', 'd1')],
      derivedFrom: [ref('origin-b'), ref('origin-a')],
    }),
    expected: [
      ['content', 'content'], ['dependency component:x', 'd1'], ['dependency component:x', 'd2'], ['dependency test', 'd1'],
      ['derivedFrom', 'origin-b'], ['derivedFrom', 'origin-a'],
    ],
  },
  'lexical-environment': {
    record: environment({
      parent: ref('parent'),
      bindings: {
        'b-zeta': binding('z', ref('z')),
        'b-alpha': binding('a', ref('a')),
        'b-int': binding('i', integerValue(1)),
        'b-unbound': {name: 'u', unbound: true},
        'b-cell': {name: 'c', cell: true},
      },
    }),
    expected: [['parent', 'parent'], ['binding b-alpha', 'a'], ['binding b-zeta', 'z']],
  },
  block: {
    record: block({environment: ref('env')}),
    expected: [['code', 'code'], ['environment', 'env']],
  },
});
const labelled = (entries) => entries.map(({position, reference}) => [position.join(' '), reference.objectId]);

test('the positioned enumeration holds exactly the references of referencesOfRecord, in its order, for every record kind', () => {
  for (const [kind, {record, expected}] of Object.entries(EVERY_KIND)) {
    const positioned = positionedReferencesOfRecord(record);
    assert.deepEqual(positioned.map(({reference}) => reference), referencesOfRecord(record), `${kind}: same references, same order`);
    assert.deepEqual(labelled(positioned), expected, `${kind}: positions`);
  }
  assert.throws(() => positionedReferencesOfRecord({kind: 'unknown'}), /unknown record kind/);
  // Optional single positions are absent, not null.
  assert.deepEqual(labelled(positionedReferencesOfRecord(object())), [['shape', 'shape']]);
  assert.deepEqual(labelled(positionedReferencesOfRecord(block())), [['code', 'code']]);
  assert.deepEqual(labelled(positionedReferencesOfRecord(environment())), []);
});

test('a write adds every reference the stored record does not hold at the same position', () => {
  const added = (before, after) => labelled(addedReferencesOfRecord(before, after));

  // No stored record: every reference is added. The same record: none is.
  for (const [kind, {record, expected}] of Object.entries(EVERY_KIND)) {
    assert.deepEqual(added(null, record), expected, `${kind}: created`);
    assert.deepEqual(added(record, record), [], `${kind}: rewritten as it was`);
  }

  // Object: the same target at another position is an added edge.
  const held = object({slots: {peer: ref('t'), other: textValue('x')}});
  assert.deepEqual(added(held, object({behavior: ref('t'), slots: {peer: textValue('gone'), other: textValue('x')}})), [['behavior', 't']], 'slot to behavior');
  assert.deepEqual(added(held, object({slots: {peer: textValue('gone'), other: ref('t')}})), [['slot other', 't']], 'slot to another slot');
  assert.deepEqual(added(held, object({slots: {peer: textValue('gone'), other: textValue('x')}, indexed: [ref('t')]})), [['indexed', 't']], 'slot to the indexed part');
  assert.deepEqual(added(object({shape: ref('t'), slots: {}}), object({shape: ref('shape'), behavior: ref('t')})), [['shape', 'shape'], ['behavior', 't']], 'Shape to behavior');
  // A pinned reference is not the unpinned reference to the same object, nor another revision.
  assert.deepEqual(added(held, object({slots: {peer: pinnedRef(IMG, 't', 1), other: textValue('x')}})), [['slot peer', 't']], 'unpinned to pinned');
  assert.deepEqual(added(object({slots: {peer: pinnedRef(IMG, 't', 1)}}), object({slots: {peer: pinnedRef(IMG, 't', 2)}})), [['slot peer', 't']], 'another revision');
  // Another Image is another target.
  assert.deepEqual(added(held, object({slots: {peer: objectRef('elsewhere', 't'), other: textValue('x')}})), [['slot peer', 't']], 'another Image');

  // The indexed part is a multiset (ADR 0065): order does not matter, counts do.
  const list = (...ids) => object({indexed: ids.map(ref)});
  assert.deepEqual(added(list('a', 'b', 'c'), list('c', 'a', 'b')), [], 'reordered');
  assert.deepEqual(added(list('a', 'b', 'c'), list('b')), [], 'removed');
  assert.deepEqual(added(list('a', 'b'), list('b', 'x', 'a')), [['indexed', 'x']], 'one added');
  assert.deepEqual(added(list('a'), list('a', 'a')), [['indexed', 'a']], 'a second occurrence is added');
  assert.deepEqual(added(list('a', 'a'), list('a', 'a')), [], 'two held, two kept');

  // CodeArtifact: a dependency is held under its role; `derivedFrom` is a multiset.
  const built = artifact({dependencies: [dependency('component:x', 'd')], derivedFrom: [ref('o1'), ref('o2')]});
  assert.deepEqual(added(built, artifact({dependencies: [dependency('test', 'd')], derivedFrom: [ref('o2'), ref('o1')]})), [['dependency test', 'd']], 'another role');
  assert.deepEqual(added(built, artifact({dependencies: [dependency('component:x', 'd')], derivedFrom: [ref('o1'), ref('d')]})), [['derivedFrom', 'd']], 'dependency to origin');
  assert.deepEqual(added(built, artifact({content: ref('o1'), dependencies: [dependency('component:x', 'd')]})), [['content', 'o1']], 'origin to content');

  // LexicalEnvironment: parent and each binding are positions of their own.
  const scope = environment({parent: ref('p'), bindings: {'b-x': binding('x', ref('v')), 'b-u': {name: 'u', unbound: true}, 'b-c': {name: 'c', cell: true}}});
  assert.deepEqual(added(scope, environment({parent: ref('v'), bindings: {'b-x': binding('x', ref('p'))}})), [['parent', 'v'], ['binding b-x', 'p']], 'parent and binding swapped');
  assert.deepEqual(added(scope, environment({parent: ref('p'), bindings: {'b-y': binding('x', ref('v'))}})), [['binding b-y', 'v']], 'another binding id');
  assert.deepEqual(added(scope, environment({parent: ref('p'), bindings: {'b-x': binding('x', ref('v')), 'b-y': binding('y', ref('w'))}})), [['binding b-y', 'w']], 'a binding added');
  assert.deepEqual(added(scope, environment({parent: ref('p'), bindings: {'b-x': binding('x', ref('v')), 'b-u': binding('u', ref('w')), 'b-c': binding('c', ref('z'))}})), [['binding b-c', 'z'], ['binding b-u', 'w']], 'unbound and cell bindings replaced with references');

  // Block: code and environment are two positions.
  const closure = block({code: ref('c'), environment: ref('e')});
  assert.deepEqual(added(closure, block({code: ref('e'), environment: ref('c')})), [['code', 'e'], ['environment', 'c']], 'code and environment swapped');
  assert.deepEqual(added(block({code: ref('c')}), block({code: ref('c'), environment: ref('c')})), [['environment', 'c']], 'the code named as the environment too');
  assert.deepEqual(added(closure, block({code: ref('c2'), environment: ref('e')})), [['code', 'c2']], 'another code');

  // A record of another kind at the id holds nothing at the positions of the new record.
  assert.deepEqual(added(artifact({derivedFrom: [ref('code')]}), block()), [['code', 'code']], 'another kind was stored');
});
