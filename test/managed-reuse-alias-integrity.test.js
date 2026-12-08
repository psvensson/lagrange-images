// Falsifier for independent per-root content reuse: matching the two closures
// does NOT imply a valid shared correspondence for the desired multi-root graph.
// Keep the original RED receipt before fixing discoverReusableSubgraphBindings.
import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {
  addProjectMember,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createProject,
  createRuntime,
  exportGraphBundleWithSourceMap,
  extractSubBundleFromBundle,
  installManagedProjectRelease,
  integerValue,
  objectRef,
  readManagedProjectInstallationState,
  readProjectDescriptor,
  textValue,
  upgradeManagedProjectRelease,
} from '../src/runtime.js';

async function capture(images, imageId, projectId, shared) {
  await images.createImage({id: imageId});
  const ref = (id) => objectRef(imageId, id);
  await images.putShape(imageId, {id: 'leaf-shape', slots: [{id: 'n', name: 'n'}]});
  await images.putShape(imageId, {
    id: 'root-shape', slots: [{id: 'label', name: 'label'}, {id: 'child', name: 'child'}],
  });
  const children = shared ? ['child-a'] : ['child-a', 'child-b'];
  for (const id of children) {
    await images.putObject(imageId, {id, shape: ref('leaf-shape'), slots: {n: integerValue(7)}});
  }
  await createProject({images, imageId, projectId, name: 'Alias integrity'});
  for (const key of ['a', 'b']) {
    await images.putObject(imageId, {
      id: key, shape: ref('root-shape'),
      slots: {label: textValue(key), child: ref(shared ? 'child-a' : `child-${key}`)},
    });
    await addProjectMember({images, imageId, projectId, key, role: 'data', target: ref(key)});
  }
  const project = await readProjectDescriptor({images, imageId, projectId});
  return captureCurrentGraphProjectRelease({
    images, projectImageId: imageId, projectId,
    profile: createDeploymentProfile({project, profileId: 'full', members: ['a', 'b']}),
  });
}

const rootsOf = (installation) => Object.fromEntries(installation.members.map(({key, target}) => [key, target]));
const read = (images, ref) => images.getObject(ref.imageId, ref.objectId);

for (const mode of ['install', 'upgrade']) {
  for (const shared of [true, false]) {
    test(`${mode}: managed reuse preserves ${shared ? 'shared' : 'distinct'} child identity across equal root closures`, async () => {
      const runtime = await createRuntime({backend: {mode: 'mock'}});
      try {
        const {images} = runtime;
        const oldProject = 'old-project';
        const newProject = mode === 'upgrade' ? oldProject : 'new-project';
        const old = await capture(images, 'old-source', oldProject, !shared);
        const desired = await capture(images, 'new-source', newProject, shared);
        const targetImageId = 'installed';
        await images.createImage({id: targetImageId});
        const installedOld = await installManagedProjectRelease({
          images, targetImageId, release: old.release, material: old.material,
        });
        const oldRoots = rootsOf(installedOld);
        const oldExport = await exportGraphBundleWithSourceMap({images, roots: oldRoots});
        const oldBefore = new Map();
        for (const ref of Object.values(oldExport.localToSourceRef)) {
          oldBefore.set(ref.objectId, await images.getRecord(ref.imageId, ref.objectId));
        }
        // Prove the exact condition that tricks the current root-local reuse
        // policy. Both per-root content identities match, whole-bundle does not.
        for (const key of ['a', 'b']) {
          const a = await extractSubBundleFromBundle({
            bundle: old.material.bundle, rootLocalId: old.material.bundle.roots[key],
          });
          const b = await extractSubBundleFromBundle({
            bundle: desired.material.bundle, rootLocalId: desired.material.bundle.roots[key],
          });
          assert.equal(a.contentIdentity, b.contentIdentity);
        }
        assert.notEqual(old.material.contentIdentity, desired.material.contentIdentity);

        const args = {images, targetImageId, release: desired.release, material: desired.material};
        const installed = mode === 'upgrade'
          ? (await upgradeManagedProjectRelease({...args, expectedReleaseId: old.release.releaseId})).installation
          : await installManagedProjectRelease({...args, reuseExistingInstallations: true});
        const roots = rootsOf(installed);
        // Keep useful reuse, rather than passing this test by disabling it.
        assert.deepEqual(roots.a, oldRoots.a, 'first compatible root remains reusable');
        const a = await read(images, roots.a);
        const b = await read(images, roots.b);
        if (shared) {
          assert.deepEqual(a.slots.child, b.slots.child, 'the desired shared child must stay shared');
        } else {
          assert.notDeepEqual(a.slots.child, b.slots.child, 'distinct desired children must not collapse');
        }
        assert.notDeepEqual(roots.b, oldRoots.b, 'conflicting root closure must not be partially reused');
        const exported = await exportGraphBundleWithSourceMap({images, roots});
        assert.equal(exported.contentIdentity, desired.material.contentIdentity, 'the whole release graph must round-trip');
        assert.deepEqual(exported.bundle, desired.material.bundle);
        const state = await readManagedProjectInstallationState({images, targetImageId, projectId: newProject});
        assert.deepEqual(state.provenance.reusedMemberKeys, ['a']);
        assert.deepEqual(state.provenance.importedMemberKeys, ['b']);
        for (const [id, record] of oldBefore) assert.deepEqual(await images.getRecord(targetImageId, id), record);

        // Mutable effects confirm the topology, not merely equality of values.
        // Reuse is explicitly opted in: a reused node may still be shared with
        // the prior installation. The untouched development source never is.
        const child = await read(images, b.slots.child);
        await images.putObject(targetImageId, {
          id: child.id, shape: child.shape, behavior: child.behavior, metadata: child.metadata,
          slots: {n: integerValue(19)},
        }, {expectedVersion: child._version});
        assert.deepEqual((await read(images, a.slots.child)).slots.n, integerValue(shared ? 19 : 7));
        const source = await images.getObject('new-source', shared ? 'child-a' : 'child-b');
        assert.deepEqual(source.slots.n, integerValue(7));
      } finally {
        await runtime.close();
      }
    });
  }
}

