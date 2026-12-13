import {RELOCATED_RECORD_KIND, SWEPT_RECORD_KIND} from './locator.js';
import {normalizeRecordForDiff, reconstructImageRecordsAtFrontier} from './diff.js';
import {createBlockRecord, createCodeArtifactRecord, createLexicalEnvironmentRecord} from '../execution/model.js';
import {createObjectRecord, createShapeRecord} from '../object/model.js';
import {isObjectRef, objectRef} from '../value/index.js';
import {TupleSet} from '../support/tuple-map.js';
import {addedReferencesOfRecord, resolvedReferencesOfRecord} from './references.js';

const IMAGE_RECORD_MERGE_V1 = 'lagrange-image-record-merge/v1';

const MERGE_CONFLICT_KINDS = Object.freeze({
  ADD_ADD: 'add-add',
  DELETE_MODIFY: 'delete-modify',
  KIND_CONFLICT: 'kind-conflict',
  OBJECT_CONFLICT: 'object-conflict',
  LEXICAL_ENVIRONMENT_CONFLICT: 'lexical-environment-conflict',
  RECORD_CONFLICT: 'record-conflict',
});

class MergeConflictError extends Error {
  constructor(message, {conflicts = []} = {}) {
    super(message);
    this.name = 'MergeConflictError';
    this.conflicts = Object.freeze([...conflicts]);
  }
}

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

function rehomeValueToImage(value, fromImageId, targetImageId) {
  if (!fromImageId || !targetImageId || fromImageId === targetImageId) {
    return canonicalClone(value);
  }
  if (isObjectRef(value)) {
    return value.imageId === fromImageId
      ? objectRef(targetImageId, value.objectId)
      : canonicalClone(value);
  }
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => rehomeValueToImage(item, fromImageId, targetImageId)));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort(compareText)) {
      if (value[key] !== undefined) {
        out[key] = rehomeValueToImage(value[key], fromImageId, targetImageId);
      }
    }
    return Object.freeze(out);
  }
  return value;
}

function rehomeRecordToImage(record, fromImageId, targetImageId) {
  const normalized = normalizeRecordForDiff(record);
  if (!fromImageId || !targetImageId || fromImageId === targetImageId) {
    return normalized;
  }
  const rehomed = rehomeValueToImage(normalized, fromImageId, targetImageId);
  if (typeof rehomed.imageId === 'string') {
    return canonicalClone({...rehomed, imageId: targetImageId});
  }
  return rehomed;
}

function indexRecordsById(records, label, fromImageId, targetImageId) {
  if (!Array.isArray(records)) {
    throw new TypeError(`${label} must be an array`);
  }
  const map = new Map();
  for (const raw of records) {
    if (raw?.kind === RELOCATED_RECORD_KIND || raw?.kind === SWEPT_RECORD_KIND) continue;
    const normalized = rehomeRecordToImage(raw, fromImageId, targetImageId);
    if (map.has(normalized.id)) {
      throw new TypeError(`duplicate record id in ${label}: ${normalized.id}`);
    }
    map.set(normalized.id, normalized);
  }
  return map;
}

function mergeKeyValueMapThreeWay(baseMap = {}, leftMap = {}, rightMap = {}) {
  const allKeys = [
    ...new Set([...Object.keys(baseMap), ...Object.keys(leftMap), ...Object.keys(rightMap)]),
  ].sort(compareText);
  const merged = {};
  const conflicts = [];

  for (const key of allKeys) {
    const hasBase = Object.hasOwn(baseMap, key);
    const hasLeft = Object.hasOwn(leftMap, key);
    const hasRight = Object.hasOwn(rightMap, key);
    const baseVal = hasBase ? baseMap[key] : undefined;
    const leftVal = hasLeft ? leftMap[key] : undefined;
    const rightVal = hasRight ? rightMap[key] : undefined;

    const leftSameAsBase = hasLeft === hasBase && canonicalJson(leftVal) === canonicalJson(baseVal);
    const rightSameAsBase = hasRight === hasBase && canonicalJson(rightVal) === canonicalJson(baseVal);
    const leftSameAsRight = hasLeft === hasRight && canonicalJson(leftVal) === canonicalJson(rightVal);

    if (leftSameAsBase) {
      if (hasRight) merged[key] = canonicalClone(rightVal);
      continue;
    }
    if (rightSameAsBase) {
      if (hasLeft) merged[key] = canonicalClone(leftVal);
      continue;
    }
    if (leftSameAsRight) {
      if (hasLeft) merged[key] = canonicalClone(leftVal);
      continue;
    }
    conflicts.push(
      Object.freeze({
        key,
        base: hasBase ? canonicalClone(baseVal) : null,
        left: hasLeft ? canonicalClone(leftVal) : null,
        right: hasRight ? canonicalClone(rightVal) : null,
      }),
    );
    if (hasBase) {
      merged[key] = canonicalClone(baseVal);
    }
  }

  return {
    merged: Object.freeze(merged),
    conflicts: Object.freeze(conflicts),
  };
}

