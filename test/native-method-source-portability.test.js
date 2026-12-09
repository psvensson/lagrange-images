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
  reconcileMethodsFromSource,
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


// The typed declaration answering the observed native Life edit refusal (#386).
// A versioned declaration must be identity-bearing without restoring metadata,
// and the old authoring/release bytes must not be rewritten. The declaration
// explicitly binds the lane; separate lane and Life tests exercise editing.
test('a typed native method declaration survives release in both lanes without changing legacy identity', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    await images.createImage({id: STUDIO});
    await installSmalltalkKernel({images, imageId: STUDIO});
    await installSmalltalkInstanceVariableProtocol({images, imageId: STUDIO});
    await createProject({images, imageId: STUDIO, projectId: PROJECT, name: 'Portable method declaration'});
    const source = '[ ^42 ]';
    for (const lane of ['neutral', 'wasm']) {
      const {classRef} = await ensureClassFromDeclaration({
        images, imageId: STUDIO, name: lane === 'neutral' ? 'DeclarationNeutral' : 'DeclarationWasm',
        instanceVariables: [],
      });
      const options = {images, compilation, imageId: STUDIO, classRef, lane};
      const legacy = {selector: 'answer', source, retainSource: true};
      const typed = {...legacy, retainMethodDefinition: true};
      const second = {...typed, selector: 'otherAnswer'};
      await defineMethodsFromSource({...options, methods: [legacy]});
      const oldRef = await methodBlockRef({...options, selector: 'answer'});
      const oldBlock = await images.getBlock(STUDIO, oldRef.objectId);
      assert.equal(await methodSource({images, imageId: STUDIO, blockRef: oldRef}), source);
      await reconcileMethodsFromSource({...options, methods: [typed]});
      const ref = await methodBlockRef({...options, selector: 'answer'});
      assert.notDeepEqual(ref, oldRef, 'new declaration is a new revision, not a legacy record rewrite');
      assert.deepEqual(await images.getBlock(STUDIO, oldRef.objectId), oldBlock);
      await defineMethodsFromSource({...options, methods: [second]});
      const secondRef = await methodBlockRef({...options, selector: 'otherAnswer'});
      // A legacy REVISION (not only a legacy first definition) with byte-identical source, program,
      // captures and lane is still a different identity from its typed declaration: the two differ
      // in the retained artifact's representation, so they may not share a deterministic id.
      const revised = '[ ^43 ]';
      const upgraded = {selector: 'upgraded', source, retainSource: true};
      await defineMethodsFromSource({...options, methods: [upgraded]});
      await reconcileMethodsFromSource({...options, methods: [{...upgraded, source: revised}]});
      const legacyRevision = await methodBlockRef({...options, selector: 'upgraded'});
      const legacyRevisionBlock = await images.getBlock(STUDIO, legacyRevision.objectId);
      await reconcileMethodsFromSource({...options, methods: [{...upgraded, source: revised, retainMethodDefinition: true}]});
      const typedRevision = await methodBlockRef({...options, selector: 'upgraded'});
      assert.notDeepEqual(typedRevision, legacyRevision, 'the typed declaration is a distinct revision identity');
      assert.deepEqual(await images.getBlock(STUDIO, legacyRevision.objectId), legacyRevisionBlock);
      assert.equal(await methodSource({images, imageId: STUDIO, blockRef: typedRevision, selector: 'upgraded'}), revised);
      const before = await images.frontier(STUDIO);
      await reconcileMethodsFromSource({...options, methods: [typed, second]});
      assert.equal(await images.frontier(STUDIO), before, 'identical typed authoring is write-free');
      assert.deepEqual(await methodBlockRef({...options, selector: 'answer'}), ref);
      await assert.rejects(defineMethodsFromSource({...options, methods: [{...typed, retainMethodDefinition: 'yes'}]}),
        /retainMethodDefinition must be a boolean/);
      assert.equal(await images.frontier(STUDIO), before);
      for (const [selector, blockRef] of [['legacy', oldRef], ['answer', ref], ['otherAnswer', secondRef]]) {
        await addProjectMember({images, imageId: STUDIO, projectId: PROJECT, key: lane + '/' + selector, role: 'code', target: blockRef});
      }
    }
    const project = await readProjectDescriptor({images, imageId: STUDIO, projectId: PROJECT});
    const {release, material} = await captureCurrentGraphProjectRelease({
      images, projectImageId: STUDIO, projectId: PROJECT,
      profile: createDeploymentProfile({project, profileId: 'native', members: project.members.map(({key}) => key)}),
    });
    await images.createImage({id: TARGET});
    const installed = await installManagedProjectRelease({images, targetImageId: TARGET, release, material});
    const byKey = new Map(installed.members.map(({key, target}) => [key, target]));
    const frontier = await images.frontier(TARGET);
    for (const [key, blockRef] of byKey) {
      const [lane, selector] = key.split('/');
      const block = await images.getBlock(TARGET, blockRef.objectId);
      assert.deepEqual(block.metadata, {}, 'portable bundle has not restored metadata');
      const code = await images.getCodeArtifact(TARGET, block.code.objectId);
      assert.equal(code.representation, lane === 'wasm' ? 'wasm-function/v2' : 'neutral-expression/v0');
      const semantic = await images.getCodeArtifact(TARGET, code.derivedFrom[0].objectId);
      const retained = await images.getCodeArtifact(TARGET, semantic.derivedFrom[0].objectId);
      if (selector === 'legacy') {
        assert.equal(retained.representation, SYMMETRIC_SMALLTALK_SOURCE_V0);
        assert.equal(retained.content.value, source);
      } else {
        assert.equal(retained.representation, 'symmetric-smalltalk/method-source/v1');
        assert.equal(retained.content.value, JSON.stringify({selector, source, lane}));
        assert.equal(await methodSource({images, imageId: TARGET, blockRef, selector: 'another'}), null);
        // Reject noncanonical, extra-field and wrong-type declarations. No
        // alternative source path, guessed ID, or arbitrary artifact search.
        for (const value of [
          JSON.stringify({selector, source, lane, extra: true}),
          JSON.stringify({source, selector, lane}),
          JSON.stringify({selector, source: 42, lane}),
          JSON.stringify({selector, source}),
          JSON.stringify({selector, source, lane: 'jvm'}),
          JSON.stringify({selector: 42, source, lane}),
          JSON.stringify({selector: '', source, lane}),
          JSON.stringify({selector, source: '', lane}),
          '{"selector":',
        ]) {
          const reader = {getCodeArtifact: async (imageId, id) => {
            assert.equal(imageId, TARGET);
            return id === retained.id ? {...retained, content: textValue(value)} : await images.getCodeArtifact(imageId, id);
          }};
          assert.equal(await methodSource({images: reader, imageId: TARGET, blockRef, block, selector}), null);
          // Also when the reader names no selector: a malformed declaration is not source at all,
          // rather than source that merely fails a selector comparison.
          assert.equal(await methodSource({images: reader, imageId: TARGET, blockRef, block}), null, value);
        }
      }
      assert.equal(await methodSource({images, imageId: TARGET, blockRef}), source);
    }
    assert.equal(await images.frontier(TARGET), frontier, 'inspection is read-only');
  } finally {
    await runtime.close();
  }
});
