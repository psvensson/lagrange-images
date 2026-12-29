// Bead lagrange-images-q2fn. A record id is any non-empty well-formed text (ADR 0108), so it can
// be a name that every ordinary JavaScript object answers for: `__proto__`, `constructor`,
// `toString`. The graph index holds its tables as ordinary objects, which are its public,
// serialized shape. Two faults follow where such a table is written by assignment and read
// without asking whether the entry is its own:
//  - an entry named `__proto__` is not stored: an explicit root or a pin of that name is lost and
//    the record is collected; worse, the table then answers the FIELDS of that record as entries;
//  - an absent name answers an inherited function or object.
import assert from 'node:assert/strict';
import test from 'node:test';

import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {
  buildImageGraphIndex,
  collectUnreachableImageRecords,
  computeReachableImageClosure,
  findArtifactDependents,
  findArtifactSources,
  findArtifactsByLogicalPath,
  findDerivedArtifacts,
  findIncomingReferences,
  findOutgoingReferences,
  planImageGarbageCollection,
} from '../src/graph/reachability.js';
import {evaluateImagePartitioningAndIndexing} from '../src/graph/workload-benchmark.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {integerValue, objectRef, textValue} from '../src/value/index.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

const IMAGE = 'names';
const ref = (id) => objectRef(IMAGE, id);
const INHERITED = ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf'];
const byText = (ids) => [...ids].sort();
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];

async function withImage(create, body) {
  const backend = create();
  await backend.start();
  try {
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'box', slots: [{id: 'next', name: 'next'}]});
    await body(images);
  } finally {
    await backend.stop();
  }
}

const put = (images, id, next = null, options = {}) => images.putObject(IMAGE, {
  id, shape: ref('box'), slots: {next: next === null ? integerValue(0) : ref(next)},
}, options);
const putArtifact = (images, id, more = {}) => images.putCodeArtifact(IMAGE, {
  id, representation: 'neutral-expression/v1', content: textValue('{}'), ...more,
});
const collect = (images, options = {}) => collectUnreachableImageRecords({images, imageId: IMAGE, ...options});

async function live(images) {
  return byText((await images.listRecords(IMAGE)).map(({id}) => id));
}

// The plan, the dry run and then the collection: the first two write nothing, and all agree.
async function sweeps(images, options, expected, label) {
  const [head, before] = [await images.frontier(IMAGE), await live(images)];
  const {reason: _reason, ...planOptions} = options;
  const plan = await planImageGarbageCollection({images, imageId: IMAGE, ...planOptions});
  assert.deepEqual(plan.sweptIds, byText(expected), `${label}: plan`);
  const dry = await collect(images, {...options, dryRun: true});
  assert.deepEqual(dry.sweptIds, byText(expected), `${label}: dry run`);
  assert.deepEqual([await images.frontier(IMAGE), await live(images)], [head, before], `${label}: a dry run wrote`);
  const done = await collect(images, options);
  assert.deepEqual(done.sweptIds, byText(expected), `${label}: collection`);
  assert.deepEqual(await live(images), before.filter((id) => !expected.includes(id)), `${label}: what is left`);
  return plan;
}

