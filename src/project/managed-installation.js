import {assertSynchronousRequire, assertSynchronousRequireResult} from '../authority/authority-service.js';
import {OBJECT_READ_OPERATION, OBJECT_WRITE_OPERATION} from '../authority/object-resource.js';
import {StreamRevisionConflictError, VersionConflictError, assertAppendRevision} from '../backend/backend-contract.js';
import {OBJECT_EDGE_WRITE_OPERATION} from '../callable/image-creation-binding.js';
import {
  createBlockRecord,
  createCodeArtifactRecord,
  createLexicalEnvironmentRecord,
} from '../execution/model.js';
import {
  exportGraphBundleWithSourceMap,
  extractSubBundleFromBundle,
  prepareGraphBundleImport,
} from '../graph/bundle.js';
import {addedReferencesOfRecord} from '../graph/references.js';
import {
  RecordPublicationNotCommittedError,
  RecordPublicationOutcomeUnknownError,
} from '../image/graph-image-service.js';
import {createObjectRecord, createShapeRecord} from '../object/model.js';
import {canonicalizeValue, isObjectRef, objectRef, textValue} from '../value/index.js';
import {TupleMap} from '../support/tuple-map.js';
import {validateProjectReleaseMaterialForRelease} from './graph-release-materialization.js';
import {
  PROJECT_INSTALLATION_HEAD_SHAPE_ID,
  PROJECT_INSTALLATION_MEMBER_SHAPE_ID,
  PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID,
  ensureInstallationShapes,
  installationHeadObjectId,
  listManagedProjectInstallations,
  materializeInstallationRecords,
  materializeInstallationSnapshotRecords,
  readManagedProjectInstallation,
  readManagedProjectInstallationState,
} from './installation-state.js';
import {
  createProjectInstallation,
  normalizeProjectReleaseManifest,
  planProjectUpgrade,
} from './model.js';
import {
  createCanonicalRecordAllocator,
  observeRecordsInDemandRounds,
  requireObjectsInCanonicalOrder,
  requireProjectMaterializations,
  translateOwnerAllocationCollision,
} from './object-demands.js';

const PROJECT_INSTALLATION_PROVENANCE_V1 = 'lagrange-project-installation-provenance/v1';

// Managed Project installation coordinator (ADR 0076 Decisions 2, 4–9, 11 and
// 13). This is the ONE owner of lifecycle sequencing only. Graph translation,
// descriptor semantics, durable-state translation and atomic publication remain
// delegated to their existing owners.

class ManagedProjectInstallationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ManagedProjectInstallationError';
    Object.assign(this, details);
  }
}

class ManagedProjectInstallationConflictError extends ManagedProjectInstallationError {
  constructor({targetImageId, projectId, currentReleaseId, desiredReleaseId}) {
    super(
      `managed Project ${projectId} in Image ${targetImageId} is at release ${currentReleaseId}; `
      + `desired release ${desiredReleaseId} requires upgrade`,
      {targetImageId, projectId, currentReleaseId, desiredReleaseId},
    );
    this.name = 'ManagedProjectInstallationConflictError';
  }
}

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ManagedProjectInstallationError(`${label} must be a non-empty string`);
  }
  return value;
}

function requireImages(images) {
  const methods = ['getRecord', 'putShape', 'createRecords'];
  if (!images || typeof images !== 'object' || methods.some((method) => typeof images[method] !== 'function')) {
    throw new ManagedProjectInstallationError(`images must provide ${methods.join(', ')}`);
  }
  return images;
}

