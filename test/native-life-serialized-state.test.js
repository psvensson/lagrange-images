// Application-scale diagnostic for lagrange-images-1zp2 / ADR 0101.
// Compose the ORIGINAL Life model/witness; no second Life implementation, no
// new serializer, and no new production importer. Use an independently booted
// standard target and transfer ONLY the immutable JSON Project release and
// material. Derive a single compatible infrastructure mapping from the release.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import './ensure-node-crypto.test-helper.js';
import {
  SYMMETRIC_SMALLTALK_SOURCE_V0,
  addProjectMember,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createProject,
  createRuntime,
  exportGraphBundleWithSourceMap,
  extractSubBundleFromBundle,
  findSmalltalkGlobalNamespace,
  installSymmetricSmalltalkStandardImage,
  integerValue,
  methodBlockRef,
  methodSource,
  prepareGraphBundleImport,
  readBehavior,
  readProjectDescriptor,
  validateProjectReleaseMaterialForRelease,
} from '../src/runtime.js';
import {
  FROZEN_STATES,
  assertProviderAbsence,
  buildBlinkerModel,
  installRecoveredLife,
  nativeGlobalsFor,
  readBlinkerState,
  senderFor,
} from './support/life-m5-witness.js';

const SOURCE = 'life-native-authoring';
const TARGET = 'life-native-consumer';
const PROJECT = 'life-native-release-probe';

// Diagnostic role selection: only the already-installed standard globals,
// canonical kernel, and compiler slot primitives. Application globals are
// intentionally excluded. No matching by arbitrary object contents or IDs.
async function infrastructureRoots(images, imageId, standard) {
  const namespace = await findSmalltalkGlobalNamespace({images, imageId});
  assert.ok(namespace);
  const roots = new Map([
    ['infra/kernel', standard.kernel.ref],
    ...Object.entries(standard.protocols.instanceVariables)
      .map(([name, ref]) => [`infra/primitive/${name}`, ref]),
  ]);
  for (const [name, ref] of namespace.entries) {
    if (name !== 'LifeArray' && name !== 'LifeModel') roots.set(`infra/global/${name}`, ref);
  }
  return roots;
}

async function authorRelease(fixture) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const native = await installRecoveredLife({runtime, imageId: SOURCE, fixture, retainSource: true});
    assertProviderAbsence(runtime, 'native authoring');
    const send = senderFor(runtime, SOURCE);
    const globals = await nativeGlobalsFor(images, SOURCE);
    const {model, stateString} = await buildBlinkerModel(send, native.lifeModelClass, globals);
    assert.equal(await stateString(), FROZEN_STATES[0]);
    await send(model, 'nextState');
    assert.equal(await stateString(), FROZEN_STATES[1], 'capture the non-initial live model');
    const infrastructure = await infrastructureRoots(images, SOURCE, native.standard);
    const roots = new Map([...infrastructure]);
    for (const {identity, classRef} of native.imported.classes) {
      roots.set(`app/class/${identity.split('/').at(-1)}`, classRef);
    }
    roots.set('app/state/blinker', model);
    await createProject({images, imageId: SOURCE, projectId: PROJECT, name: 'Native Life release'});
    for (const [key, target] of roots) {
      await addProjectMember({images, imageId: SOURCE, projectId: PROJECT, key,
        role: key === 'app/state/blinker' ? 'data' : 'code', target});
    }
    const descriptor = await readProjectDescriptor({images, imageId: SOURCE, projectId: PROJECT});
    const {release, material} = await captureCurrentGraphProjectRelease({
      images, projectImageId: SOURCE, projectId: PROJECT,
      profile: createDeploymentProfile({project: descriptor, profileId: 'native', members: [...roots.keys()]}),
    });
    assert.deepEqual(material.bundle.externals, {});
    for (const key of ['app/class/LifeArray', 'app/class/LifeModel', 'app/state/blinker']) {
      assert.ok(Object.hasOwn(material.bundle.roots, key), key);
    }
    const oldMethodRef = await methodBlockRef({
      images, imageId: SOURCE, classRef: native.lifeModelClass, selector: 'nextState',
    });
    const oldMethod = await images.getBlock(SOURCE, oldMethodRef.objectId);
    const executable = await images.getCodeArtifact(SOURCE, oldMethod.code.objectId);
    const semantic = await images.getCodeArtifact(SOURCE, executable.derivedFrom[0].objectId);
    const source = await images.getCodeArtifact(SOURCE, semantic.derivedFrom[0].objectId);
    assert.equal(source.representation, SYMMETRIC_SMALLTALK_SOURCE_V0);
    assert.ok(source.content.value.length > 0);
    // The expected source text is a test oracle, not installation input.
    return {wire: JSON.stringify({release, material}), expectedSource: source.content.value};
  } finally {
    await runtime.close();
  }
}

