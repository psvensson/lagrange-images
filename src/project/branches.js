import {assertSynchronousRequire, assertSynchronousRequireResult} from '../authority/authority-service.js';
import {
  IMAGE_HISTORY_READ_OPERATION,
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  imageResource,
  objectResource,
} from '../authority/object-resource.js';
import {
  advanceBranch,
  branchObjectId,
  createBranch,
  diffBranches,
  getBranch,
  mergeBranches,
} from '../graph/branches.js';
import {reconstructImageRecordsAtFrontier} from '../graph/diff.js';
import {PUBLICATION_NON_COMMIT_SETTLEMENT} from '../backend/backend-contract.js';
import {RecordPublicationNotCommittedError, RecordPublicationOutcomeUnknownError} from '../image/graph-image-service.js';
import {parseObjectVersionToken} from '../object/version-token.js';
import {isObjectRef, objectRef} from '../value/index.js';
import {diffProjectDescriptors} from './diff.js';
import {mergeProjectDescriptors} from './merge.js';
import {normalizeProjectDescriptor} from './model.js';
import {requireObjectsInCanonicalOrder} from './object-demands.js';
import {
  PROJECT_MEMBER_SHAPE_ID,
  PROJECT_SHAPE_ID,
  isProjectMemberObjectId,
  projectMemberKeyIsUnambiguous,
  projectMemberObjectId,
  projectObjectId,
} from './working-state.js';

const PROJECT_NONE_ID = 'lagrange-project/none/v1';

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function requireAuthorityCallback(require) {
  return assertSynchronousRequire(require, 'authorized branch operation');
}

function invokeRequire(require, operation, resource) {
  assertSynchronousRequire(require, 'authorized branch operation');
  const result = require.length >= 2
    ? require(operation, resource)
    : require({operation, resource});
  assertSynchronousRequireResult(result, 'authorized branch operation');
}

// Each distinct (imageId, objectId) once, in canonical order, through the one structured-demand
// owner. Ids are never joined into a key: no separator is safe (bead lagrange-images-jx0h).
function requireObjects(require, operation, identities) {
  requireObjectsInCanonicalOrder(
    (demand) => invokeRequire(require, demand.operation, demand.resource),
    operation,
    identities,
  );
}

// A branch-head grant names the branch descriptor only. Reconstructing an Image at a frontier
// reads the Image's head revision and its whole event history, so it needs `image-history/read`
// on that Image, demanded before either is read (ADR 0107). Each distinct Image once, in raw id
// order; whole ids are compared, nothing is joined.
function requireImageHistories(require, imageIds) {
  for (const imageId of [...new Set(imageIds)].sort(compareText)) {
    invokeRequire(require, IMAGE_HISTORY_READ_OPERATION, imageResource(imageId));
  }
}

