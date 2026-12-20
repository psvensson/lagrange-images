import {createHash} from 'node:crypto';
import {OBJECT_READ_OPERATION, OBJECT_WRITE_OPERATION, objectResource} from '../../src/authority/object-resource.js';
import {OBJECT_EDGE_WRITE_OPERATION} from '../../src/callable/image-creation-binding.js';
import {exportGraphBundleWithSourceMap} from '../../src/graph/bundle.js';
import {
  PROJECT_INSTALLATION_HEAD_SHAPE_ID,
  PROJECT_INSTALLATION_MEMBER_SHAPE_ID,
  PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID,
  installationHeadObjectId,
  readManagedProjectInstallationState,
} from '../../src/project/installation-state.js';
import {
  PROJECT_MATERIALIZE_OPERATION,
  projectMaterializeResource,
} from '../../src/project/object-demands.js';

// Test support for the authorized managed-Project upgrade (ADR 0113). The upgrade demands
// `object/write` on every record it creates, and v0 grants are exact-match pairs, so a caller that
// holds grants must know the new record ids before the upgrade runs: it passes a crypto provider
// whose ids it chose.

// A crypto provider that mints `${prefix}-1`, `${prefix}-2`, ... as record ids.
function countingCrypto(prefix) {
  let minted = 0;
  return {
    sha256: (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest()),
    uuid: () => `${prefix}-${++minted}`,
  };
}

const countedIds = (prefix, count) => Array.from({length: count}, (unused, index) => `${prefix}-${index + 1}`);

// A crypto provider that mints exactly `ids`, in that order, as record ids.
function mintingCrypto(ids) {
  let minted = 0;
  return {
    sha256: (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest()),
    uuid: () => {
      if (minted >= ids.length) throw new Error(`mintingCrypto was asked for more than ${ids.length} ids`);
      return ids[minted++];
    },
  };
}

// The grants a caller needs to upgrade the installed `projectId` in `targetImageId`, read here as
// the trusted host that owns the Image: write and read on the installation head; read on its
// snapshot, its member records, the three installation Shapes and every record of every installed
// member target's reference closure; read and write on each id in `newRecordIds` (the Image
// service reads the record at an id before it inserts there). `newRecordIds` may name more ids
// than the upgrade mints.
async function managedUpgradeGrants({
  images,
  targetImageId,
  projectId,
  newRecordIds = [],
  edgeWriteIds = null,
  materialize = [{kind: 'shape'}, {kind: 'object'}],
}) {
  const state = await readManagedProjectInstallationState({images, targetImageId, projectId});
  const snapshot = await images.getRecord(targetImageId, state.snapshotId);
  const headId = installationHeadObjectId(projectId);
  const readIds = [
    headId,
    state.snapshotId,
    ...snapshot.indexed.map((ref) => ref.objectId),
    PROJECT_INSTALLATION_HEAD_SHAPE_ID,
    PROJECT_INSTALLATION_MEMBER_SHAPE_ID,
    PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID,
    ...newRecordIds,
  ];
  const grants = [
    ...[headId, ...newRecordIds].map((id) => ({operation: OBJECT_WRITE_OPERATION, resource: objectResource(targetImageId, id)})),
    ...readIds.map((id) => ({operation: OBJECT_READ_OPERATION, resource: objectResource(targetImageId, id)})),
    ...materialize.map((entry) => ({
      operation: PROJECT_MATERIALIZE_OPERATION,
      resource: projectMaterializeResource(
        targetImageId,
        projectId,
        entry.kind,
        entry.kind === 'code-artifact' ? {representation: entry.representation} : {},
      ),
    })),
  ];
  for (const member of state.installation.members) {
    // eslint-disable-next-line no-await-in-loop
    const exported = await exportGraphBundleWithSourceMap({
      images, roots: {root: member.target}, referencePolicy: {classify: () => 'internal'},
    });
    for (const ref of Object.values(exported.localToSourceRef)) {
      grants.push({operation: OBJECT_READ_OPERATION, resource: objectResource(ref.imageId, ref.objectId)});
      if (edgeWriteIds === null) {
        grants.push({operation: OBJECT_EDGE_WRITE_OPERATION, resource: objectResource(ref.imageId, ref.objectId)});
      }
    }
  }
  if (edgeWriteIds !== null) {
    for (const id of edgeWriteIds) {
      grants.push({operation: OBJECT_EDGE_WRITE_OPERATION, resource: objectResource(targetImageId, id)});
    }
  }
  return grants;
}

export {countedIds, countingCrypto, managedUpgradeGrants, mintingCrypto};
