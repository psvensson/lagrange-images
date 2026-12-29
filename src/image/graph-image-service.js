import {uuid as randomUUID} from '../support/default-crypto.js';
import {
  BackendContractError,
  PUBLICATION_NON_COMMIT_SETTLEMENT,
  StreamRevisionConflictError,
  VersionConflictError,
  assertAppendRevision,
  assertBackend,
  assertBackendTransaction,
} from '../backend/backend-contract.js';
import {ObjectLocator, RELOCATED_RECORD_KIND, SWEPT_RECORD_KIND} from '../graph/locator.js';
import {requireWellFormedText} from '../support/portable-bytes.js';
import {RemoteRecordResolver} from '../graph/remote-resolution.js';
import {referencesOfRecord} from '../graph/references.js';
import {assertObjectMatchesShape, createObjectRecord, createShapeRecord, normalizeMetadata} from '../object/index.js';
import {
  assertLexicalEnvironmentLayoutCompatible,
  createBlockRecord,
  createCodeArtifactRecord,
  createLexicalEnvironmentRecord,
} from '../execution/model.js';
import {objectRef} from '../value/scalars.js';
import {findTransientRefs, isTransientObjectId} from '../value/transient-ref.js';
import {IMAGE_COLLECTION, history, records, snapshots} from './storage-layout.js';

function assertAllowedFields(input, allowed, label) {
  const extra = Object.keys(input).filter((key) => !allowed.has(key));
  if (extra.length) throw new TypeError(`unknown ${label} fields: ${extra.join(', ')}`);
}

// ADR 0052 decision 5b. Every durable write in this service funnels through here, which is why the
// guard lives here rather than in each `put*`: one seam, so a record kind added later is covered
// without anyone remembering to cover it.
//
// Two refusals, and they are different failures with different scopes.
//
// A reserved *id* would create a durable record that arena-first resolution could later shadow,
// which decision 5c forbids outright. That check applies only where the key *is* an object id — the
// per-image record collection. ADR 0052 reserves the namespace for REF `objectId` specifically, not
// for every storage key, so an image may legitimately be named anything at all; an image id is not
// an object id and never appears as one in a REF.
//
// A reserved *ref* would persist a pointer to something that dies with the arena — a dangling
// reference the moment the execution ends. That applies to every durable value, image records
// included, because a transient ref is just as dangling wherever it is stored.
//
// Neither should ever fire in correct operation: the central promotion operation runs first and
// rewrites transient refs. This is the proof that it did, not the mechanism that does it.
function assertNoTransientIdentity(collection, key, value, {keyIsObjectId}) {
  if (keyIsObjectId && isTransientObjectId(key)) {
    throw new TypeError(
      `cannot write a durable record at the runtime-reserved transient id ${key} in ${collection}`,
    );
  }
  const embedded = findTransientRefs(value);
  if (embedded.length > 0) {
    const {imageId, objectId} = embedded[0];
    throw new TypeError(
      `cannot write a durable record embedding the unpromoted transient reference `
      + `${imageId}/${objectId}; it must be promoted first`,
    );
  }
}

const isLiveRecord = (entry) =>
  Boolean(entry) && entry.kind !== RELOCATED_RECORD_KIND && entry.kind !== SWEPT_RECORD_KIND;

// The ONE owner of "a commit that decides under the Image's history head" (proposed ADR 0119).
// Every transaction that changes an Image advances that Image's history head. This one advances
// it FIRST, through the backend's one operation for it (`appendAfter`), and only then does `body`
// run: so whatever `body` reads of this Image is read after every commit that came before this
// one, and no other commit to the Image can come between those reads and this commit.
//
// `body({transaction, reads, decide})` stages the writes and answers `{result, events}`, the
// history events of what it stored, in order and at least one. `reads.get`, `reads.live` and
// `reads.dependency` read
// through the transaction. A check whose answer the commit depends on runs inside `decide`: what
// it throws is this commit's REFUSAL, unless it is the failure of a read, which is never a
// verdict about what is stored.
//
// A refusal is the caller's answer only where it is established that nothing was committed: the
// backend rejected with the refusal itself, or it confirms a completed rollback
// (`nonCommitSettlement`, ADR 0109). Otherwise the backend's own rejection stands, and with it
// what it says of the outcome. Nothing is run again here (ADR 0105).
async function commitUnderHead(backend, stream, body) {
  let refusal = null;
  try {
    return await backend.transaction(async (candidate) => {
      const transaction = assertBackendTransaction(candidate);
      if (typeof transaction.appendAfter !== 'function') {
        throw new BackendContractError('a commit under the history head requires the backend operation appendAfter');
      }
      let failedRead = null;
      const get = async (collection, key) => {
        try {
          return await transaction.get(collection, key);
        } catch (error) {
          failedRead = error;
          throw error;
        }
      };
      const reads = Object.freeze({
        get,
        // The live record a reference names, in its Image's home collection, or null.
        live: async (ref) => {
          const entry = await get(records(ref.imageId), ref.objectId);
          return isLiveRecord(entry) ? entry : null;
        },
        // The same, for a record a check DEPENDS on. A forwarding marker says the record lives on
        // another node. That is not an absence, and this transaction cannot read it there: the
        // write is refused for what it is, unsupported peer topology, never as "not found".
        dependency: async (ref) => {
          const entry = await get(records(ref.imageId), ref.objectId);
          if (entry?.kind === RELOCATED_RECORD_KIND) {
            throw new TypeError(
              `${ref.imageId}/${ref.objectId} lives on another node: a commit under the history head `
              + 'decides only what its own backend stores (peer topology is not supported here)',
            );
          }
          return isLiveRecord(entry) ? entry : null;
        },
      });
      const decide = async (check) => {
        try {
          return await check();
        } catch (error) {
          if (error !== failedRead) refusal = error;
          throw error;
        }
      };
      let staged = null;
      await transaction.appendAfter(stream, async () => {
        staged = await body({transaction, reads, decide});
        if (!Array.isArray(staged?.events) || staged.events.length === 0) {
          throw new BackendContractError('a commit under the history head stores at least one event');
        }
        return staged.events[0];
      });
      // The head is this transaction's from the first statement on, so these follow it directly.
      for (const event of staged.events.slice(1)) await transaction.appendAfter(stream, () => event);
      return staged.result;
    });
  } catch (error) {
    if (refusal !== null && error !== refusal
      && backend.nonCommitSettlement?.(error) === PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK) {
      throw refusal;
    }
    throw error;
  }
}

// One record and its history event, under the head. In order: `occupant`, what is stored at the
// record's own id where a check needs it; the put, at the version the CALLER expected, never one
// read here, so a write that states a version is refused for its version first; `check`, the
// checks this write made before its transaction, made again on what the transaction reads; the
// event, built from the stored record.
async function putWithHistory(backend, {
  collection,
  key,
  value,
  expectedVersion,
  stream,
  event,
  // True where `key` is a graph object id, which is the only place ADR 0052's reserved namespace
  // applies. Default false so a new caller has to say so deliberately rather than inherit a
  // restriction on whatever its keys happen to mean.
  keyIsObjectId = false,
  occupant = null,
  check = null,
}) {
  assertNoTransientIdentity(collection, key, value, {keyIsObjectId});
  return await commitUnderHead(backend, stream, async ({transaction, reads, decide}) => {
    const existing = occupant ? await occupant(reads) : null;
    const stored = await transaction.put(collection, key, value, {expectedVersion});
    if (check) await decide(() => check(reads, existing));
    return {result: stored, events: [event(stored)]};
  });
}

// `validateCandidateRecord`'s resolver over what a transaction reads. `overlay` holds what the
// same transaction leaves at ids it writes itself.
function resolverUnderHead(reads, imageId = null, overlay = null) {
  const resolve = async (ref) => {
    if (overlay && ref.imageId === imageId && overlay.has(ref.objectId)) return overlay.get(ref.objectId);
    return await reads.dependency(ref);
  };
  return {resolve, resolveKind: async (ref) => (await resolve(ref))?.kind ?? null};
}