test('managed reuse provenance counts a selected root already covered by another accepted closure', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const imageId = 'studio';
    await images.createImage({id: imageId});
    const ref = (id) => objectRef(imageId, id);
    await images.putShape(imageId, {id: 'leaf-shape', slots: [{id: 'n', name: 'n'}]});
    await images.putShape(imageId, {id: 'parent-shape', slots: [{id: 'child', name: 'child'}]});
    await images.putObject(imageId, {id: 'leaf', shape: ref('leaf-shape'), slots: {n: integerValue(7)}});
    await images.putObject(imageId, {id: 'parent', shape: ref('parent-shape'), slots: {child: ref('leaf')}});
    const releaseFor = async (projectId, members) => {
      await createProject({images, imageId, projectId, name: projectId});
      for (const [key, id] of members) {
        await addProjectMember({images, imageId, projectId, key, role: 'data', target: ref(id)});
      }
      const project = await readProjectDescriptor({images, imageId, projectId});
      return captureCurrentGraphProjectRelease({images, projectImageId: imageId, projectId,
        profile: createDeploymentProfile({project, profileId: 'full', members: members.map(([key]) => key)})});
    };
    const first = await releaseFor('first', [['a', 'parent']]);
    const second = await releaseFor('second', [['a', 'parent'], ['b', 'leaf']]);
    const targetImageId = 'installed';
    await images.createImage({id: targetImageId});
    const old = await installManagedProjectRelease({images, targetImageId, release: first.release, material: first.material});
    const oldRoot = rootsOf(old).a;
    const oldLeaf = (await read(images, oldRoot)).slots.child;
    const installed = await installManagedProjectRelease({
      images, targetImageId, release: second.release, material: second.material, reuseExistingInstallations: true,
    });
    const roots = rootsOf(installed);
    assert.deepEqual(roots, {a: oldRoot, b: oldLeaf});
    const state = await readManagedProjectInstallationState({images, targetImageId, projectId: 'second'});
    assert.deepEqual(state.provenance.reusedMemberKeys, ['a', 'b']);
    assert.deepEqual(state.provenance.importedMemberKeys, []);
    assert.equal(state.provenance.createdRecordCount, 0);
    assert.equal((await exportGraphBundleWithSourceMap({images, roots})).contentIdentity, second.material.contentIdentity);
  } finally {
    await runtime.close();
  }
});
