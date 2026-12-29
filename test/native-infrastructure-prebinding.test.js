// Diagnostic-only owner-seam experiment for lagrange-images-1zp2 / ADR 0075.
// Do not expose this fixture's trusted root selection as a production installer.
// A native application must not mint another kernel or adopt an equal-looking
// application object. Prove the existing graph preparation primitive suffices
// for this smallest case before defining the managed dependency contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {
  addProjectMember,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createProject,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  exportGraphBundleWithSourceMap,
  extractSubBundleFromBundle,
  findSmalltalkKernel,
  installSmalltalkAllocationProtocol,
  installSmalltalkInstanceVariableProtocol,
  installSmalltalkKernel,
  integerValue,
  prepareGraphBundleImport,
  readBehavior,
  readProjectDescriptor,
  textValue,
} from '../src/runtime.js';

const SOURCE = 'native-binding-source';
const TARGET = 'native-binding-target';
const PROJECT = 'native-binding-probe';

async function bootstrap(runtime, imageId) {
  const {images, compilation} = runtime;
  await images.createImage({id: imageId});
  await installSmalltalkKernel({images, imageId});
  const slots = await installSmalltalkInstanceVariableProtocol({images, imageId});
  await installSmalltalkAllocationProtocol({images, compilation, imageId, lane: 'wasm'});
  const kernel = await findSmalltalkKernel({images, imageId});
  // Role keys are test-selected, and refs come only from the actual native owners.
  // No source IDs, structural guesses or arbitrary caller binding map.
  return new Map([
    ['infra/kernel', kernel.ref],
    ['infra/read', slots.readPrimitive],
    ['infra/write', slots.writePrimitive],
    ['infra/return', slots.nonLocalReturnPrimitive],
    ['infra/super', slots.superSendPrimitive],
  ]);
}

const same = (a, b) => a?.imageId === b?.imageId && a?.objectId === b?.objectId;
const send = async (runtime, imageId, receiver, selector, args = []) => runtime.executor.execute(
  await runtime.invocations.sendMessage({
    languageId: 'symmetric-smalltalk', receiver, message: textValue(selector), arguments: args,
  }, {dispatchImage: imageId}),
);

// Test-only exact closure correspondence through existing graph owners. Reject
// overlapping matches that disagree in EITHER direction, even when each
// individual closure hash matches. Production must additionally bind the
// compatibility policy, target generation and authority to the existing owner.
async function exactBindings(images, bundle, roots) {
  const forward = new Map();
  const reverse = new Map();
  for (const [role, target] of roots) {
    const source = await extractSubBundleFromBundle({
      bundle, rootLocalId: bundle.roots[role], rootKey: 'root',
    });
    const existing = await exportGraphBundleWithSourceMap({
      images, roots: {root: target},
    });
    assert.equal(existing.contentIdentity, source.contentIdentity, `incompatible infrastructure: ${role}`);
    assert.deepEqual(existing.bundle, source.bundle);
    for (const [subId, bundleId] of Object.entries(source.subLocalToBundleLocal)) {
      const ref = existing.localToSourceRef[subId];
      assert.equal(ref.imageId, TARGET);
      if (forward.has(bundleId)) assert.ok(same(forward.get(bundleId), ref), 'inconsistent forward binding');
      if (reverse.has(ref.objectId)) assert.equal(reverse.get(ref.objectId), bundleId, 'distinct source nodes would alias');
      forward.set(bundleId, ref);
      reverse.set(ref.objectId, bundleId);
    }
  }
  return Object.fromEntries(forward);
}