async function writeRecordWithResidency(service, imageId, record, {expectedVersion, at}) {
  if (
    typeof service.locator?.hasPeers === 'function' &&
    service.locator.hasPeers() &&
    typeof service.remoteResolution?.writeRecordAt === 'function'
  ) {
    assertNoTransientIdentity(records(imageId), record.id, record, {keyIsObjectId: true});
    const ref = objectRef(imageId, record.id);
    const residency = await service.locator.locate(ref);
    if (!residency) throw new TypeError(`image not found: ${imageId}`);
    return await service.remoteResolution.writeRecordAt(ref, residency, {
      value: record,
      expectedVersion,
      stream: history(imageId),
      event: (saved) => putEventForRecord(saved, at),
    });
  }
  return await putWithHistory(service.backend, {
    collection: records(imageId),
    keyIsObjectId: true,
    key: record.id,
    value: record,
    expectedVersion,
    stream: history(imageId),
    event: (saved) => putEventForRecord(saved, at),
    // What is stored at the record's own id, read before the put replaces it: the one check that
    // concerns it is an environment's layout.
    occupant: record.kind === 'lexical-environment'
      ? (reads) => reads.live(objectRef(imageId, record.id))
      : null,
    // The validation the caller ran, on what the transaction reads: an Object's Shape, a code
    // artifact's dependencies, an environment's parent and layout, a Block's code and environment.
    // References stored as identities (slots, indexed, behavior, content, derivedFrom, bindings)
    // are not read, so a forward reference stays legal (bead cp48 is not decided here). A
    // dependency in another Image is read too, but that Image's head is not this one's.
    check: async (reads, existing) => {
      await validateCandidateRecord(record, {...resolverUnderHead(reads), existing});
    },
  });
}
//
// ONE owner for "N durable records + N history events -> one backend transaction".
// Both the existing single-record put paths and the heterogeneous batch route
// through the SAME per-kind prepare/validate/event owners below, so the batch can
// never drift from the single-record semantics. The backend stays unaware of
// record kinds/image semantics.
//
// The per-kind history event. Single owner for the exact event payload each record
// kind emits; the single-record put methods and the batch share it, so no generic
// `record.put` event can ever be invented and ADR 0071 replay stays truthful.
function putEventForRecord(saved, at) {
  switch (saved.kind) {
    case 'shape':
      return {type: 'shape.put', at, shapeId: saved.id, shapeVersion: saved._version, shape: structuredClone(saved)};
    case 'object':
      return {type: 'object.put', at, objectId: saved.id, objectVersion: saved._version, object: structuredClone(saved)};
    case 'code-artifact':
      return {type: 'code-artifact.put', at, artifactId: saved.id, artifactVersion: saved._version, artifact: structuredClone(saved)};
    case 'lexical-environment':
      return {type: 'lexical-environment.put', at, environmentId: saved.id, environmentVersion: saved._version, environment: structuredClone(saved)};
    case 'block':
      return {type: 'block.put', at, blockId: saved.id, blockVersion: saved._version, block: structuredClone(saved)};
    default:
      throw new TypeError(`unknown record kind for history event: ${saved?.kind ?? 'missing'}`);
  }
}

// The ONE owner of "N record changes + N history events -> one backend transaction". Every
// multi-record write of this service commits here: `putObjects` (generic-object batch),
// `createRecords` / `createRecordsAtFrontier` (heterogeneous insert-only batch) and
// `publishRecordChangesAtFrontier` (mixed insert/update/remove publication, ADR 0109). There is
// exactly one place that pairs a per-record put with its history append inside a single
// transaction. A module-level function (not a private method) because the service is consumed
// through lane wrappers that cannot reach private receivers.
//
// A change is `{value, expectedVersion, event}`: the entry to store at `value.id`, the version the
// stored entry must have (0 for none; `undefined` leaves the put unconditional), and the history
// event built from the stored entry. With `expectedFrontier` every event is appended
// conditionally, the i-th at `expectedFrontier + i`, so the whole batch is published at that
// frontier or not at all. `onStage` is called once, before the first put is issued.
//
// `closedAtFrontier` is for a batch that depends on nothing outside this Image but immutable input.
// Every history event of the Image moves its frontier, so the conditional appends then compare
// everything the batch depends on with what the caller observed, and the backend may run the
// transaction again after an abort (ADR 0105). It is called at the start of every run, to check
// again what no frontier covers.
//
// Without `expectedFrontier` the batch commits under the head (`commitUnderHead`): every put first,
// each at its expected version, then `underHead(reads)`, the checks the batch made before its
// transaction made again on what the transaction reads, then the events.
async function commitRecordChanges(backend, imageId, changes, {expectedFrontier, onStage = null, closedAtFrontier = null, underHead = null} = {}) {
  if (expectedFrontier === undefined) {
    return await commitUnderHead(backend, history(imageId), async ({transaction, reads, decide}) => {
      const results = [];
      for (const {value, expectedVersion} of changes) {
        assertNoTransientIdentity(records(imageId), value.id, value, {keyIsObjectId: true});
        if (results.length === 0 && onStage) onStage();
        results.push(await transaction.put(records(imageId), value.id, value, {expectedVersion}));
      }
      if (underHead) await decide(() => underHead(reads));
      return {result: results, events: changes.map(({event}, index) => event(results[index]))};
    });
  }
  return await backend.transaction(async (candidate) => {
    const transaction = assertBackendTransaction(candidate);
    closedAtFrontier?.();
    if (typeof transaction.appendAtRevision !== 'function') {
      throw new BackendContractError('guarded publication requires backend conditional append capability');
    }
    const results = [];
    for (const {value, expectedVersion, event} of changes) {
      assertNoTransientIdentity(records(imageId), value.id, value, {keyIsObjectId: true});
      if (results.length === 0 && onStage) onStage();
      const stored = await transaction.put(records(imageId), value.id, value, {expectedVersion});
      await transaction.appendAtRevision(history(imageId), expectedFrontier + results.length, event(stored));
      results.push(stored);
    }
    return results;
  }, {preconditionsStated: expectedFrontier !== undefined && closedAtFrontier !== null});
}

// N prepared candidate records at one uniform expected version: the creation batches' use of the
// commit owner above. expectedVersion is insert-only 0 unless a caller deliberately overrides
// (the ADR 0067 batch's CAS-retry contract).
async function commitCandidateRecords(backend, imageId, candidates, {at, expectedVersion = 0, expectedFrontier, closedAtFrontier = null, underHead = null} = {}) {
  return await commitRecordChanges(
    backend,
    imageId,
    candidates.map((record) => ({value: record, expectedVersion, event: (stored) => putEventForRecord(stored, at)})),
    {expectedFrontier, closedAtFrontier, underHead},
  );
}

// The tombstone that replaces a swept record, and the history event of the sweep. One definition
// for `sweepRecords` and for a removal inside a publication.
function sweepTombstone(imageId, id, current, {reason, at}) {
  return {
    kind: SWEPT_RECORD_KIND,
    id,
    imageId,
    previousKind: current.kind,
    previousVersion: current._version,
    reason,
    sweptAt: at,
  };
}

function sweptEventForRecord(id, current, saved, {reason, at}) {
  return {
    type: 'record.swept',
    at,
    recordId: id,
    recordKind: current.kind,
    previousVersion: current._version,
    sweepVersion: saved._version,
    reason,
  };
}

// The field whitelist each kind's write seam enforces (identical to the single-record
// put methods). One definition so the batch cannot drift.
const RECORD_INPUT_FIELDS = Object.freeze({
  'shape': new Set(['id', 'slots', 'indexed', 'metadata']),
  'object': new Set(['id', 'shape', 'behavior', 'slots', 'indexed', 'metadata']),
  'code-artifact': new Set(['id', 'languageId', 'representation', 'content', 'logicalPath', 'dependencies', 'derivedFrom', 'metadata']),
  'lexical-environment': new Set(['id', 'parent', 'bindings', 'metadata']),
  'block': new Set(['id', 'code', 'environment', 'metadata']),
});

// The human-readable label each kind's field-whitelist error uses, matching the
// established single-record put contracts exactly (so error messages do not change).
const RECORD_INPUT_LABEL = Object.freeze({
  'shape': 'shape',
  'object': 'generic object',
  'code-artifact': 'code artifact',
  'lexical-environment': 'lexical environment',
  'block': 'block',
});

