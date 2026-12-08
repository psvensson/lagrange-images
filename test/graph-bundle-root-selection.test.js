import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {createRuntime, exportGraphBundleWithSourceMap, extractSubBundleFromBundle, integerValue, objectRef, pinnedRef} from '../src/runtime.js';

// The selected roots are one graph, not a bag of individually matching roots.
// The independently exported subset is the oracle for both identity and mapping.
test('closed bundle root selection preserves cross-root sharing, aliases and cycles', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const imageId = 'studio';
    await images.createImage({id: imageId});
    const ref = (id) => objectRef(imageId, id);
    await images.putShape(imageId, {id: 'shape', slots: [{id: 'v', name: 'v'}]});
    for (const id of ['a', 'b', 'app']) {
      await images.putObject(imageId, {id, shape: ref('shape'), slots: {v: integerValue(7)}});
    }
    await images.putObject(imageId, {id: 'a', shape: ref('shape'), slots: {v: ref('b')}}, {expectedVersion: 1});
    await images.putObject(imageId, {id: 'b', shape: ref('shape'), slots: {v: ref('a')}}, {expectedVersion: 1});
    const selected = {kernel: ref('a'), alias: ref('a'), library: ref('b')};
    const full = await exportGraphBundleWithSourceMap({images, roots: {...selected, application: ref('app')}});
    const direct = await exportGraphBundleWithSourceMap({images, roots: selected});
    const wire = JSON.parse(JSON.stringify(full.bundle));
    const frozenBytes = JSON.stringify(wire);
    const before = await images.frontier(imageId);
    const subset = await extractSubBundleFromBundle({bundle: wire, rootKeys: ['library', 'kernel', 'alias']});
    const reordered = await extractSubBundleFromBundle({bundle: wire, rootKeys: ['alias', 'kernel', 'library']});
    assert.deepEqual(subset, reordered);
    assert.deepEqual(subset.bundle, direct.bundle);
    assert.equal(subset.contentIdentity, direct.contentIdentity);
    assert.equal(subset.bundle.roots.alias, subset.bundle.roots.kernel);
    assert.notEqual(subset.bundle.roots.kernel, subset.bundle.roots.library);
    assert.equal(Object.keys(subset.bundle.records).length, 3);
    const originalIds = new Set(Object.values(subset.subLocalToBundleLocal));
    assert.equal(originalIds.size, 3);
    assert.ok(!originalIds.has(wire.roots.application));
    for (const [subId, originalId] of Object.entries(subset.subLocalToBundleLocal)) {
      assert.deepEqual(full.localToSourceRef[originalId], direct.localToSourceRef[subId]);
    }
    const legacy = await extractSubBundleFromBundle({bundle: wire, rootLocalId: wire.roots.kernel, rootKey: 'kernel'});
    const one = await extractSubBundleFromBundle({bundle: wire, rootKeys: ['kernel']});
    assert.deepEqual(one, legacy);
    for (const rootKeys of [[], ['missing'], ['kernel', 'kernel'], [null], 'kernel', Array(1)]) {
      await assert.rejects(extractSubBundleFromBundle({bundle: wire, rootKeys}), /rootKeys/);
    }
    await assert.rejects(extractSubBundleFromBundle({bundle: wire, rootKeys: ['kernel'], rootLocalId: wire.roots.kernel}), /cannot be combined/);
    await assert.rejects(extractSubBundleFromBundle({bundle: wire, rootKeys: ['kernel'], rootKey: 'rename'}), /cannot be combined/);
    assert.equal(await images.frontier(imageId), before, 'projection is read-only');
    // Closed selection is deliberately not a new external-binding policy.
    await images.putObject(imageId, {id: 'pinned', shape: ref('shape'), slots: {v: pinnedRef(imageId, 'a', '1')}});
    const external = await exportGraphBundleWithSourceMap({images, roots: {root: ref('pinned')}});
    assert.ok(Object.keys(external.bundle.externals).length > 0);
    await assert.rejects(extractSubBundleFromBundle({bundle: external.bundle, rootKeys: ['root']}), /closed graph bundle/);
    assert.equal(JSON.stringify(wire), frozenBytes);
  } finally {
    await runtime.close();
  }
});