function mergeObjectRefSetThreeWay(baseIndexed = [], leftIndexed = [], rightIndexed = []) {
  const toMap = (arr) => new Map(arr.map((ref) => [ref.objectId, ref]));
  const baseMap = toMap(baseIndexed);
  const leftMap = toMap(leftIndexed);
  const rightMap = toMap(rightIndexed);
  const allIds = [
    ...new Set([...baseMap.keys(), ...leftMap.keys(), ...rightMap.keys()]),
  ].sort(compareText);
  const merged = [];
  for (const objectId of allIds) {
    const inBase = baseMap.has(objectId);
    const inLeft = leftMap.has(objectId);
    const inRight = rightMap.has(objectId);
    if (!inBase) {
      if (inLeft || inRight) {
        merged.push(canonicalClone(leftMap.get(objectId) ?? rightMap.get(objectId)));
      }
    } else if (inLeft && inRight) {
      merged.push(canonicalClone(leftMap.get(objectId)));
    }
  }
  return {merged: Object.freeze(merged), conflict: null};
}

function mergeIndexedArrayThreeWay(baseIndexed, leftIndexed, rightIndexed, {asObjectRefSet = false} = {}) {
  const leftSameAsBase = canonicalJson(leftIndexed) === canonicalJson(baseIndexed);
  const rightSameAsBase = canonicalJson(rightIndexed) === canonicalJson(baseIndexed);
  const leftSameAsRight = canonicalJson(leftIndexed) === canonicalJson(rightIndexed);

  if (leftSameAsBase) {
    return {merged: rightIndexed ? canonicalClone(rightIndexed) : undefined, conflict: null};
  }
  if (rightSameAsBase || leftSameAsRight) {
    return {merged: leftIndexed ? canonicalClone(leftIndexed) : undefined, conflict: null};
  }

  if (
    asObjectRefSet
    && Array.isArray(baseIndexed)
    && Array.isArray(leftIndexed)
    && Array.isArray(rightIndexed)
    && baseIndexed.every(isObjectRef)
    && leftIndexed.every(isObjectRef)
    && rightIndexed.every(isObjectRef)
  ) {
    return mergeObjectRefSetThreeWay(baseIndexed, leftIndexed, rightIndexed);
  }

  if (
    Array.isArray(baseIndexed) &&
    Array.isArray(leftIndexed) &&
    Array.isArray(rightIndexed) &&
    baseIndexed.length === leftIndexed.length &&
    baseIndexed.length === rightIndexed.length
  ) {
    const mergedElements = [];
    const elementConflicts = [];
    for (let index = 0; index < baseIndexed.length; index += 1) {
      const bElem = baseIndexed[index];
      const lElem = leftIndexed[index];
      const rElem = rightIndexed[index];
      const lUnchanged = canonicalJson(lElem) === canonicalJson(bElem);
      const rUnchanged = canonicalJson(rElem) === canonicalJson(bElem);
      const lrSame = canonicalJson(lElem) === canonicalJson(rElem);
      if (lUnchanged) {
        mergedElements.push(canonicalClone(rElem));
      } else if (rUnchanged || lrSame) {
        mergedElements.push(canonicalClone(lElem));
      } else {
        elementConflicts.push(
          Object.freeze({
            index,
            base: canonicalClone(bElem),
            left: canonicalClone(lElem),
            right: canonicalClone(rElem),
          }),
        );
        mergedElements.push(canonicalClone(bElem));
      }
    }
    if (elementConflicts.length === 0) {
      return {merged: Object.freeze(mergedElements), conflict: null};
    }
    return {
      merged: Object.freeze(mergedElements),
      conflict: Object.freeze({
        base: canonicalClone(baseIndexed),
        left: canonicalClone(leftIndexed),
        right: canonicalClone(rightIndexed),
        elementConflicts: Object.freeze(elementConflicts),
      }),
    };
  }

  return {
    merged: baseIndexed ? canonicalClone(baseIndexed) : undefined,
    conflict: Object.freeze({
      base: baseIndexed ? canonicalClone(baseIndexed) : null,
      left: leftIndexed ? canonicalClone(leftIndexed) : null,
      right: rightIndexed ? canonicalClone(rightIndexed) : null,
      elementConflicts: Object.freeze([]),
    }),
  };
}

function mergeScalarFieldThreeWay(baseVal, leftVal, rightVal) {
  const leftSameAsBase = canonicalJson(leftVal) === canonicalJson(baseVal);
  const rightSameAsBase = canonicalJson(rightVal) === canonicalJson(baseVal);
  const leftSameAsRight = canonicalJson(leftVal) === canonicalJson(rightVal);

  if (leftSameAsBase) {
    return {merged: canonicalClone(rightVal), conflict: null};
  }
  if (rightSameAsBase || leftSameAsRight) {
    return {merged: canonicalClone(leftVal), conflict: null};
  }
  return {
    merged: canonicalClone(baseVal),
    conflict: Object.freeze({
      base: canonicalClone(baseVal ?? null),
      left: canonicalClone(leftVal ?? null),
      right: canonicalClone(rightVal ?? null),
    }),
  };
}

