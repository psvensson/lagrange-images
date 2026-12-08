import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  PROJECT_MEMBER_ROLES,
  addProjectMember,
  createProject,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  integerValue,
  methodBlockRef,
  readProjectDescriptor,
  reconcileMethodsFromSource,
  textValue,
} from '../src/runtime.js';
import {withStandardImage} from './support/standard-image-fixture.js';

// First native consumer of the independent, manually frozen allocation oracle.
// Trusted test setup supplies valid input, canonical request order and group routing.
// Eligibility, capacity comparison and mutation execute only in native image methods.
// This is not a deployment, distributed, public authorization or online-upgrade proof.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/decision-allocation-v1.json', import.meta.url), 'utf8'));
const PROJECT = 'decision-allocation-witness';
const orderText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

for (const lane of ['neutral', 'wasm']) {
  test(`native ${lane} allocation matches both frozen revisions and retains the old rule and state`, async () => {
    await withStandardImage({lane, imageId: 'decision-app'}, async (runtime, {imageId}) => {
      const {images, compilation} = runtime;
      const send = async (receiver, selector, args = []) => runtime.executor.execute(
        await runtime.invocations.sendMessage({languageId: 'symmetric-smalltalk', receiver,
          message: textValue(selector), arguments: args}, {dispatchImage: imageId}),
      );
      assert.deepEqual(runtime.foreignRuntimeProviders.list(), []);
      assert.deepEqual(runtime.toolchainProviders.list(), []);
      const opts = {images, compilation, imageId, lane};
      const {classRef: capacityClass} = await ensureClassFromDeclaration({images, imageId,
        name: 'DecisionCapacity', instanceVariables: ['remaining']});
      const {classRef: requestClass} = await ensureClassFromDeclaration({images, imageId,
        name: 'DecisionRequest', instanceVariables: ['score', 'units']});
      const capacityOptions = {...opts, classRef: capacityClass};
      const thresholdMethod = (revision) => ({selector: 'minimumScore', source: `[ ^ ${revision.minimumScore} ]`});
      const [old, candidate] = fixture.revisions;
      await defineMethodsFromSource({...opts, classRef: requestClass, methods: [
        {selector: 'score:units:', source: '[ :s :u | score := s. units := u. ^self ]'},
        {selector: 'score', source: '[ ^score ]'},
        {selector: 'units', source: '[ ^units ]'},
      ]});
      await defineMethodsFromSource({...capacityOptions, methods: [
        {selector: 'remaining:', source: '[ :n | remaining := n. ^self ]'},
        {selector: 'remaining', source: '[ ^remaining ]'},
        thresholdMethod(old),
        {selector: 'allocate:', source: `[ :request |
          ^ (request score < self minimumScore)
            ifTrue: [ 'ineligible' ]
            ifFalse: [ (remaining < request units)
              ifTrue: [ 'capacity' ]
              ifFalse: [ remaining := remaining - request units. 'accepted' ] ] ]`},
      ]});

      await createProject({images, imageId, projectId: PROJECT, name: 'Decision allocation witness'});
      const roots = new Map();
      const addRoot = async (key, role, target) => {
        await addProjectMember({images, imageId, projectId: PROJECT, key, role, target});
        roots.set(key, target);
      };
      await addRoot('code/capacity', PROJECT_MEMBER_ROLES.CODE, capacityClass);
      await addRoot('code/request', PROJECT_MEMBER_ROLES.CODE, requestClass);
      const requests = new Map();
      const requestSnapshots = new Map();
      const readObject = async (ref) => {
        assert.equal(ref.kind, 'ref');
        const record = await images.getObject(imageId, ref.objectId);
        assert.ok(record, `native object ${ref.objectId} was not materialized`);
        return record;
      };
      for (const row of fixture.requests) {
        const ref = await send(requestClass, 'new');
        assert.deepEqual(await send(ref, 'score:units:', [integerValue(row.score), integerValue(row.units)]), ref);
        requests.set(row.id, ref);
        await addRoot(`input/${row.id}`, PROJECT_MEMBER_ROLES.DATA, ref);
        requestSnapshots.set(row.id, await readObject(ref));
      }
      const ordered = [...fixture.requests].sort((a, b) => orderText(a.group, b.group) ||
        b.priority - a.priority || orderText(a.id, b.id));

      const ruleRef = await methodBlockRef({...capacityOptions, selector: 'allocate:'});
      const ruleBlock = await images.getBlock(imageId, ruleRef.objectId);
      assert.equal(ruleBlock.metadata.lane, lane);
      if (lane === 'wasm') {
        assert.equal((await images.getCodeArtifact(imageId, ruleBlock.code.objectId)).representation, 'wasm-function/v2');
      }
      const thresholdRef = () => methodBlockRef({...capacityOptions, selector: 'minimumScore'});
      const oldThreshold = await thresholdRef();
      const oldThresholdBlock = await images.getBlock(imageId, oldThreshold.objectId);

      const runRevision = async (revision) => {
        // Fresh capacity graph for a historical evaluation; input objects are reused read-only.
        const groups = new Map();
        for (const [group, units] of Object.entries(fixture.capacity)) {
          const ref = await send(capacityClass, 'new');
          assert.deepEqual(await send(ref, 'remaining:', [integerValue(units)]), ref);
          groups.set(group, ref);
          await addRoot(`evaluation/${revision.id}/${group}`, PROJECT_MEMBER_ROLES.DATA, ref);
        }
        const decisions = [];
        for (const row of ordered) {
          const ref = groups.get(row.group);
          const verdict = await send(ref, 'allocate:', [requests.get(row.id)]);
          const left = await send(ref, 'remaining');
          assert.equal(verdict.kind, 'text');
          assert.equal(left.kind, 'integer');
          decisions.push([row.id, verdict.value, Number(left.value)]);
        }
        const remaining = {};
        const snapshots = new Map();
        for (const [group, ref] of groups) {
          remaining[group] = Number((await send(ref, 'remaining')).value);
          snapshots.set(group, await readObject(ref));
        }
        assert.deepEqual({decisions, remaining}, revision.expected);
        return {groups, snapshots};
      };
      const first = await runRevision(old);
      // Quiescent, trusted method replacement, not a production or multi-method activation protocol.
      await reconcileMethodsFromSource({...capacityOptions,
        methods: [{...thresholdMethod(candidate), expectedCurrent: oldThreshold}]});
      assert.notDeepEqual(await thresholdRef(), oldThreshold);
      assert.deepEqual(await images.getBlock(imageId, oldThreshold.objectId), oldThresholdBlock);
      assert.deepEqual(await methodBlockRef({...capacityOptions, selector: 'allocate:'}), ruleRef);
      const second = await runRevision(candidate);
      for (const [group, ref] of first.groups) {
        assert.notDeepEqual(second.groups.get(group), ref);
        assert.deepEqual(await readObject(ref), first.snapshots.get(group), 'historical capacity state was mutated');
      }
      for (const [id, ref] of requests) {
        assert.deepEqual(await readObject(ref), requestSnapshots.get(id), 'historical input was mutated');
      }
      const descriptor = await readProjectDescriptor({images, imageId, projectId: PROJECT});
      assert.deepEqual(new Map(descriptor.members.map(({key, target}) => [key, target])), roots);
    });
  });
}
