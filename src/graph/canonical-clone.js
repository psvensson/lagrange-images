// The one recursive canonicalization that graph diff and graph merge use to copy and compare
// records (bead lagrange-images-qoaw). It belongs to the graph diff, merge & branch owner and is
// private to it: neither `src/graph/index.js` nor a package root re-exports it. `diff.js` still
// owns diffing and `merge.js` still owns merging. This module decides only what counts as "the
// same structure" for both of them, so the two cannot drift apart.
//
// Semantics, pinned by `test/graph-canonical-clone.test.js`:
// - A primitive or `null` is returned as it is.
// - An array keeps its length and element order. Each element is canonicalized and the copy is
//   frozen.
// - Any other object becomes a new frozen plain object with its own enumerable string keys,
//   inserted in code-unit order (`compareText`), each value canonicalized. A key whose value is
//   `undefined` is left out, so an absent field and an `undefined` field are the same. `null`, `{}`
//   and `[]` are each a value of their own. (JSON output lists integer-like keys first in numeric
//   order, because the engine orders an object's own keys that way whatever the insertion order.)
// - The input is never mutated or frozen. No other field is removed: the transient storage
//   fields are stripped from a record's top level by `normalizeRecordForDiff`, not here.
//
// This is not the portable graph bundle's canonical form. That one produces durable identity
// bytes under its own contract (`src/graph/bundle.js`, ADR 0074) and must not be replaced by this.

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => canonicalClone(item)));
  }
  const result = {};
  for (const key of Object.keys(value).sort(compareText)) {
    if (value[key] !== undefined) {
      result[key] = canonicalClone(value[key]);
    }
  }
  return Object.freeze(result);
}

function canonicalJson(value) {
  return JSON.stringify(canonicalClone(value));
}

export {canonicalClone, canonicalJson, compareText};