function mergeObjectRecordThreeWay(base, left, right) {
  const shapeResult = mergeScalarFieldThreeWay(base.shape, left.shape, right.shape);
  const behaviorResult = mergeScalarFieldThreeWay(
    base.behavior ?? null,
    left.behavior ?? null,
    right.behavior ?? null,
  );
  const slotsResult = mergeKeyValueMapThreeWay(base.slots ?? {}, left.slots ?? {}, right.slots ?? {});
  const isProjectLinkageSet =
    isObjectRef(base.shape) && base.shape.objectId === 'lagrange-project/project/v1';
  const indexedResult = mergeIndexedArrayThreeWay(base.indexed, left.indexed, right.indexed, {
    asObjectRefSet: isProjectLinkageSet,
  });
  const metadataResult = mergeKeyValueMapThreeWay(
    base.metadata ?? {},
    left.metadata ?? {},
    right.metadata ?? {},
  );

  const slotConflicts = slotsResult.conflicts.map(({key, base: b, left: l, right: r}) =>
    Object.freeze({slotId: key, base: b, left: l, right: r}),
  );
  const metadataConflicts = metadataResult.conflicts;

  const hasConflict =
    shapeResult.conflict !== null ||
    behaviorResult.conflict !== null ||
    slotConflicts.length > 0 ||
    indexedResult.conflict !== null ||
    metadataConflicts.length > 0;

  const mergedRecord = canonicalClone({
    ...base,
    shape: shapeResult.merged,
    behavior: behaviorResult.merged,
    slots: slotsResult.merged,
    ...(indexedResult.merged !== undefined ? {indexed: indexedResult.merged} : {}),
    metadata: metadataResult.merged,
  });

  if (!hasConflict) {
    return {mergedRecord, conflict: null};
  }

  return {
    mergedRecord,
    conflict: Object.freeze({
      id: base.id,
      kind: 'object',
      conflictKind: MERGE_CONFLICT_KINDS.OBJECT_CONFLICT,
      base,
      left,
      right,
      shapeConflict: shapeResult.conflict,
      behaviorConflict: behaviorResult.conflict,
      slotConflicts: Object.freeze(slotConflicts),
      indexedConflict: indexedResult.conflict,
      metadataConflicts: Object.freeze(metadataConflicts),
    }),
  };
}

function mergeLexicalEnvironmentRecordThreeWay(base, left, right) {
  const parentResult = mergeScalarFieldThreeWay(
    base.parent ?? null,
    left.parent ?? null,
    right.parent ?? null,
  );
  const bindingsResult = mergeKeyValueMapThreeWay(
    base.bindings ?? {},
    left.bindings ?? {},
    right.bindings ?? {},
  );
  const metadataResult = mergeKeyValueMapThreeWay(
    base.metadata ?? {},
    left.metadata ?? {},
    right.metadata ?? {},
  );

  const bindingConflicts = bindingsResult.conflicts.map(({key, base: b, left: l, right: r}) =>
    Object.freeze({bindingId: key, base: b, left: l, right: r}),
  );
  const metadataConflicts = metadataResult.conflicts;

  const hasConflict =
    parentResult.conflict !== null ||
    bindingConflicts.length > 0 ||
    metadataConflicts.length > 0;

  const mergedRecord = canonicalClone({
    ...base,
    parent: parentResult.merged,
    bindings: bindingsResult.merged,
    metadata: metadataResult.merged,
  });

  if (!hasConflict) {
    return {mergedRecord, conflict: null};
  }

  return {
    mergedRecord,
    conflict: Object.freeze({
      id: base.id,
      kind: 'lexical-environment',
      conflictKind: MERGE_CONFLICT_KINDS.LEXICAL_ENVIRONMENT_CONFLICT,
      base,
      left,
      right,
      parentConflict: parentResult.conflict,
      bindingConflicts: Object.freeze(bindingConflicts),
      metadataConflicts: Object.freeze(metadataConflicts),
    }),
  };
}

function applyConflictResolution(conflict, resolution, targetImageId) {
  if (resolution === 'left') {
    return conflict.left ? canonicalClone(conflict.left) : null;
  }
  if (resolution === 'right') {
    return conflict.right ? canonicalClone(conflict.right) : null;
  }
  if (resolution === 'base') {
    return conflict.base ? canonicalClone(conflict.base) : null;
  }
  if (resolution && typeof resolution === 'object') {
    return rehomeRecordToImage(resolution, resolution.imageId ?? null, targetImageId);
  }
  throw new TypeError(
    `invalid merge conflict resolution for ${conflict.id}: expected 'left', 'right', 'base', or a record object`,
  );
}

