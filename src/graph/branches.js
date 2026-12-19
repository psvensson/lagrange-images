import {base64urlEncode, utf8EncodeStrict} from '../support/portable-bytes.js';
import {integerValue, isObjectRef, objectRef, textValue} from '../value/index.js';
import {
  objectVersionToken,
  parseObjectVersionToken,
  putObjectAtExpectedVersion,
} from '../object/version-token.js';
import {ensureShape} from './ensure-records.js';
import {diffImageRecords, reconstructImageRecordsAtFrontier} from './diff.js';
import {
  applyImageMerge,
  mergeImageRecords,
  mergePlanEdgeWriteTargets,
  mergePlanForeignReads,
  mergePlanRecordsToWrite,
  mergePlanWorkingDivergence,
  rehomeRecordToImage,
} from './merge.js';

const IMAGE_BRANCH_DESCRIPTOR_V1 = 'lagrange-image-branch/v1';
const BRANCH_HEAD_SHAPE_ID = 'lagrange-branch/head-shape/v1';
const BRANCH_OBJECT_PREFIX = 'lagrange-branch/head/';

const BRANCH_SLOT = Object.freeze({
  name: 'branch-name',
  imageId: 'branch-image-id',
  revision: 'branch-revision',
  parentRevision: 'branch-parent-revision',
  description: 'branch-description',
});

class BranchConflictError extends Error {
  constructor(message, {branchName = null, currentRevision = null, targetRevision = null} = {}) {
    super(message);
    this.name = 'BranchConflictError';
    this.branchName = branchName;
    this.currentRevision = currentRevision;
    this.targetRevision = targetRevision;
  }
}

// ADR 0109. The working records of the target Image are not the target branch's records: a record
// was changed after the branch was last advanced, and the merge neither overwrites that change
// nor takes it into the branch. Not a conflict with another writer: merging again gives the same
// answer until the working change is committed to the branch (advance it) or undone.
class BranchDivergenceError extends Error {
  constructor(message, {branchName = null, branchRevision = null, headRevision = null, divergedIds = []} = {}) {
    super(message);
    this.name = 'BranchDivergenceError';
    this.branchName = branchName;
    this.branchRevision = branchRevision;
    this.headRevision = headRevision;
    this.divergedIds = Object.freeze([...divergedIds]);
  }
}

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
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

function branchObjectId(name) {
  const validName = requiredText(name, 'branch name');
  // Strict: two branch names never share one head object (ADR 0108).
  return `${BRANCH_OBJECT_PREFIX}${base64urlEncode(utf8EncodeStrict(validName, 'branch name'))}`;
}

function isBranchHeadRecord(record) {
  return (
    record?.kind === 'object'
    && ((typeof record.id === 'string' && record.id.startsWith(BRANCH_OBJECT_PREFIX))
      || (isObjectRef(record.shape) && record.shape.objectId === BRANCH_HEAD_SHAPE_ID))
  );
}

async function ensureBranchHeadShape(images, imageId) {
  const shape = await ensureShape(images, imageId, {
    id: BRANCH_HEAD_SHAPE_ID,
    slots: [
      {id: BRANCH_SLOT.name, name: 'name'},
      {id: BRANCH_SLOT.imageId, name: 'imageId'},
      {id: BRANCH_SLOT.revision, name: 'revision'},
      {id: BRANCH_SLOT.parentRevision, name: 'parentRevision'},
      {id: BRANCH_SLOT.description, name: 'description'},
    ],
  });
  return objectRef(imageId, shape.id);
}

