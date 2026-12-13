import {assertSynchronousRequire, invokeRequireSynchronously} from '../authority/authority-service.js';
import {objectResource} from '../authority/object-resource.js';
import {referencesOfRecord} from '../graph/references.js';
import {getDefaultCryptoProvider} from '../support/default-crypto.js';
import {
  base64urlDecode,
  base64urlEncode,
  requireWellFormedText,
  utf8DecodeStrict,
  utf8EncodeStrict,
} from '../support/portable-bytes.js';
import {TupleMap, TupleSet} from '../support/tuple-map.js';
import {isPinnedRef} from '../value/index.js';
import {projectObjectId} from './working-state.js';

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
  assertSynchronousRequire(require, 'object authority check');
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
  for (const demand of demands) invokeRequireSynchronously(require, demand, 'object authority check');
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

// --- Reserved-identity ownership & single canonical record allocator (beads 0pw6, 1q19) ---
//
// Language-neutral structural namespace boundary: every owner-derived / reserved identity across
// the platform (Projects, installations, branches, toolchains, runtime transient refs, and every
// language subsystem) occupies a hierarchical `<owner>/<...>` namespace (containing `/`) or a
// runtime-reserved `~...` prefix (starting with `~`). Dynamically allocated record ids MUST be
// single opaque unnamespaced identifiers containing no `/` and not starting with `~`. Dynamic
// allocators refuse reserved ids statically before any storage read or write, without knowing any
// language or enumerating brittle prefix lists.
//
// ALLOCATION IS NOT CREATION AUTHORITY. `ownerAllocated: true` identifies trusted fresh identity
// allocation from the host-installed default crypto provider (trusted composition, fresh within
// the session, insert-only, safe static collision handling). Creation authority — whether the
// caller is permitted to create records of a given kind or representation — remains a separate
// admission check. Caller-supplied `crypto` NEVER acquires trusted allocator status.
function isReservedAllocatedRecordId(id) {
  return typeof id === 'string' && id.length > 0 && (id.includes('/') || id.startsWith('~'));
}

function assertUnreservedAllocatedRecordId(id, label = 'allocated record id') {
  requireWellFormedText(id, label);
  if (id.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  if (isReservedAllocatedRecordId(id)) {
    throw new TypeError(
      `${label} must be an unnamespaced opaque identifier (must not contain "/" or start with "~")`,
    );
  }
  return id;
}

// Safe static collision refusal for owner-allocated record ids (bead lagrange-images-1q19).
// Deliberately carries NO colliding id, NO collection, NO expected/actual version, and NO `cause`,
// so a collision on an owner-allocated id discloses nothing about any existing occupant.
class OwnerAllocationCollisionError extends Error {
  constructor() {
    super('owner-allocated record identity collided with an existing record');
    this.name = 'OwnerAllocationCollisionError';
  }
}

function translateOwnerAllocationCollision(error, allocator) {
  if (
    error?.name === 'VersionConflictError'
    && allocator
    && allocator.ownerAllocated === true
    && typeof error.key === 'string'
    && allocator.ownerAllocatedIds?.has(error.key)
  ) {
    return new OwnerAllocationCollisionError();
  }
  return error;
}

// THE single canonical record-id allocator for Project materialization and managed installation
// (beads lagrange-images-0pw6 and lagrange-images-1q19).
//
// Rules enforced by construction:
// 1. Trusted composition: `ownerAllocated` is true ONLY when the caller passed NO `crypto`
//    (`crypto === undefined || crypto === null`), resolving the host-installed default crypto
//    provider (`defaultCrypto ?? getDefaultCryptoProvider()`). Any caller-supplied `crypto` —
//    even one wrapping or equal to the default provider — produces `ownerAllocated: false`
//    (`callerSelected: true`).
// 2. Well-formed & unreserved: every minted id is non-empty well-formed Unicode text and MUST be
//    an unnamespaced opaque identifier (no `/` and no leading `~`).
// 3. Freshness: duplicate ids within one allocator session are refused statically.
// 4. Separate tracking: `allocatedIds`, `ownerAllocatedIds`, and `callerSelectedIds` record the
//    exact ids minted, enabling insert-only publication and safe static collision translation via
//    `translateOwnerAllocationCollision`.
// 5. Allocation alone is NOT creation authority; callers must enforce creation/write admission
//    separately.
function createCanonicalRecordAllocator({crypto, defaultCrypto, label = 'allocated record id'} = {}) {
  const callerSelected = crypto !== undefined && crypto !== null;
  const ownerAllocated = !callerSelected;
  const provider = callerSelected ? crypto : (defaultCrypto ?? getDefaultCryptoProvider());
  if (
    !provider
    || typeof provider !== 'object'
    || (typeof provider.uuid !== 'function' && typeof provider.randomUUID !== 'function')
  ) {
    throw new TypeError('crypto must provide uuid');
  }
  const rawUuid = typeof provider.uuid === 'function'
    ? () => provider.uuid()
    : () => provider.randomUUID();

  const allocatedIds = new Set();
  const ownerAllocatedIds = new Set();
  const callerSelectedIds = new Set();

  function mint(prefix = '') {
    if (typeof prefix !== 'string') {
      throw new TypeError(`${label} prefix must be a string`);
    }
    requireWellFormedText(prefix, `${label} prefix`);
    const raw = rawUuid();
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new TypeError(`${label} must be a non-empty string`);
    }
    requireWellFormedText(raw, label);
    const id = `${prefix}${raw}`;
    assertUnreservedAllocatedRecordId(id, label);
    if (allocatedIds.has(id)) {
      throw new TypeError(`${label} must be fresh: duplicate allocated record id`);
    }
    allocatedIds.add(id);
    if (ownerAllocated) {
      ownerAllocatedIds.add(id);
    } else {
      callerSelectedIds.add(id);
    }
    return id;
  }

  function mintUuid() {
    return mint('');
  }

  const wrappedCrypto = Object.freeze({
    uuid: () => mint(''),
    randomUUID: () => mint(''),
    ...(typeof provider.sha256 === 'function' ? {sha256: (bytes) => provider.sha256(bytes)} : {}),
    ...(typeof provider.secureRandomBytes === 'function'
      ? {secureRandomBytes: (length) => provider.secureRandomBytes(length)}
      : {}),
    ...(typeof provider.aes256gcmEncrypt === 'function'
      ? {aes256gcmEncrypt: (input) => provider.aes256gcmEncrypt(input)}
      : {}),
    ...(typeof provider.aes256gcmDecrypt === 'function'
      ? {aes256gcmDecrypt: (input) => provider.aes256gcmDecrypt(input)}
      : {}),
  });

  return Object.freeze({
    ownerAllocated,
    callerSelected,
    allocatedIds,
    ownerAllocatedIds,
    callerSelectedIds,
    ownsAllocatedId: (id) => ownerAllocated && ownerAllocatedIds.has(id),
    mint,
    mintUuid,
    allocateRecordId: mint,
    crypto: wrappedCrypto,
  });
}