function mergeImageRecords({
  baseRecords,
  leftRecords,
  rightRecords,
  baseImageId = null,
  leftImageId = baseImageId,
  rightImageId = baseImageId,
  targetImageId = baseImageId ?? leftImageId ?? rightImageId ?? null,
  baseFrontier = null,
  leftFrontier = null,
  rightFrontier = null,
  resolutions = {},
} = {}) {
  if (resolutions !== null && typeof resolutions !== 'object') {
    throw new TypeError('resolutions must be an object map');
  }
  const resolutionMap = resolutions ?? {};

  const baseMap = indexRecordsById(baseRecords, 'baseRecords', baseImageId, targetImageId);
  const leftMap = indexRecordsById(leftRecords, 'leftRecords', leftImageId, targetImageId);
  const rightMap = indexRecordsById(rightRecords, 'rightRecords', rightImageId, targetImageId);

  const allIds = [
    ...new Set([...baseMap.keys(), ...leftMap.keys(), ...rightMap.keys()]),
  ].sort(compareText);

  const mergedRecords = [];
  const appliedChanges = [];
  const removedIds = [];
  const conflicts = [];
  let unchangedCount = 0;

  for (const id of allIds) {
    const base = baseMap.get(id) ?? null;
    const left = leftMap.get(id) ?? null;
    const right = rightMap.get(id) ?? null;

    // Case 1: Absent in base (addition on left, right, or both)
    if (!base) {
      if (left && !right) {
        mergedRecords.push(left);
        appliedChanges.push(Object.freeze({id, kind: left.kind, action: 'added-left', record: left}));
        continue;
      }
      if (!left && right) {
        mergedRecords.push(right);
        appliedChanges.push(Object.freeze({id, kind: right.kind, action: 'added-right', record: right}));
        continue;
      }
      if (left && right) {
        if (canonicalJson(left) === canonicalJson(right)) {
          mergedRecords.push(left);
          appliedChanges.push(Object.freeze({id, kind: left.kind, action: 'added-both', record: left}));
          continue;
        }
        const conflict = Object.freeze({
          id,
          kind: left.kind === right.kind ? left.kind : `${left.kind}|${right.kind}`,
          conflictKind: MERGE_CONFLICT_KINDS.ADD_ADD,
          base: null,
          left,
          right,
        });
        if (Object.hasOwn(resolutionMap, id)) {
          const resolved = applyConflictResolution(conflict, resolutionMap[id], targetImageId);
          if (resolved) {
            mergedRecords.push(resolved);
            appliedChanges.push(
              Object.freeze({id, kind: resolved.kind, action: 'resolved-conflict', record: resolved}),
            );
          } else {
            removedIds.push(id);
          }
        } else {
          conflicts.push(conflict);
        }
      }
      continue;
    }

    // Case 2: Present in base, deleted on both sides
    if (!left && !right) {
      removedIds.push(id);
      appliedChanges.push(Object.freeze({id, kind: base.kind, action: 'removed-both', record: null}));
      continue;
    }

    // Case 3: Present in base, deleted on left only
    if (!left && right) {
      if (canonicalJson(right) === canonicalJson(base)) {
        removedIds.push(id);
        appliedChanges.push(Object.freeze({id, kind: base.kind, action: 'removed-left', record: null}));
        continue;
      }
      const conflict = Object.freeze({
        id,
        kind: base.kind,
        conflictKind: MERGE_CONFLICT_KINDS.DELETE_MODIFY,
        deletedSide: 'left',
        modifiedSide: 'right',
        base,
        left: null,
        right,
      });
      if (Object.hasOwn(resolutionMap, id)) {
        const resolved = applyConflictResolution(conflict, resolutionMap[id], targetImageId);
        if (resolved) {
          mergedRecords.push(resolved);
          appliedChanges.push(
            Object.freeze({id, kind: resolved.kind, action: 'resolved-conflict', record: resolved}),
          );
        } else {
          removedIds.push(id);
          appliedChanges.push(
            Object.freeze({id, kind: base.kind, action: 'resolved-conflict', record: null}),
          );
        }
      } else {
        conflicts.push(conflict);
        mergedRecords.push(base);
      }
      continue;
    }

    // Case 4: Present in base, deleted on right only
    if (left && !right) {
      if (canonicalJson(left) === canonicalJson(base)) {
        removedIds.push(id);
        appliedChanges.push(Object.freeze({id, kind: base.kind, action: 'removed-right', record: null}));
        continue;
      }
      const conflict = Object.freeze({
        id,
        kind: base.kind,
        conflictKind: MERGE_CONFLICT_KINDS.DELETE_MODIFY,
        deletedSide: 'right',
        modifiedSide: 'left',
        base,
        left,
        right: null,
      });
      if (Object.hasOwn(resolutionMap, id)) {
        const resolved = applyConflictResolution(conflict, resolutionMap[id], targetImageId);
        if (resolved) {
          mergedRecords.push(resolved);
          appliedChanges.push(
            Object.freeze({id, kind: resolved.kind, action: 'resolved-conflict', record: resolved}),
          );
        } else {
          removedIds.push(id);
          appliedChanges.push(
            Object.freeze({id, kind: base.kind, action: 'resolved-conflict', record: null}),
          );
        }
      } else {
        conflicts.push(conflict);
        mergedRecords.push(base);
      }
      continue;
    }

    // Case 5: Present in base, left, and right
    const leftUnchanged = canonicalJson(left) === canonicalJson(base);
    const rightUnchanged = canonicalJson(right) === canonicalJson(base);
    const leftEqualsRight = canonicalJson(left) === canonicalJson(right);

    if (leftUnchanged && rightUnchanged) {
      unchangedCount += 1;
      mergedRecords.push(base);
      continue;
    }
    if (leftUnchanged && !rightUnchanged) {
      mergedRecords.push(right);
      appliedChanges.push(Object.freeze({id, kind: right.kind, action: 'modified-right', record: right}));
      continue;
    }
    if (!leftUnchanged && rightUnchanged) {
      mergedRecords.push(left);
      appliedChanges.push(Object.freeze({id, kind: left.kind, action: 'modified-left', record: left}));
      continue;
    }
    if (leftEqualsRight) {
      mergedRecords.push(left);
      appliedChanges.push(
        Object.freeze({id, kind: left.kind, action: 'modified-both-identical', record: left}),
      );
      continue;
    }

    // Both left and right modified the record differently
    if (left.kind !== right.kind || left.kind !== base.kind) {
      const conflict = Object.freeze({
        id,
        kind: `${left.kind}|${right.kind}`,
        conflictKind: MERGE_CONFLICT_KINDS.KIND_CONFLICT,
        base,
        left,
        right,
      });
      if (Object.hasOwn(resolutionMap, id)) {
        const resolved = applyConflictResolution(conflict, resolutionMap[id], targetImageId);
        if (resolved) {
          mergedRecords.push(resolved);
          appliedChanges.push(
            Object.freeze({id, kind: resolved.kind, action: 'resolved-conflict', record: resolved}),
          );
        }
      } else {
        conflicts.push(conflict);
        mergedRecords.push(base);
      }
      continue;
    }

    if (base.kind === 'object') {
      const {mergedRecord, conflict} = mergeObjectRecordThreeWay(base, left, right);
      if (!conflict) {
        mergedRecords.push(mergedRecord);
        appliedChanges.push(
          Object.freeze({id, kind: 'object', action: 'merged-object', record: mergedRecord}),
        );
      } else if (Object.hasOwn(resolutionMap, id)) {
        const resolved = applyConflictResolution(conflict, resolutionMap[id], targetImageId);
        if (resolved) {
          mergedRecords.push(resolved);
          appliedChanges.push(
            Object.freeze({id, kind: resolved.kind, action: 'resolved-conflict', record: resolved}),
          );
        }
      } else {
        conflicts.push(conflict);
        mergedRecords.push(mergedRecord);
      }
      continue;
    }

    if (base.kind === 'lexical-environment') {
      const {mergedRecord, conflict} = mergeLexicalEnvironmentRecordThreeWay(base, left, right);
      if (!conflict) {
        mergedRecords.push(mergedRecord);
        appliedChanges.push(
          Object.freeze({
            id,
            kind: 'lexical-environment',
            action: 'merged-lexical-environment',
            record: mergedRecord,
          }),
        );
      } else if (Object.hasOwn(resolutionMap, id)) {
        const resolved = applyConflictResolution(conflict, resolutionMap[id], targetImageId);
        if (resolved) {
          mergedRecords.push(resolved);
          appliedChanges.push(
            Object.freeze({id, kind: resolved.kind, action: 'resolved-conflict', record: resolved}),
          );
        }
      } else {
        conflicts.push(conflict);
        mergedRecords.push(mergedRecord);
      }
      continue;
    }

    // Atomic/immutable records (shape, code-artifact, block) modified divergently
    const fieldKeys = [
      ...new Set([...Object.keys(base), ...Object.keys(left), ...Object.keys(right)]),
    ]
      .filter((key) => key !== 'id' && key !== 'imageId' && key !== 'kind')
      .sort(compareText);
    const conflictingFields = fieldKeys.filter(
      (key) => canonicalJson(left[key]) !== canonicalJson(right[key]),
    );
    const conflict = Object.freeze({
      id,
      kind: base.kind,
      conflictKind: MERGE_CONFLICT_KINDS.RECORD_CONFLICT,
      base,
      left,
      right,
      conflictingFields: Object.freeze(conflictingFields),
    });
    if (Object.hasOwn(resolutionMap, id)) {
      const resolved = applyConflictResolution(conflict, resolutionMap[id], targetImageId);
      if (resolved) {
        mergedRecords.push(resolved);
        appliedChanges.push(
          Object.freeze({id, kind: resolved.kind, action: 'resolved-conflict', record: resolved}),
        );
      }
    } else {
      conflicts.push(conflict);
      mergedRecords.push(base);
    }
  }

  return Object.freeze({
    format: IMAGE_RECORD_MERGE_V1,
    baseImageId,
    leftImageId,
    rightImageId,
    targetImageId,
    baseFrontier,
    leftFrontier,
    rightFrontier,
    clean: conflicts.length === 0,
    unchangedCount,
    mergedRecords: Object.freeze(mergedRecords),
    appliedChanges: Object.freeze(appliedChanges),
    removedIds: Object.freeze(removedIds),
    conflicts: Object.freeze(conflicts),
  });
}