// Phase 1: build the canonical candidate record from the existing record-model
// owner, with the kind's field whitelist enforced. No relational validation and no
// durable effect here. `at` is the one operation timestamp for the whole batch.
function prepareCandidateRecord(kind, imageId, input, {at, mintId}) {
  // The `kind` discriminant selects the schema; it is not itself a record field, so
  // it is excluded from the field whitelist (the single-record put methods never
  // see it). Everything else is validated exactly as the single-record path does.
  const {kind: _kind, ...fields} = input;
  assertAllowedFields(fields, RECORD_INPUT_FIELDS[kind], RECORD_INPUT_LABEL[kind]);
  const id = input.id ?? mintId();
  switch (kind) {
    case 'shape':
      return createShapeRecord({
        id, imageId, slots: input.slots ?? [], metadata: input.metadata ?? {}, updatedAt: at,
        ...(Object.hasOwn(input, 'indexed') ? {indexed: input.indexed} : {}),
      });
    case 'object':
      return createObjectRecord({
        id, imageId, shape: input.shape, behavior: input.behavior ?? null, slots: input.slots ?? {},
        metadata: input.metadata ?? {}, updatedAt: at,
        ...(Object.hasOwn(input, 'indexed') ? {indexed: input.indexed} : {}),
      });
    case 'code-artifact':
      return createCodeArtifactRecord({
        id, imageId, languageId: input.languageId ?? null, representation: input.representation,
        content: input.content, logicalPath: input.logicalPath ?? null,
        dependencies: input.dependencies ?? [], derivedFrom: input.derivedFrom ?? [],
        metadata: input.metadata ?? {}, updatedAt: at,
      });
    case 'lexical-environment':
      return createLexicalEnvironmentRecord({
        id, imageId, parent: input.parent ?? null, bindings: input.bindings ?? {},
        metadata: input.metadata ?? {}, updatedAt: at,
      });
    case 'block':
      return createBlockRecord({
        id, imageId, code: input.code, environment: input.environment ?? null,
        metadata: input.metadata ?? {}, updatedAt: at,
      });
    default:
      throw new TypeError(`unknown record kind: ${kind}`);
  }
}

// Phase 3: relational validation against a resolver. EXACTLY the rules the
// single-record put methods enforce — no broadened or narrowed semantics. The
// resolver is batch-local for the heterogeneous path (a fresh record created in the
// same batch resolves), and the plain GraphImageService record read for a single
// put. `resolve(ref)` must return the candidate/existing record or null, and
// `resolveKind(ref)` its kind (or null). `existing` is the pre-existing durable
// record at the candidate's own id (for the lexical-environment layout rule), if any.
async function validateCandidateRecord(candidate, {resolve, resolveKind, existing}) {
  switch (candidate.kind) {
    case 'shape':
      return; // Shape's own model validation already ran in prepare; no graph edges.
    case 'object': {
      if ((await resolveKind(candidate.shape)) !== 'shape') {
        throw new TypeError(`shape not found: ${candidate.shape.imageId}/${candidate.shape.objectId}`);
      }
      assertObjectMatchesShape(candidate, await resolve(candidate.shape));
      return;
    }
    case 'code-artifact':
      for (const dependency of candidate.dependencies) {
        if ((await resolveKind(dependency.artifact)) !== 'code-artifact') {
          throw new TypeError(`code artifact dependency ${dependency.role} must reference a code-artifact: ${dependency.artifact.imageId}/${dependency.artifact.objectId}`);
        }
      }
      return;
    case 'lexical-environment':
      if (candidate.parent && (await resolveKind(candidate.parent)) !== 'lexical-environment') {
        throw new TypeError(`lexical environment parent must reference a lexical-environment: ${candidate.parent.imageId}/${candidate.parent.objectId}`);
      }
      if (existing) {
        if (existing.kind !== 'lexical-environment') {
          throw new TypeError(`record already exists with another kind: ${candidate.imageId}/${candidate.id}`);
        }
        assertLexicalEnvironmentLayoutCompatible(existing, candidate);
      }
      return;
    case 'block':
      if ((await resolveKind(candidate.code)) !== 'code-artifact') {
        throw new TypeError(`block code must reference a code-artifact: ${candidate.code.imageId}/${candidate.code.objectId}`);
      }
      if (candidate.environment && (await resolveKind(candidate.environment)) !== 'lexical-environment') {
        throw new TypeError(`block environment must reference a lexical-environment: ${candidate.environment.imageId}/${candidate.environment.objectId}`);
      }
      return;
    default:
      throw new TypeError(`unknown record kind: ${candidate.kind}`);
  }
}

// A guarded batch concerns one locally owned graph/history on a fixed host
// topology. It cannot certify remote resolution, indirect cross-Image closure,
// topology changes, or out-of-band storage mutation. Those are not the first
// native Library installation lane.
function requireLocalGuardedCreation(service, label = 'guarded creation') {
  if (!(service.locator instanceof ObjectLocator)
    || service.locator.backend !== service.backend
    || service.locator.hasPeers()) {
    throw new TypeError(`${label} requires a local Image with no peer topology`);
  }
}

// Phase 1 of every batch, for one input — structural preparation, no durable effect. Builds the
// canonical candidate via the existing record-model owner and enforces a spec object, a known
// kind, no caller-supplied _version, an id no other member of the batch has (`byId` holds the
// members admitted so far) and target-image membership. One definition for the creation batches
// and the mixed publication; `label` names the entrypoint in the refusal.
function admitBatchCandidate(label, imageId, input, index, {at, byId, versionRule}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError(`${label} input ${index} must be a record spec object`);
  }
  const kind = input.kind;
  if (!Object.hasOwn(RECORD_INPUT_FIELDS, kind)) {
    throw new TypeError(`${label} input ${index} has unknown record kind: ${kind}`);
  }
  if (Object.hasOwn(input, '_version')) {
    throw new TypeError(`${label} input ${index} must not supply _version (${versionRule})`);
  }
  const record = prepareCandidateRecord(kind, imageId, input, {at, mintId: randomUUID});
  if (byId.has(record.id)) {
    throw new TypeError(`${label} duplicate candidate id: ${imageId}/${record.id}`);
  }
  if (record.imageId !== imageId) {
    throw new TypeError(`${label} candidate ${record.id} belongs to image ${record.imageId}, not ${imageId}`);
  }
  return record;
}

// Phase 2 of every batch — the batch-local overlay resolver. Exactly one purpose: resolve(ref) is
// what the batch leaves at ref if ref names one of its members (the prepared candidate, or null
// for a record the batch removes), otherwise the existing durable record via GraphImageService.
// Transaction/preparation-local only — not a new graph namespace or durable identity system.
function batchOverlay(service, imageId, byId) {
  const resolve = async (ref) => {
    if (ref.imageId === imageId && byId.has(ref.objectId)) return byId.get(ref.objectId);
    return await service.getRecord(ref.imageId, ref.objectId);
  };
  return {resolve, resolveKind: async (ref) => (await resolve(ref))?.kind ?? null};
}