// --- Bounded heterogeneous Project materialization authority (beads wnxa, 1q19; ADR 0110) ---
//
// Creating durable records during a Project materialization is an authority distinct from
// identity allocation, destination `object/write`, graph-edge `object/edge-write`, and code
// execution. `project/materialize` scopes creation authority to `(imageId, projectId, kind)` for
// the closed vocabulary of durable record kinds — and to `(imageId, projectId, 'code-artifact',
// representation)` for CodeArtifacts so callers explicitly admit each CodeArtifact representation
// they allow to be materialized (without widening `object/write` on the Project or generalizing
// class-scoped `object/create`, and without granting execution authority).
//
// Resource encoding uses dot-separated strict base64url parts over strict UTF-8 (ADR 0108):
//   - 3 parts for `shape`, `object`, `lexical-environment`, `block`
//   - 4 parts for `code-artifact` (fourth part is `representation`)
// Because `imageResource` has 1 part and `objectResource` has 2 parts, and canonical base64url
// excludes `.`, the resource spaces are strictly injective and pairwise disjoint.
const PROJECT_MATERIALIZE_OPERATION = 'project/materialize';
const PROJECT_MATERIALIZE_RESOURCE_V0 = 'project-materialize-resource/v0';
const PROJECT_MATERIALIZE_RECORD_KINDS = Object.freeze([
  'shape',
  'object',
  'code-artifact',
  'lexical-environment',
  'block',
]);
const PROJECT_MATERIALIZE_KIND_SET = new Set(PROJECT_MATERIALIZE_RECORD_KINDS);
const MATERIALIZE_SEPARATOR = '.';

function requireNonEmptyText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function encodeMaterializePart(value, label) {
  return base64urlEncode(utf8EncodeStrict(requireNonEmptyText(value, label), label));
}

function decodeMaterializePart(part, label) {
  let text = null;
  try {
    const decoded = base64urlDecode(part);
    if (base64urlEncode(decoded) === part) text = utf8DecodeStrict(decoded);
  } catch {
    text = null;
  }
  if (text === null || text.length === 0) throw new TypeError(`invalid ${label}`);
  return text;
}

function assertMaterializeProjectId(projectId, label) {
  requireNonEmptyText(projectId, label);
  requireWellFormedText(projectId, label);
  // Single owner for the `/member/` Project-id confinement rule (`working-state.js`, bead ij3q).
  projectObjectId(projectId);
  return projectId;
}

function assertMaterializeRecordKind(kind) {
  if (typeof kind !== 'string' || !PROJECT_MATERIALIZE_KIND_SET.has(kind)) {
    throw new TypeError(
      `project materialize record kind must be one of ${PROJECT_MATERIALIZE_RECORD_KINDS.join(', ')}`,
    );
  }
  return kind;
}