async function mergeImageFrontiers({
  images,
  imageId,
  baseFrontier,
  leftFrontier,
  rightFrontier,
  resolutions = {},
} = {}) {
  if (!images || typeof images.frontier !== 'function' || typeof images.history !== 'function') {
    throw new TypeError('mergeImageFrontiers requires an ImageService with frontier() and history()');
  }
  if (typeof imageId !== 'string' || imageId.length === 0) {
    throw new TypeError('imageId must be a non-empty string');
  }
  const [baseRecords, leftRecords, rightRecords] = await Promise.all([
    reconstructImageRecordsAtFrontier({images, imageId, frontier: baseFrontier}),
    reconstructImageRecordsAtFrontier({images, imageId, frontier: leftFrontier}),
    reconstructImageRecordsAtFrontier({images, imageId, frontier: rightFrontier}),
  ]);
  return mergeImageRecords({
    baseRecords,
    leftRecords,
    rightRecords,
    baseImageId: imageId,
    leftImageId: imageId,
    rightImageId: imageId,
    targetImageId: imageId,
    baseFrontier: Number(baseFrontier),
    leftFrontier: Number(leftFrontier),
    rightFrontier: Number(rightFrontier),
    resolutions,
  });
}

const KIND_APPLY_ORDER = Object.freeze({
  shape: 1,
  'code-artifact': 2,
  'lexical-environment': 3,
  block: 4,
  object: 5,
});

