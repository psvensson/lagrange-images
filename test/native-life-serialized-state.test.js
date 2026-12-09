// Application-scale diagnostic for lagrange-images-1zp2 / ADR 0101.
// Compose the ORIGINAL Life model/witness; no second Life implementation, no
// new serializer, and no new production importer. Use an independently booted
// standard target and transfer ONLY the immutable JSON Project release and
// material. Derive a single compatible infrastructure mapping from the release.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import './ensure-node-crypto.test-helper.js';
import {
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  SMALLTALK_METHOD_READ_OPERATION,
  SYMMETRIC_SMALLTALK_SOURCE_V0,
  addProjectMember,
  authorizedReadSmalltalkMethodForUpdate,
  authorizedReplaceSmalltalkMethod,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createLocalReleaseLibrary,
  createProject,
  createProjectDescriptor,
  createProjectReleaseManifest,
  createProjectReleaseMaterial,
  createRuntime,
  ensureInstallationShapes,
  exportGraphBundleWithSourceMap,
  extractSubBundleFromBundle,
  findSmalltalkGlobalNamespace,
  forkImageFromFrontier,
  installManagedProjectReleaseAtFrontier,
  installSymmetricSmalltalkStandardImage,
  integerValue,
  methodBlockRef,
  methodSource,
  objectRef,
  objectResource,
  prepareGraphBundleImport,
  reconcileMethodsFromSource,
  smalltalkMethodPositionResource,
  readManagedProjectInstallationState,
  readBehavior,
  readProjectDescriptor,
  validateProjectReleaseMaterialForRelease,
} from '../src/runtime.js';
import {
  FROZEN_STATES,
  assertProviderAbsence,
  buildBlinkerModel,
  composeFreshRuntime,
  installRecoveredLife,
  nativeGlobalsFor,
  readBlinkerState,
  senderFor,
} from './support/life-m5-witness.js';

const SOURCE = 'life-native-authoring';
const TARGET = 'life-native-consumer';
const PROJECT = 'life-native-release-probe';
const CANDIDATE = 'life-native-candidate';
const SUCCESSOR_TARGET = 'life-native-successor-consumer';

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

async function authorRelease(fixture, {editableNextState = false} = {}) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const native = await installRecoveredLife({runtime, imageId: SOURCE, fixture, retainSource: true});
    assertProviderAbsence(runtime, 'native authoring');
    // Explicitly author a successor definition, not an installer repair or a
    // change to the original frozen release. The exact existing source is
    // recompiled only in the authoring image; its original oracle still runs.
    if (editableNextState) {
      const classRef = native.lifeModelClass;
      const selector = 'nextState';
      const original = await methodBlockRef({images, imageId: SOURCE, classRef, selector});
      const source = await methodSource({images, imageId: SOURCE, blockRef: original});
      await reconcileMethodsFromSource({
        images, compilation: runtime.compilation, imageId: SOURCE, classRef, lane: 'wasm',
        methods: [{selector, source, retainMethodDefinition: true}],
      });
    }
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
    let expectedSource = source.content.value;
    if (editableNextState) {
      assert.equal(source.representation, 'symmetric-smalltalk/method-source/v1');
      const declaration = JSON.parse(source.content.value);
      assert.equal(declaration.selector, 'nextState');
      assert.equal(declaration.lane, 'wasm');
      expectedSource = declaration.source;
    } else {
      assert.equal(source.representation, SYMMETRIC_SMALLTALK_SOURCE_V0);
    }
    assert.ok(expectedSource.length > 0);
    // The expected source text is a test oracle, not installation input.
    return {wire: JSON.stringify({release, material}), expectedSource};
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