for (const [backendName, create] of BACKENDS) {
  for (const id of [...INHERITED, 'ordinary']) {
    test(`q2fn ${backendName}: an explicit root named ${id} is kept, and collected once it is no root`, async () => {
      await withImage(create, async (images) => {
        await put(images, 'child');
        await put(images, id, 'child');
        await put(images, 'loose');
        // Every form a root may be given in.
        for (const root of [id, ref(id), await images.getObject(IMAGE, id)]) {
          const plan = await planImageGarbageCollection({images, imageId: IMAGE, roots: [root]});
          assert.deepEqual([plan.explicitRootIds, plan.sweptIds], [[id], ['loose']]);
        }
        const plan = await sweeps(images, {roots: [id]}, ['loose'], 'as a root');
        assert.deepEqual(plan.retainedByKind.object, byText(['child', id]));
        await sweeps(images, {}, ['box', 'child', id], 'as no root');
      });
    });

    // The Image's root was `id` at the pin and is another object today.
    test(`q2fn ${backendName}: a pinned frontier keeps a record named ${id}, and it is collected without the pin`, async () => {
      await withImage(create, async (images) => {
        await put(images, 'child');
        await put(images, id, 'child');
        await put(images, 'today');
        await put(images, 'loose');
        await images.setRoot(IMAGE, id);
        const pin = await images.frontier(IMAGE);
        await images.setRoot(IMAGE, 'today');
        const plan = await sweeps(images, {pinnedFrontiers: [pin]}, ['loose'], 'pinned');
        assert.deepEqual(plan.pinnedByFrontierIds, byText(['box', 'child', id]));
        await sweeps(images, {}, ['child', id], 'not pinned');
      });
    });

    // `id` is live and nothing is derived from it, so its entry in that table is absent.
    test(`q2fn ${backendName}: a collection that keeps derived artifacts walks past an object named ${id}`, async () => {
      await withImage(create, async (images) => {
        await put(images, id);
        await put(images, 'loose');
        await sweeps(images, {roots: [id], includeDerivedArtifacts: true}, ['loose'], 'derived kept');
      });
    });

    test(`q2fn ${backendName}: what is derived from an artifact named ${id} is kept only where that is asked for`, async () => {
      await withImage(create, async (images) => {
        await putArtifact(images, id);
        await putArtifact(images, 'derived', {derivedFrom: [ref(id)]});
        await putArtifact(images, 'loose');
        await sweeps(images, {roots: [id], includeDerivedArtifacts: true}, ['box', 'loose'], 'derived kept');
        await sweeps(images, {roots: [id]}, ['derived'], 'derived not kept');
      });
    });
  }

  // A record of history is frozen. A table whose prototype became such a record refuses an entry
  // named like one of that record's fields, and no plan could be made for the pin at all.
  test(`q2fn ${backendName}: a pinned frontier with a record named __proto__ and others named like its fields is planned`, async () => {
    await withImage(create, async (images) => {
      const fields = ['id', 'kind', 'shape', 'slots'];
      for (const id of ['__proto__', ...fields]) await put(images, id);
      await put(images, 'loose');
      const pin = await images.frontier(IMAGE);
      const roots = ['__proto__', ...fields];
      const plan = await sweeps(images, {pinnedFrontiers: [pin], roots}, ['loose'], 'pinned');
      assert.deepEqual(plan.pinnedByFrontierIds, byText([...roots, 'box']));
    });
  });

  test(`q2fn ${backendName}: every lookup answers for a live record of any name, and nothing for an absent one`, async () => {
    for (const id of [...INHERITED, 'ordinary']) {
      await withImage(create, async (images) => {
        await putArtifact(images, id, {logicalPath: id});
        await putArtifact(images, 'derived', {derivedFrom: [ref(id)]});
        await putArtifact(images, 'user', {dependencies: [{role: 'helper', artifact: ref(id)}]});
        await images.putLexicalEnvironment(IMAGE, {id: 'env', parent: null, bindings: {}});
        await images.putBlock(IMAGE, {id: 'block', code: ref(id), environment: ref('env')});
        const built = buildImageGraphIndex(await images.listRecords(IMAGE), {imageId: IMAGE});
        // The index as built, and as another process reads it back.
        for (const [form, index] of [['built', built], ['read back', JSON.parse(JSON.stringify(built))]]) {
          const label = `${id}, ${form}`;
          for (const transitive of [false, true]) {
            assert.deepEqual(findIncomingReferences(index, id, {transitive}), ['block', 'derived', 'user'], label);
            assert.deepEqual(findOutgoingReferences(index, 'derived', {transitive}), [id], label);
            assert.deepEqual(findOutgoingReferences(index, id, {transitive}), [], label);
            assert.deepEqual(findDerivedArtifacts(index, id, {transitive}).artifactIds, ['derived'], label);
            const sources = findArtifactSources(index, 'derived', {transitive});
            assert.deepEqual([sources.sourceArtifactIds, sources.sourceArtifacts.map((record) => record.id)], [[id], [id]], label);
            assert.deepEqual(findArtifactDependents(index, id, {transitive}).dependentArtifactIds, ['user'], label);
          }
          const byPath = findArtifactsByLogicalPath(index, id);
          assert.deepEqual([byPath.artifactIds, byPath.artifacts.map((record) => record.id)], [[id], [id]], label);
          assert.deepEqual(Object.keys(index.recordsById), index.recordIds, label);

          // Absent: the inherited names not used here, and the names of a record's own fields,
          // which a table whose prototype became that record would answer.
          for (const absent of [...INHERITED, 'ordinary', 'kind', 'content', 'length', 'absent'].filter((name) => name !== id)) {
            const missing = `${label}: absent ${absent}`;
            for (const transitive of [false, true]) {
              assert.deepEqual(findOutgoingReferences(index, absent, {transitive}), [], missing);
              assert.deepEqual(findIncomingReferences(index, absent, {transitive}), [], missing);
              assert.deepEqual(findDerivedArtifacts(index, absent, {transitive}),
                {sourceArtifactId: absent, artifactIds: [], artifacts: [], blocksReferencingDerived: []}, missing);
              assert.deepEqual(findArtifactSources(index, absent, {transitive}),
                {artifactId: absent, sourceArtifactIds: [], sourceArtifacts: []}, missing);
              assert.deepEqual(findArtifactDependents(index, absent, {transitive}),
                {targetArtifactId: absent, dependentArtifactIds: [], dependentArtifacts: []}, missing);
            }
            assert.deepEqual(findArtifactsByLogicalPath(index, absent), {logicalPath: absent, artifactIds: [], artifacts: []}, missing);
            const closure = computeReachableImageClosure({index, imageId: IMAGE, roots: [absent], pinnedRecordIds: [absent], includeDefaultRoots: false});
            assert.deepEqual([closure.explicitRootIds, closure.pinnedRecordIds, closure.reachableIds], [[], [], []], missing);
          }
        }
      });
    }
  });

  // An artifact derived from a source that is gone: the source's name is in the index, its record
  // is not.
  test(`q2fn ${backendName}: a removed source named like an inherited property is answered without a record`, async () => {
    for (const id of [...INHERITED, 'ordinary']) {
      await withImage(create, async (images) => {
        await putArtifact(images, id);
        await putArtifact(images, 'derived', {derivedFrom: [ref(id)]});
        await images.sweepRecords(IMAGE, [id]);
        const found = findArtifactSources(await images.listRecords(IMAGE), 'derived');
        assert.deepEqual(found, {artifactId: 'derived', sourceArtifactIds: [id], sourceArtifacts: []}, id);
      });
    }
  });

  // The partition report reads the same index: an object of any name is counted, and an edge to
  // a removed record of any name is no edge.
  test(`q2fn ${backendName}: the partition report is the same whatever a record is named`, async () => {
    const analysis = async (id, remove) => {
      let report;
      await withImage(create, async (images) => {
        await put(images, id);
        await put(images, 'holder', id);
        if (remove) await images.sweepRecords(IMAGE, [id]);
        report = await evaluateImagePartitioningAndIndexing({images, imageId: IMAGE, domainRoots: [ref('holder')], sampleLookupIds: [remove ? 'holder' : id]});
      });
      return [report.totalRecords, report.partitionAnalysis];
    };
    for (const remove of [false, true]) {
      const expected = await analysis('ordinary', remove);
      for (const id of INHERITED) assert.deepEqual(await analysis(id, remove), expected, `${id}, removed: ${remove}`);
    }
  });
}

