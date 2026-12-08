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
  installManagedProjectRelease,
  installSmalltalkInstanceVariableProtocol,
  installSmalltalkKernel,
  methodBlockRef,
  methodSource,
  objectRef,
  readProjectDescriptor,
  textValue,
} from '../src/runtime.js';

// The source-association slice of the independently retained RED in #373.
// This proves the existing language owner over reminted Blocks, not dispatch of
// an installed class, which still needs a compatible kernel/Shape binding.
const STUDIO = 'method-source-studio';
const TARGET = 'method-source-installed';
const PROJECT = 'method-source-portability';
const METHODS = [
  {selector: 'answer', source: '[ ^42 ]', retainSource: true},
  {selector: 'nestedAnswer', source: '[ ^[ 7 ] ]', retainSource: true},
  {selector: 'unretained', source: '[ ^9 ]', retainSource: false},
];

test('the native method source owner follows the direct retained-source edge before and after a managed release in both lanes', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    await images.createImage({id: STUDIO});
    await installSmalltalkKernel({images, imageId: STUDIO});
    await installSmalltalkInstanceVariableProtocol({images, imageId: STUDIO});
    await createProject({images, imageId: STUDIO, projectId: PROJECT, name: 'Portable method source'});
    const roots = new Map();
    for (const lane of ['neutral', 'wasm']) {
      const {classRef} = await ensureClassFromDeclaration({
        images, imageId: STUDIO, name: lane === 'neutral' ? 'SourceNeutral' : 'SourceWasm',
        instanceVariables: [],
      });
      const options = {images, compilation, imageId: STUDIO, classRef, lane};
      await defineMethodsFromSource({...options, methods: METHODS});
      for (const {selector, source, retainSource} of METHODS) {
        const blockRef = await methodBlockRef({...options, selector});
        if (!retainSource) {
          // A perfectly valid but unrelated source artifact at the old guessed ID.
          // Its spelling alone cannot establish source association.
          await images.putCodeArtifact(STUDIO, {
            id: `${blockRef.objectId}:source`,
            languageId: 'symmetric-smalltalk',
            representation: SYMMETRIC_SMALLTALK_SOURCE_V0,
            content: textValue('not this method'),
          });
        }
        const expected = retainSource ? source : null;
        assert.equal(await methodSource({images, imageId: STUDIO, blockRef}), expected);
        const key = `${lane}/${selector}`;
        roots.set(key, {blockRef, expected});
        await addProjectMember({images, imageId: STUDIO, projectId: PROJECT, key, role: 'code', target: blockRef});
      }
    }
    const project = await readProjectDescriptor({images, imageId: STUDIO, projectId: PROJECT});
    const profile = createDeploymentProfile({project, profileId: 'source', members: [...roots.keys()]});
    const {release, material} = await captureCurrentGraphProjectRelease({
      images, projectImageId: STUDIO, projectId: PROJECT, profile,
    });
    assert.deepEqual(material.bundle.externals, {});
    await images.createImage({id: TARGET});
    const installed = await installManagedProjectRelease({images, targetImageId: TARGET, release, material});
    const targets = new Map(installed.members.map(({key, target}) => [key, target]));
    assert.equal(targets.size, roots.size);
    const before = await images.frontier(TARGET);
    for (const [key, {blockRef: original, expected}] of roots) {
      const blockRef = targets.get(key);
      assert.equal(blockRef.imageId, TARGET);
      assert.notEqual(blockRef.objectId, original.objectId);
      const block = await images.getBlock(TARGET, blockRef.objectId);
      assert.deepEqual(block.metadata, {}, 'the v1 bundle still excludes metadata');
      assert.equal(await methodSource({images, imageId: TARGET, blockRef, block}), expected, key);
    }
    assert.equal(await images.frontier(TARGET), before, 'source inspection is read-only');

    // Counterfactuals mutate only the read facade, not the underlying installed graph.
    // They exercise the language owner with the same actual records and refs.
    const blockRef = targets.get('wasm/answer');
    const block = await images.getBlock(TARGET, blockRef.objectId);
    const code = await images.getCodeArtifact(TARGET, block.code.objectId);
    const semanticRef = code.derivedFrom[0];
    const semantic = await images.getCodeArtifact(TARGET, semanticRef.objectId);
    const retainedRef = semantic.derivedFrom[0];
    const retained = await images.getCodeArtifact(TARGET, retainedRef.objectId);
    assert.equal(retained.content.value, METHODS[0].source);
    const inspect = async (replacements = new Map(), selectedBlock = block) => {
      const reads = [];
      const reader = {
        getCodeArtifact: async (imageId, id) => {
          assert.equal(imageId, TARGET, 'the source owner must never follow cross-image references');
          reads.push(id);
          return replacements.has(id) ? replacements.get(id) : images.getCodeArtifact(imageId, id);
        },
      };
      return {value: await methodSource({images: reader, imageId: TARGET, blockRef, block: selectedBlock}), reads};
    };
    assert.deepEqual(await inspect(), {
      value: METHODS[0].source,
      reads: [code.id, semantic.id, retained.id],
    }, 'follow only the executable, its direct semantic program, and the directly retained source');

    for (const {record, replacement} of [
      {record: semantic, replacement: {...semantic, derivedFrom: [retainedRef, retainedRef]}},
      {record: semantic, replacement: {...semantic, derivedFrom: [objectRef(STUDIO, retained.id)]}},
      {record: semantic, replacement: {...semantic, derivedFrom: [objectRef(TARGET, 'missing-source')]}},
      {record: code, replacement: {...code, derivedFrom: [objectRef(STUDIO, semantic.id), ...code.derivedFrom.slice(1)]}},
      {record: code, replacement: {...code, derivedFrom: [semanticRef, semanticRef, ...code.derivedFrom.slice(2)]}},
      {record: code, replacement: {...code, representation: 'foreign-code/v1'}},
      {record: retained, replacement: {...retained, languageId: 'common-lisp'}},
      {record: retained, replacement: {...retained, representation: 'other-source/v1'}},
      {record: retained, replacement: {...retained, id: 'unrelated-source'}},
    ]) {
      const result = await inspect(new Map([[record.id, replacement]]));
      assert.equal(result.value, null, 'malformed or unsupported source association must not disclose text');
    }
    assert.deepEqual(await inspect(new Map(), {...block, code: objectRef(STUDIO, code.id)}), {value: null, reads: []});
    assert.deepEqual(await inspect(new Map(), {...block, id: 'unrelated-block'}), {value: null, reads: []});
  } finally {
    await runtime.close();
  }
});