// Both entrypoints use exactly the same structural, edge, history and atomic
// publication owners. Only the optional internal history condition differs.
async function createRecordBatch(service, imageId, inputs, expectedFrontier = undefined) {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new TypeError('createRecords inputs must be a non-empty array');
  }
  const guarded = expectedFrontier !== undefined;
  if (guarded) {
    if (!Number.isSafeInteger(expectedFrontier + inputs.length)) {
      throw new RangeError('guarded frontier and batch length exceed safe revision range');
    }
    requireLocalGuardedCreation(service);
  }
  await service.getImage(imageId);
  const at = service.now();

  // Phase 1 — structural preparation, no durable effect. Build every canonical
  // candidate via the existing record-model owner; enforce non-empty, known kinds,
  // unique candidate ids, target-image membership, no _version, no transient, and
  // insert-only semantics.
  const candidates = [];
  const byId = new Map();
  for (const [index, input] of inputs.entries()) {
    const record = admitBatchCandidate('createRecords', imageId, input, index, {at, byId, versionRule: 'insert-only'});
    if (guarded && referencesOfRecord(record).some((ref) => ref.imageId !== imageId)) {
      throw new TypeError('guarded creation refuses direct cross-Image graph edges');
    }
    byId.set(record.id, record);
    candidates.push(record);
  }

  // Phase 2 — batch-local overlay resolver.
  const {resolve: resolveOverlay, resolveKind} = batchOverlay(service, imageId, byId);

  // Phase 3 — relational validation via the overlay, reusing EXACTLY the
  // single-record semantic owners. Any failure -> ZERO records, ZERO history.
  // Insert-only (`expectedVersion: 0` in Phase 4): pass `existing: null` (matching
  // `putCodeArtifact`) so every record kind fails uniformly with `VersionConflictError` on
  // pre-existing occupancy rather than pre-reading and surfacing kind/layout diagnostics.
  for (const candidate of candidates) {
    await validateCandidateRecord(candidate, {resolve: resolveOverlay, resolveKind, existing: null});
  }

  // Phase 4 — ONE backend transaction. Each candidate put insert-only
  // (expectedVersion: 0) + the EXACT per-kind history event the single-record path
  // would emit. Any put/append/backend failure aborts the whole transaction.
  if (guarded) requireLocalGuardedCreation(service);
  // A guarded batch was refused above if it has an edge into another Image, so its frontier covers
  // all it depends on. That the Image is local is checked again in every run.
  return await commitCandidateRecords(service.backend, imageId, candidates, {
    at,
    expectedVersion: 0,
    expectedFrontier,
    closedAtFrontier: guarded ? () => requireLocalGuardedCreation(service) : null,
    // An unguarded batch states no frontier, so it makes its relational validation again under the
    // head, over the same overlay. A guarded one has its own protocol: the frontier it states.
    underHead: guarded ? null : async (reads) => {
      const resolver = resolverUnderHead(reads, imageId, byId);
      for (const candidate of candidates) {
        await validateCandidateRecord(candidate, {...resolver, existing: null});
      }
    },
  });
}

// ADR 0109. The outcome of a publication is unknown: the backend failed after the publication's
// first write was issued, with something other than one of its two contract conflicts, so the
// publication may or may not have been committed. This is NOT a refusal and must never be read as
// "nothing was written": the Image holds either exactly what it held or exactly the whole
// publication, and only reading it tells which. `cause` is the backend's failure.
class RecordPublicationOutcomeUnknownError extends Error {
  constructor({imageId, expectedFrontier, changeCount}, options = {}) {
    super(
      `the outcome of publishing ${changeCount} record change(s) at frontier ${expectedFrontier} of image `
      + `${imageId} is unknown: it may or may not have been committed`,
      options,
    );
    this.name = 'RecordPublicationOutcomeUnknownError';
    this.imageId = imageId;
    this.expectedFrontier = expectedFrontier;
    this.changeCount = changeCount;
  }
}

const VALID_NON_COMMIT_SETTLEMENTS = new Set(Object.values(PUBLICATION_NON_COMMIT_SETTLEMENT));

