// Diagnostic contract for the native application round-trip required by ADR 0101.
// This deliberately starts with a small native class instead of changing the frozen
// Life installer or spending a full Life run on an unknown lower-level blocker.
// The test is RED on the current design; do not merge until the owning contracts
// make these assertions pass, without restoring source IDs or blanket metadata.
import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {
  SYMMETRIC_SMALLTALK_SOURCE_V0,
  addProjectMember,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createProject,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  findSmalltalkKernel,
  installManagedProjectRelease,
  installSmalltalkInstanceVariableProtocol,
  installSmalltalkKernel,
  methodBlockRef,
  methodSource,
  readBehavior,
  readProjectDescriptor,
} from '../src/runtime.js';
import {isMethodDictionary} from '../src/language/smalltalk-method-dictionary.js';

const SOURCE_IMAGE = 'editable-studio';
const TARGET_IMAGE = 'editable-installed';
const PROJECT = 'editable-portability-probe';
const SELECTOR = 'answer';
const LANES = ['neutral', 'wasm'];
const SOURCE = '[ ^42 ]';

test('a native program remains recognizable and source-bearing after managed Project installation', async (t) => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    await images.createImage({id: SOURCE_IMAGE});
    await installSmalltalkKernel({images, imageId: SOURCE_IMAGE});
    await installSmalltalkInstanceVariableProtocol({images, imageId: SOURCE_IMAGE});
    const kernel = await findSmalltalkKernel({images, imageId: SOURCE_IMAGE});
    assert.ok(kernel, 'source kernel is discoverable before serialization');
    await createProject({images, imageId: SOURCE_IMAGE, projectId: PROJECT, name: 'Editable portability probe'});
    const sourceRoots = new Map();
    const root = async (key, target) => {
      await addProjectMember({images, imageId: SOURCE_IMAGE, projectId: PROJECT, key, role: 'code', target});
      sourceRoots.set(key, target);
    };
    // Explicitly select even the kernel root. Failure to find it in the target cannot
    // be attributed to an unselected/unreachable root.
    await root('kernel', kernel.ref);
    for (const lane of LANES) {
      const {classRef} = await ensureClassFromDeclaration({
        images, imageId: SOURCE_IMAGE, name: lane === 'neutral' ? 'EditableNeutral' : 'EditableWasm',
        instanceVariables: [],
      });
      const options = {images, compilation, imageId: SOURCE_IMAGE, classRef, lane};
      await defineMethodsFromSource({...options, retainSource: true, methods: [{selector: SELECTOR, source: SOURCE}]});
      const blockRef = await methodBlockRef({...options, selector: SELECTOR});
      assert.equal(await methodSource({images, imageId: SOURCE_IMAGE, blockRef}), SOURCE,
        'the normal owner can read source before export');
      const behavior = await readBehavior(images, classRef);
      assert.ok(isMethodDictionary(await images.getObject(SOURCE_IMAGE, behavior.methods.objectId)));
      await root(`class/${lane}`, classRef);
      await root(`method/${lane}`, blockRef);
      await root(`dictionary/${lane}`, behavior.methods);
    }

    const project = await readProjectDescriptor({images, imageId: SOURCE_IMAGE, projectId: PROJECT});
    const profile = createDeploymentProfile({project, profileId: 'native', members: [...sourceRoots.keys()]});
    const {release, material} = await captureCurrentGraphProjectRelease({
      images, projectImageId: SOURCE_IMAGE, projectId: PROJECT, profile,
    });
    assert.deepEqual(material.bundle.externals, {}, 'the probe is a closed portable bundle');
    // Prove the exact retained source bytes are present, rather than confusing a missing
    // artifact with a broken lookup. No search of target source IDs or re-import is used.
    assert.ok(Object.values(material.bundle.records).some((r) =>
      r.kind === 'code-artifact' && r.representation === SYMMETRIC_SMALLTALK_SOURCE_V0 &&
      r.content?.value === SOURCE));
    await images.createImage({id: TARGET_IMAGE});
    const installed = await installManagedProjectRelease({images, targetImageId: TARGET_IMAGE, release, material});
    const targets = new Map(installed.members.map(({key, target}) => [key, target]));
    assert.equal(targets.size, sourceRoots.size);
    for (const [key, source] of sourceRoots) {
      const target = targets.get(key);
      assert.equal(target.imageId, TARGET_IMAGE);
      assert.notEqual(target.objectId, source.objectId, 'installation remints ordinary graph identities');
      assert.ok(await images.getRecord(TARGET_IMAGE, target.objectId), 'selected root was actually installed');
    }

    // Independent subtests retain each failing boundary instead of hiding the later
    // failure behind the first one. They are the desired future behavior, not an
    // assertion that the current unsupported behavior should remain forever.
    for (const lane of LANES) {
      await t.test(`${lane} retained method source is recoverable from the installed Block`, async () => {
        const blockRef = targets.get(`method/${lane}`);
        const block = await images.getBlock(TARGET_IMAGE, blockRef.objectId);
        assert.ok(block, 'the installed method Block exists');
        const code = await images.getCodeArtifact(block.code.imageId, block.code.objectId);
        assert.ok(code, 'the installed executable artifact exists');
        // In the existing native compiler/assembler contract derivedFrom[0] is the
        // immediate semantic program; that program carries its retained source edge.
        const semanticRef = code.derivedFrom[0];
        const semantic = await images.getCodeArtifact(semanticRef.imageId, semanticRef.objectId);
        assert.ok(semantic?.representation.startsWith('lagrange-code/'));
        const sourceRef = semantic.derivedFrom[0];
        const retained = await images.getCodeArtifact(sourceRef.imageId, sourceRef.objectId);
        assert.equal(retained?.representation, SYMMETRIC_SMALLTALK_SOURCE_V0);
        assert.equal(retained?.content.value, SOURCE, 'the existing provenance edges survived remapping');
        assert.equal(await methodSource({images, imageId: TARGET_IMAGE, blockRef}), SOURCE,
          'native source owner must resolve the installed method, not derive an ID from the source image');
      });
    }
    await t.test('the installed kernel is discoverable by the language owner', async () => {
      const recovered = await findSmalltalkKernel({images, imageId: TARGET_IMAGE});
      assert.ok(recovered, 'explicitly selected installed kernel must be discoverable');
      assert.deepEqual(recovered.ref, targets.get('kernel'));
    });
    for (const lane of LANES) {
      await t.test(`${lane} native Behavior is recognizable after installation`, async () => {
        const behavior = await readBehavior(images, targets.get(`class/${lane}`));
        assert.equal(behavior.name.value, lane === 'neutral' ? 'EditableNeutral' : 'EditableWasm');
        assert.deepEqual(behavior.methods, targets.get(`dictionary/${lane}`));
      });
      await t.test(`${lane} native MethodDictionary is recognizable after installation`, async () => {
        const record = await images.getObject(TARGET_IMAGE, targets.get(`dictionary/${lane}`).objectId);
        assert.ok(isMethodDictionary(record), 'native dictionary owner must recognize the installed layout');
      });
    }
  } finally {
    await runtime.close();
  }
});