test('diagnostic: local Library selects exact native Life and guarded managed install recovers after reopen', {timeout: 180_000}, async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/life-m5-release.json', import.meta.url), 'utf8'));
  const authored = await authorRelease(fixture);
  const payload = JSON.parse(authored.wire);
  const {projectId, releaseId} = payload.release;
  const library = createLocalReleaseLibrary({
    publisherBindings: [{projectId, publisherId: 'trusted-local-fixture'}],
    entries: [{projectId, releaseId, publisherId: 'trusted-local-fixture', name: 'Native Life', category: 'simulation'}],
  });
  assert.equal(library.listEntries().length, 1);
  const selection = library.inspectRelease({projectId, releaseId, release: payload.release, material: payload.material});
  assert.equal(selection.release.releaseId, releaseId);
  assert.equal(selection.materialContentIdentity, payload.material.contentIdentity);
  const directory = await mkdtemp(join(tmpdir(), 'library-native-life-'));
  const filename = join(directory, 'target.sqlite');
  let runtime;
  try {
    runtime = await composeFreshRuntime(filename);
    let {images, compilation} = runtime;
    assertProviderAbsence(runtime, 'independent local target');
    await images.createImage({id: TARGET});
    const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId: TARGET, lane: 'wasm'});
    // Bootstrap schema is a separate trusted operation, before observation.
    await ensureInstallationShapes({images, targetImageId: TARGET});
    const initial = await library.read({images, targetImageId: TARGET});
    assert.equal(initial.entries[0].matchesInstalledRelease, false);
    assert.deepEqual(initial.installations, []);
    const approvedFrontier = await images.frontier(TARGET);
    const roots = await infrastructureRoots(images, TARGET, standard);
    // This is the fixture's explicit trusted deployment selection, not a
    // generic installer convention or member-role interpretation.
    const requiredRootKeys = Object.keys(payload.material.bundle.roots).filter((key) => key.startsWith('infra/')).sort();
    assert.deepEqual([...roots.keys()].sort(), requiredRootKeys);
    const approval = {
      projectId, releaseId, targetImageId: TARGET, expectedFrontier: approvedFrontier,
      requiredRootKeys, infrastructureRoots: Object.fromEntries(roots),
    };
    const request = {images, targetImageId: TARGET, release: selection.release, material: payload.material, approval};
    const before = new Map((await images.listRecords(TARGET)).map((record) => [record.id, record]));
    const shared = await exportGraphBundleWithSourceMap({images, roots: Object.fromEntries(roots)});
    const infrastructure = new Map();
    for (const ref of Object.values(shared.localToSourceRef)) {
      infrastructure.set(ref.objectId, await images.getRecord(TARGET, ref.objectId));
    }
    compilation.compileArtifact = async () => { throw new Error('native Life must not recompile'); };
    compilation.compileGroup = async () => { throw new Error('native Life must not recompile a group'); };

    // The named guarded lane must refuse before effect when its host cannot
    // provide conditional publication. A normal createRecords method is NOT
    // a substitute. The sentinel also catches premature graph reads.
    const unexpectedAccess = () => { throw new Error('guardless host was accessed'); };
    const guardless = {getRecord: unexpectedAccess, putShape: unexpectedAccess,
      createRecords: unexpectedAccess, frontier: unexpectedAccess};
    await assert.rejects(installManagedProjectReleaseAtFrontier({...request, images: guardless}), /explicit frontier publication capability/);
    await assert.rejects(installManagedProjectReleaseAtFrontier({...request,
      approval: {...approval, targetImageId: 'other-target'}}), /approval target Image does not match/);
    const nonlocalRoots = {...approval.infrastructureRoots,
      'infra/kernel': objectRef('other-target', roots.get('infra/kernel').objectId)};
    await assert.rejects(installManagedProjectReleaseAtFrontier({...request,
      approval: {...approval, infrastructureRoots: nonlocalRoots}}), /unpinned local refs/);

    const wrongRoots = {...approval.infrastructureRoots, 'infra/kernel': roots.get(requiredRootKeys.find((key) => key.startsWith('infra/primitive/')))};
    await assert.rejects(installManagedProjectReleaseAtFrontier({...request, approval: {...approval, infrastructureRoots: wrongRoots}}), /incompatible infrastructure/);
    const missingRoots = {...approval.infrastructureRoots};
    delete missingRoots['infra/kernel'];
    await assert.rejects(installManagedProjectReleaseAtFrontier({...request, approval: {...approval, infrastructureRoots: missingRoots}}), /root keys and resolved targets/);
    await assert.rejects(installManagedProjectReleaseAtFrontier({...request, approval: {...approval, releaseId: 'sha256:' + '0'.repeat(64)}}), /exact selected Project release/);

    // Construct a correctly linked, different manifest with an exact declared
    // dependency using the existing release owners. The narrow lane must not
    // silently ignore that dependency even though the graph material matches.
    const dependentProject = createProjectDescriptor({projectId, name: 'Dependency refusal control',
      members: payload.release.members.map(({key, role}) => ({key, role, target: objectRef('control', key)}))});
    const dependentProfile = createDeploymentProfile({project: dependentProject, profileId: payload.release.profileId,
      members: payload.release.members.map(({key}) => key)});
    const materializations = Object.fromEntries(payload.release.members.map(({key, representation, contentIdentity}) =>
      [key, {representation, contentIdentity}]));
    const dependentRelease = createProjectReleaseManifest({project: dependentProject, profile: dependentProfile, materializations,
      dependencies: [{projectId: 'missing-dependency', releaseId: 'sha256:' + '1'.repeat(64)}]});
    const dependentMaterial = createProjectReleaseMaterial({release: dependentRelease,
      bundle: payload.material.bundle, contentIdentity: payload.material.contentIdentity});
    await assert.rejects(installManagedProjectReleaseAtFrontier({...request, release: dependentRelease, material: dependentMaterial,
      approval: {...approval, releaseId: dependentRelease.releaseId}}), /does not yet admit declared release dependencies/);
    assert.equal(await images.frontier(TARGET), approvedFrontier);
    assert.deepEqual(new Map((await images.listRecords(TARGET)).map((record) => [record.id, record])), before);
    assert.equal(await readManagedProjectInstallationState({images, targetImageId: TARGET, projectId}), null);

    // A competing ordinary write AFTER managed compatibility preparation,
    // immediately before its actual guarded graph publication.
    const original = images.createRecordsAtFrontier;
    let interposed = false;
    images.createRecordsAtFrontier = async function (imageId, inputs, frontier) {
      assert.equal(frontier, approvedFrontier);
      interposed = true;
      await images.putShape(TARGET, {id: 'competing-write', slots: []});
      return await original.call(images, imageId, inputs, frontier);
    };
    try {
      await assert.rejects(installManagedProjectReleaseAtFrontier(request), (error) => error.name === 'StreamRevisionConflictError');
    } finally {
      images.createRecordsAtFrontier = original;
    }
    assert.equal(interposed, true);
    assert.equal(await images.frontier(TARGET), approvedFrontier + 1);
    const refused = new Map((await images.listRecords(TARGET)).map((record) => [record.id, record]));
    assert.ok(refused.delete('competing-write'));
    assert.deepEqual(refused, before, 'stale refusal left no graph or installation records');
    assert.equal(await readManagedProjectInstallationState({images, targetImageId: TARGET, projectId}), null);
    assert.equal((await library.read({images, targetImageId: TARGET})).entries[0].matchesInstalledRelease, false);

    // The same old approval is stale before any further preparation. It
    // cannot be silently reinterpreted as approval at the new frontier.
    await assert.rejects(installManagedProjectReleaseAtFrontier(request), /approved target frontier is stale/);
    assert.equal(await images.frontier(TARGET), approvedFrontier + 1);
    assert.equal(await readManagedProjectInstallationState({images, targetImageId: TARGET, projectId}), null);

    // A new explicit host approval, never an installer retry.
    const nextFrontier = await images.frontier(TARGET);
    const nextRoots = await infrastructureRoots(images, TARGET, standard);
    const installed = await installManagedProjectReleaseAtFrontier({...request, approval: {...approval,
      expectedFrontier: nextFrontier, infrastructureRoots: Object.fromEntries(nextRoots)}});
    const state = await readManagedProjectInstallationState({images, targetImageId: TARGET, projectId});
    assert.deepEqual(state.installation, installed);
    assert.equal(state.provenance.reusedRecordCount, infrastructure.size);
    assert.equal(state.provenance.createdRecordCount, Object.keys(payload.material.bundle.records).length - infrastructure.size);
    assert.deepEqual(state.provenance.reusedMemberKeys, requiredRootKeys);
    const committedFrontier = await images.frontier(TARGET);
    assert.equal(committedFrontier, nextFrontier + state.provenance.createdRecordCount + installed.members.length + 2);
    assert.equal((await library.read({images, targetImageId: TARGET})).entries[0].matchesInstalledRelease, true);
    await assert.rejects(installManagedProjectReleaseAtFrontier({...request, approval: {...approval, expectedFrontier: committedFrontier}}),
      /requires an absent installation/);
    assert.equal(await images.frontier(TARGET), committedFrontier);

    await runtime.close();
    runtime = null;
    runtime = await composeFreshRuntime(filename);
    ({images, compilation} = runtime);
    assertProviderAbsence(runtime, 'reopened local target');
    compilation.compileArtifact = async () => { throw new Error('recovered native Life must not recompile'); };
    compilation.compileGroup = async () => { throw new Error('recovered native Life must not recompile a group'); };
    const recovered = await library.read({images, targetImageId: TARGET});
    assert.equal(recovered.entries[0].matchesInstalledRelease, true);
    assert.deepEqual(recovered.installations, [installed]);
    const installedRoots = Object.fromEntries(recovered.installations[0].members.map(({key, target}) => [key, target]));
    const full = await exportGraphBundleWithSourceMap({images, roots: installedRoots});
    assert.equal(full.contentIdentity, payload.material.contentIdentity);
    assert.deepEqual(full.bundle, payload.material.bundle);
    const lifeClass = installedRoots['app/class/LifeModel'];
    const model = installedRoots['app/state/blinker'];
    const blockRef = await methodBlockRef({images, imageId: TARGET, classRef: lifeClass, selector: 'nextState'});
    assert.equal(await methodSource({images, imageId: TARGET, blockRef}), authored.expectedSource);
    const send = senderFor(runtime, TARGET);
    const globals = await nativeGlobalsFor(images, TARGET);
    const pointAt = (x, y) => send(globals.get('Point'), 'x:y:', [integerValue(x), integerValue(y)]);
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    await send(model, 'nextState');
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[2]);
    await send(model, 'nextState');
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    for (const [id, record] of infrastructure) assert.deepEqual(await images.getRecord(TARGET, id), record);
    console.log(JSON.stringify({diagnostic: 'library-guarded-native-life', releaseId,
      reusedInfrastructureRecords: infrastructure.size, freshApplicationRecords: state.provenance.createdRecordCount,
      staleRefused: true, exactManagedReadback: true, reopened: true,
      states: [FROZEN_STATES[1], FROZEN_STATES[2], FROZEN_STATES[1]]}));
  } finally {
    try {
      if (runtime) await runtime.close();
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  }
});