function decideExisting(existing, desiredRelease) {
  if (existing.releaseId === desiredRelease.releaseId) return existing;
  throw new ManagedProjectInstallationConflictError({
    targetImageId: existing.targetImageId,
    projectId: desiredRelease.projectId,
    currentReleaseId: existing.releaseId,
    desiredReleaseId: desiredRelease.releaseId,
  });
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

// An Image view for checking the installation Shapes under demands (ADR 0113): it reads, and
// refuses to create one.
function withoutShapeCreation(images) {
  return Object.freeze({
    getRecord: (imageId, objectId) => images.getRecord(imageId, objectId),
    putShape: (imageId, shape) => {
      throw new ManagedProjectInstallationError(
        `managed Project installation Shape ${shape?.id} is missing in Image ${imageId}; an authorized upgrade does not create it`,
        {targetImageId: imageId},
      );
    },
  });
}

async function discoverReusableSubgraphBindings({
  images,
  desiredRelease,
  desiredBundle,
  candidateMembers = [],
  crypto,
} = {}) {
  const preboundLocalRefs = {};
  const localIdByTarget = new TupleMap(2);
  const reusedMemberKeys = [];
  const reusedInstallationMap = new Map();
  if (!Array.isArray(candidateMembers) || candidateMembers.length === 0) {
    return {preboundLocalRefs, reusedMemberKeys, reusedInstallations: []};
  }

  // Index candidate installed members by both (key) and (subBundle contentIdentity).
  const candidateExportsByKey = new Map();
  const candidateExportsByIdentity = new Map();
  for (const cand of candidateMembers) {
    // eslint-disable-next-line no-await-in-loop
    const exported = await exportGraphBundleWithSourceMap({
      images,
      roots: {root: cand.target},
      referencePolicy: {classify: () => 'internal'},
      crypto,
    });
    const entry = {
      ...exported,
      sourceProjectId: cand.sourceProjectId ?? null,
      sourceReleaseId: cand.sourceReleaseId ?? null,
    };
    if (!candidateExportsByKey.has(cand.key)) {
      candidateExportsByKey.set(cand.key, entry);
    }
    if (!candidateExportsByIdentity.has(exported.contentIdentity)) {
      candidateExportsByIdentity.set(exported.contentIdentity, entry);
    }
  }

  for (const member of desiredRelease.members) {
    const rootLocalId = desiredBundle.roots[member.key];
    // eslint-disable-next-line no-await-in-loop
    const desiredSub = await extractSubBundleFromBundle({
      bundle: desiredBundle,
      rootLocalId,
      rootKey: 'root',
      crypto,
    });

    // Prefer same-key candidate if its sub-bundle contentIdentity matches; otherwise fall back to any candidate with matching sub-bundle contentIdentity.
    const sameKeyCand = candidateExportsByKey.get(member.key);
    const matchingExport =
      sameKeyCand && sameKeyCand.contentIdentity === desiredSub.contentIdentity
        ? sameKeyCand
        : candidateExportsByIdentity.get(desiredSub.contentIdentity) ?? null;

    if (matchingExport) {
      // A matching closure supplies one whole graph correspondence, not an
      // independent set of reusable values. Its mapping is bijective within
      // the canonical sub-bundle; overlapping accepted closures must agree
      // in both directions. Never keep part of a conflicting candidate: that
      // would retain edges inconsistent with the imported release.
      const bindings = Object.entries(desiredSub.subLocalToBundleLocal)
        .map(([subLocalId, bundleLocalId]) => [bundleLocalId, matchingExport.localToSourceRef[subLocalId]]);
      const compatible = bindings.every(([localId, ref]) => {
        const previous = preboundLocalRefs[localId];
        const previousLocalId = localIdByTarget.get([ref.imageId, ref.objectId]);
        return (!previous || (previous.imageId === ref.imageId && previous.objectId === ref.objectId))
          && (previousLocalId === undefined || previousLocalId === localId);
      });
      if (!compatible) continue;
      if (matchingExport.sourceProjectId && matchingExport.sourceReleaseId) {
        const instKey = `${matchingExport.sourceProjectId}:${matchingExport.sourceReleaseId}`;
        reusedInstallationMap.set(instKey, {
          projectId: matchingExport.sourceProjectId,
          releaseId: matchingExport.sourceReleaseId,
        });
      }
      for (const [localId, ref] of bindings) {
        preboundLocalRefs[localId] = ref;
        localIdByTarget.set([ref.imageId, ref.objectId], localId);
      }
    }
  }

  // A member reached through another accepted root is reused even when it
  // had no independent matching candidate. Report the final correspondence,
  // not the intermediate matching decisions.
  for (const member of desiredRelease.members) {
    if (Object.hasOwn(preboundLocalRefs, desiredBundle.roots[member.key])) reusedMemberKeys.push(member.key);
  }
  const reusedInstallations = [...reusedInstallationMap.values()].sort((a, b) =>
    a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0,
  );
  return {preboundLocalRefs, reusedMemberKeys, reusedInstallations};
}

// A transient approval from the trusted host, NOT a catalog wire format,
// publisher credential, or interpretation of Project member roles.
function normalizeLocalInfrastructureApproval(approval, targetImageId) {
  const plain = (value) => value && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const fields = ['projectId', 'releaseId', 'targetImageId', 'expectedFrontier', 'requiredRootKeys', 'infrastructureRoots'];
  if (!plain(approval) || Object.keys(approval).length !== fields.length
    || fields.some((key) => !Object.hasOwn(approval, key))) {
    throw new ManagedProjectInstallationError('guarded install requires an explicit local infrastructure approval');
  }
  if (approval.targetImageId !== targetImageId) {
    throw new ManagedProjectInstallationError('approval target Image does not match');
  }
  const projectId = requiredText(approval.projectId, 'approved projectId');
  const releaseId = requiredText(approval.releaseId, 'approved releaseId');
  const expectedFrontier = assertAppendRevision(approval.expectedFrontier);
  if (!Array.isArray(approval.requiredRootKeys) || approval.requiredRootKeys.length === 0
    || Array.from(approval.requiredRootKeys).some((key) => typeof key !== 'string' || key.length === 0)
    || new Set(approval.requiredRootKeys).size !== approval.requiredRootKeys.length) {
    throw new ManagedProjectInstallationError('approval requires distinct existing release root keys');
  }
  const requiredRootKeys = [...approval.requiredRootKeys].sort();
  if (!plain(approval.infrastructureRoots)) {
    throw new ManagedProjectInstallationError('approval infrastructureRoots must be a plain map');
  }
  const actualKeys = Object.keys(approval.infrastructureRoots).sort();
  if (actualKeys.length !== requiredRootKeys.length || actualKeys.some((key, index) => key !== requiredRootKeys[index])) {
    throw new ManagedProjectInstallationError('approved infrastructure root keys and resolved targets must match exactly');
  }
  const infrastructureRoots = Object.fromEntries(requiredRootKeys.map((key) => {
    const ref = canonicalizeValue(approval.infrastructureRoots[key]);
    if (!isObjectRef(ref) || ref.imageId !== targetImageId) {
      throw new ManagedProjectInstallationError('approved infrastructure roots must be unpinned local refs');
    }
    return [key, objectRef(ref.imageId, ref.objectId)];
  }));
  return deepFreeze({projectId, releaseId, targetImageId, expectedFrontier, requiredRootKeys, infrastructureRoots});
}

async function deriveApprovedInfrastructureBindings({images, targetImageId, bundle, approval, crypto}) {
  const required = await extractSubBundleFromBundle({bundle, rootKeys: approval.requiredRootKeys, crypto});
  const available = await exportGraphBundleWithSourceMap({
    images,
    roots: approval.infrastructureRoots,
    referencePolicy: {classify: (ref) => ref.imageId === targetImageId ? 'internal' : 'external'},
    crypto,
  });
  const availableKeys = Object.keys(available.bundle.roots).sort();
  if (availableKeys.length !== approval.requiredRootKeys.length
    || availableKeys.some((key, index) => key !== approval.requiredRootKeys[index])
    || Object.keys(available.bundle.externals).length !== 0
    || required.contentIdentity !== available.contentIdentity) {
    throw new ManagedProjectInstallationError('incompatible infrastructure: complete approved closure differs');
  }
  const correspondence = new Map();
  const targetIds = new Set();
  for (const [subId, bundleId] of Object.entries(required.subLocalToBundleLocal)) {
    const ref = available.localToSourceRef[subId];
    if (!isObjectRef(ref) || ref.imageId !== targetImageId
      || correspondence.has(bundleId) || targetIds.has(ref.objectId)) {
      throw new ManagedProjectInstallationError('incompatible infrastructure: nonlocal or non-injective correspondence');
    }
    correspondence.set(bundleId, ref);
    targetIds.add(ref.objectId);
  }
  if (correspondence.size !== Object.keys(required.bundle.records).length
    || targetIds.size !== Object.keys(available.localToSourceRef).length) {
    throw new ManagedProjectInstallationError('incompatible infrastructure: incomplete correspondence');
  }
  const requiredKeys = new Set(approval.requiredRootKeys);
  const applicationKeys = Object.keys(bundle.roots).filter((key) => !requiredKeys.has(key));
  if (applicationKeys.length === 0 || applicationKeys.some((key) => correspondence.has(bundle.roots[key]))) {
    throw new ManagedProjectInstallationError('approved infrastructure must not absorb application member roots');
  }
  return {
    preboundLocalRefs: Object.fromEntries(correspondence),
    reusedMemberKeys: [...approval.requiredRootKeys],
    reusedInstallations: [],
  };
}

async function installManagedProjectRelease(options = {}) {
  return await installManagedProjectReleaseInternal(options);
}

// Trusted local first-install seam. Approval must be supplied by a host that
// resolved the selected roles under its own policy after observing frontier.
// No authority is conferred and no automatic refresh, acquire or activation.
// Installation Shapes must already exist before the approved observation.
async function installManagedProjectReleaseAtFrontier({images, targetImageId, release, material, approval, crypto} = {}) {
  requireImages(images);
  requiredText(targetImageId, 'targetImageId');
  if (typeof images.frontier !== 'function' || typeof images.createRecordsAtFrontier !== 'function') {
    throw new ManagedProjectInstallationError('guarded install requires the explicit frontier publication capability');
  }
  const approved = normalizeLocalInfrastructureApproval(approval, targetImageId);
  return await installManagedProjectReleaseInternal({images, targetImageId, release, material, crypto}, approved);
}

async function installManagedProjectReleaseInternal({
  images,
  targetImageId,
  release,
  material,
  reuseExistingInstallations = false,
  provenance = null,
  crypto,
} = {}, approved = null) {
  requireImages(images);
  requiredText(targetImageId, 'targetImageId');

  // Complete semantic preflight before any target-side write. The existing
  // owners isolate and freeze both inputs, so caller mutation cannot race the
  // later preparation/publication window.
  const normalizedRelease = normalizeProjectReleaseManifest(release);
  const validatedMaterial = validateProjectReleaseMaterialForRelease({
    release: normalizedRelease,
    material,
    crypto,
  });

  if (approved) {
    if (approved.projectId !== normalizedRelease.projectId || approved.releaseId !== normalizedRelease.releaseId) {
      throw new ManagedProjectInstallationError('approval does not match the exact selected Project release');
    }
    // This first controlled lane binds a closed local infrastructure closure,
    // not release dependencies. Refuse declarations until their own exact
    // dependency admission contract is implemented; never ignore them.
    if (normalizedRelease.dependencies.length !== 0) {
      throw new ManagedProjectInstallationError('guarded first install does not yet admit declared release dependencies');
    }
    if (await images.frontier(targetImageId) !== approved.expectedFrontier) {
      throw new ManagedProjectInstallationError('approved target frontier is stale before installation');
    }
  }

  // The deterministic head is the sole installation witness. Existing state
  // short-circuits before Shape bootstrap, id minting or publication.
  const existing = await readManagedProjectInstallation({
    images,
    targetImageId,
    projectId: normalizedRelease.projectId,
  });
  if (existing) {
    if (approved) {
      throw new ManagedProjectInstallationError('guarded first install requires an absent installation; read existing state for recovery');
    }
    return decideExisting(existing, normalizedRelease);
  }

  // Shapes are harmless schema, never installation state. Their owner handles
  // concurrent bootstrap and fixed-definition divergence. In the approved
  // lane, bootstrap is a separate trusted operation BEFORE observation.
  if (!approved) await ensureInstallationShapes({images, targetImageId});

  let preboundLocalRefs = {};
  let reusedMemberKeys = [];
  let reusedInstallations = [];
  if (approved) {
    const discovered = await deriveApprovedInfrastructureBindings({
      images, targetImageId, bundle: validatedMaterial.bundle, approval: approved, crypto,
    });
    preboundLocalRefs = discovered.preboundLocalRefs;
    reusedMemberKeys = discovered.reusedMemberKeys;
  } else if (reuseExistingInstallations && typeof images.listObjects === 'function') {
    const otherInstallations = await listManagedProjectInstallations({images, targetImageId});
    const candidateMembers = otherInstallations.flatMap((inst) =>
      inst.members.map((m) => ({
        ...m,
        sourceProjectId: inst.projectId,
        sourceReleaseId: inst.releaseId,
      })),
    );
    const discovered = await discoverReusableSubgraphBindings({
      images,
      desiredRelease: normalizedRelease,
      desiredBundle: validatedMaterial.bundle,
      candidateMembers,
      crypto,
    });
    preboundLocalRefs = discovered.preboundLocalRefs;
    reusedMemberKeys = discovered.reusedMemberKeys;
    reusedInstallations = discovered.reusedInstallations;
  }

  // One canonical allocator governs every dynamically minted record id across both
  // bundle import preparation and installation record materialization (beads 0pw6, 1q19).
  const allocator = createCanonicalRecordAllocator({crypto, label: 'managed installation record id'});

  // One shared graph owner prepares fresh ids/refs without durable effect.
  const plan = await prepareGraphBundleImport({
    images,
    targetImageId,
    bundle: validatedMaterial.bundle,
    expectedContentIdentity: validatedMaterial.contentIdentity,
    preboundLocalRefs,
    crypto: allocator.crypto,
  });
  const installation = createProjectInstallation({
    release: normalizedRelease,
    targetImageId,
    targets: plan.roots,
  });
  const totalBundleRecords = Object.keys(validatedMaterial.bundle.records).length;
  const installationProvenance =
    provenance !== null || reuseExistingInstallations || approved !== null
      ? deepFreeze({
          format: PROJECT_INSTALLATION_PROVENANCE_V1,
          operation: 'install',
          projectId: normalizedRelease.projectId,
          targetImageId,
          fromReleaseId: null,
          toReleaseId: normalizedRelease.releaseId,
          sourceReleaseProvenance: provenance ? structuredClone(provenance) : null,
          reusedMemberKeys: [...reusedMemberKeys].sort(),
          replacedMemberKeys: [],
          installedMemberKeys: normalizedRelease.members
            .map((m) => m.key)
            .filter((k) => !reusedMemberKeys.includes(k)),
          importedMemberKeys: normalizedRelease.members
            .map((m) => m.key)
            .filter((k) => !reusedMemberKeys.includes(k))
            .sort(),
          detachedMemberKeys: [],
          reusedInstallations,
          reusedRecordCount: totalBundleRecords - plan.recordInputs.length,
          createdRecordCount: plan.recordInputs.length,
        })
      : null;
  const installationRecords = materializeInstallationRecords({
    installation,
    provenance: installationProvenance,
    crypto: allocator.crypto,
  });

  // The sole installation effect: graph + members + snapshot + deterministic
  // head are insert-only candidates in ONE createRecords transaction. Only a
  // conflict on that exact head key is an install race; owner-allocated id
  // collisions translate to a static collision refusal and every other failure
  // propagates unchanged while the batch owner guarantees zero partials.
  try {
    const records = [...plan.recordInputs, ...installationRecords];
    if (approved) {
      await images.createRecordsAtFrontier(targetImageId, records, approved.expectedFrontier);
    } else {
      await images.createRecords(targetImageId, records);
    }
  } catch (error) {
    if (approved) throw translateOwnerAllocationCollision(error, allocator); // No automatic reapproval/adopt-winner in this lane.
    const headId = installationHeadObjectId(normalizedRelease.projectId);
    const isVersionConflict =
      error instanceof VersionConflictError || error?.name === 'VersionConflictError';
    if (!isVersionConflict || error.key !== headId) {
      throw translateOwnerAllocationCollision(error, allocator);
    }
    const winner = await readManagedProjectInstallation({
      images,
      targetImageId,
      projectId: normalizedRelease.projectId,
    });
    if (!winner) {
      throw new ManagedProjectInstallationError(
        `managed Project head ${headId} conflicted but no committed installation can be read`,
        {cause: error, targetImageId, projectId: normalizedRelease.projectId},
      );
    }
    return decideExisting(winner, normalizedRelease);
  }

  return installation;
}

const RECORD_MODEL = Object.freeze({
  shape: createShapeRecord,
  object: createObjectRecord,
  'code-artifact': createCodeArtifactRecord,
  'lexical-environment': createLexicalEnvironmentRecord,
  block: createBlockRecord,
});

const PUBLICATION_FAILURES = new Map([
  ['RecordPublicationNotCommittedError', RecordPublicationNotCommittedError],
  ['RecordPublicationOutcomeUnknownError', RecordPublicationOutcomeUnknownError],
]);

const samePosition = (position, ...parts) =>
  position.length === parts.length && parts.every((part, index) => position[index] === part);

// Classify every reference target held by the freshly created records of an upgrade publication
// using the single canonical owner (`addedReferencesOfRecord` over `positionedReferencesOfRecord`).
// Exempt:
//   1. Unpinned local references to records freshly created in THIS SAME atomic publication
//      (independently admitted by `project/materialize`, ADR 0067);
//   2. Fixed installation-representation Shapes in their exact `['shape']` position on
//      installation member/snapshot records ONLY (unsteerable);
//   3. A kept member key pointing to the EXACT same target it already held in the current
//      installation, in `['slot', 'installation-member-target']` position ONLY.
// Every other reference to an existing record requires `object/edge-write` (bead a3hj).
function classifyUpgradeEdgeWriteTargets({
  targetImageId,
  planRecordInputs,
  memberRecords,
  snapshot,
  existingInstallation,
}) {
  const freshlyCreatedIds = new Set([
    ...planRecordInputs.map((record) => record.id),
    ...memberRecords.map((record) => record.id),
    snapshot.id,
  ]);
  const existingTargetByMemberKey = new Map(
    existingInstallation.members.map((member) => [member.key, member.target]),
  );

  const targets = [];
  const collect = (record, role) => {
    const model = RECORD_MODEL[record.kind];
    if (!model) {
      throw new ManagedProjectInstallationError(`unsupported record kind in upgrade batch: ${record.kind}`);
    }
    // Strip metadata only for this pure reference walk; `publishRecordChangesAtFrontier` validates
    // the real record metadata (forbidding embedded references) before any write.
    const normalized = model({...record, imageId: targetImageId, metadata: {}});
    for (const {position, reference} of addedReferencesOfRecord(null, normalized)) {
      if (
        reference.kind === 'ref'
        && reference.imageId === targetImageId
        && freshlyCreatedIds.has(reference.objectId)
      ) {
        continue;
      }
      if (
        role === 'member'
        && samePosition(position, 'shape')
        && reference.kind === 'ref'
        && reference.imageId === targetImageId
        && reference.objectId === PROJECT_INSTALLATION_MEMBER_SHAPE_ID
      ) {
        continue;
      }
      if (
        role === 'snapshot'
        && samePosition(position, 'shape')
        && reference.kind === 'ref'
        && reference.imageId === targetImageId
        && reference.objectId === PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID
      ) {
        continue;
      }
      if (
        role === 'member'
        && samePosition(position, 'slot', 'installation-member-target')
        && reference.kind === 'ref'
      ) {
        const memberKey = record.slots?.['installation-member-key']?.value;
        const previousTarget = existingTargetByMemberKey.get(memberKey);
        if (
          previousTarget
          && previousTarget.kind === 'ref'
          && previousTarget.imageId === reference.imageId
          && previousTarget.objectId === reference.objectId
        ) {
          continue;
        }
      }
      targets.push({imageId: reference.imageId, objectId: reference.objectId});
    }
  };

  for (const record of planRecordInputs) collect(record, 'bundle');
  for (const record of memberRecords) collect(record, 'member');
  collect(snapshot, 'snapshot');
  return targets;
}

async function upgradeManagedProjectRelease(options = {}) {
  return await upgradeManagedProjectReleaseInternal(options);
}

// The ONE upgrade implementation. `demands` is what the authorized seam adds to it (ADR 0113):
// `demands.read(identities)` is told every record before it is read, `demands.write(identities)`
// every record of the batch before it is written, `demands.edgeWrite(identities)` every non-fresh
// non-exempt target of a newly stored edge, and `demands.materialize(entries)` every distinct
// `(kind, representation?)` created in the atomic publication; any of them may throw.
// The trusted-host upgrade passes none and demands nothing.
async function upgradeManagedProjectReleaseInternal({
  images,
  targetImageId,
  release,
  material,
  expectedReleaseId = null,
  reuseUnchangedMembers = true,
  reuseAcrossInstallations = false,
  provenance = null,
  crypto,
} = {}, demands = null) {
  requireImages(images);
  if (typeof images.frontier !== 'function' || typeof images.publishRecordChangesAtFrontier !== 'function') {
    throw new ManagedProjectInstallationError(
      'images must provide frontier and publishRecordChangesAtFrontier for upgradeManagedProjectRelease',
    );
  }
  requiredText(targetImageId, 'targetImageId');
  if (expectedReleaseId !== null && expectedReleaseId !== undefined) {
    requiredText(expectedReleaseId, 'expectedReleaseId');
  }

  const normalizedRelease = normalizeProjectReleaseManifest(release);
  const validatedMaterial = validateProjectReleaseMaterialForRelease({
    release: normalizedRelease,
    material,
    crypto,
  });

  // Capture the target Image frontier BEFORE reading the installation or any reused closure
  // record (ADR 0113 amendment, bead a3hj): any concurrent change to `targetImageId` (including a
  // reused installed record or the installation head) before publication rejects atomically with
  // zero writes.
  const expectedFrontier = await images.frontier(targetImageId);

  // Under demands the head was demanded by the seam; the snapshot and the member records it
  // leads to are demanded here, each round before it is read.
  const beforeReachedRead = demands ? demands.read : null;
  const existingState = await readManagedProjectInstallationState({
    images,
    targetImageId,
    projectId: normalizedRelease.projectId,
    beforeReachedRead,
  });
  if (!existingState) {
    throw new ManagedProjectInstallationError(
      `cannot upgrade absent managed Project ${normalizedRelease.projectId} in Image ${targetImageId}`,
      {targetImageId, projectId: normalizedRelease.projectId},
    );
  }

  if (
    expectedReleaseId !== null
    && expectedReleaseId !== undefined
    && existingState.installation.releaseId !== expectedReleaseId
  ) {
    throw new ManagedProjectInstallationConflictError({
      targetImageId,
      projectId: normalizedRelease.projectId,
      currentReleaseId: existingState.installation.releaseId,
      desiredReleaseId: expectedReleaseId,
    });
  }

  const reconciliation = planProjectUpgrade({
    installation: existingState.installation,
    nextRelease: normalizedRelease,
  });

  if (existingState.installation.releaseId === normalizedRelease.releaseId) {
    const memberKeys = existingState.installation.members.map((m) => m.key);
    return deepFreeze({
      installation: existingState.installation,
      reconciliation,
      upgraded: false,
      previousReleaseId: existingState.installation.releaseId,
      reusedMemberKeys: memberKeys,
      replacedMemberKeys: [],
      installedMemberKeys: [],
      importedMemberKeys: [],
      detachedMemberKeys: [],
      reusedRecordCount: Object.keys(validatedMaterial.bundle.records).length,
      createdRecordCount: 0,
      provenance: existingState.provenance,
    });
  }

  // The three installation Shapes are read and compared with their fixed definitions. Under
  // demands they are demanded first and never created: no write is authorized here, and an
  // installation that could be read has its Shapes.
  await ensureInstallationShapes({
    images: demands ? withoutShapeCreation(images) : images,
    targetImageId,
    beforeRead: demands ? demands.read : null,
  });

  let preboundLocalRefs = {};
  let reusedMemberKeys = [];
  let reusedInstallations = [];
  let candidateMembers = [];
  if (reuseUnchangedMembers) {
    candidateMembers = existingState.installation.members.map((m) => ({
      ...m,
      sourceProjectId: existingState.installation.projectId,
      sourceReleaseId: existingState.installation.releaseId,
    }));
    if (reuseAcrossInstallations && typeof images.listObjects === 'function') {
      const allInstallations = await listManagedProjectInstallations({images, targetImageId});
      for (const inst of allInstallations) {
        if (inst.projectId !== normalizedRelease.projectId) {
          for (const m of inst.members) {
            candidateMembers.push({
              ...m,
              sourceProjectId: inst.projectId,
              sourceReleaseId: inst.releaseId,
            });
          }
        }
      }
    }
  }

  // The reuse discovery and the import preparation read the reference closure of the candidate
  // member targets and nothing else. Under demands that closure is demanded and read in rounds
  // first, and both then read the observed records only: a record outside it is refused, never
  // fetched.
  const closureImages = demands
    ? await observeRecordsInDemandRounds({
        images,
        targets: candidateMembers.map((candidate) => candidate.target),
        demandRead: demands.read,
        refuse: () => {
          throw new ManagedProjectInstallationError('authorized managed Project upgrade read a record it had not demanded');
        },
      })
    : images;

  if (reuseUnchangedMembers) {
    const discovered = await discoverReusableSubgraphBindings({
      images: closureImages,
      desiredRelease: normalizedRelease,
      desiredBundle: validatedMaterial.bundle,
      candidateMembers,
      crypto,
    });
    preboundLocalRefs = discovered.preboundLocalRefs;
    reusedMemberKeys = discovered.reusedMemberKeys;
    reusedInstallations = discovered.reusedInstallations;
  }

  // One canonical allocator governs every dynamically minted record id across both
  // bundle import preparation and installation snapshot/member materialization (beads 0pw6, 1q19).
  const allocator = createCanonicalRecordAllocator({crypto, label: 'managed upgrade record id'});

  const plan = await prepareGraphBundleImport({
    images: closureImages,
    targetImageId,
    bundle: validatedMaterial.bundle,
    expectedContentIdentity: validatedMaterial.contentIdentity,
    preboundLocalRefs,
    crypto: allocator.crypto,
  });

  const installation = createProjectInstallation({
    release: normalizedRelease,
    targetImageId,
    targets: plan.roots,
  });

  const totalBundleRecords = Object.keys(validatedMaterial.bundle.records).length;
  const reusedSet = new Set(reusedMemberKeys);
  const replacedMemberKeys = reconciliation.actions
    .filter((a) => (a.kind === 'replace' || a.kind === 'retain') && !reusedSet.has(a.key))
    .map((a) => a.key);
  const installedMemberKeys = reconciliation.actions
    .filter((a) => a.kind === 'install' && !reusedSet.has(a.key))
    .map((a) => a.key);
  const importedMemberKeys = [...replacedMemberKeys, ...installedMemberKeys].sort();
  const detachedMemberKeys = reconciliation.actions
    .filter((a) => a.kind === 'detach')
    .map((a) => a.key);
  const reusedRecordCount = totalBundleRecords - plan.recordInputs.length;
  const createdRecordCount = plan.recordInputs.length;

  const installationProvenance = deepFreeze({
    format: PROJECT_INSTALLATION_PROVENANCE_V1,
    operation: 'upgrade',
    projectId: normalizedRelease.projectId,
    targetImageId,
    previousReleaseId: existingState.installation.releaseId,
    fromReleaseId: existingState.installation.releaseId,
    toReleaseId: normalizedRelease.releaseId,
    sourceReleaseProvenance: provenance ? structuredClone(provenance) : null,
    reusedMemberKeys: [...reusedMemberKeys].sort(),
    replacedMemberKeys,
    installedMemberKeys,
    importedMemberKeys,
    detachedMemberKeys,
    reusedInstallations,
    reusedRecordCount,
    createdRecordCount,
  });

  const {memberRecords, snapshot, snapshotRef} = materializeInstallationSnapshotRecords({
    installation,
    provenance: installationProvenance,
    crypto: allocator.crypto,
  });

  // Atomically publish ALL new graph records, the new installation member and snapshot records,
  // AND the installation head update in ONE `publishRecordChangesAtFrontier` transaction
  // conditional on `expectedFrontier` and `existingState.headVersion` (ADR 0109, ADR 0113
  // amendment, bead a3hj). Under demands, every batch read, batch write, non-exempt edge target,
  // and created `(kind, representation?)` (`project/materialize`) is demanded before publication.
  const batch = [...plan.recordInputs, ...memberRecords, snapshot];
  const headSpec = {
    kind: 'object',
    id: existingState.headId,
    shape: objectRef(targetImageId, PROJECT_INSTALLATION_HEAD_SHAPE_ID),
    behavior: null,
    slots: {
      'installation-project-id': textValue(normalizedRelease.projectId),
      'installation-snapshot': snapshotRef,
    },
  };
  const changes = [
    ...batch.map((record) => ({insert: record})),
    {update: headSpec, expectedVersion: existingState.headVersion},
  ];
  if (demands) {
    const batchIdentities = batch.map((record) => ({imageId: targetImageId, objectId: record.id}));
    demands.read(batchIdentities);
    demands.write(batchIdentities);
    const edgeWriteTargets = classifyUpgradeEdgeWriteTargets({
      targetImageId,
      planRecordInputs: plan.recordInputs,
      memberRecords,
      snapshot,
      existingInstallation: existingState.installation,
    });
    demands.edgeWrite(edgeWriteTargets);
    const materializationEntries = batch.map((record) => (
      record.kind === 'code-artifact'
        ? {kind: record.kind, representation: record.representation}
        : {kind: record.kind}
    ));
    demands.materialize(materializationEntries);
  }
  try {
    await images.publishRecordChangesAtFrontier(targetImageId, changes, expectedFrontier);
  } catch (error) {
    const isVersionConflict =
      error instanceof VersionConflictError || error?.name === 'VersionConflictError';
    if (isVersionConflict && error.key !== existingState.headId) {
      throw translateOwnerAllocationCollision(error, allocator);
    }
    const isConflict =
      isVersionConflict
      || error instanceof StreamRevisionConflictError
      || error?.name === 'StreamRevisionConflictError';
    if (!isConflict) {
      if (demands) {
        const Sanitized = PUBLICATION_FAILURES.get(error?.name);
        if (Sanitized) {
          throw new Sanitized({
            imageId: error.imageId,
            expectedFrontier: error.expectedFrontier,
            changeCount: error.changeCount,
          });
        }
      }
      throw error;
    }
    const winner = await readManagedProjectInstallationState({
      images,
      targetImageId,
      projectId: normalizedRelease.projectId,
      beforeReachedRead,
    });
    if (winner && winner.installation.releaseId === normalizedRelease.releaseId) {
      return deepFreeze({
        installation: winner.installation,
        reconciliation,
        upgraded: false,
        previousReleaseId: existingState.installation.releaseId,
        reusedMemberKeys,
        replacedMemberKeys,
        installedMemberKeys,
        importedMemberKeys,
        detachedMemberKeys,
        reusedRecordCount,
        createdRecordCount: 0,
        provenance: winner.provenance,
      });
    }
    if (winner && winner.headVersion === existingState.headVersion) {
      throw new ManagedProjectInstallationError(
        `target Image ${targetImageId} changed while preparing managed Project ${normalizedRelease.projectId} upgrade; nothing was written`,
        {targetImageId, projectId: normalizedRelease.projectId},
      );
    }
    throw new ManagedProjectInstallationConflictError({
      targetImageId,
      projectId: normalizedRelease.projectId,
      currentReleaseId: winner?.installation?.releaseId ?? existingState.installation.releaseId,
      desiredReleaseId: normalizedRelease.releaseId,
    });
  }

  return deepFreeze({
    installation,
    reconciliation,
    upgraded: true,
    previousReleaseId: existingState.installation.releaseId,
    reusedMemberKeys: [...reusedMemberKeys].sort(),
    replacedMemberKeys,
    installedMemberKeys,
    importedMemberKeys,
    detachedMemberKeys,
    reusedRecordCount,
    createdRecordCount,
    provenance: installationProvenance,
  });
}

async function authorizedUpgradeManagedProjectRelease({
  authority,
  authorityContext,
  images,
  targetImageId,
  release,
  material,
  expectedReleaseId = null,
  reuseUnchangedMembers = true,
  reuseAcrossInstallations = false,
  provenance = null,
  require,
  crypto,
} = {}) {
  requireImages(images);
  if (typeof images.frontier !== 'function' || typeof images.publishRecordChangesAtFrontier !== 'function') {
    throw new ManagedProjectInstallationError(
      'images must provide frontier and publishRecordChangesAtFrontier for authorizedUpgradeManagedProjectRelease',
    );
  }
  requiredText(targetImageId, 'targetImageId');
  const normalizedRelease = normalizeProjectReleaseManifest(release);
  validateProjectReleaseMaterialForRelease({
    release: normalizedRelease,
    material,
    crypto,
  });

  const label = 'authorizedUpgradeManagedProjectRelease';
  let boundAuthorityRequire = null;
  if (typeof require === 'function') {
    assertSynchronousRequire(require, label);
  } else if (authority) {
    const authorityRequire = authority.require;
    if (typeof authorityRequire !== 'function') {
      throw new TypeError(
        `${label} requires either a require function or {authority, authorityContext}`,
      );
    }
    assertSynchronousRequire(authorityRequire, label);
    boundAuthorityRequire = authorityRequire;
  } else {
    throw new TypeError(
      `${label} requires either a require function or {authority, authorityContext}`,
    );
  }

  const requireOne = (demand) => {
    if (typeof require === 'function') {
      assertSynchronousRequire(require, label);
      const result = require.length >= 2
        ? require(demand.operation, demand.resource)
        : require(demand);
      assertSynchronousRequireResult(result, label);
    } else if (boundAuthorityRequire !== null) {
      assertSynchronousRequire(boundAuthorityRequire, label);
      const result = boundAuthorityRequire.call(authority, authorityContext, demand);
      assertSynchronousRequireResult(result, label);
    } else {
      throw new TypeError(
        `${label} requires either a require function or {authority, authorityContext}`,
      );
    }
  };
  const demands = Object.freeze({
    read: (identities) => requireObjectsInCanonicalOrder(requireOne, OBJECT_READ_OPERATION, identities),
    write: (identities) => requireObjectsInCanonicalOrder(requireOne, OBJECT_WRITE_OPERATION, identities),
    edgeWrite: (identities) => requireObjectsInCanonicalOrder(requireOne, OBJECT_EDGE_WRITE_OPERATION, identities),
    materialize: (entries) => requireProjectMaterializations(requireOne, {
      imageId: targetImageId,
      projectId: normalizedRelease.projectId,
      entries,
    }),
  });

  // ADR 0113. The head is demanded for writing, then for reading, before any read: its record
  // names the snapshot, and what the upgrade answers (a conflict naming the installed release,
  // a replay returning the installation) is read through it. Every further record is demanded
  // by the one upgrade implementation just before it is read or written.
  const head = [{imageId: targetImageId, objectId: installationHeadObjectId(normalizedRelease.projectId)}];
  demands.write(head);
  demands.read(head);

  // Reuse across installations finds its candidates by listing the whole Image and reading every
  // other Project's installation. A caller's grants name records, not an Image, so this seam
  // refuses the option before any read and never forwards it. The trusted-host upgrade keeps it.
  if (reuseAcrossInstallations) {
    throw new TypeError(
      'authorizedUpgradeManagedProjectRelease does not support reuseAcrossInstallations: '
      + 'it would list the whole Image and read other installations under the caller\'s authority',
    );
  }

  return await upgradeManagedProjectReleaseInternal({
    images,
    targetImageId,
    release: normalizedRelease,
    material,
    expectedReleaseId,
    reuseUnchangedMembers,
    provenance,
    crypto,
  }, demands);
}

export {
  ManagedProjectInstallationConflictError,
  ManagedProjectInstallationError,
  PROJECT_INSTALLATION_PROVENANCE_V1,
  authorizedUpgradeManagedProjectRelease,
  installManagedProjectRelease,
  installManagedProjectReleaseAtFrontier,
  upgradeManagedProjectRelease,
};