function normalizeRevisionNumber(frontierOrRevision, label = 'frontier revision') {
  const raw =
    typeof frontierOrRevision === 'number' || typeof frontierOrRevision === 'bigint'
      ? Number(frontierOrRevision)
      : frontierOrRevision && typeof frontierOrRevision === 'object'
        ? Object.hasOwn(frontierOrRevision, 'revision')
          ? Number(frontierOrRevision.revision)
          : Object.hasOwn(frontierOrRevision, 'frontier')
            ? Number(frontierOrRevision.frontier)
            : Number.NaN
        : Number.NaN;
  if (!Number.isInteger(raw) || raw < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
  return raw;
}

function assembleProjectDescriptorFromRecords(records, projectId) {
  const byId = new Map(records.map((record) => [record.id, record]));
  const idRef = projectObjectId(projectId);
  const project = byId.get(idRef);
  if (
    !project
    || project.kind !== 'object'
    || !isObjectRef(project.shape)
    || project.shape.objectId !== PROJECT_SHAPE_ID
    || project.slots?.['project-id']?.value !== projectId
  ) {
    throw new TypeError(`durable Project not found at requested frontier: ${idRef}`);
  }
  const memberRefs = Array.isArray(project.indexed) ? project.indexed : [];
  for (const ref of memberRefs) {
    if (
      !isObjectRef(ref)
      || (typeof project.imageId === 'string' && ref.imageId !== project.imageId)
      || !isProjectMemberObjectId(projectId, ref.objectId)
    ) {
      throw new TypeError(`durable Project ${projectId} indexed linkage contains a non-member or foreign reference`);
    }
  }
  const members = [];
  const memberEntries = [];
  for (const ref of memberRefs) {
    const member = byId.get(ref.objectId);
    if (!member) {
      throw new TypeError(`durable Project member not found at requested frontier: ${ref.objectId}`);
    }
    if (
      !isObjectRef(member.shape)
      || member.shape.objectId !== PROJECT_MEMBER_SHAPE_ID
      || member.slots?.['project-member-key']?.kind !== 'text'
      || member.slots?.['project-member-role']?.kind !== 'text'
    ) {
      throw new TypeError(`durable Project member ${ref.objectId} is not the expected Project member representation`);
    }
    const key = member.slots['project-member-key'].value;
    members.push({
      key,
      role: member.slots['project-member-role'].value,
      target: member.slots['project-member-target'],
    });
    memberEntries.push({ref, key});
  }
  const namespace = project.slots['project-namespace'];
  const descriptor = normalizeProjectDescriptor({
    format: 'lagrange-project/v1',
    projectId: project.slots['project-id'].value,
    name: project.slots['project-name'].value,
    namespace: isObjectRef(namespace) && namespace.objectId !== PROJECT_NONE_ID ? namespace : null,
    members,
  });
  for (const {ref, key} of memberEntries) {
    if (!projectMemberKeyIsUnambiguous(projectId, key) || projectMemberObjectId(projectId, key) !== ref.objectId) {
      throw new TypeError(`durable Project member ${ref.objectId} key does not match its derived member object id`);
    }
  }
  return descriptor;
}

async function authorizedCreateBranch({
  images,
  imageId,
  name,
  frontier = null,
  parentRevision = null,
  description = '',
  overwrite = false,
  require,
} = {}) {
  if (!images || typeof images.putObject !== 'function') {
    throw new TypeError('authorizedCreateBranch requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  requiredText(name, 'branch name');
  if (typeof description !== 'string') {
    throw new TypeError('branch description must be a string');
  }
  requireAuthorityCallback(require);

  const id = branchObjectId(name);
  // Demand write authority on the deterministic branch head object BEFORE any storage read (no-existence-oracle)
  invokeRequire(require, OBJECT_WRITE_OPERATION, objectResource(imageId, id));

  return await createBranch({
    images,
    imageId,
    name,
    frontier,
    parentRevision,
    description,
    overwrite,
  });
}

async function authorizedReadBranch({images, imageId, name, require} = {}) {
  if (!images || typeof images.getObject !== 'function') {
    throw new TypeError('authorizedReadBranch requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  requiredText(name, 'branch name');
  requireAuthorityCallback(require);

  const id = branchObjectId(name);
  // Demand read authority BEFORE any storage read (no-existence-oracle)
  invokeRequire(require, OBJECT_READ_OPERATION, objectResource(imageId, id));

  const entry = await getBranch({images, imageId, name});
  if (!entry) {
    throw new TypeError(`branch not found: ${imageId}/${name}`);
  }
  return entry;
}

async function authorizedAdvanceBranch({
  images,
  imageId,
  name,
  toFrontier = null,
  expectedVersionToken = null,
  expectedRevision = null,
  description = null,
  allowNonFastForward = false,
  require,
} = {}) {
  if (!images || typeof images.putObject !== 'function') {
    throw new TypeError('authorizedAdvanceBranch requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  requiredText(name, 'branch name');
  requireAuthorityCallback(require);

  const id = branchObjectId(name);
  // Validate expectedVersionToken for this exact branch object before authority/storage if supplied
  if (expectedVersionToken !== null && expectedVersionToken !== undefined) {
    parseObjectVersionToken(expectedVersionToken, imageId, id);
  }

  // Demand write authority BEFORE any storage read (no-existence-oracle)
  invokeRequire(require, OBJECT_WRITE_OPERATION, objectResource(imageId, id));

  return await advanceBranch({
    images,
    imageId,
    name,
    toFrontier,
    expectedVersionToken,
    expectedRevision,
    description,
    allowNonFastForward,
  });
}

function rehomeProjectDescriptorToImage(descriptor, fromImageId, targetImageId) {
  if (!fromImageId || !targetImageId || fromImageId === targetImageId) {
    return descriptor;
  }
  const rehomeRef = (ref) => (
    isObjectRef(ref) && ref.imageId === fromImageId ? objectRef(targetImageId, ref.objectId) : ref
  );
  return normalizeProjectDescriptor({
    format: descriptor.format,
    projectId: descriptor.projectId,
    name: descriptor.name,
    namespace: descriptor.namespace ? rehomeRef(descriptor.namespace) : null,
    members: descriptor.members.map((member) => ({
      key: member.key,
      role: member.role,
      target: rehomeRef(member.target),
    })),
  });
}

async function diffProjectBranches({
  images,
  imageId,
  projectId,
  leftBranch,
  rightBranch,
  rightImageId = imageId,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  requiredText(leftBranch, 'leftBranch');
  requiredText(rightBranch, 'rightBranch');
  requiredText(rightImageId, 'rightImageId');

  const leftEntry = await getBranch({images, imageId, name: leftBranch});
  if (!leftEntry) {
    throw new TypeError(`left branch not found: ${imageId}/${leftBranch}`);
  }
  const rightEntry = await getBranch({images, imageId: rightImageId, name: rightBranch});
  if (!rightEntry) {
    throw new TypeError(`right branch not found: ${rightImageId}/${rightBranch}`);
  }

  const [leftRecords, rawRightRecords] = await Promise.all([
    reconstructImageRecordsAtFrontier({
      images,
      imageId,
      frontier: leftEntry.descriptor.frontier.revision,
    }),
    reconstructImageRecordsAtFrontier({
      images,
      imageId: rightImageId,
      frontier: rightEntry.descriptor.frontier.revision,
    }),
  ]);

  const leftDescriptor = assembleProjectDescriptorFromRecords(leftRecords, projectId);
  // Assemble BEFORE rehoming so a planted cross-Image member ref in `rightImageId`
  // is refused against `rightImageId` rather than masked by rehoming to `imageId`.
  const assembledRightDescriptor = assembleProjectDescriptorFromRecords(rawRightRecords, projectId);
  const rightDescriptor =
    rightImageId !== imageId
      ? rehomeProjectDescriptorToImage(assembledRightDescriptor, rightImageId, imageId)
      : assembledRightDescriptor;
  const diff = diffProjectDescriptors(leftDescriptor, rightDescriptor);

  const memberChanges = [
    ...diff.addedMembers.map((m) => Object.freeze({key: m.key, change: 'added', member: m})),
    ...diff.removedMembers.map((m) => Object.freeze({key: m.key, change: 'removed', member: m})),
    ...diff.modifiedMembers.map((m) =>
      Object.freeze({key: m.key, change: 'modified', before: m.before, after: m.after}),
    ),
  ].sort((a, b) => compareText(a.key, b.key));

  return Object.freeze({
    ...diff,
    leftBranch: leftEntry.descriptor,
    rightBranch: rightEntry.descriptor,
    memberChanges: Object.freeze(memberChanges),
  });
}

async function mergeProjectBranches({
  images,
  imageId,
  projectId,
  baseFrontier = null,
  baseBranch = null,
  leftBranch,
  rightBranch,
  rightImageId = imageId,
  resolutions = {},
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  requiredText(leftBranch, 'leftBranch');
  requiredText(rightBranch, 'rightBranch');
  requiredText(rightImageId, 'rightImageId');

  const leftEntry = await getBranch({images, imageId, name: leftBranch});
  if (!leftEntry) {
    throw new TypeError(`left branch not found: ${imageId}/${leftBranch}`);
  }
  const rightEntry = await getBranch({images, imageId: rightImageId, name: rightBranch});
  if (!rightEntry) {
    throw new TypeError(`right branch not found: ${rightImageId}/${rightBranch}`);
  }

  let resolvedBaseFrontier = baseFrontier;
  if (resolvedBaseFrontier === null && baseBranch !== null) {
    const baseEntry = await getBranch({images, imageId, name: baseBranch});
    if (!baseEntry) {
      throw new TypeError(`base branch not found: ${imageId}/${baseBranch}`);
    }
    resolvedBaseFrontier = baseEntry.descriptor.frontier;
  }
  if (resolvedBaseFrontier === null) {
    resolvedBaseFrontier =
      rightEntry.descriptor.parentRevision !== null
        ? {imageId, revision: rightEntry.descriptor.parentRevision}
        : leftEntry.descriptor.frontier;
  }

  const baseRev = normalizeRevisionNumber(resolvedBaseFrontier, 'baseFrontier');
  const [baseRecords, leftRecords, rightRecords] = await Promise.all([
    reconstructImageRecordsAtFrontier({images, imageId, frontier: baseRev}),
    reconstructImageRecordsAtFrontier({
      images,
      imageId,
      frontier: leftEntry.descriptor.frontier.revision,
    }),
    reconstructImageRecordsAtFrontier({
      images,
      imageId: rightImageId,
      frontier: rightEntry.descriptor.frontier.revision,
    }),
  ]);

  const baseDescriptor = assembleProjectDescriptorFromRecords(baseRecords, projectId);
  const leftDescriptor = assembleProjectDescriptorFromRecords(leftRecords, projectId);
  const rightDescriptor = assembleProjectDescriptorFromRecords(rightRecords, projectId);

  const merged = mergeProjectDescriptors(baseDescriptor, leftDescriptor, rightDescriptor, {
    targetImageId: imageId,
    ignoreImageId: rightImageId !== imageId,
    resolutions,
  });

  return Object.freeze({
    ...merged,
    baseFrontier: Object.freeze({imageId, revision: baseRev}),
    leftBranch: leftEntry.descriptor,
    rightBranch: rightEntry.descriptor,
  });
}

async function authorizedDiffBranches({
  images,
  imageId,
  baseBranch,
  targetBranch,
  targetImageId = imageId,
  require,
} = {}) {
  if (!images || typeof images.getObject !== 'function') {
    throw new TypeError('authorizedDiffBranches requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  requiredText(baseBranch, 'baseBranch');
  requiredText(targetBranch, 'targetBranch');
  requiredText(targetImageId, 'targetImageId');
  requireAuthorityCallback(require);

  requireObjects(require, OBJECT_READ_OPERATION, [
    {imageId, objectId: branchObjectId(baseBranch)},
    {imageId: targetImageId, objectId: branchObjectId(targetBranch)},
  ]);
  requireImageHistories(require, [imageId, targetImageId]);

  return await diffBranches({
    images,
    imageId,
    baseBranch,
    targetBranch,
    targetImageId,
  });
}

const PUBLICATION_FAILURES = new Map([
  ['RecordPublicationNotCommittedError', RecordPublicationNotCommittedError],
  ['RecordPublicationOutcomeUnknownError', RecordPublicationOutcomeUnknownError],
]);

async function authorizedMergeBranches({
  images,
  imageId,
  baseFrontier = null,
  baseBranch = null,
  sourceBranch,
  sourceImageId = imageId,
  targetBranch,
  resolutions = {},
  allowConflicts = false,
  apply = true,
  require,
} = {}) {
  if (!images || typeof images.getObject !== 'function') {
    throw new TypeError('authorizedMergeBranches requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  requiredText(sourceBranch, 'sourceBranch');
  requiredText(sourceImageId, 'sourceImageId');
  requiredText(targetBranch, 'targetBranch');
  requireAuthorityCallback(require);

  // Before any read: every branch head the merge reads (the base branch only when no explicit
  // base frontier replaces it), then the history of both Images. The base, whether a branch or a
  // historical frontier, is reconstructed from the target Image's history.
  requireObjects(require, OBJECT_READ_OPERATION, [
    {imageId: sourceImageId, objectId: branchObjectId(sourceBranch)},
    {imageId, objectId: branchObjectId(targetBranch)},
    ...(baseFrontier === null && baseBranch !== null ? [{imageId, objectId: branchObjectId(baseBranch)}] : []),
  ]);
  requireImageHistories(require, [imageId, sourceImageId]);

  if (apply) {
    invokeRequire(require, OBJECT_WRITE_OPERATION, objectResource(imageId, branchObjectId(targetBranch)));
  }

  // Before the first mutation: every target record the plan may write or remove. The graph owner
  // lists them for the plan it is about to apply and applies that plan and no other, so a branch
  // that advances meanwhile cannot add a write that was not demanded.
  // The histories demanded above cover every read inside the two Images. A written record that
  // names its Shape, a dependency, a parent, its code or its environment in a THIRD Image makes
  // the write read that record too, so it is demanded first: one refusal, whatever that Image
  // holds, and nothing read from it (bead lagrange-images-36l5).
  const authorizeWrites = ({writeIds, removeIds, foreignReads}) => {
    requireObjects(require, OBJECT_READ_OPERATION, foreignReads);
    requireObjects(
      require,
      OBJECT_WRITE_OPERATION,
      [...writeIds, ...removeIds].map((objectId) => ({imageId, objectId})),
    );
  };

  try {
    return await mergeBranches({
      images,
      imageId,
      baseFrontier,
      baseBranch,
      sourceBranch,
      sourceImageId,
      targetBranch,
      resolutions,
      allowConflicts,
      apply,
      beforeApply: authorizeWrites,
    });
  } catch (error) {
    // The publication's two failures that are not conflicts carry the backend's own failure as
    // `cause` (ADR 0109). No backend-derived text reaches a caller restricted to its grants:
    // the same class is raised with its closed fields (Image, frontier, change count, and closed
    // settlement status for non-commit) and no cause. Matched by name (docs/domain-agent-rules.md).
    const Sanitized = PUBLICATION_FAILURES.get(error?.name);
    if (Sanitized) {
      const fields = {
        imageId: error.imageId,
        expectedFrontier: error.expectedFrontier,
        changeCount: error.changeCount,
      };
      if (Sanitized === RecordPublicationNotCommittedError) {
        const validSettlements = Object.values(PUBLICATION_NON_COMMIT_SETTLEMENT);
        fields.settlement = validSettlements.includes(error.settlement)
          ? error.settlement
          : PUBLICATION_NON_COMMIT_SETTLEMENT.UNSPECIFIED;
      }
      throw new Sanitized(fields);
    }
    throw error;
  }
}

async function authorizedDiffProjectBranches({
  images,
  imageId,
  projectId,
  leftBranch,
  rightBranch,
  rightImageId = imageId,
  require,
} = {}) {
  if (!images || typeof images.getObject !== 'function') {
    throw new TypeError('authorizedDiffProjectBranches requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  requiredText(leftBranch, 'leftBranch');
  requiredText(rightBranch, 'rightBranch');
  requiredText(rightImageId, 'rightImageId');
  requireAuthorityCallback(require);

  requireObjects(require, OBJECT_READ_OPERATION, [
    {imageId, objectId: projectObjectId(projectId)},
    {imageId: rightImageId, objectId: projectObjectId(projectId)},
    {imageId, objectId: branchObjectId(leftBranch)},
    {imageId: rightImageId, objectId: branchObjectId(rightBranch)},
  ]);
  requireImageHistories(require, [imageId, rightImageId]);

  return await diffProjectBranches({
    images,
    imageId,
    projectId,
    leftBranch,
    rightBranch,
    rightImageId,
  });
}

export {
  authorizedAdvanceBranch,
  authorizedCreateBranch,
  authorizedDiffBranches,
  authorizedDiffProjectBranches,
  authorizedMergeBranches,
  authorizedReadBranch,
  diffProjectBranches,
  mergeProjectBranches,
};