// The serialized index, byte for byte, for ordinary names: a control that holds without the
// repair, so the repair changes nothing a reader of the format sees. Its tables stay ordinary
// objects.
test('q2fn control: the serialized index of ordinary names is unchanged', () => {
  const artifact = (id, more) => ({
    kind: 'code-artifact', id, imageId: IMAGE, representation: 'r', content: textValue('{}'), logicalPath: null, dependencies: [], derivedFrom: [], ...more,
  });
  const src = artifact('src', {logicalPath: 'a.st'});
  const out = artifact('out', {derivedFrom: [ref('src')], dependencies: [{role: 'helper', artifact: ref('10')}]});
  const helper = artifact('10', {});
  const index = buildImageGraphIndex([src, out, helper], {imageId: IMAGE});
  const r = (id) => `{"kind":"ref","imageId":"${IMAGE}","objectId":"${id}"}`;
  assert.equal(JSON.stringify(index), [
    `{"format":"lagrange-image-graph-index/v1","imageId":"${IMAGE}","recordCount":3,"recordIds":["10","out","src"]`,
    `"recordsById":{"10":${JSON.stringify(helper)},"out":${JSON.stringify(out)},"src":${JSON.stringify(src)}}`,
    '"recordIdsByKind":{"shape":[],"object":[],"code-artifact":["10","out","src"],"lexical-environment":[],"block":[]}',
    `"outgoingRefsById":{"10":[],"out":[${r('10')},${r('src')}],"src":[]}`,
    '"outgoingLocalIdsById":{"10":[],"out":["10","src"],"src":[]}',
    '"outgoingExternalRefsById":{"10":[],"out":[],"src":[]}',
    '"incomingLocalIdsById":{"10":["out"],"out":[],"src":["out"]}',
    '"derivedFromByArtifactId":{"10":[],"out":["src"],"src":[]}',
    '"dependentsOfSourceByArtifactId":{"src":["out"]}',
    `"dependenciesByArtifactId":{"10":[],"out":[{"role":"helper","imageId":"${IMAGE}","artifactId":"10"}],"src":[]}`,
    '"reverseDependenciesByArtifactId":{"10":[{"role":"helper","dependentArtifactId":"out"}]}',
    '"artifactsByLogicalPath":{"a.st":["src"]}',
    '"artifactsByRepresentation":{"r":["10","out","src"]}',
    '"blocksByCodeArtifactId":{}}',
  ].join(','));
  for (const [name, table] of Object.entries(index)) {
    if (table === null || typeof table !== 'object') continue;
    assert.ok(Object.isFrozen(table), name);
    if (!Array.isArray(table)) assert.equal(Object.getPrototypeOf(table), Object.prototype, name);
  }
});

