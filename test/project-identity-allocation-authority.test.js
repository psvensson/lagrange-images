import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  PROJECT_MEMBER_SHAPE_ID,
  addProjectMember,
  authorizedExportProjectFileProjection,
  authorizedReadProject,
  authorizedReadProjectDescriptor,
  authorizedUpgradeManagedProjectRelease,
  captureCurrentGraphProjectRelease,
  createBranch,
  createDeploymentProfile,
  createProject,
  createRuntime,
  diffProjectAtFrontiers,
  diffProjectBranches,
  installManagedProjectRelease,
  installationHeadObjectId,
  isInstallationOwnedObjectId,
  isProjectMemberObjectId,
  materializeInstallationRecords,
  materializeInstallationSnapshotRecords,
  objectRef,
  objectResource,
  pinnedRef,
  projectMemberKeyIsUnambiguous,
  projectMemberObjectId,
  projectObjectId,
  readManagedProjectInstallationState,
  readProjectDescriptor,
  textValue,
  upgradeManagedProjectRelease,
} from '../src/runtime.js';
import {VersionConflictError} from '../src/backend/backend-contract.js';
import {records as recordsCollection} from '../src/image/storage-layout.js';
import {
  OwnerAllocationCollisionError,
  assertUnreservedAllocatedRecordId,
  createCanonicalRecordAllocator,
  isReservedAllocatedRecordId,
  translateOwnerAllocationCollision,
} from '../src/project/object-demands.js';
import {PROJECT_INSTALLATION_V1, normalizeProjectInstallation} from '../src/project/model.js';
import {getDefaultCryptoProvider, setDefaultCryptoProvider} from '../src/support/default-crypto.js';
import {managedUpgradeGrants, mintingCrypto} from './support/managed-upgrade-grants.js';

// Executable witnesses and positive controls for Materialization Step 1:
// - lagrange-images-ij3q: confine Project indexed member reads to the Project's own member namespace
// - lagrange-images-0pw6: prevent caller-minted ids from occupying reserved owner-derived namespaces
// - lagrange-images-1q19: single canonical record allocator with trusted composition, freshness,
//   reserved-namespace refusal, and safe static collision handling.