function branchDescriptorFromRecord(record, expectedImageId, expectedName = null) {
  if (
    !record
    || record.kind !== 'object'
    || !isObjectRef(record.shape)
    || record.shape.objectId !== BRANCH_HEAD_SHAPE_ID
  ) {
    throw new TypeError(`malformed branch record: ${record?.id ?? 'unknown'}`);
  }
  const nameVal = record.slots?.[BRANCH_SLOT.name];
  const imgVal = record.slots?.[BRANCH_SLOT.imageId];
  const revVal = record.slots?.[BRANCH_SLOT.revision];
  const parentRevVal = record.slots?.[BRANCH_SLOT.parentRevision];
  const descVal = record.slots?.[BRANCH_SLOT.description];

  if (
    nameVal?.kind !== 'text'
    || imgVal?.kind !== 'text'
    || revVal?.kind !== 'integer'
    || parentRevVal?.kind !== 'integer'
    || descVal?.kind !== 'text'
  ) {
    throw new TypeError(`malformed branch slot values on ${record.id}`);
  }
  if (expectedName !== null && nameVal.value !== expectedName) {
    throw new TypeError(`branch record ${record.id} name mismatch: expected ${expectedName}, got ${nameVal.value}`);
  }
  const revision = Number(revVal.value);
  const parentRaw = Number(parentRevVal.value);
  return Object.freeze({
    format: IMAGE_BRANCH_DESCRIPTOR_V1,
    imageId: expectedImageId ?? record.imageId,
    name: nameVal.value,
    objectId: record.id,
    frontier: Object.freeze({
      imageId: imgVal.value,
      revision,
    }),
    parentRevision: parentRaw >= 0 ? parentRaw : null,
    description: descVal.value,
  });
}

function buildBranchRecordPayload({
  imageId,
  shapeRef,
  name,
  revision,
  parentRevision = null,
  description = '',
}) {
  return {
    id: branchObjectId(name),
    shape: shapeRef ?? objectRef(imageId, BRANCH_HEAD_SHAPE_ID),
    behavior: null,
    slots: {
      [BRANCH_SLOT.name]: textValue(name),
      [BRANCH_SLOT.imageId]: textValue(imageId),
      [BRANCH_SLOT.revision]: integerValue(BigInt(revision)),
      [BRANCH_SLOT.parentRevision]: integerValue(
        parentRevision !== null && parentRevision !== undefined && parentRevision >= 0
          ? BigInt(parentRevision)
          : -1n,
      ),
      [BRANCH_SLOT.description]: textValue(description ?? ''),
    },
    metadata: {branch: 'head', name},
  };
}