test('diagnostic: exact owner-root prebinding lets independent native application objects use one existing WASM kernel', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    const sourceInfrastructure = await bootstrap(runtime, SOURCE);
    const targetInfrastructure = await bootstrap(runtime, TARGET);
    const {classRef} = await ensureClassFromDeclaration({
      images, imageId: SOURCE, name: 'PortableBindingCounter', instanceVariables: ['count'],
    });
    await defineMethodsFromSource({
      images, compilation, imageId: SOURCE, classRef, lane: 'wasm', retainSource: true,
      methods: [
        {selector: 'count', source: '[ ^count ]'},
        {selector: 'count:', source: '[ :n | count := n. ^self ]'},
      ],
    });
    const instance = await send(runtime, SOURCE, classRef, 'new');
    await send(runtime, SOURCE, instance, 'count:', [integerValue(7)]);
    assert.deepEqual(await send(runtime, SOURCE, instance, 'count'), integerValue(7));

    await createProject({images, imageId: SOURCE, projectId: PROJECT, name: 'Native infrastructure binding probe'});
    const roots = new Map([...sourceInfrastructure, ['app/class', classRef], ['app/instance', instance]]);
    for (const [key, target] of roots) {
      await addProjectMember({images, imageId: SOURCE, projectId: PROJECT, key,
        role: key === 'app/instance' ? 'data' : 'code', target});
    }
    const project = await readProjectDescriptor({images, imageId: SOURCE, projectId: PROJECT});
    const {material} = await captureCurrentGraphProjectRelease({
      images, projectImageId: SOURCE, projectId: PROJECT,
      profile: createDeploymentProfile({project, profileId: 'probe', members: [...roots.keys()]}),
    });
    const {bundle} = material;
    assert.deepEqual(bundle.externals, {});

    const initialFrontier = await images.frontier(TARGET);
    const incompatible = new Map(targetInfrastructure);
    incompatible.set('infra/read', targetInfrastructure.get('infra/write'));
    await assert.rejects(exactBindings(images, bundle, incompatible), /incompatible infrastructure/);
    assert.equal(await images.frontier(TARGET), initialFrontier, 'incompatibility publishes nothing');

    const preboundLocalRefs = await exactBindings(images, bundle, targetInfrastructure);
    assert.equal(await images.frontier(TARGET), initialFrontier, 'compatibility planning publishes nothing');
    for (const key of ['app/class', 'app/instance']) {
      assert.equal(Object.hasOwn(preboundLocalRefs, bundle.roots[key]), false, 'application roots must be new');
    }
    const preserved = new Map();
    for (const ref of Object.values(preboundLocalRefs)) {
      preserved.set(ref.objectId, await images.getRecord(TARGET, ref.objectId));
    }
    const installGraph = async () => {
      // The existing preparation/publication owners, NOT a second importer.
      // No managed installation head or service admission is claimed here.
      const plan = await prepareGraphBundleImport({
        images, targetImageId: TARGET, bundle, expectedContentIdentity: material.contentIdentity,
        preboundLocalRefs,
      });
      assert.equal(plan.recordInputs.length, Object.keys(bundle.records).length - preserved.size);
      assert.ok(plan.recordInputs.length > 0);
      assert.ok(plan.recordInputs.every(({id}) => !preserved.has(id)));
      for (const [role, ref] of targetInfrastructure) assert.deepEqual(plan.roots[role], ref);
      await images.createRecords(TARGET, plan.recordInputs);
      return plan.roots;
    };
    const a = await installGraph();
    const b = await installGraph();
    assert.notDeepEqual(a['app/class'], b['app/class']);
    assert.notDeepEqual(a['app/instance'], b['app/instance']);
    assert.notEqual(a['app/class'].objectId, classRef.objectId);
    const kernel = await findSmalltalkKernel({images, imageId: TARGET});
    assert.deepEqual(kernel.ref, targetInfrastructure.get('infra/kernel'));
    for (const installed of [a, b]) {
      const behavior = await readBehavior(images, installed['app/class']);
      assert.deepEqual(behavior.superclass, kernel.objectClass);
    }

    // Exercise the real compiled code without rebuilding, importing or using a
    // foreign runtime. The application-specific mutable objects stay separate.
    compilation.compileArtifact = async () => { throw new Error('installed program must not compile'); };
    compilation.compileGroup = async () => { throw new Error('installed program must not compile a group'); };
    assert.deepEqual(runtime.foreignRuntimeProviders.list(), []);
    assert.deepEqual(runtime.toolchainProviders.list(), []);
    assert.deepEqual(await send(runtime, TARGET, a['app/instance'], 'count'), integerValue(7));
    assert.deepEqual(await send(runtime, TARGET, b['app/instance'], 'count'), integerValue(7));
    await send(runtime, TARGET, a['app/instance'], 'count:', [integerValue(11)]);
    assert.deepEqual(await send(runtime, TARGET, a['app/instance'], 'count'), integerValue(11));
    assert.deepEqual(await send(runtime, TARGET, b['app/instance'], 'count'), integerValue(7));
    assert.deepEqual(await send(runtime, SOURCE, instance, 'count'), integerValue(7));
    for (const [id, record] of preserved) assert.deepEqual(await images.getRecord(TARGET, id), record);

    console.log(JSON.stringify({diagnosticOnly: true, bundledRecords: Object.keys(bundle.records).length,
      reusedInfrastructureRecords: preserved.size, freshApplicationRecordsPerInstall: Object.keys(bundle.records).length - preserved.size}));
  } finally {
    await runtime.close();
  }
});