// The record spec the Image service takes for a merged record, per kind.
function mergedRecordSpec(rehomed) {
  switch (rehomed.kind) {
    case 'shape':
      return {
        kind: 'shape',
        id: rehomed.id,
        slots: rehomed.slots,
        ...(Object.hasOwn(rehomed, 'indexed') ? {indexed: rehomed.indexed} : {}),
        metadata: rehomed.metadata ?? {},
      };
    case 'code-artifact':
      return {
        kind: 'code-artifact',
        id: rehomed.id,
        languageId: rehomed.languageId ?? null,
        representation: rehomed.representation,
        content: rehomed.content,
        logicalPath: rehomed.logicalPath ?? null,
        dependencies: rehomed.dependencies ?? [],
        derivedFrom: rehomed.derivedFrom ?? [],
        metadata: rehomed.metadata ?? {},
      };
    case 'lexical-environment':
      return {
        kind: 'lexical-environment',
        id: rehomed.id,
        parent: rehomed.parent ?? null,
        bindings: rehomed.bindings ?? {},
        metadata: rehomed.metadata ?? {},
      };
    case 'block':
      return {
        kind: 'block',
        id: rehomed.id,
        code: rehomed.code,
        environment: rehomed.environment ?? null,
        metadata: rehomed.metadata ?? {},
      };
    case 'object':
      return {
        kind: 'object',
        id: rehomed.id,
        shape: rehomed.shape,
        behavior: rehomed.behavior ?? null,
        slots: rehomed.slots ?? {},
        ...(Object.hasOwn(rehomed, 'indexed') ? {indexed: rehomed.indexed} : {}),
        metadata: rehomed.metadata ?? {},
      };
    default:
      throw new TypeError(`unsupported record kind in applyImageMerge: ${rehomed.kind}`);
  }
}

// The records `applyImageMerge` writes for a plan, in the order it writes them. The one listing
// of a plan's writes: a caller that must know them before the apply (ADR 0107) reads it here.
function mergePlanRecordsToWrite(mergePlan) {
  return mergePlan.appliedChanges
    .filter((change) => change.record !== null)
    .map((change) => change.record)
    .sort((a, b) => {
      const orderDiff = (KIND_APPLY_ORDER[a.kind] ?? 99) - (KIND_APPLY_ORDER[b.kind] ?? 99);
      return orderDiff !== 0 ? orderDiff : compareText(a.id, b.id);
    });
}

// The records OUTSIDE the target Image that applying a plan makes the Image service read: each
// written record is validated against the record its Shape, dependencies, parent, code or
// environment names, in whatever Image that is. Listed for the same records, rehomed the same
// way, as `applyImageMerge` writes them, in canonical order.
function mergePlanForeignReads(mergePlan, targetImageId) {
  const seen = new TupleSet(2);
  const reads = [];
  for (const record of mergePlanRecordsToWrite(mergePlan)) {
    const rehomed = rehomeRecordToImage(record, record.imageId ?? null, targetImageId);
    for (const ref of resolvedReferencesOfRecord(rehomed)) {
      if (typeof ref?.imageId !== 'string' || typeof ref?.objectId !== 'string') continue;
      if (ref.imageId === targetImageId || seen.has([ref.imageId, ref.objectId])) continue;
      seen.add([ref.imageId, ref.objectId]);
      reads.push(Object.freeze({imageId: ref.imageId, objectId: ref.objectId}));
    }
  }
  return reads.sort((a, b) => compareText(a.imageId, b.imageId) || compareText(a.objectId, b.objectId));
}

const MERGE_RECORD_MODEL = Object.freeze({
  shape: createShapeRecord,
  object: createObjectRecord,
  'code-artifact': createCodeArtifactRecord,
  'lexical-environment': createLexicalEnvironmentRecord,
  block: createBlockRecord,
});