// Every table keeps an entry named `__proto__` as its own, stays an ordinary object, and is read
// back whole.
test('q2fn: every table of the index serializes an entry named __proto__', () => {
  const id = '__proto__';
  const base = {kind: 'code-artifact', imageId: IMAGE, content: textValue('{}'), dependencies: [], derivedFrom: []};
  const index = buildImageGraphIndex([
    {...base, id, representation: id, logicalPath: id},
    {...base, id: 'user', representation: 'r', logicalPath: null, derivedFrom: [ref(id)], dependencies: [{role: 'helper', artifact: ref(id)}]},
    {kind: 'block', id: 'block', imageId: IMAGE, code: ref(id), environment: null},
  ], {imageId: IMAGE});
  const back = JSON.parse(JSON.stringify(index));
  const tables = Object.keys(index).filter((name) => /By[A-Z]/.test(name) && name !== 'recordIdsByKind');
  assert.equal(tables.length, 12);
  for (const name of tables) {
    assert.ok(Object.hasOwn(index[name], id), `${name} lost the entry`);
    assert.equal(Object.getPrototypeOf(index[name]), Object.prototype, name);
    assert.deepEqual(Object.keys(back[name]), Object.keys(index[name]), name);
    assert.deepEqual(back[name][id], index[name][id], name);
  }
});
