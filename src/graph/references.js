import {referencesOfValue} from '../value/index.js';
import {assertObjectRecord, assertShapeRecord} from '../object/model.js';
import {assertBlockRecord, assertCodeArtifactRecord, assertLexicalEnvironmentRecord} from '../execution/model.js';

// Every reference `record` holds, one entry per occurrence, each with the structural position
// that holds it. This is the one traversal of a record's references: `referencesOfRecord` is its
// list of references, in the same order, so the two cannot differ.
//
// A position names the part of the record that holds the reference, as one or two strings:
//   object                ['shape'], ['behavior'], ['slot', <slot id>], ['indexed']
//   code-artifact         ['content'], ['dependency', <role>], ['derivedFrom']
//   lexical-environment   ['parent'], ['binding', <binding id>]
//   block                 ['code'], ['environment']
// A position can hold several references: the indexed part, the `derivedFrom` list, the
// dependencies of one role.
function positionedReferencesOfRecord(record) {
  const entries = [];
  const at = (position, references) => {
    const frozen = Object.freeze(position);
    for (const reference of references) entries.push({position: frozen, reference});
  };
  if (record?.kind === 'shape') {
    assertShapeRecord(record);
    return entries;
  }
  if (record?.kind === 'object') {
    assertObjectRecord(record);
    at(['shape'], [record.shape]);
    if (record.behavior) at(['behavior'], [record.behavior]);
    // Canonical edge order: slot edges are enumerated by stable slot id (code-unit order), never
    // by insertion order, so two semantically identical records built with opposite insertion
    // order yield the same edge sequence. Fixed structural edges (shape, behavior) keep their
    // semantic order first; the indexed part (an ordinary ordered array) retains its own order.
    for (const slotId of Object.keys(record.slots).sort()) at(['slot', slotId], referencesOfValue(record.slots[slotId]));
    // ADR 0047: an indexed Value is just as much graph as a named-slot Value. Omitting this walk
    // would make a ref durable and readable while invisible to every graph operation built here.
    for (const value of record.indexed ?? []) at(['indexed'], referencesOfValue(value));
    return entries;
  }
  if (record?.kind === 'code-artifact') {
    assertCodeArtifactRecord(record);
    at(['content'], referencesOfValue(record.content));
    for (const {role, artifact} of record.dependencies ?? []) at(['dependency', role], [artifact]);
    at(['derivedFrom'], record.derivedFrom);
    return entries;
  }
  if (record?.kind === 'lexical-environment') {
    assertLexicalEnvironmentRecord(record);
    if (record.parent) at(['parent'], [record.parent]);
    // Canonical edge order: binding edges are enumerated by stable binding id (code-unit order),
    // never by insertion order. `parent` (a fixed structural edge) keeps its semantic position
    // first. Note a binding may be {value} | {unbound} | {cell}; only `value` carries a ref.
    for (const bindingId of Object.keys(record.bindings).sort()) {
      const binding = record.bindings[bindingId];
      if (Object.hasOwn(binding, 'value')) {
        at(['binding', bindingId], referencesOfValue(binding.value));
      }
    }
    return entries;
  }
  if (record?.kind === 'block') {
    assertBlockRecord(record);
    at(['code'], [record.code]);
    if (record.environment) at(['environment'], [record.environment]);
    return entries;
  }
  throw new TypeError(`unknown record kind: ${record?.kind ?? 'missing'}`);
}

function referencesOfRecord(record) {
  return positionedReferencesOfRecord(record).map(({reference}) => reference);
}

const samePosition = (left, right) => left.length === right.length && left.every((part, index) => part === right[index]);
const sameReference = (left, right) => left.kind === right.kind
  && left.imageId === right.imageId && left.objectId === right.objectId
  && (left.revision ?? null) === (right.revision ?? null);

// The references `after` holds that `before` does not already hold: the edges a write of `after`
// over `before` adds. `before` is the record stored at the id, or null when there is none.
//
// Identity is by structural position. A reference is already held only if `before` holds the same
// reference at the same position; the same target in another slot, or as the behavior where it
// was a slot value, is an added edge. Within one position the references are a multiset: each
// occurrence in `after` uses up one equal occurrence in `before`, and order inside the position
// does not matter. That is the rule of ADR 0065 for the indexed part (the mutation lane,
// `src/callable/image-mutation-binding.js`, matches new elements to old ones as a multiset and
// treats the unmatched ones as added), applied to every position that can hold more than one.
function addedReferencesOfRecord(before, after) {
  const held = before ? positionedReferencesOfRecord(before) : [];
  const used = new Array(held.length).fill(false);
  return positionedReferencesOfRecord(after).filter(({position, reference}) => {
    const match = held.findIndex((entry, index) => !used[index]
      && samePosition(entry.position, position) && sameReference(entry.reference, reference));
    if (match < 0) return true;
    used[match] = true;
    return false;
  });
}

// The references a write of `record` makes the Image service RESOLVE: its relational validation
// reads the record each of them names (an Object's Shape; a CodeArtifact's dependencies; a
// LexicalEnvironment's parent; a Block's code and environment). Every other reference a record
// holds (slots, indexed values, bindings, content, provenance) is stored without being followed.
// A caller that must know, before a write, which records the write will read gets them here
// (bead lagrange-images-36l5); `test/put-validation-authority.test.js` pins that the validation
// reads exactly these.
function resolvedReferencesOfRecord(record) {
  switch (record?.kind) {
    case 'shape':
      return [];
    case 'object':
      return record.shape ? [record.shape] : [];
    case 'code-artifact':
      return (Array.isArray(record.dependencies) ? record.dependencies : [])
        .map((dependency) => dependency?.artifact).filter(Boolean);
    case 'lexical-environment':
      return record.parent ? [record.parent] : [];
    case 'block':
      return [record.code, record.environment].filter(Boolean);
    default:
      throw new TypeError(`unknown record kind: ${record?.kind ?? 'missing'}`);
  }
}

export {addedReferencesOfRecord, positionedReferencesOfRecord, referencesOfRecord, resolvedReferencesOfRecord};