async function createBranch({
  images,
  imageId,
  name,
  frontier = null,
  parentRevision = null,
  description = '',
  overwrite = false,
} = {}) {
  if (!images || typeof images.frontier !== 'function' || typeof images.putObject !== 'function') {
    throw new TypeError('createBranch requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  requiredText(name, 'branch name');
  if (typeof description !== 'string') {
    throw new TypeError('branch description must be a string');
  }

  const headFrontier = normalizeRevisionNumber(await images.frontier(imageId), 'image head frontier');
  const targetRevision =
    frontier === null || frontier === undefined
      ? headFrontier
      : normalizeRevisionNumber(frontier, 'branch frontier');
  if (targetRevision > headFrontier) {
    throw new RangeError(
      `branch ${name} frontier revision ${targetRevision} exceeds image ${imageId} head revision ${headFrontier}`,
    );
  }

  const shapeRef = await ensureBranchHeadShape(images, imageId);
  const id = branchObjectId(name);
  const existing = await images.getObject(imageId, id);
  if (existing) {
    const existingDesc = branchDescriptorFromRecord(existing, imageId, name);
    if (!overwrite) {
      if (existingDesc.frontier.revision === targetRevision) {
        return Object.freeze({
          descriptor: existingDesc,
          versionToken: objectVersionToken(imageId, existing.id, existing._version),
        });
      }
      throw new BranchConflictError(
        `branch ${name} already exists in image ${imageId} at revision ${existingDesc.frontier.revision}`,
        {
          branchName: name,
          currentRevision: existingDesc.frontier.revision,
          targetRevision,
        },
      );
    }
  }

  const payload = buildBranchRecordPayload({
    imageId,
    shapeRef,
    name,
    revision: targetRevision,
    parentRevision,
    description,
  });
  const saved = existing
    ? await images.putObject(imageId, payload, {expectedVersion: existing._version})
    : await images.putObject(imageId, payload, {expectedVersion: 0});

  return Object.freeze({
    descriptor: branchDescriptorFromRecord(saved, imageId, name),
    versionToken: objectVersionToken(imageId, saved.id, saved._version),
  });
}

async function getBranch({images, imageId, name} = {}) {
  if (!images || typeof images.getObject !== 'function') {
    throw new TypeError('getBranch requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  requiredText(name, 'branch name');
  const record = await images.getObject(imageId, branchObjectId(name));
  if (!record) return null;
  return Object.freeze({
    descriptor: branchDescriptorFromRecord(record, imageId, name),
    versionToken: objectVersionToken(imageId, record.id, record._version),
  });
}

async function listBranches({images, imageId} = {}) {
  if (!images || typeof images.listObjects !== 'function') {
    throw new TypeError('listBranches requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  const objects = await images.listObjects(imageId);
  const descriptors = [];
  for (const obj of objects) {
    if (isObjectRef(obj.shape) && obj.shape.objectId === BRANCH_HEAD_SHAPE_ID) {
      descriptors.push(branchDescriptorFromRecord(obj, imageId));
    }
  }
  descriptors.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return Object.freeze(descriptors);
}

async function advanceBranch({
  images,
  imageId,
  name,
  toFrontier = null,
  expectedVersionToken = null,
  expectedRevision = null,
  description = null,
  allowNonFastForward = false,
} = {}) {
  if (!images || typeof images.getObject !== 'function' || typeof images.putObject !== 'function') {
    throw new TypeError('advanceBranch requires an ImageService');
  }
  requiredText(imageId, 'imageId');
  requiredText(name, 'branch name');

  const id = branchObjectId(name);
  let expectedVersionFromToken = null;
  if (expectedVersionToken !== null && expectedVersionToken !== undefined) {
    expectedVersionFromToken = parseObjectVersionToken(expectedVersionToken, imageId, id);
  }
  const currentRecord = await images.getObject(imageId, id);
  if (!currentRecord) {
    throw new TypeError(`branch not found: ${imageId}/${name}`);
  }
  const currentDesc = branchDescriptorFromRecord(currentRecord, imageId, name);

  if (expectedRevision !== null && expectedRevision !== undefined) {
    const expRev = normalizeRevisionNumber(expectedRevision, 'expectedRevision');
    if (currentDesc.frontier.revision !== expRev) {
      throw new BranchConflictError(
        `branch ${name} expected revision ${expRev}, but current revision is ${currentDesc.frontier.revision}`,
        {
          branchName: name,
          currentRevision: currentDesc.frontier.revision,
          targetRevision: expRev,
        },
      );
    }
  }

  const headFrontier = normalizeRevisionNumber(await images.frontier(imageId), 'image head frontier');
  const targetRevision =
    toFrontier === null || toFrontier === undefined
      ? headFrontier
      : normalizeRevisionNumber(toFrontier, 'toFrontier');
  if (targetRevision > headFrontier) {
    throw new RangeError(
      `branch ${name} target revision ${targetRevision} exceeds image ${imageId} head revision ${headFrontier}`,
    );
  }

  if (targetRevision < currentDesc.frontier.revision && !allowNonFastForward) {
    throw new BranchConflictError(
      `cannot non-fast-forward branch ${name} from revision ${currentDesc.frontier.revision} to ${targetRevision} without allowNonFastForward`,
      {
        branchName: name,
        currentRevision: currentDesc.frontier.revision,
        targetRevision,
      },
    );
  }

  const payload = buildBranchRecordPayload({
    imageId,
    shapeRef: currentRecord.shape,
    name,
    revision: targetRevision,
    parentRevision: currentDesc.frontier.revision,
    description: description !== null && description !== undefined ? description : currentDesc.description,
  });

  const saved =
    expectedVersionFromToken !== null
      ? await putObjectAtExpectedVersion(images, imageId, payload, expectedVersionFromToken)
      : await images.putObject(imageId, payload, {expectedVersion: currentRecord._version});

  return Object.freeze({
    descriptor: branchDescriptorFromRecord(saved, imageId, name),
    versionToken: objectVersionToken(imageId, saved.id, saved._version),
    fastForward: targetRevision >= currentDesc.frontier.revision,
  });
}

async function deleteBranch({images, imageId, name} = {}) {
  if (!images || typeof images.sweepRecords !== 'function') {
    throw new TypeError('deleteBranch requires an ImageService with sweepRecords');
  }
  requiredText(imageId, 'imageId');
  requiredText(name, 'branch name');
  const id = branchObjectId(name);
  const existing = await images.getObject(imageId, id);
  if (!existing) {
    return Object.freeze({deleted: false, imageId, name});
  }
  await images.sweepRecords(imageId, [id]);
  return Object.freeze({deleted: true, imageId, name});
}

function candidateRecordForCreate(rehomedRecord) {
  switch (rehomedRecord.kind) {
    case 'shape':
      return {
        kind: 'shape',
        id: rehomedRecord.id,
        slots: rehomedRecord.slots,
        ...(Object.hasOwn(rehomedRecord, 'indexed') ? {indexed: rehomedRecord.indexed} : {}),
        metadata: rehomedRecord.metadata ?? {},
      };
    case 'code-artifact':
      return {
        kind: 'code-artifact',
        id: rehomedRecord.id,
        languageId: rehomedRecord.languageId ?? null,
        representation: rehomedRecord.representation,
        content: rehomedRecord.content,
        logicalPath: rehomedRecord.logicalPath ?? null,
        dependencies: rehomedRecord.dependencies ?? [],
        derivedFrom: rehomedRecord.derivedFrom ?? [],
        metadata: rehomedRecord.metadata ?? {},
      };
    case 'lexical-environment':
      return {
        kind: 'lexical-environment',
        id: rehomedRecord.id,
        parent: rehomedRecord.parent ?? null,
        bindings: rehomedRecord.bindings ?? {},
        metadata: rehomedRecord.metadata ?? {},
      };
    case 'block':
      return {
        kind: 'block',
        id: rehomedRecord.id,
        code: rehomedRecord.code,
        environment: rehomedRecord.environment ?? null,
        metadata: rehomedRecord.metadata ?? {},
      };
    case 'object':
      return {
        kind: 'object',
        id: rehomedRecord.id,
        shape: rehomedRecord.shape,
        behavior: rehomedRecord.behavior ?? null,
        slots: rehomedRecord.slots ?? {},
        ...(Object.hasOwn(rehomedRecord, 'indexed') ? {indexed: rehomedRecord.indexed} : {}),
        metadata: rehomedRecord.metadata ?? {},
      };
    default:
      throw new TypeError(`unsupported record kind in forkImageFromFrontier: ${rehomedRecord.kind}`);
  }
}

async function forkImageFromFrontier({
  images,
  sourceImageId,
  frontier = null,
  targetImageId,
  targetImageName = null,
  createBranchName = null,
  includeBranches = false,
} = {}) {
  if (!images || typeof images.createImage !== 'function' || typeof images.createRecords !== 'function') {
    throw new TypeError('forkImageFromFrontier requires an ImageService with createImage and createRecords');
  }
  requiredText(sourceImageId, 'sourceImageId');
  requiredText(targetImageId, 'targetImageId');
  if (sourceImageId === targetImageId) {
    throw new TypeError('forkImageFromFrontier targetImageId must differ from sourceImageId');
  }

  const headRevision = normalizeRevisionNumber(
    await images.frontier(sourceImageId),
    'sourceImageId head frontier',
  );
  const sourceRevision =
    frontier === null || frontier === undefined
      ? headRevision
      : normalizeRevisionNumber(frontier, 'frontier');

  const records = await reconstructImageRecordsAtFrontier({
    images,
    imageId: sourceImageId,
    frontier: sourceRevision,
  });

  await images.createImage({
    id: targetImageId,
    name: targetImageName ?? `Fork of ${sourceImageId}@${sourceRevision}`,
  });

  const filteredRecords = records.filter((record) => {
    if (includeBranches) return true;
    if (isBranchHeadRecord(record)) return false;
    if (record.kind === 'shape' && record.id === BRANCH_HEAD_SHAPE_ID) return false;
    return true;
  });

  const candidates = filteredRecords.map((rec) =>
    candidateRecordForCreate(rehomeRecordToImage(rec, sourceImageId, targetImageId)),
  );
  if (candidates.length > 0) {
    await images.createRecords(targetImageId, candidates);
  }

  const targetRev = normalizeRevisionNumber(
    await images.frontier(targetImageId),
    'targetImageId head frontier',
  );
  let branch = null;
  if (createBranchName !== null && createBranchName !== undefined) {
    branch = await createBranch({
      images,
      imageId: targetImageId,
      name: createBranchName,
      frontier: targetRev,
      description: `Forked from ${sourceImageId}@${sourceRevision}`,
    });
  }

  return Object.freeze({
    sourceImageId,
    sourceFrontier: Object.freeze({
      imageId: sourceImageId,
      revision: sourceRevision,
    }),
    targetImageId,
    targetFrontier: Object.freeze({
      imageId: targetImageId,
      revision: targetRev,
    }),
    recordCount: candidates.length,
    branch: branch ? branch.descriptor : null,
  });
}

async function forkImageFromBranch({
  images,
  imageId,
  branchName,
  targetImageId,
  targetImageName = null,
  createBranchName = branchName,
  includeBranches = false,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(branchName, 'branchName');
  const branchEntry = await getBranch({images, imageId, name: branchName});
  if (!branchEntry) {
    throw new TypeError(`branch not found: ${imageId}/${branchName}`);
  }
  return await forkImageFromFrontier({
    images,
    sourceImageId: imageId,
    frontier: branchEntry.descriptor.frontier,
    targetImageId,
    targetImageName,
    createBranchName,
    includeBranches,
  });
}

async function diffBranches({
  images,
  imageId,
  baseBranch,
  targetBranch,
  targetImageId = imageId,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(baseBranch, 'baseBranch');
  requiredText(targetBranch, 'targetBranch');
  requiredText(targetImageId, 'targetImageId');

  const baseEntry = await getBranch({images, imageId, name: baseBranch});
  if (!baseEntry) {
    throw new TypeError(`base branch not found: ${imageId}/${baseBranch}`);
  }
  const targetEntry = await getBranch({images, imageId: targetImageId, name: targetBranch});
  if (!targetEntry) {
    throw new TypeError(`target branch not found: ${targetImageId}/${targetBranch}`);
  }

  const baseRev = baseEntry.descriptor.frontier.revision;
  const targetRev = targetEntry.descriptor.frontier.revision;

  const [rawFromRecords, rawToRecords] = await Promise.all([
    reconstructImageRecordsAtFrontier({images, imageId, frontier: baseRev}),
    reconstructImageRecordsAtFrontier({images, imageId: targetImageId, frontier: targetRev}),
  ]);

  const filterNonBranch = (record) =>
    !isBranchHeadRecord(record) && !(record.kind === 'shape' && record.id === BRANCH_HEAD_SHAPE_ID);

  const fromRecords = rawFromRecords.filter(filterNonBranch);
  const toRecords = rawToRecords
    .filter(filterNonBranch)
    .map((rec) => (targetImageId !== imageId ? rehomeRecordToImage(rec, targetImageId, imageId) : rec));

  const diff = diffImageRecords({
    fromRecords,
    toRecords,
    fromImageId: imageId,
    toImageId: targetImageId,
    fromFrontier: baseRev,
    toFrontier: targetRev,
  });

  return Object.freeze({
    ...diff,
    baseBranch: baseEntry.descriptor,
    targetBranch: targetEntry.descriptor,
  });
}

// The base of a three-way branch merge, as a revision of the TARGET Image's history (ADR 0114).
// `baseFrontier` wins over `baseBranch`, a branch of the target Image; with neither, the base is
// the default this function owns for the Image merge and the Project merge alike.
//
// One Image has one linear history, so the greatest common frontier of two of its branches is the
// earlier of the two (ADR 0071 Q5). A branch's `parentRevision` is only where that branch was
// before its last advance and says nothing about the other branch. Two Images have independent
// revision axes: no revision of one is a position in the other, so there is no default, and the
// caller states the frontier of the target Image the source was forked from.
async function resolveMergeBaseRevision({
  images,
  imageId,
  sourceImageId,
  targetRevision,
  sourceRevision,
  baseFrontier = null,
  baseBranch = null,
} = {}) {
  // A frontier names its Image. One that names another Image is a position in that Image's
  // history, whether the caller stated it or a branch head records it (a head copied into a fork
  // with `includeBranches` still names the Image it was copied from).
  const inTargetHistory = (frontier, label) => {
    if (typeof frontier === 'object' && typeof frontier.imageId === 'string' && frontier.imageId !== imageId) {
      throw new TypeError(
        `${label} names image ${frontier.imageId}; the base of a merge into ${imageId} is a frontier in the history of ${imageId}`,
      );
    }
    return normalizeRevisionNumber(frontier, label);
  };
  if (baseFrontier !== null) return inTargetHistory(baseFrontier, 'baseFrontier');
  if (baseBranch !== null) {
    const baseEntry = await getBranch({images, imageId, name: baseBranch});
    if (!baseEntry) {
      throw new TypeError(`base branch not found: ${imageId}/${baseBranch}`);
    }
    return inTargetHistory(baseEntry.descriptor.frontier, `base branch ${baseBranch}`);
  }
  if (sourceImageId !== imageId) {
    throw new TypeError(
      `a merge from image ${sourceImageId} into image ${imageId} has no common ancestor to assume: state it with `
      + `baseBranch or baseFrontier, the frontier of ${imageId} the source was forked from`,
    );
  }
  return Math.min(targetRevision, sourceRevision);
}

async function mergeBranches({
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
  beforeApply = null,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(sourceBranch, 'sourceBranch');
  requiredText(sourceImageId, 'sourceImageId');
  requiredText(targetBranch, 'targetBranch');
  if (beforeApply !== null && typeof beforeApply !== 'function') {
    throw new TypeError('beforeApply must be a function');
  }

  // The target Image head, read before anything the plan is made from (ADR 0107). In an Image
  // whose records all reside on its home backend, every write, an advance of one of its branches
  // included, appends to its history and moves this revision, so comparing it again just before
  // the first mutation tells whether the target is still the state the plan was made for. A
  // write to a record that resides on a peer does not move it (bead lagrange-images-7pe2).
  const observedHead = normalizeRevisionNumber(
    await images.frontier(imageId),
    'image head frontier',
  );

  const targetEntry = await getBranch({images, imageId, name: targetBranch});
  if (!targetEntry) {
    throw new TypeError(`target branch not found: ${imageId}/${targetBranch}`);
  }
  const sourceEntry = await getBranch({images, imageId: sourceImageId, name: sourceBranch});
  if (!sourceEntry) {
    throw new TypeError(`source branch not found: ${sourceImageId}/${sourceBranch}`);
  }

  const targetRev = targetEntry.descriptor.frontier.revision;
  const sourceRev = sourceEntry.descriptor.frontier.revision;
  const baseRev = await resolveMergeBaseRevision({
    images,
    imageId,
    sourceImageId,
    targetRevision: targetRev,
    sourceRevision: sourceRev,
    baseFrontier,
    baseBranch,
  });

  const filterNonBranch = (record) =>
    !isBranchHeadRecord(record) && !(record.kind === 'shape' && record.id === BRANCH_HEAD_SHAPE_ID);

  const [rawBaseRecords, rawLeftRecords, rawRightRecords] = await Promise.all([
    reconstructImageRecordsAtFrontier({images, imageId, frontier: baseRev}),
    reconstructImageRecordsAtFrontier({images, imageId, frontier: targetRev}),
    reconstructImageRecordsAtFrontier({images, imageId: sourceImageId, frontier: sourceRev}),
  ]);

  const mergePlan = mergeImageRecords({
    baseRecords: rawBaseRecords.filter(filterNonBranch),
    leftRecords: rawLeftRecords.filter(filterNonBranch),
    rightRecords: rawRightRecords.filter(filterNonBranch),
    baseImageId: imageId,
    leftImageId: imageId,
    rightImageId: sourceImageId,
    targetImageId: imageId,
    baseFrontier: baseRev,
    leftFrontier: targetRev,
    rightFrontier: sourceRev,
    resolutions,
  });

  if (!mergePlan.clean && !allowConflicts) {
    return Object.freeze({
      clean: false,
      fastForward: false,
      applied: false,
      sourceBranch: sourceEntry.descriptor,
      targetBranch: targetEntry.descriptor,
      mergePlan,
      conflicts: mergePlan.conflicts,
    });
  }

  if (!apply) {
    return Object.freeze({
      clean: mergePlan.clean,
      fastForward: sourceImageId === imageId && baseRev === targetRev && sourceRev >= targetRev,
      applied: false,
      sourceBranch: sourceEntry.descriptor,
      targetBranch: targetEntry.descriptor,
      mergePlan,
      conflicts: mergePlan.conflicts,
    });
  }

  // From here on the plan is fixed. What is applied is this plan, made from the branch heads and
  // frontiers read above.

  // The plan was made from the two branch frontiers and is applied to the Image's working
  // records, which are the records at the Image head. A working change that is on neither branch,
  // or that the plan does not decide, is refused: not overwritten, and not taken into the branch
  // by the advance (ADR 0109; the rule is `mergePlanWorkingDivergence`). The branch head records
  // and their Shape are bookkeeping, left out on every side as they are left out of the plan:
  // branch movement alone is not divergence.
  const rawWorkingRecords = await reconstructImageRecordsAtFrontier({images, imageId, frontier: observedHead});
  const workingRecords = rawWorkingRecords.filter(filterNonBranch);
  const divergedIds = mergePlanWorkingDivergence(mergePlan, {
    leftRecords: rawLeftRecords.filter(filterNonBranch),
    rightRecords: rawRightRecords.filter(filterNonBranch),
    workingRecords,
  });
  if (divergedIds.length > 0) {
    throw new BranchDivergenceError(
      `image ${imageId} holds ${divergedIds.length} working record(s) that differ from branch ${targetBranch} and `
      + `that this merge of ${sourceBranch} would overwrite or leave unmerged (their ids are in divergedIds): `
      + `advance ${targetBranch} over them or undo them first; where they are earlier work of ${sourceBranch} itself, `
      + 'state the common ancestor of the two branches with baseBranch or baseFrontier',
      {branchName: targetBranch, branchRevision: targetRev, headRevision: observedHead, divergedIds},
    );
  }

  // Every record of the target Image the apply may write or remove, besides the target branch
  // head, told to the caller before the first mutation. A throw from `beforeApply` leaves the
  // target untouched. The removals below use this same list.
  const writeIds = mergePlanRecordsToWrite(mergePlan).map((record) => record.id);
  const removeIds = [...mergePlan.removedIds];
  // And every record of ANOTHER Image those writes make the Image service read to validate them
  // (bead lagrange-images-36l5): a merged or resolved record may name its Shape, a dependency, a
  // parent, its code or its environment in a third Image.
  const foreignReads = mergePlanForeignReads(mergePlan, imageId);
  // And every non-fresh target of a newly introduced or position-moved reference written by this
  // merge against ALL live records at `observedHead` (including branch heads and
  // `BRANCH_HEAD_SHAPE_ID`, so a caller-supplied resolution naming a pre-existing branch record
  // can never classify it as freshly created; bead lagrange-images-rm0h).
  const edgeWriteTargets = mergePlanEdgeWriteTargets(mergePlan, imageId, rawWorkingRecords);
  if (beforeApply !== null) {
    await beforeApply(Object.freeze({
      writeIds: Object.freeze([...writeIds]),
      removeIds: Object.freeze([...removeIds]),
      foreignReads: Object.freeze(foreignReads),
      edgeWriteTargets: Object.freeze(edgeWriteTargets),
    }));
  }

  // Still nothing written. A target Image that moved since `observedHead` was read, during
  // planning or during `beforeApply`, is not the state this plan was made for: refuse before
  // asking for the publication. The publication below is itself conditional on `observedHead`,
  // for a writer that gets in after this check.
  const currentHead = normalizeRevisionNumber(await images.frontier(imageId), 'image head frontier');
  if (currentHead !== observedHead) {
    throw new BranchConflictError(
      `image ${imageId} changed while the merge of ${sourceBranch} into branch ${targetBranch} was prepared`,
      {branchName: targetBranch, currentRevision: currentHead, targetRevision: observedHead},
    );
  }

  // ONE publication (ADR 0109): the plan's record writes, its removals and the advance of the
  // target branch are committed together at `observedHead`, or nothing is. The branch head is
  // replaced only from the version read for the plan, and records the frontier the Image has
  // once the record changes are published. A merge that changes no record is the same
  // publication with the advance alone; there is no separate fast-forward path.
  const targetHeadId = branchObjectId(targetBranch);
  let applied;
  try {
    applied = await applyImageMerge({
      images,
      targetImageId: imageId,
      mergePlan,
      allowConflicts,
      expectedFrontier: observedHead,
      removeIds,
      finalChange: (revision) => ({
        update: {
          kind: 'object',
          ...buildBranchRecordPayload({
            imageId,
            name: targetBranch,
            revision,
            parentRevision: targetRev,
            description: targetEntry.descriptor.description,
          }),
        },
        expectedVersion: parseObjectVersionToken(targetEntry.versionToken, imageId, targetHeadId),
      }),
    });
  } catch (error) {
    // The backend's conflicts carry its collection, key and versions: translated, never attached.
    // Matched by name (docs/domain-agent-rules.md). A confirmed non-commit and an unknown outcome
    // are not conflicts and are not translated: each reaches the caller as itself, and an unknown
    // outcome must never be taken for a refusal.
    if (error?.name === 'VersionConflictError' || error?.name === 'StreamRevisionConflictError') {
      throw new BranchConflictError(
        `image ${imageId} changed while the merge of ${sourceBranch} into branch ${targetBranch} was published; nothing was written`,
        {branchName: targetBranch, targetRevision: observedHead},
      );
    }
    throw error;
  }

  return Object.freeze({
    clean: mergePlan.clean,
    fastForward: false,
    applied: true,
    sourceBranch: sourceEntry.descriptor,
    targetBranch: branchDescriptorFromRecord(applied.finalRecord, imageId, targetBranch),
    mergePlan,
    conflicts: mergePlan.conflicts,
  });
}

export {
  BRANCH_HEAD_SHAPE_ID,
  BranchConflictError,
  BranchDivergenceError,
  IMAGE_BRANCH_DESCRIPTOR_V1,
  advanceBranch,
  branchObjectId,
  createBranch,
  deleteBranch,
  diffBranches,
  forkImageFromBranch,
  forkImageFromFrontier,
  getBranch,
  isBranchHeadRecord,
  listBranches,
  mergeBranches,
  resolveMergeBaseRevision,
};