function projectMaterializeResource(imageId, projectId, kind, options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('project materialize resource options must be a plain object');
  }
  for (const key of Object.keys(options)) {
    if (key !== 'representation') {
      throw new TypeError(`unknown project materialize resource option: ${key}`);
    }
  }
  const encodedImage = encodeMaterializePart(imageId, 'project materialize resource imageId');
  const encodedProject = encodeMaterializePart(
    assertMaterializeProjectId(projectId, 'project materialize resource projectId'),
    'project materialize resource projectId',
  );
  const validKind = assertMaterializeRecordKind(kind);
  const encodedKind = encodeMaterializePart(validKind, 'project materialize resource kind');
  if (validKind === 'code-artifact') {
    const encodedRepresentation = encodeMaterializePart(
      options.representation,
      'project materialize resource code-artifact representation',
    );
    return encodedImage
      + MATERIALIZE_SEPARATOR + encodedProject
      + MATERIALIZE_SEPARATOR + encodedKind
      + MATERIALIZE_SEPARATOR + encodedRepresentation;
  }
  if (options.representation !== undefined && options.representation !== null) {
    throw new TypeError(`project materialize resource for kind ${validKind} must not specify representation`);
  }
  return encodedImage + MATERIALIZE_SEPARATOR + encodedProject + MATERIALIZE_SEPARATOR + encodedKind;
}

function parseProjectMaterializeResource(resource) {
  const text = requireNonEmptyText(resource, 'project materialize resource');
  const parts = text.split(MATERIALIZE_SEPARATOR);
  if (parts.length !== 3 && parts.length !== 4) {
    throw new TypeError(`invalid ${PROJECT_MATERIALIZE_RESOURCE_V0}: ${resource}`);
  }
  const imageId = decodeMaterializePart(parts[0], `${PROJECT_MATERIALIZE_RESOURCE_V0} imageId`);
  const projectId = decodeMaterializePart(parts[1], `${PROJECT_MATERIALIZE_RESOURCE_V0} projectId`);
  assertMaterializeProjectId(projectId, `${PROJECT_MATERIALIZE_RESOURCE_V0} projectId`);
  const kind = decodeMaterializePart(parts[2], `${PROJECT_MATERIALIZE_RESOURCE_V0} kind`);
  assertMaterializeRecordKind(kind);
  if (kind === 'code-artifact') {
    if (parts.length !== 4) {
      throw new TypeError(`invalid ${PROJECT_MATERIALIZE_RESOURCE_V0}: code-artifact requires representation`);
    }
    const representation = decodeMaterializePart(parts[3], `${PROJECT_MATERIALIZE_RESOURCE_V0} representation`);
    return Object.freeze({imageId, projectId, kind, representation});
  }
  if (parts.length !== 3) {
    throw new TypeError(`invalid ${PROJECT_MATERIALIZE_RESOURCE_V0}: ${kind} must not include representation`);
  }
  return Object.freeze({imageId, projectId, kind, representation: null});
}

function requireProjectMaterializations(require, {imageId, projectId, entries} = {}) {
  assertSynchronousRequire(require, 'project materialization authority check');
  encodeMaterializePart(imageId, 'project materialize resource imageId');
  assertMaterializeProjectId(projectId, 'project materialize resource projectId');
  if (!Array.isArray(entries)) {
    throw new TypeError('project materialization entries must be an array');
  }
  const seen = new TupleSet(2);
  const distinct = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError('project materialization entry must be a plain object');
    }
    const kind = assertMaterializeRecordKind(entry.kind);
    const representation = kind === 'code-artifact' ? entry.representation : null;
    if (kind === 'code-artifact') {
      encodeMaterializePart(representation, 'project materialize resource code-artifact representation');
    } else if (entry.representation !== undefined && entry.representation !== null) {
      throw new TypeError(`project materialize entry for kind ${kind} must not specify representation`);
    }
    const dedupeRep = representation ?? '';
    if (seen.has([kind, dedupeRep])) continue;
    seen.add([kind, dedupeRep]);
    distinct.push({kind, representation});
  }
  distinct.sort((a, b) => compareText(a.kind, b.kind) || compareText(a.representation ?? '', b.representation ?? ''));
  // Build every resource name before issuing the first demand so any invalid identity refuses
  // the whole list with zero demands.
  const demands = distinct.map(({kind, representation}) => ({
    operation: PROJECT_MATERIALIZE_OPERATION,
    resource: projectMaterializeResource(
      imageId,
      projectId,
      kind,
      kind === 'code-artifact' ? {representation} : {},
    ),
  }));
  for (const demand of demands) {
    invokeRequireSynchronously(require, demand, 'project materialization authority check');
  }
}

export {
  OwnerAllocationCollisionError,
  PROJECT_MATERIALIZE_OPERATION,
  PROJECT_MATERIALIZE_RECORD_KINDS,
  PROJECT_MATERIALIZE_RESOURCE_V0,
  assertUnreservedAllocatedRecordId,
  createCanonicalRecordAllocator,
  isReservedAllocatedRecordId,
  observeRecordsInDemandRounds,
  parseProjectMaterializeResource,
  projectMaterializeResource,
  requireObjectsInCanonicalOrder,
  requireProjectMaterializations,
  translateOwnerAllocationCollision,
};