// ADR 0109 (+ Core v0.4.4 amendment). The publication was NOT committed, confirmed: the backend
// failed after the publication's first write was issued, with something other than one of its two
// contract conflicts, and the backend itself establishes that its transaction committed nothing
// (`confirmsNoCommit` / `nonCommitSettlement`, src/backend/backend-contract.js). The Image holds
// exactly what it held. Distinct from a conflict, which says the Image moved, and from an unknown
// outcome, which says nothing can be assumed. `settlement` is a closed read-only vocabulary
// ('rolled-back' | 'cleanup-pending' | 'unspecified') that preserves truthful settlement status
// without disclosing backend internals. `cause` is the backend's failure (stripped at authorized
// seams).
class RecordPublicationNotCommittedError extends Error {
  constructor(
    {
      imageId,
      expectedFrontier,
      changeCount,
      settlement = PUBLICATION_NON_COMMIT_SETTLEMENT.UNSPECIFIED,
    },
    options = {},
  ) {
    if (!VALID_NON_COMMIT_SETTLEMENTS.has(settlement)) {
      throw new TypeError(`invalid record publication non-commit settlement: ${String(settlement)}`);
    }
    const detail = settlement === PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING
      ? 'the backend confirmed abort with cleanup pending'
      : 'the backend confirmed that nothing was written';
    super(
      `publishing ${changeCount} record change(s) at frontier ${expectedFrontier} of image ${imageId} `
      + `failed and was not committed: ${detail}`,
      options,
    );
    this.name = 'RecordPublicationNotCommittedError';
    this.imageId = imageId;
    this.expectedFrontier = expectedFrontier;
    this.changeCount = changeCount;
    Object.defineProperty(this, 'settlement', {
      value: settlement,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
}

// Matched by name, never by class identity: an embedder's backend raises its own classes
// (docs/domain-agent-rules.md).
const isBackendContractConflict = (error) =>
  error?.name === 'VersionConflictError' || error?.name === 'StreamRevisionConflictError';

// The record kinds whose single-record put may replace what is stored at their id (`putObject`,
// `putLexicalEnvironment`). Shapes, CodeArtifacts and Blocks are insert-only there and stay so in
// a publication.
// What an Image capture could not establish (proposed ADR 0119). A capture answers everything it
// was asked for, read in one transaction, or it fails: it never answers part of an Image.
class ImageCaptureIncompleteError extends Error {
  constructor(imageId, reason) {
    super(`the capture of image ${imageId} is incomplete: ${reason}`);
    this.name = 'ImageCaptureIncompleteError';
    this.imageId = imageId;
    this.reason = reason;
  }
}

// The bounds of one capture. All three are PROVISIONAL refusal thresholds and page sizes, not
// measured ones: Core's budgets for a transaction (time, the size of one result, the size of a
// merged plan) are different constraints, and the bytes, time and memory of a capture are not
// bounded here yet (bead lagrange-images-jgqj). An Image or a history over its threshold is
// refused, never truncated.
// The most records one capture reads.
const IMAGE_CAPTURE_RECORD_LIMIT = 50_000;
// The most history events one capture reads, where a frontier is pinned.
const IMAGE_CAPTURE_HISTORY_LIMIT = 50_000;
// The most records, and the most events, asked of the backend in one statement.
const IMAGE_CAPTURE_PAGE_SIZE = 256;

function assertCaptureCount(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${label} must be a positive safe integer`);
  return value;
}

// A page as the backend contract states it: `entries`, at most the number asked for, and `next`,
// which is PRESENT and is either the cursor to continue from or an explicit null. Only an
// explicit null ends a collection. A page that does not say whether more follows, or that names a
// continuation without being full, is not a last page: read as one, the records after it would
// be missing from the capture and everything only they name would be planned for removal.
function assertCapturePage(imageId, page, limit) {
  const answered = page !== null && typeof page === 'object' && Array.isArray(page.entries)
    && page.entries.length <= limit && Object.hasOwn(page, 'next')
    && (page.next === null
      || (typeof page.next === 'string' && page.next.length > 0 && page.entries.length === limit));
  if (!answered) throw new ImageCaptureIncompleteError(imageId, 'a page of records was not answered as asked');
}

// Every stored entry of the Image's record collection, tombstones included, page by page inside
// the transaction. Each page continues from the cursor the backend answered for the one before.
async function captureRecordEntries(transaction, imageId, {recordLimit, pageSize}) {
  const entries = [];
  const seen = new Set();
  let after = null;
  for (;;) {
    const limit = Math.min(pageSize, recordLimit - entries.length);
    if (limit < 1) throw new ImageCaptureIncompleteError(imageId, `it holds more than ${recordLimit} records`);
    const page = await transaction.scanPage(records(imageId), {after, limit});
    assertCapturePage(imageId, page, limit);
    for (const entry of page.entries) {
      if (typeof entry?.key !== 'string' || !entry.value || typeof entry.value !== 'object' || seen.has(entry.key)) {
        throw new ImageCaptureIncompleteError(imageId, 'a page of records repeats or lacks an entry');
      }
      if (entry.value.kind === RELOCATED_RECORD_KIND) {
        throw new ImageCaptureIncompleteError(imageId, `record ${entry.key} lives on another node`);
      }
      seen.add(entry.key);
      entries.push(Object.freeze({key: entry.key, value: entry.value}));
    }
    if (page.next === null) return entries;
    after = page.next;
  }
}

// The whole history of the Image, revisions 1 to `frontier` exactly, in bounded pages inside the
// transaction. Each page asks for the events after the last revision read and for no more than
// are missing, so completeness is established by count against the head and never by a page
// that came back short: such a page is an incomplete answer.
async function captureHistory(transaction, imageId, stream, frontier, {historyLimit, pageSize}) {
  if (frontier > historyLimit) {
    throw new ImageCaptureIncompleteError(imageId, `its history holds more than ${historyLimit} events`);
  }
  const events = [];
  while (events.length < frontier) {
    const limit = Math.min(pageSize, frontier - events.length);
    const page = await transaction.readStream(stream, {afterRevision: events.length, limit});
    if (!Array.isArray(page) || page.length !== limit
      || page.some((event, index) => event?.revision !== events.length + index + 1)) {
      throw new ImageCaptureIncompleteError(imageId, `its history is not the revisions 1 to ${frontier}`);
    }
    events.push(...page);
  }
  return events;
}

const REPLACEABLE_RECORD_KINDS = new Set(['object', 'lexical-environment']);

const PUBLICATION = 'publishRecordChangesAtFrontier';
const CHANGE_FIELDS = Object.freeze({
  insert: new Set(['insert']),
  update: new Set(['update', 'expectedVersion']),
  remove: new Set(['remove', 'expectedVersion', 'reason']),
});

function assertExpectedRecordVersion(change, index) {
  if (!Number.isSafeInteger(change.expectedVersion) || change.expectedVersion < 1) {
    throw new TypeError(`${PUBLICATION} change ${index} must state the expected version of a stored record (a positive integer)`);
  }
  return change.expectedVersion;
}

// ADR 0109: ONE mixed insert / update / remove publication at an expected frontier. Either every
// change and its history event is committed, the i-th event at `expectedFrontier + i`, or none is.
// Built from the owners the creation batches use: the same structural preparation, overlay,
// relational validation, per-kind events, tombstone and commit owner. Not a second batch
// implementation and not a second persistence mechanism.
async function publishRecordChanges(service, imageId, changes, expectedFrontier) {
  if (!Array.isArray(changes) || changes.length === 0) {
    throw new TypeError(`${PUBLICATION} changes must be a non-empty array`);
  }
  if (!Number.isSafeInteger(expectedFrontier + changes.length)) {
    throw new RangeError('guarded frontier and batch length exceed safe revision range');
  }
  // No transaction spans two backends, and a write to a record resident on a peer does not move
  // this Image's home frontier: an Image with peer topology is refused, before anything is read.
  requireLocalGuardedCreation(service, 'record publication');
  const image = await service.getImage(imageId);
  const at = service.now();

  // Phase 1 — structural preparation, no durable effect. `byId` maps every id the publication
  // touches to what it leaves there: the prepared candidate, or null for a removal. Only the form
  // of the changes is judged here: nothing in this phase depends on what the Image holds, so a
  // malformed publication is refused for its form whatever the frontier and whatever the root.
  const entries = [];
  const byId = new Map();
  for (const [index, change] of changes.entries()) {
    if (!change || typeof change !== 'object' || Array.isArray(change)) {
      throw new TypeError(`${PUBLICATION} change ${index} must be an object`);
    }
    const actions = Object.keys(CHANGE_FIELDS).filter((action) => Object.hasOwn(change, action));
    if (actions.length !== 1) {
      throw new TypeError(`${PUBLICATION} change ${index} must be exactly one of insert, update or remove`);
    }
    const [action] = actions;
    assertAllowedFields(change, CHANGE_FIELDS[action], `${PUBLICATION} ${action} change`);
    if (action === 'remove') {
      const id = change.remove;
      if (typeof id !== 'string' || id.length === 0) {
        throw new TypeError(`${PUBLICATION} change ${index} must remove a non-empty record id`);
      }
      const reason = change.reason ?? 'unreachable';
      if (typeof reason !== 'string' || reason.length === 0) {
        throw new TypeError(`${PUBLICATION} change ${index} reason must be a non-empty string`);
      }
      if (byId.has(id)) throw new TypeError(`${PUBLICATION} duplicate candidate id: ${imageId}/${id}`);
      byId.set(id, null);
      entries.push({action, id, reason, expectedVersion: assertExpectedRecordVersion(change, index)});
      continue;
    }
    if (action === 'update' && (typeof change.update?.id !== 'string' || change.update.id.length === 0)) {
      throw new TypeError(`${PUBLICATION} change ${index} must name the record it updates`);
    }
    const candidate = admitBatchCandidate(PUBLICATION, imageId, change[action], index, {
      at, byId, versionRule: 'state the expected version on the change',
    });
    assertNoTransientIdentity(records(imageId), candidate.id, candidate, {keyIsObjectId: true});
    byId.set(candidate.id, candidate);
    entries.push({
      action,
      id: candidate.id,
      candidate,
      expectedVersion: action === 'update' ? assertExpectedRecordVersion(change, index) : 0,
    });
  }

  // Phases 2 and 3 — the Image's root, what is stored now at every touched id, then relational
  // validation over the overlay. A refusal found here is held until the frontier has been
  // compared: read after these reads, an unmoved frontier says they saw the state the caller
  // observed, and a moved one makes the publication stale whatever they saw.
  const stage = async () => {
    const staged = [];
    const validations = [];
    for (const entry of entries) {
      const {action, id, candidate} = entry;
      // The root is state of the Image, read with it above, so this refusal is held like the
      // others: a publication planned before the root moved is stale, not a request to sweep it.
      if (action === 'remove' && image.rootObjectId && id === image.rootObjectId) {
        throw new TypeError(`cannot sweep image rootObjectId: ${imageId}/${id}`);
      }
      // The Image is local (no peer topology), so its home record collection is the whole truth,
      // tombstones included: `getRecord` hides them and with them the version a put must expect.
      const current = await service.backend.get(records(imageId), id);
      if (current?.kind === RELOCATED_RECORD_KIND) {
        throw new TypeError(`record publication refuses a relocated record: ${imageId}/${id}`);
      }
      const live = isLiveRecord(current);
      const conflict = (expectedVersion) => new VersionConflictError({
        collection: records(imageId), key: id, expectedVersion, actualVersion: current?._version ?? 0,
      });
      if (action === 'insert') {
        // An insert states that no live record is at the id.
        if (live) throw conflict(0);
        if (current && candidate.kind !== 'object') {
          // What every single-record put but `putObject` refuses, with its put at version 0.
          throw new TypeError(`a ${candidate.kind} record cannot be written at a swept id: ${imageId}/${id}`);
        }
        // Over a swept id an Object replaces the tombstone, as `putObject` does, so the put
        // expects the tombstone's version.
        staged.push({value: candidate, expectedVersion: current?._version ?? 0, event: (saved) => putEventForRecord(saved, at)});
        validations.push({candidate, existing: null});
        continue;
      }
      if (!live) {
        throw new TypeError(`record not found for ${action === 'remove' ? 'sweep' : 'update'}: ${imageId}/${id}`);
      }
      if (action === 'update') {
        // An update never changes what kind of record an id names. The single-record owner
        // refuses that only for a lexical-environment candidate, so an Object written over a
        // stored Shape or lexical environment is refused here.
        if (current.kind !== candidate.kind) {
          throw new TypeError(`record already exists with another kind: ${imageId}/${id}`);
        }
        if (!REPLACEABLE_RECORD_KINDS.has(candidate.kind)) {
          throw new TypeError(`a stored ${candidate.kind} record is never replaced: ${imageId}/${id}`);
        }
      }
      if (current._version !== entry.expectedVersion) throw conflict(entry.expectedVersion);
      if (action === 'update') {
        staged.push({value: candidate, expectedVersion: entry.expectedVersion, event: (saved) => putEventForRecord(saved, at)});
        validations.push({candidate, existing: current});
      } else {
        const {reason} = entry;
        staged.push({
          value: sweepTombstone(imageId, id, current, {reason, at}),
          expectedVersion: entry.expectedVersion,
          event: (saved) => sweptEventForRecord(id, current, saved, {reason, at}),
        });
      }
    }
    // Relational validation over the overlay, reusing EXACTLY the single-record semantic owners:
    // a reference to a record the publication writes resolves to the candidate, and one to a
    // record it removes resolves to nothing.
    const {resolve, resolveKind} = batchOverlay(service, imageId, byId);
    for (const {candidate, existing} of validations) {
      await validateCandidateRecord(candidate, {resolve, resolveKind, existing});
    }
    return staged;
  };
  let staged = null;
  let refusal = null;
  try {
    staged = await stage();
  } catch (error) {
    refusal = error;
  }
  const head = await service.backend.streamHead(history(imageId));
  if (head !== expectedFrontier) {
    throw new StreamRevisionConflictError({
      stream: history(imageId), expectedRevision: expectedFrontier, actualRevision: head,
    });
  }
  if (refusal) throw refusal;

  // Phase 4 — ONE backend transaction, conditional on the frontier and on every stored version.
  // Before the first put is issued nothing can have been written, and a contract conflict aborts
  // the transaction (ADR 0032): both are refusals. Any other failure is a confirmed non-commit
  // when the backend itself says its transaction committed nothing, and otherwise leaves the
  // outcome unknown. The service never reads a backend's failure to decide that.
  requireLocalGuardedCreation(service, 'record publication');
  let issued = false;
  let stored;
  try {
    stored = await commitRecordChanges(service.backend, imageId, staged, {
      expectedFrontier,
      onStage: () => { issued = true; },
    });
  } catch (error) {
    if (!issued || isBackendContractConflict(error)) throw error;
    for (const id of byId.keys()) service.locator.invalidate?.(objectRef(imageId, id));
    if (service.backend.confirmsNoCommit?.(error) === true) {
      const rawSettlement = typeof service.backend.nonCommitSettlement === 'function'
        ? service.backend.nonCommitSettlement(error)
        : null;
      const settlement =
        rawSettlement === PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK ||
        rawSettlement === PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING
          ? rawSettlement
          : PUBLICATION_NON_COMMIT_SETTLEMENT.UNSPECIFIED;
      throw new RecordPublicationNotCommittedError(
        {imageId, expectedFrontier, changeCount: staged.length, settlement},
        {cause: error},
      );
    }
    throw new RecordPublicationOutcomeUnknownError(
      {imageId, expectedFrontier, changeCount: staged.length},
      {cause: error},
    );
  }
  for (const id of byId.keys()) service.locator.invalidate?.(objectRef(imageId, id));
  return Object.freeze({
    frontier: expectedFrontier + stored.length,
    records: Object.freeze(stored.map((record) => Object.freeze(record))),
  });
}

class ImageService {
  constructor({backend, clock = () => new Date(), locator = null, remoteResolution = null, peers = undefined} = {}) {
    this.backend = assertBackend(backend);
    this.clock = clock;
    this.locator = locator ?? new ObjectLocator({backend: this.backend, peers});
    this.remoteResolution = remoteResolution ?? new RemoteRecordResolver();
    if (typeof this.locator?.locate !== 'function') {
      throw new TypeError('locator must provide locate(ref)');
    }
    if (typeof this.remoteResolution?.resolveAt !== 'function') {
      throw new TypeError('remoteResolution must provide resolveAt(ref, residency)');
    }
  }

  now() { return this.clock().toISOString(); }

  async createImage({id = randomUUID(), name = id, language = 'symmetric-smalltalk', metadata = {}} = {}) {
    const at = this.now();
    // An Image id is an identifier (ADR 0108): well-formed Unicode text. Refused before the first
    // backend access, so no Image is ever stored under an ill-formed id. Nothing else about the
    // ids this method accepts changes here.
    if (typeof id === 'string') requireWellFormedText(id, 'image id');
    if (await this.backend.get(IMAGE_COLLECTION, id)) throw new TypeError(`image already exists: ${id}`);
    const image = await putWithHistory(this.backend, {
      collection: IMAGE_COLLECTION,
      key: id,
      value: {
        id, name, language, rootObjectId: null,
        metadata: normalizeMetadata(metadata, 'image metadata'),
        createdAt: at, updatedAt: at,
      },
      expectedVersion: 0,
      stream: history(id),
      event: (stored) => ({type: 'image.created', at, image: structuredClone(stored)}),
    });
    return image;
  }

  async getImage(imageId) {
    const image = await this.backend.get(IMAGE_COLLECTION, imageId);
    if (image) return image;
    if (
      typeof this.locator.locateImage === 'function' &&
      typeof this.remoteResolution.resolveImageAt === 'function'
    ) {
      const residency = await this.locator.locateImage(imageId);
      if (residency) {
        const remote = await this.remoteResolution.resolveImageAt(imageId, residency);
        if (remote) return remote;
      }
    }
    throw new TypeError(`image not found: ${imageId}`);
  }

  async listImages() {
    return (await this.backend.scan(IMAGE_COLLECTION)).map(({value}) => value);
  }

  async putShape(imageId, input) {
    await this.getImage(imageId);
    const at = this.now();
    // One owner: prepare/validate/event all route through the shared per-kind owners,
    // so the single-record path and the heterogeneous batch can never drift apart.
    const shape = prepareCandidateRecord('shape', imageId, input, {at, mintId: randomUUID});
    await validateCandidateRecord(shape, {resolve: () => null, resolveKind: () => null, existing: null});
    return await writeRecordWithResidency(this, imageId, shape, {expectedVersion: 0, at});
  }

  async getRecord(imageId, recordId) {
    const ref = objectRef(imageId, recordId);
    const residency = await this.locator.locate(ref);
    if (!residency) throw new TypeError(`image not found: ${imageId}`);
    return await this.remoteResolution.resolveAt(ref, residency);
  }

  async requireRecordKind(ref, kind, label) {
    const record = await this.getRecord(ref.imageId, ref.objectId);
    if (!record || record.kind !== kind) {
      throw new TypeError(`${label} must reference a ${kind}: ${ref.imageId}/${ref.objectId}`);
    }
    return record;
  }

  async getShape(imageId, shapeId) {
    const record = await this.getRecord(imageId, shapeId);
    return record?.kind === 'shape' ? record : null;
  }

  async listRecords(imageId) {
    await this.getImage(imageId);
    const entries = await this.backend.scan(records(imageId));
    const results = [];
    for (const {value} of entries) {
      if (value?.kind === SWEPT_RECORD_KIND) {
        continue;
      }
      if (value?.kind === RELOCATED_RECORD_KIND) {
        const resolved = await this.getRecord(imageId, value.id);
        if (resolved) results.push(resolved);
      } else {
        results.push(value);
      }
    }
    return results;
  }

  async sweepRecords(imageId, recordIds, {reason = 'unreachable'} = {}) {
    const image = await this.getImage(imageId);
    if (!Array.isArray(recordIds)) {
      throw new TypeError('sweepRecords recordIds must be an array');
    }
    if (typeof reason !== 'string' || reason.length === 0) {
      throw new TypeError('sweepRecords reason must be a non-empty string');
    }
    const uniqueIds = [...new Set(recordIds)];
    for (const id of uniqueIds) {
      if (typeof id !== 'string' || id.length === 0) {
        throw new TypeError('sweepRecords recordIds must contain non-empty strings');
      }
      if (image.rootObjectId && id === image.rootObjectId) {
        throw new TypeError(`cannot sweep image rootObjectId: ${imageId}/${id}`);
      }
    }
    uniqueIds.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
    if (uniqueIds.length === 0) return Object.freeze([]);

    const at = this.now();
    // Under the head: the root is read again there, so a root set before this commit refuses the
    // sweep of the object it names, and each record is read where it is replaced.
    const swept = await commitUnderHead(this.backend, history(imageId), async ({transaction, reads, decide}) => {
      const rooted = await reads.get(IMAGE_COLLECTION, imageId);
      await decide(() => {
        if (!rooted) throw new TypeError(`image not found: ${imageId}`);
        if (rooted.rootObjectId && uniqueIds.includes(rooted.rootObjectId)) {
          throw new TypeError(`cannot sweep image rootObjectId: ${imageId}/${rooted.rootObjectId}`);
        }
      });
      const receipts = [];
      const events = [];
      for (const id of uniqueIds) {
        const current = await reads.get(records(imageId), id);
        await decide(() => {
          if (!isLiveRecord(current)) throw new TypeError(`record not found for sweep: ${imageId}/${id}`);
        });
        const saved = await transaction.put(records(imageId), id, sweepTombstone(imageId, id, current, {reason, at}), {
          expectedVersion: current._version,
        });
        events.push(sweptEventForRecord(id, current, saved, {reason, at}));
        receipts.push(Object.freeze(saved));
      }
      return {result: receipts, events};
    });

    for (const id of uniqueIds) {
      this.locator.invalidate?.(objectRef(imageId, id));
    }
    return Object.freeze(swept);
  }

  async listShapes(imageId) {
    return (await this.listRecords(imageId)).filter(({kind}) => kind === 'shape');
  }

  async putObject(imageId, input, {expectedVersion} = {}) {
    await this.getImage(imageId);
    const at = this.now();
    const object = prepareCandidateRecord('object', imageId, input, {at, mintId: randomUUID});
    await validateCandidateRecord(object, {
      resolve: (ref) => this.getRecord(ref.imageId, ref.objectId),
      resolveKind: async (ref) => (await this.getRecord(ref.imageId, ref.objectId))?.kind ?? null,
      existing: null,
    });
    return await writeRecordWithResidency(this, imageId, object, {expectedVersion, at});
  }

  // ADR 0067. N create specs, one transaction, all-or-none. Each element goes through the same
  // field/record/shape checks as putObject, but every put+append pair is committed inside a single
  // backend.transaction. The caller is expected to have already authorized every member (this is a
  // graph write, not an authority surface); the atomicity envelope is what this method adds.
  async putObjects(imageId, inputs, {expectedVersion = 0} = {}) {
    if (!Array.isArray(inputs) || inputs.length === 0) {
      throw new TypeError('putObjects inputs must be a non-empty array');
    }
    await this.getImage(imageId);
    const at = this.now();
    // Phase 1 + 3: build and validate each generic Object candidate through the SAME
    // owners the heterogeneous batch uses. putObjects is objects-only and resolves
    // Shapes from EXISTING storage (its ADR 0067 contract predates the batch-local
    // overlay), so its resolver is the plain record read — no fresh-in-batch shapes.
    const prepared = [];
    for (const [index, input] of inputs.entries()) {
      const object = prepareCandidateRecord('object', imageId, input, {at, mintId: randomUUID});
      await validateCandidateRecord(object, {
        resolve: (ref) => this.getRecord(ref.imageId, ref.objectId),
        resolveKind: async (ref) => (await this.getRecord(ref.imageId, ref.objectId))?.kind ?? null,
        existing: null,
      });
      prepared.push(object);
    }
    // Phase 4: the SAME atomic commit owner as the heterogeneous batch.
    return await commitCandidateRecords(this.backend, imageId, prepared, {
      at,
      expectedVersion,
      underHead: async (reads) => {
        for (const object of prepared) {
          await validateCandidateRecord(object, {...resolverUnderHead(reads), existing: null});
        }
      },
    });
  }

  // The ONE owner of "N prepared candidate records + N history events -> one
  // backend transaction". Both `putObjects` (generic-object batch) and
  // `createRecords` (heterogeneous batch) delegate the actual atomic commit here,
  // so there is exactly one place that pairs a per-record put with its history
  // ADR 0074 §H follow-up (bead lagrange-images-595): ONE atomic heterogeneous
  // insert-only creation operation for the existing durable record kinds. Every
  // prepared record + its correct per-kind history event commits, or none do. This
  // is a trusted GraphImageService substrate seam — NOT arbitrary heterogeneous
  // mutation, a general multi-record transaction API, deletion, a cross-Image
  // transaction, an authority surface, or graph-bundle import.
  //
  // Inputs are discriminated by the EXISTING durable record kind:
  //   {kind:'shape'| 'object'| 'code-artifact'| 'lexical-environment'| 'block', ...}
  //
  // The batch-local overlay (Phase 2) lets a record reference another record created
  // in the SAME batch — a fresh Object -> fresh Shape, Block -> fresh CodeArtifact +
  // LexicalEnvironment, CodeArtifact -> fresh CodeArtifact dependency — without
  // pretending the referenced record pre-existed. Validation reuses EXACTLY the
  // single-record semantic owners; no broadened or narrowed graph semantics.
  async createRecords(imageId, inputs) {
    return await createRecordBatch(this, imageId, inputs);
  }

  // Explicit capability: no optional safety field that a legacy two-argument
  // facade could drop. A caller must bind the full local compatibility read to
  // this observation and separately hold the appropriate authority.
  // After an abort the backend may commit the batch later, at the same frontier, without asking the
  // caller again (ADR 0105). So whatever else the caller checked first must be immutable or be part
  // of this Image: a check on another Image is not repeated.
  async createRecordsAtFrontier(imageId, inputs, expectedFrontier) {
    return await createRecordBatch(this, imageId, inputs, assertAppendRevision(expectedFrontier));
  }

  // ADR 0109: ONE mixed publication, conditional on an expected frontier. `changes` is a non-empty
  // ordered list, each exactly one of
  //   {insert: spec}                      no live record is at spec.id (a minted id when absent)
  //   {update: spec, expectedVersion: N}  the live record at spec.id has version N
  //   {remove: id,   expectedVersion: N}  the live record at id has version N
  // with `spec` a createRecords record spec (`{kind, ...}`). Every change and its ordinary history
  // event (the per-kind put event, or `record.swept`) is committed in one backend transaction, the
  // i-th event at `expectedFrontier + i`, or nothing is. Answers `{frontier, records}`: the
  // frontier after the publication and the stored entry of each change, in order.
  //
  // Refused with nothing written: an Image with peer topology; a malformed, duplicate or invalid
  // change (TypeError, the creation batch's own checks and relational validation over the batch);
  // a stored version other than the expected one (VersionConflictError); a frontier other than
  // the expected one, before or inside the transaction (StreamRevisionConflictError). A failure
  // after the first write was issued that is not one of those two conflicts raises
  // RecordPublicationNotCommittedError when the backend itself confirms that its transaction
  // committed nothing (the optional backend capability `confirmsNoCommit`), and otherwise
  // RecordPublicationOutcomeUnknownError: the publication may or may not have been committed.
  //
  // A trusted GraphImageService substrate seam: not an authority surface, not a cross-Image
  // transaction, and no automatic retry at a newer frontier.
  async publishRecordChangesAtFrontier(imageId, changes, expectedFrontier) {
    return await publishRecordChanges(this, imageId, changes, assertAppendRevision(expectedFrontier));
  }

  async getObject(imageId, objectId) {
    const record = await this.getRecord(imageId, objectId);
    return record?.kind === 'object' ? record : null;
  }

  async listObjects(imageId) {
    return (await this.listRecords(imageId)).filter(({kind}) => kind === 'object');
  }

  async putCodeArtifact(imageId, input) {
    await this.getImage(imageId);
    const at = this.now();
    const artifact = prepareCandidateRecord('code-artifact', imageId, input, {at, mintId: randomUUID});
    await validateCandidateRecord(artifact, {
      resolve: (ref) => this.getRecord(ref.imageId, ref.objectId),
      resolveKind: async (ref) => (await this.getRecord(ref.imageId, ref.objectId))?.kind ?? null,
      existing: null,
    });
    return await writeRecordWithResidency(this, imageId, artifact, {expectedVersion: 0, at});
  }

  async getCodeArtifact(imageId, artifactId) {
    const record = await this.getRecord(imageId, artifactId);
    return record?.kind === 'code-artifact' ? record : null;
  }

  async listCodeArtifacts(imageId) {
    return (await this.listRecords(imageId)).filter(({kind}) => kind === 'code-artifact');
  }

  async putLexicalEnvironment(imageId, input, {expectedVersion} = {}) {
    await this.getImage(imageId);
    const at = this.now();
    const environment = prepareCandidateRecord('lexical-environment', imageId, input, {at, mintId: randomUUID});
    const current = await this.getRecord(imageId, environment.id);
    await validateCandidateRecord(environment, {
      resolve: (ref) => this.getRecord(ref.imageId, ref.objectId),
      resolveKind: async (ref) => (await this.getRecord(ref.imageId, ref.objectId))?.kind ?? null,
      existing: current,
    });
    return await writeRecordWithResidency(this, imageId, environment, {
      expectedVersion: expectedVersion ?? current?._version ?? 0,
      at,
    });
  }

  async getLexicalEnvironment(imageId, environmentId) {
    const record = await this.getRecord(imageId, environmentId);
    return record?.kind === 'lexical-environment' ? record : null;
  }

  async listLexicalEnvironments(imageId) {
    return (await this.listRecords(imageId)).filter(({kind}) => kind === 'lexical-environment');
  }

  async putBlock(imageId, input) {
    await this.getImage(imageId);
    const at = this.now();
    const block = prepareCandidateRecord('block', imageId, input, {at, mintId: randomUUID});
    await validateCandidateRecord(block, {
      resolve: (ref) => this.getRecord(ref.imageId, ref.objectId),
      resolveKind: async (ref) => (await this.getRecord(ref.imageId, ref.objectId))?.kind ?? null,
      existing: null,
    });
    return await writeRecordWithResidency(this, imageId, block, {expectedVersion: 0, at});
  }

  async getBlock(imageId, blockId) {
    const record = await this.getRecord(imageId, blockId);
    return record?.kind === 'block' ? record : null;
  }

  async listBlocks(imageId) {
    return (await this.listRecords(imageId)).filter(({kind}) => kind === 'block');
  }

  async setRoot(imageId, rootObjectId, {expectedVersion} = {}) {
    const image = await this.getImage(imageId);
    if (!await this.getObject(imageId, rootObjectId)) throw new TypeError(`root object not found: ${rootObjectId}`);
    const at = this.now();
    const stored = await putWithHistory(this.backend, {
      collection: IMAGE_COLLECTION,
      key: imageId,
      value: {...image, rootObjectId, updatedAt: at, _version: undefined},
      expectedVersion: expectedVersion ?? image._version,
      stream: history(imageId),
      event: (saved) => ({type: 'image.root-set', at, rootObjectId, imageVersion: saved._version}),
      check: async (reads) => {
        const named = await reads.dependency(objectRef(imageId, rootObjectId));
        if (named?.kind !== 'object') throw new TypeError(`root object not found: ${rootObjectId}`);
      },
    });
    return stored;
  }

  async history(imageId, options = {}) {
    await this.getImage(imageId);
    return await this.backend.readStream(history(imageId), options);
  }

  // ADR 0071 Q1: the current committed Image frontier — the per-image
  // history-stream high-water revision. This is a stable-current-position fence,
  // not an as-of read, atomic snapshot, retention promise, multi-Image
  // transaction, or Project frontier capture. Reading it advances nothing.
  //
  // Ownership: this method is about the current committed IMAGE FRONTIER. The
  // private history-stream name stays inside the Images layer; the backend's
  // `streamHead` stays about stream heads and never learns what an Image
  // frontier is. Frontier is the HISTORY revision, categorically distinct from a
  // record's per-record `_version` (ADR 0069/0071).
  async frontier(imageId) {
    await this.getImage(imageId);
    return await this.backend.streamHead(history(imageId));
  }

  // ONE view of a local Image, read in ONE backend transaction through that transaction's own
  // methods and nothing else (proposed ADR 0119): the history head F, the Image record, every
  // stored entry of its record collection (tombstones included) in pages, its whole history in
  // pages when `withHistory` asks for it (true, or a function of the captured entries that
  // answers a boolean), and the head again, last. Answers `{imageId, frontier, image, entries,
  // events}` only after the transaction completed, with `events` null when, and only when, no
  // history was asked for.
  //
  // Refused with nothing answered: an Image with peer topology or a record on another node; more
  // records than `recordLimit` or, where the history is asked for, more events than
  // `historyLimit`; a head or an Image record that is not one; a page not answered as asked
  // (`assertCapturePage`); a history that is not exactly the revisions 1..F
  // (`ImageCaptureIncompleteError`); a head that moved between the first read and the last
  // (`StreamRevisionConflictError`); and whatever the backend rejects the transaction with, a
  // read, a page or its completion. It writes nothing, and nothing is run again.
  async captureImageState(imageId, {
    withHistory = false,
    recordLimit = IMAGE_CAPTURE_RECORD_LIMIT,
    historyLimit = IMAGE_CAPTURE_HISTORY_LIMIT,
    pageSize = IMAGE_CAPTURE_PAGE_SIZE,
  } = {}) {
    requireLocalGuardedCreation(this, 'an Image capture');
    assertCaptureCount(recordLimit, 'capture recordLimit');
    assertCaptureCount(historyLimit, 'capture historyLimit');
    assertCaptureCount(pageSize, 'capture pageSize');
    if (typeof withHistory !== 'boolean' && typeof withHistory !== 'function') {
      throw new TypeError('capture withHistory must be a boolean or a function of the captured entries');
    }
    const stream = history(imageId);
    const revision = (head) => {
      if (!Number.isSafeInteger(head) || head < 0) {
        throw new ImageCaptureIncompleteError(imageId, 'its history head was not answered as a revision');
      }
      return head;
    };
    const captured = await this.backend.transaction(async (candidate) => {
      const transaction = assertBackendTransaction(candidate);
      if (typeof transaction.scanPage !== 'function') {
        throw new BackendContractError('an Image capture requires the backend operation scanPage');
      }
      const frontier = revision(await transaction.streamHead(stream));
      const image = await transaction.get(IMAGE_COLLECTION, imageId);
      // An absent record reads as undefined on both backends.
      if (image === undefined || image === null) throw new TypeError(`image not found: ${imageId}`);
      if (typeof image !== 'object' || Array.isArray(image)) {
        throw new ImageCaptureIncompleteError(imageId, 'its Image record was not answered as a record');
      }
      const entries = await captureRecordEntries(transaction, imageId, {recordLimit, pageSize});
      const wanted = typeof withHistory === 'function' ? withHistory(entries) : withHistory;
      if (typeof wanted !== 'boolean') throw new TypeError('capture withHistory must answer a boolean');
      const events = wanted ? await captureHistory(transaction, imageId, stream, frontier, {historyLimit, pageSize}) : null;
      const head = revision(await transaction.streamHead(stream));
      if (head !== frontier) {
        throw new StreamRevisionConflictError({stream, expectedRevision: frontier, actualRevision: head});
      }
      return {frontier, image, entries, events};
    });
    const {frontier, image, entries, events} = captured;
    return Object.freeze({
      imageId,
      frontier,
      image,
      entries: Object.freeze(entries),
      events: events === null ? null : Object.freeze(events),
    });
  }

  async snapshot(imageId, {id = randomUUID(), label = null} = {}) {
    if (typeof id === 'string') requireWellFormedText(id, 'snapshot id');
    const image = await this.getImage(imageId);
    const data = {id, imageId, label, createdAt: this.now(), image, records: await this.listRecords(imageId)};
    return await this.backend.put(snapshots(imageId), id, data, {expectedVersion: 0});
  }
}

// Strip backend-derived `cause` when a publication failure crosses an authorized seam (ADR 0109 +
// Core v0.4.4 amendment), preserving only closed fields (`imageId`, `expectedFrontier`,
// `changeCount`, and closed `settlement` for non-commit). Matched by `error.name`.
function sanitizePublicationFailureError(error) {
  if (error?.name === 'RecordPublicationNotCommittedError') {
    const settlement = VALID_NON_COMMIT_SETTLEMENTS.has(error.settlement)
      ? error.settlement
      : PUBLICATION_NON_COMMIT_SETTLEMENT.UNSPECIFIED;
    return new RecordPublicationNotCommittedError({
      imageId: error.imageId,
      expectedFrontier: error.expectedFrontier,
      changeCount: error.changeCount,
      settlement,
    });
  }
  if (error?.name === 'RecordPublicationOutcomeUnknownError') {
    return new RecordPublicationOutcomeUnknownError({
      imageId: error.imageId,
      expectedFrontier: error.expectedFrontier,
      changeCount: error.changeCount,
    });
  }
  return error;
}

export {
  ImageCaptureIncompleteError,
  ImageService,
  RecordPublicationNotCommittedError,
  RecordPublicationOutcomeUnknownError,
  sanitizePublicationFailureError,
};
