import {objectResource} from '../authority/object-resource.js';
import {TupleSet} from '../support/tuple-map.js';

// Demand one operation on several image objects, for an authorized Project seam that reads more
// than one object (bead lagrange-images-8cc6).
//
// The caller passes structured {imageId, objectId} identities, never resource strings. An encoded
// resource is an opaque string with no imageId or objectId to compare. Each distinct
// (imageId, objectId) is demanded exactly once. A pair that differs in either part is two demands,
// so the same object id in two Images is two objects. Duplicates are found with a tuple set,
// because no separator is safe to join ids with. Demands go in canonical order over the raw ids,
// not over the encoded strings. The caller makes every demand before its first image read, so a
// refused caller learns nothing about what exists.

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function requireObjectsInCanonicalOrder(require, operation, identities) {
  const seen = new TupleSet(2);
  const distinct = [];
  for (const {imageId, objectId} of identities) {
    if (seen.has([imageId, objectId])) continue;
    seen.add([imageId, objectId]);
    distinct.push({imageId, objectId});
  }
  distinct.sort((a, b) => compareText(a.imageId, b.imageId) || compareText(a.objectId, b.objectId));
  // Every name is built before the first demand, so an identity that cannot be named (ADR 0108)
  // refuses the whole list before anything is demanded.
  const demands = distinct.map(({imageId, objectId}) => ({operation, resource: objectResource(imageId, objectId)}));
  for (const demand of demands) require(demand);
}

export {requireObjectsInCanonicalOrder};