test('diagnostic: resume serialized native Life from release material alone', {timeout: 180_000}, async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/life-m5-release.json', import.meta.url), 'utf8'));
  const authored = await authorRelease(fixture);
  const payload = JSON.parse(authored.wire);
  assert.deepEqual(Object.keys(payload).sort(), ['material', 'release']);
  validateProjectReleaseMaterialForRelease({release: payload.release, material: payload.material});
  // New independent backend; the source runtime is already closed and the
  // target has no source Image or Cuis/foreign toolchain provider.
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    assertProviderAbsence(runtime, 'separate target');
    await images.createImage({id: TARGET});
    const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId: TARGET, lane: 'wasm'});
    const roots = await infrastructureRoots(images, TARGET, standard);
    const rootKeys = [...roots.keys()];
    assert.deepEqual(Object.keys(payload.material.bundle.roots).filter((key) => key.startsWith('infra/')).sort(), rootKeys.sort());
    const requirement = await extractSubBundleFromBundle({bundle: payload.material.bundle, rootKeys});
    const target = await exportGraphBundleWithSourceMap({images, roots: Object.fromEntries(roots)});
    assert.equal(target.contentIdentity, requirement.contentIdentity, 'independent standard infrastructure must be compatible');
    assert.deepEqual(target.bundle, requirement.bundle);
    const bindings = {};
    const targetIds = new Set();
    for (const [infraId, releaseId] of Object.entries(requirement.subLocalToBundleLocal)) {
      const ref = target.localToSourceRef[infraId];
      assert.equal(ref.imageId, TARGET);
      assert.ok(!Object.hasOwn(bindings, releaseId));
      assert.ok(!targetIds.has(ref.objectId));
      bindings[releaseId] = ref;
      targetIds.add(ref.objectId);
    }
    for (const key of ['app/class/LifeArray', 'app/class/LifeModel', 'app/state/blinker']) {
      assert.ok(!Object.hasOwn(bindings, payload.material.bundle.roots[key]), 'application must not become infrastructure');
    }
    const before = new Map();
    for (const ref of Object.values(bindings)) before.set(ref.objectId, await images.getRecord(TARGET, ref.objectId));
    compilation.compileArtifact = async () => { throw new Error('native Life must not recompile'); };
    compilation.compileGroup = async () => { throw new Error('native Life must not recompile a group'); };
    const plan = await prepareGraphBundleImport({
      images, targetImageId: TARGET, bundle: payload.material.bundle,
      expectedContentIdentity: payload.material.contentIdentity, preboundLocalRefs: bindings,
    });
    assert.equal(plan.recordInputs.length + before.size, Object.keys(payload.material.bundle.records).length);
    assert.ok(plan.recordInputs.every(({id}) => !before.has(id)));
    await images.createRecords(TARGET, plan.recordInputs);
    const installed = await exportGraphBundleWithSourceMap({images, roots: plan.roots});
    assert.equal(installed.contentIdentity, payload.material.contentIdentity, 'full native graph must round-trip exactly');
    assert.deepEqual(installed.bundle, payload.material.bundle);

    const lifeClass = plan.roots['app/class/LifeModel'];
    const model = plan.roots['app/state/blinker'];
    const behavior = await readBehavior(images, lifeClass);
    assert.equal(behavior.name.value, 'LifeModel');
    assert.deepEqual((await images.getObject(TARGET, model.objectId)).behavior, lifeClass);
    const nextState = await methodBlockRef({images, imageId: TARGET, classRef: lifeClass, selector: 'nextState'});
    const block = await images.getBlock(TARGET, nextState.objectId);
    const code = await images.getCodeArtifact(TARGET, block.code.objectId);
    assert.equal(code.representation, 'wasm-function/v2');
    const semantic = await images.getCodeArtifact(TARGET, code.derivedFrom[0].objectId);
    const retained = await images.getCodeArtifact(TARGET, semantic.derivedFrom[0].objectId);
    assert.equal(retained.content.value, authored.expectedSource, 'retained source bytes survive the native release');
    assert.equal(await methodSource({images, imageId: TARGET, blockRef: nextState}), authored.expectedSource,
      'normal native method-source owner can inspect the installed method');

    // The same frozen reader, same native methods and the actual imported S1
    // model. No calls to Cuis or buildBlinkerModel in the target runtime.
    const send = senderFor(runtime, TARGET);
    const globals = await nativeGlobalsFor(images, TARGET);
    const pointAt = (x, y) => send(globals.get('Point'), 'x:y:', [integerValue(x), integerValue(y)]);
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    await send(model, 'nextState');
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[2]);
    await send(model, 'nextState');
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    for (const [id, record] of before) assert.deepEqual(await images.getRecord(TARGET, id), record);
    console.log(JSON.stringify({diagnostic: 'native-life-execution', bundledRecords: Object.keys(payload.material.bundle.records).length,
      reusedInfrastructureRecords: before.size, freshApplicationRecords: plan.recordInputs.length,
      states: [FROZEN_STATES[1], FROZEN_STATES[2], FROZEN_STATES[1]]}));
  } finally {
    await runtime.close();
  }
});
