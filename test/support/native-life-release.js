// The native Life release helpers, as ONE shared path (ADR 0101). The witnesses in
// test/native-life-serialized-state.test.js and test/native-life-project-test.test.js author,
// install and edit the SAME native Life release through these helpers; neither file re-spells
// them. They compose existing owners only: no second Life implementation, serializer or installer.
import assert from 'node:assert/strict';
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
  createProject,
  createRuntime,
  ensureInstallationShapes,
  findSmalltalkGlobalNamespace,
  installManagedProjectReleaseAtFrontier,
  installSymmetricSmalltalkStandardImage,
  methodBlockRef,
  methodSource,
  objectRef,
  objectResource,
  readProjectDescriptor,
  reconcileMethodsFromSource,
  smalltalkMethodPositionResource,
} from '../../src/runtime.js';
import {
  FROZEN_STATES,
  assertProviderAbsence,
  buildBlinkerModel,
  installRecoveredLife,
  nativeGlobalsFor,
  senderFor,
} from './life-m5-witness.js';

const SOURCE = 'life-native-authoring';
const TARGET = 'life-native-consumer';
const PROJECT = 'life-native-release-probe';
const CANDIDATE = 'life-native-candidate';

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

// The trusted local approval for a guarded first install: the exact release,
// the target's current frontier and its standard infrastructure roots.
async function guardedApproval({images, imageId, standard, release}) {
  const roots = await infrastructureRoots(images, imageId, standard);
  return {projectId: release.projectId, releaseId: release.releaseId, targetImageId: imageId,
    expectedFrontier: await images.frontier(imageId),
    requiredRootKeys: [...roots.keys()], infrastructureRoots: Object.fromEntries(roots)};
}

// A fresh Image with the standard WASM image and the installation Shapes, then
// one guarded first install of the release. Answers the installation.
async function installGuardedRelease({images, compilation, imageId, release, material}) {
  await images.createImage({id: imageId});
  const standard = await installSymmetricSmalltalkStandardImage({images, compilation, imageId, lane: 'wasm'});
  await ensureInstallationShapes({images, targetImageId: imageId});
  return await installManagedProjectReleaseAtFrontier({
    images, targetImageId: imageId, release, material,
    approval: await guardedApproval({images, imageId, standard, release}),
  });
}

// A working Project in `imageId` that names every installed member with the
// role the release gives it. `imageId` holds the installation itself or an
// Image fork of it, so each member has the same object id there.
async function createWorkingProject({images, imageId, projectId, name, release, installation}) {
  await createProject({images, imageId, projectId, name});
  const roles = new Map(release.members.map(({key, role}) => [key, role]));
  for (const {key, target} of installation.members) {
    await addProjectMember({images, imageId, projectId, key, role: roles.get(key),
      target: objectRef(imageId, target.objectId)});
  }
  return await readProjectDescriptor({images, imageId, projectId});
}

// The grants for one native method position. Reading and replacing are kept
// apart: a reader observes the method, a separate writer replaces it.
function methodPositionGrants(imageId, classRef, selector) {
  return {
    reader: [
      {operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, classRef.objectId)},
      {operation: SMALLTALK_METHOD_READ_OPERATION, resource: smalltalkMethodPositionResource(imageId, classRef, selector)},
    ],
    writer: [{operation: OBJECT_WRITE_OPERATION, resource: objectResource(imageId, classRef.objectId)}],
  };
}

// One edit through the authorized method position: the reader observes the
// method and the writer replaces it from that observation. Answers the
// observation, the replacement outcome and the reader for later reads.
async function editMethodAtPosition({runtime, imageId, classRef, selector, source, principals}) {
  const grants = methodPositionGrants(imageId, classRef, selector);
  const reader = runtime.authority.issue({principal: principals.reader, grants: grants.reader});
  const writer = runtime.authority.issue({principal: principals.writer, grants: grants.writer});
  const position = {images: runtime.images, imageId, classRef, selector};
  const read = () => authorizedReadSmalltalkMethodForUpdate({...position,
    require: (demand) => runtime.authority.require(reader, demand)});
  const observed = await read();
  const outcome = await authorizedReplaceSmalltalkMethod({...position, compilation: runtime.compilation, source,
    expectedVersionToken: observed.versionToken,
    require: (demand) => runtime.authority.require(writer, demand)});
  return {observed, outcome, read};
}

export {
  CANDIDATE,
  TARGET,
  authorRelease,
  createWorkingProject,
  editMethodAtPosition,
  guardedApproval,
  infrastructureRoots,
  installGuardedRelease,
  methodPositionGrants,
};