// Every reference target of a newly introduced or position-moved edge written by `mergePlan`
// against `workingRecords` (bead lagrange-images-rm0h, ADR 0107 amendment). Uses the single
// canonical owner `addedReferencesOfRecord` over `positionedReferencesOfRecord`. Targets freshly
// inserted in this SAME atomic `publishRecordChangesAtFrontier` publication (absent from
// `workingRecords`, unpinned local ref) are exempt (ADR 0067); every pre-existing or cross-Image
// target is returned once in canonical `(imageId, objectId)` order.
function mergePlanEdgeWriteTargets(mergePlan, targetImageId, workingRecords) {
  const workingById = indexRecordsById(workingRecords, 'workingRecords', targetImageId, targetImageId);
  const planned = mergePlanRecordsToWrite(mergePlan).map((record) => {
    const rehomed = rehomeRecordToImage(record, record.imageId ?? null, targetImageId);
    const spec = mergedRecordSpec(rehomed);
    const model = MERGE_RECORD_MODEL[spec.kind];
    if (!model) {
      throw new TypeError(`unsupported record kind in mergePlanEdgeWriteTargets: ${spec.kind}`);
    }
    return model({...spec, imageId: targetImageId});
  });

  const freshlyCreatedIds = new Set(
    planned.filter((record) => !workingById.has(record.id)).map((record) => record.id),
  );

  const seen = new TupleSet(2);
  const targets = [];
  for (const after of planned) {
    const before = workingById.get(after.id) ?? null;
    for (const {reference} of addedReferencesOfRecord(before, after)) {
      if (typeof reference?.imageId !== 'string' || typeof reference?.objectId !== 'string') continue;
      if (
        reference.kind === 'ref'
        && reference.imageId === targetImageId
        && freshlyCreatedIds.has(reference.objectId)
      ) {
        continue;
      }
      if (seen.has([reference.imageId, reference.objectId])) continue;
      seen.add([reference.imageId, reference.objectId]);
      targets.push(Object.freeze({imageId: reference.imageId, objectId: reference.objectId}));
    }
  }
  return targets.sort((a, b) => compareText(a.imageId, b.imageId) || compareText(a.objectId, b.objectId));
}

// The plan actions in which only the TARGET branch changed the record since the base: the source
// branch still holds the base content there.
const TARGET_ONLY_ACTIONS = new Set(['added-left', 'modified-left', 'removed-left']);

// The working records of the target Image that a plan must not be applied over (ADR 0109).
//
// A plan is made from the base, the target BRANCH frontier (`leftRecords`) and the source branch
// frontier (`rightRecords`), and it is applied to the Image's working state, which is what the
// Image holds at its head (`workingRecords`). The head differs from the target branch frontier
// whenever a record was changed after the branch was last advanced.
//
// A working record DIVERGES when its content at the head differs from its content at the target
// branch frontier, unless
//   (a) the plan decides that record (writes or removes it) and the head already holds what the
//       plan leaves there; or
//   (b) the source branch is a branch of the target Image itself, the plan decides that record,
//       the SOURCE branch changed it since the base (the plan's action for it is not one of
//       TARGET_ONLY_ACTIONS), and the head holds what the source branch frontier holds there.
// A record that exists on one side only counts as different. So:
//   - a record nobody changed since the target branch frontier never diverges;
//   - a record already in its merged state never diverges (nothing is written for it);
//   - inside one Image, a record the source branch changed, holding the source's content, does
//     not diverge: the Image's working records are where that branch's content was made, so the
//     content is an input of this merge and the plan's answer replaces it;
//   - across Images (b) never applies. The source's content lives in the other Image, so a target
//     working record that happens to equal it was put there by a change in the target: the
//     source's side of a conflict the caller resolved the other way, a deletion the plan decided
//     against, or a record the plan merges by slot. Replacing it would overwrite that change;
//   - a record only the target branch changed is never excused by (b). The source's content is
//     then just the base content, so a working record holding it is a working revert,
//     re-creation or deletion of its own, which the plan would silently undo;
//   - anything else is a working change that is on neither branch or that the plan does not
//     decide. Applying over it would overwrite it, and advancing the branch past it would take
//     into the branch a change nobody merged.
//
// All three lists are the caller's reconstructions with the branch bookkeeping records left out,
// as the plan's own inputs are, so movement of branch heads alone never diverges. Answers the
// diverged record ids in canonical order.
function mergePlanWorkingDivergence(mergePlan, {leftRecords, rightRecords, workingRecords} = {}) {
  if (!mergePlan || mergePlan.format !== IMAGE_RECORD_MERGE_V1) {
    throw new TypeError(`mergePlan must be a ${IMAGE_RECORD_MERGE_V1} descriptor`);
  }
  const targetImageId = mergePlan.targetImageId;
  const left = indexRecordsById(leftRecords, 'leftRecords', mergePlan.leftImageId, targetImageId);
  const right = indexRecordsById(rightRecords, 'rightRecords', mergePlan.rightImageId, targetImageId);
  const working = indexRecordsById(workingRecords, 'workingRecords', targetImageId, targetImageId);
  const planned = new Map();
  for (const record of mergePlanRecordsToWrite(mergePlan)) {
    planned.set(record.id, rehomeRecordToImage(record, record.imageId ?? null, targetImageId));
  }
  for (const id of mergePlan.removedIds) planned.set(id, null);
  const sourceInTarget = mergePlan.rightImageId === targetImageId;
  const targetOnly = new Set(
    mergePlan.appliedChanges.filter(({action}) => TARGET_ONLY_ACTIONS.has(action)).map(({id}) => id),
  );
  const same = (a, b) => (a === null || b === null ? a === b : canonicalJson(a) === canonicalJson(b));
  return [...new Set([...left.keys(), ...working.keys(), ...planned.keys()])]
    .sort(compareText)
    .filter((id) => {
      const now = working.get(id) ?? null;
      if (same(now, left.get(id) ?? null)) return false;
      if (!planned.has(id)) return true;
      if (same(now, planned.get(id))) return false;
      return !sourceInTarget || targetOnly.has(id) || !same(now, right.get(id) ?? null);
    });
}

