import {objectResource} from '../authority/object-resource.js';
import {referencesOfRecord} from '../graph/references.js';
import {getDefaultCryptoProvider} from '../support/default-crypto.js';
import {TupleMap, TupleSet} from '../support/tuple-map.js';
import {isPinnedRef} from '../value/index.js';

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

// Read records in demand rounds: the rule of ADR 0104 and ADR 0106, and the one helper the
// authorized export, the authorized import and the managed upgrade share.
//
// A round is a set of distinct (imageId, objectId) that have not been observed yet. `demandRead`
// gets the whole round before any record of it is read. Each record is demanded once and read
// once, through `read` (by default `images.getRecord`).
//
// The call first walks the closure of `targets`: every record reachable from them through
// non-pinned references (`referencesOfRecord`), round by round. It returns:
//   - `getRecord`, which serves the observed records and nothing else. `refuse` is called for any
//     other read and must throw, so a consumer reading through it cannot traverse a graph that
//     differs from the one that was authorized.
//   - `observe(identities)`, which observes the given identities as one more round.
//   - `observeClosure(targets)`, which walks one more closure. A record an earlier round observed
//     is not demanded again, but its references are still followed, so the records it leads to
//     arrive as a round.
async function observeRecordsInDemandRounds({
  images,
  read = (imageId, objectId) => images.getRecord(imageId, objectId),
  targets = [],
  demandRead,
  refuse,
}) {
  const observed = new TupleMap(2);
  async function observe(identities) {
    const round = [];
    const inRound = new TupleSet(2);
    for (const {imageId, objectId} of identities) {
      if (observed.has([imageId, objectId]) || inRound.has([imageId, objectId])) continue;
      inRound.add([imageId, objectId]);
      round.push({imageId, objectId});
    }
    demandRead(round);
    for (const {imageId, objectId} of round) {
      // eslint-disable-next-line no-await-in-loop
      observed.set([imageId, objectId], (await read(imageId, objectId)) ?? null);
    }
  }
  async function observeClosure(from) {
    const followed = new TupleSet(2);
    let frontier = from;
    while (frontier.length > 0) {
      // eslint-disable-next-line no-await-in-loop
      await observe(frontier);
      const next = [];
      for (const {imageId, objectId} of frontier) {
        if (followed.has([imageId, objectId])) continue;
        followed.add([imageId, objectId]);
        const record = observed.get([imageId, objectId]);
        if (!record) continue;
        for (const reference of referencesOfRecord(record)) {
          if (!isPinnedRef(reference)) next.push(reference);
        }
      }
      frontier = next;
    }
  }
  await observeClosure(targets);
  return Object.freeze({
    async getRecord(imageId, objectId) {
      if (!observed.has([imageId, objectId])) refuse(imageId, objectId);
      return observed.get([imageId, objectId]);
    },
    observe,
    observeClosure,
  });
}

// Allocate the id of a record an authorized seam is about to create, and say who selected it
// (ADR 0110). This is the one place that decides "owner-allocated or caller-selected".
//
// `ownerAllocated` is true only for an id made from a UUID of the installed default provider, with
// no `crypto` passed. A `crypto` the seam was given is its caller's, whatever object it is, the
// default provider's own object included: its `uuid()` returns what that caller wants, so an id
// made from it is caller-selected and is demanded like an id the caller wrote in its input.
//
// A seam may leave an owner-allocated id out of its demands only if all four hold:
//   (a) trusted composition: the UUID came from `getDefaultCryptoProvider()`, the provider the
//       host installed. Decided here.
//   (b) fresh: the UUID is drawn now, for this record. `idOf` may put seam text around it (a
//       prefix from the caller's input, say); nothing the caller passes fixes the UUID itself.
//       Decided here.
//   (c) insert-only: the seam creates the record at the id and never updates a record there.
//   (d) safe collision handling: if a record already sits at the id, the seam fails closed,
//       overwrites nothing and says nothing about the occupant.
// (c) and (d) are the seam's to keep.
function allocateRecordId({crypto, idOf = (uuid) => uuid} = {}) {
  if (crypto === undefined || crypto === null) {
    return Object.freeze({id: idOf(getDefaultCryptoProvider().uuid()), ownerAllocated: true});
  }
  return Object.freeze({id: idOf(crypto.uuid()), ownerAllocated: false});
}

export {allocateRecordId, observeRecordsInDemandRounds, requireObjectsInCanonicalOrder};