async function withRuntime(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

function requireFor(runtime, grants) {
  const context = runtime.authority.issue({principal: 'caller', grants});
  return (demand) => runtime.authority.require(context, demand);
}

// Backend-level read tap on a collection: records every `get` and `scan` that reaches the backend.
function tapBackendReads(runtime, imageId) {
  const backend = runtime.images.backend;
  const collection = recordsCollection(imageId);
  const events = [];
  const patched = [];
  const note = (method, args) => {
    if (args[0] === collection) {
      events.push({method, id: method === 'get' ? args[1] : null});
    }
  };
  for (const method of ['get', 'scan']) {
    const original = backend[method];
    const hadOwn = Object.hasOwn(backend, method);
    patched.push({method, original, hadOwn});
    backend[method] = function tapped(...args) {
      note(method, args);
      return original.apply(this, args);
    };
  }
  const origTx = backend.transaction;
  const hadOwnTx = Object.hasOwn(backend, 'transaction');
  patched.push({method: 'transaction', original: origTx, hadOwn: hadOwnTx});
  backend.transaction = function tappedTx(callback) {
    return origTx.call(this, (tx) => {
      const view = Object.create(tx);
      for (const method of ['get', 'scan']) {
        const scoped = tx[method];
        if (typeof scoped !== 'function') continue;
        Object.defineProperty(view, method, {
          value: (...args) => {
            note(method, args);
            return scoped.apply(tx, args);
          },
        });
      }
      return callback(view);
    });
  };
  return {
    events,
    getsOf: (id) => events.filter((e) => e.method === 'get' && e.id === id),
    scans: () => events.filter((e) => e.method === 'scan'),
    stop() {
      for (const {method, original, hadOwn} of patched) {
        if (hadOwn) backend[method] = original;
        else delete backend[method];
      }
    },
  };
}

// =================================================================================================
// 1. lagrange-images-ij3q: Confine Project indexed member reads
// =================================================================================================

test('ij3q predicates: projectMemberKeyIsUnambiguous and isProjectMemberObjectId reject ambiguous or foreign ids', () => {
  assert.equal(projectMemberKeyIsUnambiguous('app', 'code/main'), true);
  assert.equal(projectMemberKeyIsUnambiguous('project:demo/with/slashes', 'alpha'), true);
  assert.equal(projectMemberKeyIsUnambiguous('app', 'x/member/y'), false);
  assert.equal(projectMemberKeyIsUnambiguous('app/member/sub', 'k'), false);
  assert.equal(projectMemberKeyIsUnambiguous('app/member', 'k'), false);
  assert.equal(projectMemberKeyIsUnambiguous('app', 'member/k'), false);
  assert.equal(projectMemberKeyIsUnambiguous('', 'k'), false);
  assert.equal(projectMemberKeyIsUnambiguous('app', ''), false);

  assert.equal(isProjectMemberObjectId('app', 'project/app/member/code/main'), true);
  assert.equal(isProjectMemberObjectId('app', 'project/other/member/secret'), false);
  assert.equal(isProjectMemberObjectId('app', 'secret-obj'), false);
  assert.equal(isProjectMemberObjectId('app', 'project/app/member/'), false);
  assert.equal(isProjectMemberObjectId('app', 'project/app/member/x/member/y'), false);
  assert.equal(isProjectMemberObjectId('app/member/sub', 'project/app/member/sub/member/k'), false);

  assert.throws(() => projectObjectId('app/member/sub'), TypeError);
  assert.throws(() => projectMemberObjectId('app', 'x/member/y'), TypeError);
  assert.throws(() => projectMemberObjectId('app/member/sub', 'k'), TypeError);
});

test('ij3q witness: createProject refuses projectId containing "/member/" before any write so it cannot collide with another Project member id', async () => {
  await withRuntime(async (runtime) => {
    await runtime.images.createImage({id: 'img'});
    const historyBefore = (await runtime.images.history('img')).length;
    await assert.rejects(
      createProject({images: runtime.images, imageId: 'img', projectId: 'a/member/b', name: 'Colliding'}),
      TypeError,
    );
    assert.equal((await runtime.images.history('img')).length, historyBefore, 'no writes (not even Shapes) on invalid projectId');
    assert.equal((await runtime.images.getRecord('img', 'project/a/member/b')) ?? null, null);

    // Positive control: a projectId with ordinary slashes (no "/member/") succeeds cleanly.
    const validRef = await createProject({images: runtime.images, imageId: 'img', projectId: 'org/team/app', name: 'ValidSlash'});
    assert.equal(validRef.objectId, 'project/org/team/app');
  });
});

test('ij3q witness: diffProjectBranches refuses a planted cross-Image member ref in rightImageId rather than masking it by pre-assembly rehoming', async () => {
  await withRuntime(async (runtime) => {
    const images = runtime.images;
    await images.createImage({id: 'img-a'});
    await images.createImage({id: 'img-b'});
    for (const img of ['img-a', 'img-b']) {
      await images.putCodeArtifact(img, {
        id: 'main-art',
        languageId: 'common-lisp',
        representation: 'common-lisp/source-v0',
        content: textValue('(defun main () 1)'),
      });
      await createProject({images, imageId: img, projectId: 'app', name: 'App'});
      await addProjectMember({
        images,
        imageId: img,
        projectId: 'app',
        key: 'code/main',
        role: 'source',
        target: objectRef(img, 'main-art'),
      });
      await createBranch({images, imageId: img, name: 'main'});
    }

    // Positive control: clean cross-Image branch diff succeeds with targets rehomed cleanly.
    const cleanDiff = await diffProjectBranches({
      images,
      imageId: 'img-a',
      projectId: 'app',
      leftBranch: 'main',
      rightBranch: 'main',
      rightImageId: 'img-b',
    });
    assert.deepEqual(cleanDiff.memberChanges, []);

    // Plant a member record at `project/app/member/sneak` in `img-b` AND link it in `img-b`'s
    // Project object via a cross-Image ref pointing to `img-a`! Pre-assembly rehoming from
    // `img-b` -> `img-a` would rewrite `project.imageId` to `img-a` and mask the mismatch.
    await images.putObject('img-b', {
      id: 'project/app/member/sneak',
      shape: objectRef('img-b', PROJECT_MEMBER_SHAPE_ID),
      behavior: null,
      slots: {
        'project-member-key': textValue('sneak'),
        'project-member-role': textValue('source'),
        'project-member-target': objectRef('img-b', 'main-art'),
      },
      metadata: {},
    });
    const rightProject = await images.getObject('img-b', projectObjectId('app'));
    await images.putObject('img-b', {
      id: rightProject.id,
      shape: rightProject.shape,
      behavior: null,
      slots: rightProject.slots,
      indexed: [...rightProject.indexed, objectRef('img-a', 'project/app/member/sneak')],
      metadata: rightProject.metadata,
    }, {expectedVersion: rightProject._version});
    await createBranch({images, imageId: 'img-b', name: 'tampered'});

    await assert.rejects(
      diffProjectBranches({
        images,
        imageId: 'img-a',
        projectId: 'app',
        leftBranch: 'main',
        rightBranch: 'tampered',
        rightImageId: 'img-b',
      }),
      TypeError,
    );
  });
});

async function seedProjectWithPlantedIndexedRef(runtime, plantedRef) {
  await runtime.images.createImage({id: 'img'});
  await runtime.images.createImage({id: 'other-img'});
  await runtime.images.putCodeArtifact('img', {
    id: 'main-art',
    languageId: 'common-lisp',
    representation: 'common-lisp/source-v0',
    content: textValue('(defun main () 1)'),
  });
  await runtime.images.putCodeArtifact('img', {
    id: 'secret-art',
    languageId: 'common-lisp',
    representation: 'common-lisp/source-v0',
    content: textValue('(defun secret () 42)'),
  });
  await runtime.images.putShape('img', {
    id: 'arbitrary-shape',
    slots: [{id: 'secret', name: 'secret'}],
  });
  await runtime.images.putObject('img', {
    id: 'secret-obj',
    shape: objectRef('img', 'arbitrary-shape'),
    slots: {secret: textValue('top-secret')},
  });

  await createProject({images: runtime.images, imageId: 'img', projectId: 'app', name: 'App'});
  await addProjectMember({
    images: runtime.images,
    imageId: 'img',
    projectId: 'app',
    key: 'code/main',
    role: 'source',
    target: objectRef('img', 'main-art'),
  });

  await createProject({images: runtime.images, imageId: 'img', projectId: 'other', name: 'Other'});
  await addProjectMember({
    images: runtime.images,
    imageId: 'img',
    projectId: 'other',
    key: 'secret',
    role: 'source',
    target: objectRef('img', 'secret-art'),
  });

  await createProject({images: runtime.images, imageId: 'other-img', projectId: 'app', name: 'AppOtherImg'});
  await addProjectMember({
    images: runtime.images,
    imageId: 'other-img',
    projectId: 'app',
    key: 'secret',
    role: 'source',
    target: objectRef('img', 'secret-art'),
  });

  // Also plant a real record at the ambiguous id so a missing check would actually read it!
  await runtime.images.putObject('img', {
    id: 'project/app/member/x/member/y',
    shape: objectRef('img', PROJECT_MEMBER_SHAPE_ID),
    behavior: null,
    slots: {
      'project-member-key': textValue('x/member/y'),
      'project-member-role': textValue('source'),
      'project-member-target': objectRef('img', 'secret-art'),
    },
    metadata: {},
  });

  // Tamper `project/app` indexed linkage to include the planted ref.
  const projectRecord = await runtime.images.getObject('img', projectObjectId('app'));
  await runtime.images.putObject('img', {
    id: projectRecord.id,
    shape: projectRecord.shape,
    behavior: null,
    slots: projectRecord.slots,
    indexed: [...projectRecord.indexed, plantedRef],
    metadata: projectRecord.metadata,
  }, {expectedVersion: projectRecord._version});
}

const ij3qPlantedCases = [
  {
    name: 'another Project member record (project/other/member/secret)',
    ref: () => objectRef('img', 'project/other/member/secret'),
    tappedImage: 'img',
    tappedId: 'project/other/member/secret',
  },
  {
    name: 'arbitrary non-member object (secret-obj)',
    ref: () => objectRef('img', 'secret-obj'),
    tappedImage: 'img',
    tappedId: 'secret-obj',
  },
  {
    name: 'cross-Image member ref (other-img/project/app/member/secret)',
    ref: () => objectRef('other-img', 'project/app/member/secret'),
    tappedImage: 'other-img',
    tappedId: 'project/app/member/secret',
  },
  {
    name: 'ambiguous /member/ member id (project/app/member/x/member/y)',
    ref: () => objectRef('img', 'project/app/member/x/member/y'),
    tappedImage: 'img',
    tappedId: 'project/app/member/x/member/y',
  },
  {
    name: 'pinned ref in indexed linkage',
    ref: () => pinnedRef('img', 'project/app/member/code/main', 1),
    tappedImage: 'img',
    tappedId: 'project/app/member/code/main',
  },
];

for (const scenario of ij3qPlantedCases) {
  test(`ij3q witness: planted ${scenario.name} is refused BEFORE any backend get across read and export seams`, async () => {
    await withRuntime(async (runtime) => {
      await seedProjectWithPlantedIndexedRef(runtime, scenario.ref());
      const readGrants = [
        {operation: OBJECT_READ_OPERATION, resource: objectResource('img', projectObjectId('app'))},
        {operation: OBJECT_READ_OPERATION, resource: objectResource('img', 'main-art')},
      ];
      const require = requireFor(runtime, readGrants);

      const tap = tapBackendReads(runtime, scenario.tappedImage);
      try {
        await assert.rejects(
          authorizedReadProject({images: runtime.images, imageId: 'img', projectId: 'app', require}),
          TypeError,
        );
        assert.deepEqual(tap.getsOf(scenario.tappedId), [], 'authorizedReadProject must not issue backend get on foreign/invalid id');

        await assert.rejects(
          authorizedReadProjectDescriptor({images: runtime.images, imageId: 'img', projectId: 'app', require}),
          TypeError,
        );
        assert.deepEqual(tap.getsOf(scenario.tappedId), [], 'authorizedReadProjectDescriptor must not issue backend get on foreign/invalid id');

        await assert.rejects(
          authorizedExportProjectFileProjection({images: runtime.images, imageId: 'img', projectId: 'app', require}),
          TypeError,
        );
        assert.deepEqual(tap.getsOf(scenario.tappedId), [], 'authorizedExportProjectFileProjection must not issue backend get on foreign/invalid id');
        assert.deepEqual(tap.scans(), [], 'no backend scan during refused Project read');
      } finally {
        tap.stop();
      }

      // Systemic class check: frontier-reconstructed descriptor assembly refuses the planted ref too.
      const frontier = await runtime.images.frontier('img');
      await assert.rejects(
        diffProjectAtFrontiers({
          images: runtime.images,
          imageId: 'img',
          projectId: 'app',
          fromFrontier: frontier,
          toFrontier: frontier,
        }),
        TypeError,
      );
    });
  });
}

test('ij3q witness: spoofed member record whose stored project-member-key disagrees with its id is refused', async () => {
  await withRuntime(async (runtime) => {
    await runtime.images.createImage({id: 'img'});
    await runtime.images.putCodeArtifact('img', {
      id: 'a1',
      languageId: 'common-lisp',
      representation: 'common-lisp/source-v0',
      content: textValue('1'),
    });
    await createProject({images: runtime.images, imageId: 'img', projectId: 'app', name: 'App'});
    await addProjectMember({
      images: runtime.images,
      imageId: 'img',
      projectId: 'app',
      key: 'alpha',
      role: 'source',
      target: objectRef('img', 'a1'),
    });
    const memberId = projectMemberObjectId('app', 'alpha');
    const member = await runtime.images.getObject('img', memberId);
    await runtime.images.putObject('img', {
      id: member.id,
      shape: member.shape,
      behavior: null,
      slots: {...member.slots, 'project-member-key': textValue('spoofed-beta')},
      metadata: member.metadata,
    }, {expectedVersion: member._version});

    const require = requireFor(runtime, [
      {operation: OBJECT_READ_OPERATION, resource: objectResource('img', projectObjectId('app'))},
      {operation: OBJECT_READ_OPERATION, resource: objectResource('img', 'a1')},
    ]);
    await assert.rejects(
      authorizedReadProject({images: runtime.images, imageId: 'img', projectId: 'app', require}),
      TypeError,
    );
    await assert.rejects(
      authorizedReadProjectDescriptor({images: runtime.images, imageId: 'img', projectId: 'app', require}),
      TypeError,
    );
    await assert.rejects(
      authorizedExportProjectFileProjection({images: runtime.images, imageId: 'img', projectId: 'app', require}),
      TypeError,
    );
  });
});

test('ij3q positive control: valid Project with valid member records succeeds through all authorized read and export seams', async () => {
  await withRuntime(async (runtime) => {
    await runtime.images.createImage({id: 'img'});
    await runtime.images.putCodeArtifact('img', {
      id: 'main-art',
      languageId: 'common-lisp',
      representation: 'common-lisp/source-v0',
      content: textValue('(defun main () 7)'),
    });
    await createProject({images: runtime.images, imageId: 'img', projectId: 'app', name: 'App'});
    await addProjectMember({
      images: runtime.images,
      imageId: 'img',
      projectId: 'app',
      key: 'code/main',
      role: 'source',
      target: objectRef('img', 'main-art'),
    });
    const require = requireFor(runtime, [
      {operation: OBJECT_READ_OPERATION, resource: objectResource('img', projectObjectId('app'))},
      {operation: OBJECT_READ_OPERATION, resource: objectResource('img', 'main-art')},
    ]);
    const state = await authorizedReadProject({images: runtime.images, imageId: 'img', projectId: 'app', require});
    assert.deepEqual(state.descriptor.members.map((m) => m.key), ['code/main']);
    const desc = await authorizedReadProjectDescriptor({images: runtime.images, imageId: 'img', projectId: 'app', require});
    assert.deepEqual(desc, state.descriptor);
    const exported = await authorizedExportProjectFileProjection({images: runtime.images, imageId: 'img', projectId: 'app', require});
    assert.equal(exported.projectId, 'app');
    assert.deepEqual(exported.manifest.members.map((m) => m.key), ['code/main']);
  });
});

// =================================================================================================
// 2. lagrange-images-0pw6: Reserved-identity protection in managed installation/upgrade
// =================================================================================================

async function captureManagedFixture(runtime) {
  const images = runtime.images;
  for (const id of ['src-a1', 'src-a2', 'src-c1', 'dst']) await images.createImage({id});
  const seedRelease = async (srcImageId, projectId, label) => {
    await images.putShape(srcImageId, {id: 'cfg-shape', slots: [{id: 'label', name: 'label'}]});
    await images.putObject(srcImageId, {
      id: 'cfg',
      shape: objectRef(srcImageId, 'cfg-shape'),
      slots: {label: textValue(label)},
    });
    await createProject({images, imageId: srcImageId, projectId, name: projectId});
    await addProjectMember({
      images,
      imageId: srcImageId,
      projectId,
      key: 'app/config',
      role: 'configuration',
      target: objectRef(srcImageId, 'cfg'),
    });
    const descriptor = await readProjectDescriptor({images, imageId: srcImageId, projectId});
    return await captureCurrentGraphProjectRelease({
      images,
      projectImageId: srcImageId,
      projectId,
      profile: createDeploymentProfile({project: descriptor, profileId: 'default', members: ['app/config']}),
    });
  };
  const a1 = await seedRelease('src-a1', 'project-a', 'v1');
  const a2 = await seedRelease('src-a2', 'project-a', 'v2');
  const c1 = await seedRelease('src-c1', 'project-c', 'c-v1');
  await installManagedProjectRelease({images, targetImageId: 'dst', release: a1.release, material: a1.material});
  return {a1, a2, c1};
}

// Upgrading project-a from v1 to v2 mints 4 ids: [bundle-r0 (cfg), bundle-r1 (shape), member-0, snapshot].
const reservedUpgradePayloads = [
  {
    name: 'other Project installation head as snapshot id',
    ids: ['safe-1', 'safe-2', 'safe-3', installationHeadObjectId('project-c')],
  },
  {
    name: 'empty-project installation head as snapshot id',
    ids: ['safe-1', 'safe-2', 'safe-3', 'lagrange-project-installation//head'],
  },
  {
    name: 'other Project installation head as installation member id',
    ids: ['safe-1', 'safe-2', installationHeadObjectId('project-c'), 'safe-4'],
  },
  {
    name: 'other Project installation head as bundle record id',
    ids: [installationHeadObjectId('project-c'), 'safe-2', 'safe-3', 'safe-4'],
  },
  {
    name: 'other Project working-state member id as bundle record id',
    ids: ['project/other/member/k', 'safe-2', 'safe-3', 'safe-4'],
  },
  {
    name: 'Smalltalk reserved id as snapshot id',
    ids: ['safe-1', 'safe-2', 'safe-3', 'smalltalk/kernel/v1'],
  },
  {
    name: 'Smalltalk block protocol singleton id as snapshot id',
    ids: ['safe-1', 'safe-2', 'safe-3', 'smalltalk-block-protocol/v1'],
  },
  {
    name: 'Cuis export package Shape id as bundle record id',
    ids: ['cuis-export/package-shape/v1', 'safe-2', 'safe-3', 'safe-4'],
  },
  {
    name: 'Cuis class derived id as bundle record id',
    ids: ['cuis-class/Demo/Widget', 'safe-2', 'safe-3', 'safe-4'],
  },
  {
    name: 'branch head reserved id as bundle record id',
    ids: ['lagrange-branch/head/abc', 'safe-2', 'safe-3', 'safe-4'],
  },
  {
    name: 'transient runtime reserved id as bundle record id',
    ids: ['~runtime/transient/cell-1', 'safe-2', 'safe-3', 'safe-4'],
  },
  {
    name: 'tilde-prefixed runtime id without slash as bundle record id',
    ids: ['~reserved', 'safe-2', 'safe-3', 'safe-4'],
  },
  {
    name: 'arbitrary future language hierarchical id as snapshot id',
    ids: ['safe-1', 'safe-2', 'safe-3', 'custom-language/singleton/v1'],
  },
];

for (const payload of reservedUpgradePayloads) {
  test(`0pw6 witness: authorizedUpgradeManagedProjectRelease refuses ${payload.name} BEFORE any write and leaves project-c installable`, async () => {
    await withRuntime(async (runtime) => {
      const {a2, c1} = await captureManagedFixture(runtime);
      const historyBefore = (await runtime.images.history('dst')).length;
      const grants = await managedUpgradeGrants({
        images: runtime.images,
        targetImageId: 'dst',
        projectId: 'project-a',
        newRecordIds: payload.ids,
      });
      const require = requireFor(runtime, grants);

      await assert.rejects(
        authorizedUpgradeManagedProjectRelease({
          require,
          images: runtime.images,
          targetImageId: 'dst',
          release: a2.release,
          material: a2.material,
          crypto: mintingCrypto(payload.ids),
        }),
        TypeError,
      );

      assert.equal((await runtime.images.history('dst')).length, historyBefore, 'zero durable writes on reserved-id refusal');
      assert.equal(
        (await runtime.images.getRecord('dst', installationHeadObjectId('project-c'))) ?? null,
        null,
        'project-c head remains unoccupied',
      );

      // Installing project-c afterward MUST succeed cleanly (previously failed with ProjectInstallationStateError).
      const installedC = await installManagedProjectRelease({
        images: runtime.images,
        targetImageId: 'dst',
        release: c1.release,
        material: c1.material,
      });
      assert.equal(installedC.projectId, 'project-c');
    });
  });
}

test('0pw6 direct witness: installation-state materialization refuses installation-owned and reserved ids directly', () => {
  assert.equal(isInstallationOwnedObjectId(installationHeadObjectId('project-c')), true);
  assert.equal(isInstallationOwnedObjectId('lagrange-project-installation//head'), true);
  assert.equal(isInstallationOwnedObjectId('safe-snapshot-id'), false);

  const installation = normalizeProjectInstallation({
    format: PROJECT_INSTALLATION_V1,
    projectId: 'project-a',
    releaseId: 'sha256:rel',
    targetImageId: 'dst',
    members: [{
      key: 'app/config',
      role: 'configuration',
      representation: 'lagrange-graph-bundle/v1',
      contentIdentity: 'sha256:cfg',
      target: objectRef('dst', 'cfg-target'),
    }],
  });

  // Snapshot id attempting to take another Project's installation head id.
  assert.throws(
    () => materializeInstallationSnapshotRecords({
      installation,
      crypto: mintingCrypto(['safe-member-1', installationHeadObjectId('project-c')]),
    }),
    TypeError,
  );
  // Snapshot id attempting to take lagrange-project-installation//head.
  assert.throws(
    () => materializeInstallationRecords({
      installation,
      crypto: mintingCrypto(['safe-member-1', 'lagrange-project-installation//head']),
    }),
    TypeError,
  );
  // Member id attempting to take another Project's installation head id.
  assert.throws(
    () => materializeInstallationSnapshotRecords({
      installation,
      crypto: mintingCrypto([installationHeadObjectId('project-c'), 'safe-snapshot-1']),
    }),
    TypeError,
  );
});

test('0pw6 positive control: valid unreserved caller-supplied crypto ids succeed in authorizedUpgradeManagedProjectRelease', async () => {
  await withRuntime(async (runtime) => {
    const {a2} = await captureManagedFixture(runtime);
    const validIds = ['unreserved-1', 'unreserved-2', 'unreserved-3', 'unreserved-4'];
    const grants = await managedUpgradeGrants({
      images: runtime.images,
      targetImageId: 'dst',
      projectId: 'project-a',
      newRecordIds: validIds,
    });
    const result = await authorizedUpgradeManagedProjectRelease({
      require: requireFor(runtime, grants),
      images: runtime.images,
      targetImageId: 'dst',
      release: a2.release,
      material: a2.material,
      crypto: mintingCrypto(validIds),
    });
    assert.equal(result.upgraded, true);
    const state = await readManagedProjectInstallationState({
      images: runtime.images,
      targetImageId: 'dst',
      projectId: 'project-a',
    });
    assert.equal(state.installation.releaseId, a2.release.releaseId);
    assert.equal(state.snapshotId, 'unreserved-4');
  });
});

// =================================================================================================
// 3. lagrange-images-1q19: Canonical record allocator rules
// =================================================================================================

test('1q19 trusted composition: default host crypto is ownerAllocated=true; ANY caller-supplied crypto is ownerAllocated=false', () => {
  const defaultAlloc = createCanonicalRecordAllocator();
  assert.equal(defaultAlloc.ownerAllocated, true);
  assert.equal(defaultAlloc.callerSelected, false);
  const id1 = defaultAlloc.mintUuid();
  assert.ok(defaultAlloc.allocatedIds.has(id1));
  assert.ok(defaultAlloc.ownerAllocatedIds.has(id1));
  assert.equal(defaultAlloc.callerSelectedIds.has(id1), false);
  assert.equal(defaultAlloc.ownsAllocatedId(id1), true);

  const nullCryptoAlloc = createCanonicalRecordAllocator({crypto: null});
  assert.equal(nullCryptoAlloc.ownerAllocated, true);
  assert.equal(nullCryptoAlloc.callerSelected, false);

  // Even passing the REAL default crypto provider explicitly as caller `crypto` MUST NOT acquire trusted status!
  const realDefault = getDefaultCryptoProvider();
  const passedRealAlloc = createCanonicalRecordAllocator({crypto: realDefault});
  assert.equal(passedRealAlloc.ownerAllocated, false);
  assert.equal(passedRealAlloc.callerSelected, true);
  const id2 = passedRealAlloc.mintUuid();
  assert.ok(passedRealAlloc.allocatedIds.has(id2));
  assert.equal(passedRealAlloc.ownerAllocatedIds.has(id2), false);
  assert.ok(passedRealAlloc.callerSelectedIds.has(id2));
  assert.equal(passedRealAlloc.ownsAllocatedId(id2), false);

  // Wrapping the real provider also stays callerSelected.
  const wrappedRealAlloc = createCanonicalRecordAllocator({crypto: {uuid: () => realDefault.uuid()}});
  assert.equal(wrappedRealAlloc.ownerAllocated, false);
  assert.equal(wrappedRealAlloc.callerSelected, true);

  // randomUUID-compatible caller crypto also stays callerSelected.
  let n = 0;
  const randomUuidAlloc = createCanonicalRecordAllocator({crypto: {randomUUID: () => `rnd-${++n}`}});
  assert.equal(randomUuidAlloc.ownerAllocated, false);
  assert.equal(randomUuidAlloc.mintUuid(), 'rnd-1');
  assert.equal(randomUuidAlloc.crypto.randomUUID(), 'rnd-2');
});

test('1q19 freshness: duplicate ids within one allocator session or across bundle+snapshot are refused', async () => {
  const alloc = createCanonicalRecordAllocator({crypto: mintingCrypto(['dup-id', 'dup-id'])});
  assert.equal(alloc.mintUuid(), 'dup-id');
  assert.throws(() => alloc.mintUuid(), /fresh|duplicate/i);

  // Cross-phase duplicate (bundle record id reused as snapshot id) in managed upgrade.
  await withRuntime(async (runtime) => {
    const {a2} = await captureManagedFixture(runtime);
    const dupIds = ['shared-dup', 'safe-2', 'safe-3', 'shared-dup'];
    const historyBefore = (await runtime.images.history('dst')).length;
    const grants = await managedUpgradeGrants({
      images: runtime.images,
      targetImageId: 'dst',
      projectId: 'project-a',
      newRecordIds: dupIds,
    });
    await assert.rejects(
      authorizedUpgradeManagedProjectRelease({
        require: requireFor(runtime, grants),
        images: runtime.images,
        targetImageId: 'dst',
        release: a2.release,
        material: a2.material,
        crypto: mintingCrypto(dupIds),
      }),
      /fresh|duplicate/i,
    );
    assert.equal((await runtime.images.history('dst')).length, historyBefore);
  });
});

test('1q19 reserved namespaces & Unicode validity: structural "/" and leading "~" namespaces and ill-formed text are refused', () => {
  const reservedExamples = [
    'project/other/member/k',
    'lagrange-project/none/v1',
    'lagrange-project-installation/other/head',
    'lagrange-branch/head/abc',
    'lagrange-toolchain/derivation-index/v1/deadbeef',
    'smalltalk/class/Object',
    'smalltalk-kernel/v1',
    'smalltalk-global-namespace/v1',
    'smalltalk-block-protocol/v1',
    'smalltalk-block-unwind-protocol/v1',
    'common-lisp/namespace/v1',
    'cuis-export/package-shape/v1',
    'cuis-package/Cuis-Base',
    'cuis-class/Cuis-Base/Object',
    'cuis-method/Cuis-Base/Object/instance/yourself',
    'cuis-initializer/Demo/App/initialize',
    '~runtime/transient/cell-1',
    '~reserved',
    '~',
    'custom-language/singleton/v1',
    '/leading-slash',
  ];
  for (const candidate of reservedExamples) {
    assert.equal(isReservedAllocatedRecordId(candidate), true, `expected ${candidate} to be reserved`);
    assert.throws(() => assertUnreservedAllocatedRecordId(candidate), TypeError);
    const viaUuid = createCanonicalRecordAllocator({crypto: mintingCrypto([candidate])});
    assert.throws(() => viaUuid.mintUuid(), TypeError);
  }
  for (const prefix of ['lagrange-project-installation/', 'custom-language/', '~runtime/transient/', '~']) {
    const viaPrefix = createCanonicalRecordAllocator({crypto: mintingCrypto(['probe'])});
    assert.throws(() => viaPrefix.mint(prefix), TypeError);
  }

  // Unnamespaced opaque ids (no "/" and no leading "~") are accepted.
  for (const allowed of ['ordinary-uuid-1234', 'caller-chosen-1', 'upg-42', '0195a3f0-1234-7abc-8def-0123456789ab']) {
    assert.equal(isReservedAllocatedRecordId(allowed), false, `expected ${allowed} to be allowed`);
    assert.equal(assertUnreservedAllocatedRecordId(allowed), allowed);
  }

  // Empty and ill-formed Unicode (lone surrogate) are refused.
  assert.throws(() => assertUnreservedAllocatedRecordId(''), TypeError);
  assert.throws(() => assertUnreservedAllocatedRecordId('bad\uD800id'), TypeError);
  const badUnicodeAlloc = createCanonicalRecordAllocator({crypto: mintingCrypto(['bad\uD800id'])});
  assert.throws(() => badUnicodeAlloc.mintUuid(), TypeError);
});

test('1q19 safe static collision translation: owner-allocated collisions disclose nothing; caller-selected collisions preserved', async () => {
  const ownerAlloc = createCanonicalRecordAllocator({
    defaultCrypto: mintingCrypto(['secret-owner-id-99']),
  });
  const ownerId = ownerAlloc.mintUuid();
  assert.equal(ownerAlloc.ownerAllocated, true);

  const conflictOnOwner = new VersionConflictError({
    collection: 'records/dst',
    key: ownerId,
    expectedVersion: 0,
    actualVersion: 7,
  });
  const translated = translateOwnerAllocationCollision(conflictOnOwner, ownerAlloc);
  assert.ok(translated instanceof OwnerAllocationCollisionError);
  assert.equal(translated.name, 'OwnerAllocationCollisionError');
  assert.equal(translated.cause, undefined);
  for (const leaked of ['key', 'collection', 'expectedVersion', 'actualVersion']) {
    assert.equal(translated[leaked], undefined, `collision error must not expose ${leaked}`);
  }
  const serialized = JSON.stringify({message: translated.message, ...translated});
  assert.ok(!serialized.includes(ownerId), 'collision error must not leak colliding id');
  assert.ok(!/\d/.test(translated.message), 'collision error message must not leak numbers/versions');

  // Non-owner-allocated key on an owner allocator (e.g. deterministic head key) is preserved.
  const conflictOnOtherKey = new VersionConflictError({
    collection: 'records/dst',
    key: 'some-unrelated-key',
    expectedVersion: 0,
    actualVersion: 3,
  });
  assert.equal(translateOwnerAllocationCollision(conflictOnOtherKey, ownerAlloc), conflictOnOtherKey);

  // Caller-selected allocator preserves VersionConflictError unchanged.
  const callerAlloc = createCanonicalRecordAllocator({crypto: mintingCrypto(['caller-id-1'])});
  const callerId = callerAlloc.mintUuid();
  const conflictOnCaller = new VersionConflictError({
    collection: 'records/dst',
    key: callerId,
    expectedVersion: 0,
    actualVersion: 4,
  });
  assert.equal(translateOwnerAllocationCollision(conflictOnCaller, callerAlloc), conflictOnCaller);

  // End-to-end: an owner-allocated collision during upgradeManagedProjectRelease surfaces
  // OwnerAllocationCollisionError with zero leaked id/version/cause and zero mutation.
  await withRuntime(async (runtime) => {
    const {a2} = await captureManagedFixture(runtime);
    const existingState = await readManagedProjectInstallationState({
      images: runtime.images,
      targetImageId: 'dst',
      projectId: 'project-a',
    });
    const historyBefore = (await runtime.images.history('dst')).length;
    const collidingId = existingState.snapshotId;
    const originalDefault = getDefaultCryptoProvider();
    let idx = 0;
    const scripted = [collidingId, 'fresh-2', 'fresh-3', 'fresh-4'];
    setDefaultCryptoProvider({
      secureRandomBytes: (n) => originalDefault.secureRandomBytes(n),
      sha256: (bytes) => originalDefault.sha256(bytes),
      aes256gcmEncrypt: (input) => originalDefault.aes256gcmEncrypt(input),
      aes256gcmDecrypt: (input) => originalDefault.aes256gcmDecrypt(input),
      uuid: () => scripted[idx++],
    });
    try {
      const error = await upgradeManagedProjectRelease({
        images: runtime.images,
        targetImageId: 'dst',
        release: a2.release,
        material: a2.material,
      }).then(() => null, (e) => e);
      assert.ok(error instanceof OwnerAllocationCollisionError, `expected OwnerAllocationCollisionError, got ${error?.name}: ${error?.message}`);
      assert.equal(error.cause, undefined);
      assert.ok(!error.message.includes(collidingId));
      assert.equal((await runtime.images.history('dst')).length, historyBefore);
    } finally {
      setDefaultCryptoProvider(originalDefault);
    }
  });
});