// #386 remains the exact failing witness for the unchanged legacy release.
// This separate successor uses the explicit typed authoring contract.
test('diagnostic: edit a typed successor of installed native Life through the authorized position', {timeout: 180_000}, async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/life-m5-release.json', import.meta.url), 'utf8'));
  const authored = await authorRelease(fixture, {editableNextState: true});
  const payload = JSON.parse(authored.wire);
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    assertProviderAbsence(runtime, 'isolated editable candidate');
    await images.createImage({id: TARGET});
    const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId: TARGET, lane: 'wasm'});
    await ensureInstallationShapes({images, targetImageId: TARGET});
    const expectedFrontier = await images.frontier(TARGET);
    const roots = await infrastructureRoots(images, TARGET, standard);
    const {projectId, releaseId} = payload.release;
    const installed = await installManagedProjectReleaseAtFrontier({
      images, targetImageId: TARGET, release: payload.release, material: payload.material,
      approval: {projectId, releaseId, targetImageId: TARGET, expectedFrontier,
        requiredRootKeys: [...roots.keys()], infrastructureRoots: Object.fromEntries(roots)},
    });
    const installedRoots = Object.fromEntries(installed.members.map(({key, target}) => [key, target]));
    const classRef = installedRoots['app/class/LifeModel'];
    const model = installedRoots['app/state/blinker'];
    const selector = 'nextState';
    const position = {images, imageId: TARGET, classRef, selector};
    const reader = runtime.authority.issue({principal: 'candidate-reader', grants: [
      {operation: OBJECT_READ_OPERATION, resource: objectResource(TARGET, classRef.objectId)},
      {operation: SMALLTALK_METHOD_READ_OPERATION, resource: smalltalkMethodPositionResource(TARGET, classRef, selector)},
    ]});
    const writer = runtime.authority.issue({principal: 'candidate-editor', grants: [
      {operation: OBJECT_WRITE_OPERATION, resource: objectResource(TARGET, classRef.objectId)},
    ]});
    const readRequire = (demand) => runtime.authority.require(reader, demand);
    const writeRequire = (demand) => runtime.authority.require(writer, demand);
    const read = () => authorizedReadSmalltalkMethodForUpdate({...position, require: readRequire});
    const observed = await read();
    assert.equal(observed.descriptor.source, authored.expectedSource);
    const oldRef = observed.descriptor.method;
    const oldBlock = await images.getBlock(TARGET, oldRef.objectId);
    assert.equal((await images.getCodeArtifact(TARGET, oldBlock.code.objectId)).representation, 'wasm-function/v2');

    const send = senderFor(runtime, TARGET);
    const globals = await nativeGlobalsFor(images, TARGET);
    const pointAt = (x, y) => send(globals.get('Point'), 'x:y:', [integerValue(x), integerValue(y)]);
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    await send(model, selector);
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[2]);
    await send(model, selector);
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    const infrastructure = await exportGraphBundleWithSourceMap({images, roots: Object.fromEntries(roots)});
    const before = await images.frontier(TARGET);
    // A read token and method reference confer no write authority.
    const request = {...position, compilation, source: '[ ^ self ]', expectedVersionToken: observed.versionToken};
    await assert.rejects(authorizedReplaceSmalltalkMethod({...request, require: readRequire}),
      (error) => error.name === 'AuthorityError');
    assert.equal(await images.frontier(TARGET), before);
    assert.deepEqual(await read(), observed);

    // The existing owner must preserve the admitted WASM lane even though
    // bundle-local application IDs were reminted and descriptive metadata
    // was not transported. Do not inject a lane or restore source IDs.
    assert.deepEqual(await authorizedReplaceSmalltalkMethod({...request, require: writeRequire}), {replaced: true});
    const current = await read();
    assert.equal(current.descriptor.source, request.source, 'the typed successor retains the new source');
    assert.notEqual(current.versionToken, observed.versionToken);
    assert.notDeepEqual(current.descriptor.method, oldRef);
    const newBlock = await images.getBlock(TARGET, current.descriptor.method.objectId);
    assert.equal((await images.getCodeArtifact(TARGET, newBlock.code.objectId)).representation, 'wasm-function/v2');
    assert.deepEqual(await images.getBlock(TARGET, oldRef.objectId), oldBlock, 'old revision is immutable');
    const changedFrontier = await images.frontier(TARGET);
    await assert.rejects(authorizedReplaceSmalltalkMethod({...request, require: writeRequire}),
      (error) => error.name === 'SmalltalkStaleMethodPositionError');
    assert.equal(await images.frontier(TARGET), changedFrontier);
    assert.deepEqual(await authorizedReplaceSmalltalkMethod({
      ...request, expectedVersionToken: current.versionToken, require: writeRequire,
    }), {replaced: true});
    assert.equal(await images.frontier(TARGET), changedFrontier, 'identical authorized replay is write-free');
    assert.deepEqual(await read(), current);
    // Deliberate observable no-op in the candidate only. This is not a new
    // Life implementation; the original oracle above stays unchanged.
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    await send(model, selector);
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    const afterInfrastructure = await exportGraphBundleWithSourceMap({images, roots: Object.fromEntries(roots)});
    assert.deepEqual(afterInfrastructure.bundle, infrastructure.bundle);
  } finally {
    await runtime.close();
  }
});