// Applies a plan to the target Image as ONE publication (ADR 0109): every record the plan writes
// that the Image does not already hold in its merged state, every listed removal of a record the
// Image still holds, and the caller's final change (for a branch merge, the advance of the target
// branch head) are committed together at `expectedFrontier`, or nothing is.
//
// `expectedFrontier` is the Image frontier the caller planned against; left out, it is the
// frontier read here before the first record. `removeIds` are records to remove besides the
// plan's writes. `finalChange(frontier)` answers one more change for the same publication, given
// the frontier the Image has once the record changes before it are published.
//
// A conflict of the publication (`VersionConflictError`, `StreamRevisionConflictError`) means the
// Image moved and nothing was written. `RecordPublicationNotCommittedError` means the backend
// failed and confirms that nothing was written. `RecordPublicationOutcomeUnknownError` means the
// publication may or may not have been committed.
async function applyImageMerge({
  images,
  targetImageId,
  mergePlan,
  allowConflicts = false,
  expectedFrontier = null,
  removeIds = [],
  finalChange = null,
} = {}) {
  if (!images || typeof images.publishRecordChangesAtFrontier !== 'function' || typeof images.getRecord !== 'function') {
    throw new TypeError('applyImageMerge requires an ImageService');
  }
  if (typeof targetImageId !== 'string' || targetImageId.length === 0) {
    throw new TypeError('targetImageId must be a non-empty string');
  }
  if (!mergePlan || mergePlan.format !== IMAGE_RECORD_MERGE_V1) {
    throw new TypeError(`mergePlan must be a ${IMAGE_RECORD_MERGE_V1} descriptor`);
  }
  if (!mergePlan.clean && !allowConflicts) {
    throw new MergeConflictError(
      `cannot apply image merge with ${mergePlan.conflicts.length} unresolved conflict(s)`,
      {conflicts: mergePlan.conflicts},
    );
  }
  if (!Array.isArray(removeIds)) throw new TypeError('removeIds must be an array');
  if (finalChange !== null && typeof finalChange !== 'function') {
    throw new TypeError('finalChange must be a function');
  }

  // Before the first record is read, so the versions read below are the versions at this frontier
  // or the publication is refused.
  const frontier = expectedFrontier ?? await images.frontier(targetImageId);

  const recordsToWrite = mergePlanRecordsToWrite(mergePlan);
  const changes = [];
  for (const record of recordsToWrite) {
    const rehomed = rehomeRecordToImage(record, record.imageId ?? null, targetImageId);
    const existing = await images.getRecord(targetImageId, rehomed.id);
    if (existing && canonicalJson(normalizeRecordForDiff(existing)) === canonicalJson(rehomed)) continue;
    const spec = mergedRecordSpec(rehomed);
    changes.push(existing ? {update: spec, expectedVersion: existing._version} : {insert: spec});
  }
  // A record the target no longer holds is already removed.
  for (const id of removeIds) {
    const existing = await images.getRecord(targetImageId, id);
    if (existing) changes.push({remove: id, expectedVersion: existing._version});
  }
  const recordChangeCount = changes.length;
  if (finalChange !== null) changes.push(finalChange(frontier + recordChangeCount));

  const published = changes.length > 0
    ? await images.publishRecordChangesAtFrontier(targetImageId, changes, frontier)
    : null;

  return Object.freeze({
    targetImageId,
    appliedCount: recordsToWrite.length,
    writtenIds: Object.freeze(recordsToWrite.map((r) => r.id)),
    frontier: published ? published.frontier : frontier,
    finalRecord: published && finalChange !== null ? published.records[recordChangeCount] : null,
  });
}

export {
  IMAGE_RECORD_MERGE_V1,
  MERGE_CONFLICT_KINDS,
  MergeConflictError,
  applyImageMerge,
  mergeImageFrontiers,
  mergeImageRecords,
  mergePlanEdgeWriteTargets,
  mergePlanForeignReads,
  mergePlanRecordsToWrite,
  mergePlanWorkingDivergence,
  rehomeRecordToImage,
};