function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `expected exactly one ${JSON.stringify(from)}`);
  return text.replace(from, to);
}

// The deliberate development change: nextState keeps computing the same next
// generation, and now answers the live population instead of the model.
function populationAnsweringSource(source) {
  assert.ok(source.endsWith('self\n]'));
  const counted = `${source.slice(0, -'self\n]'.length)}alive := 0.\n`
    + '(1 to: cells elements size) do: [ :i | alive := alive + (cells elements at: i) ].\n^ alive\n]';
  return replaceOnce(counted, '| future env sum |', '| future env sum alive |');
}

// ADR 0101 / lagrange-images-mr65. One application-level development cycle over
// existing owners only: managed installation, Image fork, the authorized native
// method position, current graph release capture, the local Library and guarded
// first installation. A first install of the successor in a fresh Image; no
// upgrade, activation or migration of the running original is claimed.
test('diagnostic: an edited Life candidate becomes a successor release that installs, recovers and is edited again', {timeout: 240_000}, async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/life-m5-release.json', import.meta.url), 'utf8'));
  const authored = await authorRelease(fixture, {editableNextState: true});
  const original = JSON.parse(authored.wire);
  const {projectId} = original.release;
  const selector = 'nextState';
  const editedSource = populationAnsweringSource(authored.expectedSource);
  const positionGrants = (imageId, classRef) => ({
    reader: [
      {operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, classRef.objectId)},
      {operation: SMALLTALK_METHOD_READ_OPERATION, resource: smalltalkMethodPositionResource(imageId, classRef, selector)},
    ],
    writer: [{operation: OBJECT_WRITE_OPERATION, resource: objectResource(imageId, classRef.objectId)}],
  });
  const approvalFor = async ({images, imageId, standard, release}) => {
    const roots = await infrastructureRoots(images, imageId, standard);
    return {projectId, releaseId: release.releaseId, targetImageId: imageId,
      expectedFrontier: await images.frontier(imageId),
      requiredRootKeys: [...roots.keys()], infrastructureRoots: Object.fromEntries(roots)};
  };

  let successorWire;
  const development = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = development;
    assertProviderAbsence(development, 'development runtime');
    await images.createImage({id: TARGET});
    const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId: TARGET, lane: 'wasm'});
    await ensureInstallationShapes({images, targetImageId: TARGET});
    const installed = await installManagedProjectReleaseAtFrontier({
      images, targetImageId: TARGET, release: original.release, material: original.material,
      approval: await approvalFor({images, imageId: TARGET, standard, release: original.release}),
    });
    const installedRoots = Object.fromEntries(installed.members.map(({key, target}) => [key, target]));
    const originalClass = installedRoots['app/class/LifeModel'];
    const originalModel = installedRoots['app/state/blinker'];
    const sendOriginal = senderFor(development, TARGET);
    const originalGlobals = await nativeGlobalsFor(images, TARGET);
    const originalPoint = (x, y) => sendOriginal(originalGlobals.get('Point'), 'x:y:', [integerValue(x), integerValue(y)]);
    // The original release carries S1. The original is a RUNNING installation:
    // it has advanced past that released state before the candidate is taken.
    assert.equal(await readBlinkerState(sendOriginal, originalModel, originalPoint), FROZEN_STATES[1], 'the released state');
    assert.deepEqual(await sendOriginal(originalModel, selector), originalModel, 'the original answers the model');
    assert.equal(await readBlinkerState(sendOriginal, originalModel, originalPoint), FROZEN_STATES[2]);

    // The isolated candidate is an Image fork of that running installation.
    const forkedAt = await images.frontier(TARGET);
    await forkImageFromFrontier({images, sourceImageId: TARGET, targetImageId: CANDIDATE});
    const originalRecords = new Map((await images.listRecords(TARGET)).map((record) => [record.id, record]));
    const inCandidate = (ref) => objectRef(CANDIDATE, ref.objectId);
    const classRef = inCandidate(originalClass);
    const model = inCandidate(originalModel);
    const grants = positionGrants(CANDIDATE, classRef);
    const reader = development.authority.issue({principal: 'life-developer-reader', grants: grants.reader});
    const writer = development.authority.issue({principal: 'life-developer', grants: grants.writer});
    const position = {images, imageId: CANDIDATE, classRef, selector};
    const read = () => authorizedReadSmalltalkMethodForUpdate({...position,
      require: (demand) => development.authority.require(reader, demand)});
    const observed = await read();
    assert.equal(observed.descriptor.source, authored.expectedSource);
    assert.deepEqual(await authorizedReplaceSmalltalkMethod({...position, compilation, source: editedSource,
      expectedVersionToken: observed.versionToken,
      require: (demand) => development.authority.require(writer, demand)}), {replaced: true});
    assert.equal((await read()).descriptor.source, editedSource);

    // The existing oracle (the blinker still oscillates from the forked state)
    // and a test of the changed behavior (nextState answers the population).
    const send = senderFor(development, CANDIDATE);
    const globals = await nativeGlobalsFor(images, CANDIDATE);
    const pointAt = (x, y) => send(globals.get('Point'), 'x:y:', [integerValue(x), integerValue(y)]);
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[2]);
    assert.deepEqual(await send(model, selector), integerValue(3));
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    assert.deepEqual(await send(model, selector), integerValue(3));
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[2]);
    assert.deepEqual(await send(model, selector), integerValue(3));
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);

    // Neither the edit nor running the candidate reached the original: not
    // one record changed, and it still runs its own revision on its own state.
    assert.equal(await images.frontier(TARGET), forkedAt);
    assert.deepEqual(new Map((await images.listRecords(TARGET)).map((record) => [record.id, record])), originalRecords);
    const originalBlock = await methodBlockRef({images, imageId: TARGET, classRef: originalClass, selector});
    assert.equal(await methodSource({images, imageId: TARGET, blockRef: originalBlock, selector}), authored.expectedSource);
    assert.equal(await readBlinkerState(sendOriginal, originalModel, originalPoint), FROZEN_STATES[2]);
    assert.deepEqual(await sendOriginal(originalModel, selector), originalModel);
    assert.equal(await readBlinkerState(sendOriginal, originalModel, originalPoint), FROZEN_STATES[1]);

    // One more candidate generation, so the captured live state (S2) differs
    // from the S1 that the original release carries.
    assert.deepEqual(await send(model, selector), integerValue(3));
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[2], 'the successor is captured in this live state');

    // Capture the candidate through the existing release owner. The working
    // Project names the SAME member keys and roles at the candidate's targets.
    await createProject({images, imageId: CANDIDATE, projectId, name: 'Native Life successor candidate'});
    const roles = new Map(original.release.members.map(({key, role}) => [key, role]));
    for (const {key, target} of installed.members) {
      await addProjectMember({images, imageId: CANDIDATE, projectId, key, role: roles.get(key), target: inCandidate(target)});
    }
    const descriptor = await readProjectDescriptor({images, imageId: CANDIDATE, projectId});
    const captured = await captureCurrentGraphProjectRelease({
      images, projectImageId: CANDIDATE, projectId,
      profile: createDeploymentProfile({project: descriptor, profileId: original.release.profileId,
        members: installed.members.map(({key}) => key)}),
    });
    assert.deepEqual(captured.material.bundle.externals, {});
    assert.equal(captured.release.projectId, projectId);
    assert.notEqual(captured.release.releaseId, original.release.releaseId);
    assert.notEqual(captured.material.contentIdentity, original.material.contentIdentity);
    assert.deepEqual(captured.release.members.map(({key, role}) => ({key, role})),
      original.release.members.map(({key, role}) => ({key, role})));
    successorWire = JSON.stringify({release: captured.release, material: captured.material});
  } finally {
    await development.close();
  }
  // The original release is the same immutable material it was.
  assert.equal(JSON.stringify(original), authored.wire);
  validateProjectReleaseMaterialForRelease({release: original.release, material: original.material});

  // ONLY the successor's JSON crosses into another runtime, backend and Image.
  const successor = JSON.parse(successorWire);
  const library = createLocalReleaseLibrary({
    publisherBindings: [{projectId, publisherId: 'trusted-local-fixture'}],
    entries: [original, successor].map(({release}, index) => ({projectId, releaseId: release.releaseId,
      publisherId: 'trusted-local-fixture', name: index === 0 ? 'Native Life' : 'Native Life (population)', category: 'simulation'})),
  });
  const selection = library.inspectRelease({projectId, releaseId: successor.release.releaseId,
    release: successor.release, material: successor.material});
  const installedMatches = (view) => Object.fromEntries(view.entries.map((entry) => [entry.releaseId, entry.matchesInstalledRelease]));
  const directory = await mkdtemp(join(tmpdir(), 'native-life-successor-'));
  const filename = join(directory, 'successor.sqlite');
  let runtime;
  try {
    runtime = await composeFreshRuntime(filename);
    let {images, compilation} = runtime;
    await images.createImage({id: SUCCESSOR_TARGET});
    const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId: SUCCESSOR_TARGET, lane: 'wasm'});
    await ensureInstallationShapes({images, targetImageId: SUCCESSOR_TARGET});
    assert.deepEqual(installedMatches(await library.read({images, targetImageId: SUCCESSOR_TARGET})),
      {[original.release.releaseId]: false, [successor.release.releaseId]: false});
    const approval = await approvalFor({images, imageId: SUCCESSOR_TARGET, standard, release: selection.release});
    const compileArtifact = compilation.compileArtifact;
    const compileGroup = compilation.compileGroup;
    compilation.compileArtifact = async () => { throw new Error('the successor must not recompile'); };
    compilation.compileGroup = async () => { throw new Error('the successor must not recompile a group'); };
    const installed = await installManagedProjectReleaseAtFrontier({images, targetImageId: SUCCESSOR_TARGET,
      release: selection.release, material: successor.material, approval});
    compilation.compileArtifact = compileArtifact;
    compilation.compileGroup = compileGroup;
    // Installed means installed. The catalog still lists both releases and
    // reports which one this Image holds. No activation or migration is tested.
    assert.deepEqual(installedMatches(await library.read({images, targetImageId: SUCCESSOR_TARGET})),
      {[original.release.releaseId]: false, [successor.release.releaseId]: true});

    await runtime.close();
    runtime = null;
    runtime = await composeFreshRuntime(filename);
    ({images, compilation} = runtime);
    const recompile = {compileArtifact: compilation.compileArtifact, compileGroup: compilation.compileGroup};
    compilation.compileArtifact = async () => { throw new Error('the recovered successor must not recompile'); };
    compilation.compileGroup = async () => { throw new Error('the recovered successor must not recompile a group'); };
    const recovered = await library.read({images, targetImageId: SUCCESSOR_TARGET});
    assert.deepEqual(recovered.installations, [installed]);
    const roots = Object.fromEntries(recovered.installations[0].members.map(({key, target}) => [key, target]));
    const full = await exportGraphBundleWithSourceMap({images, roots});
    assert.equal(full.contentIdentity, successor.material.contentIdentity);
    const classRef = roots['app/class/LifeModel'];
    const model = roots['app/state/blinker'];
    const grants = positionGrants(SUCCESSOR_TARGET, classRef);
    const reader = runtime.authority.issue({principal: 'recovered-reader', grants: grants.reader});
    const writer = runtime.authority.issue({principal: 'recovered-developer', grants: grants.writer});
    const readRequire = (demand) => runtime.authority.require(reader, demand);
    const writeRequire = (demand) => runtime.authority.require(writer, demand);
    const position = {images, imageId: SUCCESSOR_TARGET, classRef, selector};
    const read = () => authorizedReadSmalltalkMethodForUpdate({...position, require: readRequire});

    // Recovered source, live state and executable behavior of the successor.
    // S2 is the candidate's live state; the original release carries S1.
    const observed = await read();
    assert.equal(observed.descriptor.source, editedSource);
    const send = senderFor(runtime, SUCCESSOR_TARGET);
    const globals = await nativeGlobalsFor(images, SUCCESSOR_TARGET);
    const pointAt = (x, y) => send(globals.get('Point'), 'x:y:', [integerValue(x), integerValue(y)]);
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[2], 'the candidate state, not the released one');
    assert.deepEqual(await send(model, selector), integerValue(3));
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    assert.deepEqual(await send(model, selector), integerValue(3));
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[2]);

    // The next development change starts from the RECOVERED declaration: no
    // lane, source identity or metadata is supplied from the first cycle.
    Object.assign(compilation, recompile);
    const secondSource = replaceOnce(editedSource, '^ alive\n]', '^ cells elements size - alive\n]');
    const request = {...position, compilation, source: secondSource, expectedVersionToken: observed.versionToken};
    const before = await images.frontier(SUCCESSOR_TARGET);
    await assert.rejects(authorizedReplaceSmalltalkMethod({...request, require: readRequire}),
      (error) => error.name === 'AuthorityError');
    assert.equal(await images.frontier(SUCCESSOR_TARGET), before);
    const firstBlock = await images.getBlock(SUCCESSOR_TARGET, observed.descriptor.method.objectId);
    assert.equal((await images.getCodeArtifact(SUCCESSOR_TARGET, firstBlock.code.objectId)).representation, 'wasm-function/v2');
    assert.deepEqual(await authorizedReplaceSmalltalkMethod({...request, require: writeRequire}), {replaced: true});
    const current = await read();
    assert.equal(current.descriptor.source, secondSource);
    assert.notEqual(current.versionToken, observed.versionToken);
    assert.deepEqual(await images.getBlock(SUCCESSOR_TARGET, observed.descriptor.method.objectId), firstBlock);
    const secondBlock = await images.getBlock(SUCCESSOR_TARGET, current.descriptor.method.objectId);
    assert.equal((await images.getCodeArtifact(SUCCESSOR_TARGET, secondBlock.code.objectId)).representation, 'wasm-function/v2');
    const changed = await images.frontier(SUCCESSOR_TARGET);
    await assert.rejects(authorizedReplaceSmalltalkMethod({...request, require: writeRequire}),
      (error) => error.name === 'SmalltalkStaleMethodPositionError');
    assert.deepEqual(await authorizedReplaceSmalltalkMethod({...request,
      expectedVersionToken: current.versionToken, require: writeRequire}), {replaced: true});
    assert.equal(await images.frontier(SUCCESSOR_TARGET), changed, 'an identical second edit is write-free');
    assert.deepEqual(await send(model, selector), integerValue(17));
    assert.equal(await readBlinkerState(send, model, pointAt), FROZEN_STATES[1]);
    // The installation record still names the installed successor release;
    // the edited Image is a working state, not a third release.
    assert.deepEqual(installedMatches(await library.read({images, targetImageId: SUCCESSOR_TARGET})),
      {[original.release.releaseId]: false, [successor.release.releaseId]: true});
    console.log(JSON.stringify({diagnostic: 'native-life-successor-release',
      originalReleaseId: original.release.releaseId, successorReleaseId: successor.release.releaseId,
      candidate: 'image-fork', originalRecordsUnchanged: true, reopened: true,
      recoveredSource: true, secondEdit: true, populations: [3, 17]}));
  } finally {
    try {
      if (runtime) await runtime.close();
    } finally {
      await rm(directory, {recursive: true, force: true});
    }
  }
});
