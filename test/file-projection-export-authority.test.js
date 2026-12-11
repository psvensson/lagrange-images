import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OBJECT_READ_OPERATION,
  addProjectMember,
  authorizedExportProjectFileProjection,
  createProject,
  createRuntime,
  exportProjectFileProjection,
  objectRef,
  objectResource,
  pinnedRef,
  projectObjectId,
  textValue,
} from '../src/runtime.js';

// The authorized file-projection export (bead lagrange-images-vhr2) demands `object/read` in
// rounds, the way ADR 0104 does for the Project test runner. Reading a Project or a CodeArtifact
// does not authorize reading what it references, even inside the same Image. So the export
// demands the Project, reads its descriptor once, demands every member target, reads them,
// demands every record those reference, and so on, each round in canonical (imageId, objectId)
// order and before any record of that round is read. The export is then made from exactly the
// records that were demanded and read. One refused record refuses the whole export.

const IMG = 'img';
const OTHER = 'other';
const PROJECT = 'app';

const read = (imageId, objectId) => ({operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, objectId)});

// What the full export of the fixture Project reads, round by round, each in canonical order.
const ROUNDS = Object.freeze([
  [read(IMG, projectObjectId(PROJECT))],
  // Member targets: two CodeArtifact roots, one plain object, one CodeArtifact in another Image.
  [read(IMG, 'config'), read(IMG, 'root'), read(IMG, 'second'), read(OTHER, 'far-art')],
  // What those reference: the object's Shape and peer object, the shared dependency (named by both
  // roots, demanded once), a derivedFrom origin, and the other Image's dependency.
  [read(IMG, 'config-shape'), read(IMG, 'dep'), read(IMG, 'origin'), read(IMG, 'peer'), read(OTHER, 'far-dep')],
  // Indirect references: only the shared dependency names `leaf`, and only the peer object names
  // `far-leaf`, a record of the other Image. `pinned-target` is named by a pinned reference only,
  // which the export does not follow: it is never demanded and never read.
  [read(IMG, 'leaf'), read(OTHER, 'far-leaf')],
]);
const ALL_GRANTS = Object.freeze(ROUNDS.flat());
// Every record that is neither the Project nor a direct member target.
const INDIRECT = Object.freeze([...ROUNDS[2], ...ROUNDS[3]]);

const artifact = (id, extra = {}) => ({
  id,
  languageId: 'common-lisp',
  representation: 'common-lisp/source-v0',
  content: textValue(`content-of-${id}`),
  ...extra,
});

async function seed(images) {
  await images.createImage({id: IMG});
  await images.createImage({id: OTHER});
  await images.putCodeArtifact(IMG, artifact('leaf'));
  await images.putCodeArtifact(IMG, artifact('origin'));
  await images.putCodeArtifact(IMG, artifact('dep', {dependencies: [{role: 'component:leaf', artifact: objectRef(IMG, 'leaf')}]}));
  await images.putCodeArtifact(IMG, artifact('root', {
    dependencies: [{role: 'component:dep', artifact: objectRef(IMG, 'dep')}],
    derivedFrom: [objectRef(IMG, 'origin')],
  }));
  await images.putCodeArtifact(IMG, artifact('second', {dependencies: [{role: 'component:dep', artifact: objectRef(IMG, 'dep')}]}));
  await images.putCodeArtifact(IMG, artifact('late'));
  await images.putCodeArtifact(IMG, artifact('pinned-target'));
  await images.putCodeArtifact(IMG, artifact('sneak'));
  await images.putCodeArtifact(OTHER, artifact('far-leaf'));
  await images.putShape(IMG, {
    id: 'config-shape',
    slots: [{id: 'label', name: 'label'}, {id: 'peer', name: 'peer'}, {id: 'pin', name: 'pin'}],
  });
  await images.putObject(IMG, {
    id: 'peer',
    shape: objectRef(IMG, 'config-shape'),
    slots: {label: textValue('content-of-peer'), peer: objectRef(OTHER, 'far-leaf'), pin: textValue('none')},
  });
  await images.putObject(IMG, {
    id: 'config',
    shape: objectRef(IMG, 'config-shape'),
    slots: {label: textValue('content-of-config'), peer: objectRef(IMG, 'peer'), pin: pinnedRef(IMG, 'pinned-target', 1)},
  });
  await images.putCodeArtifact(OTHER, artifact('far-dep'));
  await images.putCodeArtifact(OTHER, artifact('far-art', {dependencies: [{role: 'component:far', artifact: objectRef(OTHER, 'far-dep')}]}));
  await createProject({images, imageId: IMG, projectId: PROJECT, name: 'app'});
  for (const [key, target] of [
    ['code/root', objectRef(IMG, 'root')],
    ['code/second', objectRef(IMG, 'second')],
    ['data/config', objectRef(IMG, 'config')],
    ['ext/far', objectRef(OTHER, 'far-art')],
  ]) {
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key, role: 'source', target});
  }
}

async function withFixture(body, seedWith = seed) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await seedWith(runtime.images);
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

// One ordered event log for demands and image access. `onDemand` lets a test act as a concurrent
// writer at a chosen point.
function observe(runtime, grants, onDemand = async () => {}) {
  const events = [];
  const context = runtime.authority.issue({principal: 'caller', grants});
  const pending = [];
  const require = (demand) => {
    events.push({kind: 'demand', operation: demand.operation, resource: demand.resource});
    runtime.authority.require(context, demand);
    pending.push(onDemand(demand));
  };
  const images = new Proxy(runtime.images, {
    get(target, property) {
      const value = target[property];
      if (typeof value !== 'function') return value;
      return async (...args) => {
        // Let a concurrent writer started by an earlier demand finish before the next access.
        await Promise.all(pending.splice(0));
        events.push({kind: 'read', method: String(property), imageId: args[0], objectId: args[1]});
        return await value.apply(target, args);
      };
    },
  });
  const demandOf = ({operation, resource}) => ({operation, resource});
  return {
    require,
    images,
    events,
    recordReads: () => events.filter((event) => event.kind === 'read' && event.method === 'getRecord'),
    // Consecutive demands with no image access between them are one round.
    rounds() {
      const rounds = [];
      let open = null;
      for (const event of events) {
        if (event.kind !== 'demand') {
          open = null;
        } else {
          if (!open) rounds.push(open = []);
          open.push(demandOf(event));
        }
      }
      return rounds;
    },
    // Nothing at all is read before the Project demand. After it, the export may read the
    // Project object and its member records (the Project's own storage, ADR 0080) through
    // `getObject`. Every other call on the ImageService, whatever the method, must name a record
    // that `object/read` was demanded on before the call.
    assertEveryReadWasDemanded(projectId = PROJECT) {
      const demanded = new Set();
      const project = projectObjectId(projectId);
      for (const event of events) {
        if (event.kind === 'demand') {
          if (event.operation === OBJECT_READ_OPERATION) demanded.add(event.resource);
          continue;
        }
        assert.ok(demanded.size > 0, `${event.method} before the Project demand`);
        const where = `${event.method}(${JSON.stringify(event.imageId)}, ${JSON.stringify(event.objectId)})`;
        assert.equal(typeof event.objectId, 'string', `${where} does not name one record`);
        const ownStorage = event.method === 'getObject'
          && event.imageId === IMG
          && (event.objectId === project || event.objectId.startsWith(`${project}/member/`));
        if (ownStorage) continue;
        assert.ok(
          demanded.has(objectResource(event.imageId, event.objectId)),
          `${where}: record ${JSON.stringify(event.imageId)}/${JSON.stringify(event.objectId)} was read without a demand on it`,
        );
      }
    },
  };
}

const exportWith = (seen, projectId = PROJECT) => authorizedExportProjectFileProjection({
  require: seen.require,
  images: seen.images,
  imageId: IMG,
  projectId,
});

test('the authorized export demands every record it reads, round by round in canonical order', async () => {
  await withFixture(async (runtime) => {
    const seen = observe(runtime, ALL_GRANTS);
    const exported = await exportWith(seen);
    assert.deepEqual(seen.rounds(), ROUNDS);
    seen.assertEveryReadWasDemanded();
    // Each record is read once, so the export is made from the records that were authorized.
    const reads = seen.recordReads().map(({imageId, objectId}) => objectResource(imageId, objectId));
    assert.equal(new Set(reads).size, reads.length, 'no record is read twice');
    assert.ok(!reads.includes(objectResource(IMG, 'pinned-target')), 'a pinned reference is not followed');
    assert.ok(!JSON.stringify(exported).includes('content-of-pinned-target'));
    assert.ok(JSON.stringify(exported).includes('content-of-far-leaf'), 'a reference into another Image is followed');
    // The authorized export is the unauthorised export of the same records.
    assert.deepEqual(exported, await exportProjectFileProjection({images: runtime.images, imageId: IMG, projectId: PROJECT}));
  });
});

for (const missing of INDIRECT) {
  const {imageId, objectId} = (() => {
    for (const [image, id] of [
      [IMG, 'config-shape'], [IMG, 'dep'], [IMG, 'origin'], [IMG, 'peer'], [OTHER, 'far-dep'], [IMG, 'leaf'],
      [OTHER, 'far-leaf'],
    ]) {
      if (objectResource(image, id) === missing.resource) return {imageId: image, objectId: id};
    }
    throw new Error('unknown fixture record');
  })();
  test(`the authorized export is refused whole without object/read on ${imageId}/${objectId}`, async () => {
    await withFixture(async (runtime) => {
      const seen = observe(runtime, ALL_GRANTS.filter((grant) => grant.resource !== missing.resource));
      let exported;
      await assert.rejects(async () => { exported = await exportWith(seen); }, (error) => {
        assert.equal(error.name, 'AuthorityError', `${error.name}: ${error.message}`);
        assert.deepEqual({operation: error.operation, resource: error.resource}, missing);
        return true;
      });
      assert.equal(exported, undefined, 'a refused export returns nothing');
      seen.assertEveryReadWasDemanded();
      assert.ok(
        !seen.recordReads().some((event) => objectResource(event.imageId, event.objectId) === missing.resource),
        'the refused record is never read',
      );
      assert.equal(seen.events.at(-1).kind, 'demand', 'nothing is read after the refusal');
    });
  });
}

test('member targets that a joined key would confuse are two demands', async () => {
  // ('a', 'b:c') and ('a:b', 'c') join to the same text with a colon between the two ids.
  await withFixture(async (runtime) => {
    const targets = [read('a', 'b:c'), read('a:b', 'c')];
    const project = read(IMG, projectObjectId('colliding'));
    const granted = observe(runtime, [project, ...targets]);
    await exportWith(granted, 'colliding');
    assert.deepEqual(granted.rounds(), [[project], targets]);
    granted.assertEveryReadWasDemanded('colliding');

    const refused = observe(runtime, [project, targets[0]]);
    await assert.rejects(exportWith(refused, 'colliding'), (error) => {
      assert.equal(error.name, 'AuthorityError', `${error.name}: ${error.message}`);
      assert.deepEqual({operation: error.operation, resource: error.resource}, targets[1]);
      return true;
    });
    refused.assertEveryReadWasDemanded('colliding');
  }, async (images) => {
    for (const id of [IMG, 'a', 'a:b']) await images.createImage({id});
    await images.putCodeArtifact('a', artifact('b:c'));
    await images.putCodeArtifact('a:b', artifact('c'));
    await createProject({images, imageId: IMG, projectId: 'colliding', name: 'colliding'});
    await addProjectMember({images, imageId: IMG, projectId: 'colliding', key: 'one', role: 'source', target: objectRef('a', 'b:c')});
    await addProjectMember({images, imageId: IMG, projectId: 'colliding', key: 'two', role: 'source', target: objectRef('a:b', 'c')});
  });
});

test('a member added while the export is being authorized is neither read nor exported', async () => {
  await withFixture(async (runtime) => {
    // A concurrent writer adds a member, whose target the caller holds no grant on, right after
    // the member targets of the observed descriptor have been demanded.
    let added = false;
    const seen = observe(runtime, ALL_GRANTS, async (demand) => {
      if (added || demand.resource !== ROUNDS[1].at(-1).resource) return;
      added = true;
      await addProjectMember({
        images: runtime.images, imageId: IMG, projectId: PROJECT, key: 'code/late', role: 'source', target: objectRef(IMG, 'late'),
      });
    });
    const exported = await exportWith(seen);
    assert.equal(added, true, 'the concurrent writer ran');
    seen.assertEveryReadWasDemanded();
    assert.deepEqual(seen.rounds(), ROUNDS, 'the export follows the descriptor it authorized');
    assert.ok(!JSON.stringify(exported).includes('content-of-late'), 'the late member is not exported');
  });
});

test('a reference added to an observed record during authorization is neither read nor exported', async () => {
  await withFixture(async (runtime) => {
    // `config` is read in the round of member targets. While the next round is being demanded, a
    // concurrent writer points it at `sneak`, which the caller holds no grant on.
    let changed = false;
    const seen = observe(runtime, ALL_GRANTS, async (demand) => {
      if (changed || demand.resource !== ROUNDS[2].at(-1).resource) return;
      changed = true;
      const current = await runtime.images.getObject(IMG, 'config');
      await runtime.images.putObject(IMG, {
        id: 'config',
        shape: current.shape,
        slots: {...current.slots, label: textValue('content-of-changed-config'), peer: objectRef(IMG, 'sneak')},
      }, {expectedVersion: current._version});
    });
    const exported = await exportWith(seen);
    assert.equal(changed, true, 'the concurrent writer ran');
    seen.assertEveryReadWasDemanded();
    assert.deepEqual(seen.rounds(), ROUNDS, 'the export follows the records it authorized');
    const text = JSON.stringify(exported);
    assert.ok(text.includes('content-of-config') && !text.includes('content-of-changed-config'), 'the observed record is exported');
    assert.ok(!text.includes('content-of-sneak'), 'the added reference is not exported');
    assert.ok(!seen.recordReads().some((event) => event.objectId === 'sneak'), 'the added reference is not read');
  });
});

test('a referenced record that does not exist is demanded like any other, so refusal says nothing about existence', async () => {
  const seedDangling = async (images) => {
    await images.createImage({id: IMG});
    await images.putCodeArtifact(IMG, artifact('ghost'));
    await images.putCodeArtifact(IMG, artifact('holder', {dependencies: [{role: 'component:ghost', artifact: objectRef(IMG, 'ghost')}]}));
    await createProject({images, imageId: IMG, projectId: 'dangling', name: 'dangling'});
    await addProjectMember({images, imageId: IMG, projectId: 'dangling', key: 'code/holder', role: 'source', target: objectRef(IMG, 'holder')});
    // The dependency is removed afterwards; the reference to it stays.
    await images.sweepRecords(IMG, ['ghost']);
  };
  await withFixture(async (runtime) => {
    const project = read(IMG, projectObjectId('dangling'));
    // Without the grant: the same refusal as for a record that exists, and no read of it.
    const refused = observe(runtime, [project, read(IMG, 'holder')]);
    await assert.rejects(exportWith(refused, 'dangling'), (error) => {
      assert.equal(error.name, 'AuthorityError', `${error.name}: ${error.message}`);
      assert.deepEqual({operation: error.operation, resource: error.resource}, read(IMG, 'ghost'));
      return true;
    });
    assert.ok(!refused.recordReads().some((event) => event.objectId === 'ghost'));
    // With the grant: the export fails on the missing record, after demanding it.
    const granted = observe(runtime, [project, read(IMG, 'holder'), read(IMG, 'ghost')]);
    await assert.rejects(exportWith(granted, 'dangling'), (error) => error.name !== 'AuthorityError');
    assert.deepEqual(granted.rounds(), [[project], [read(IMG, 'holder')], [read(IMG, 'ghost')]]);
    granted.assertEveryReadWasDemanded('dangling');
  }, seedDangling);
});

test('the unauthorised export validates its arguments before it reads anything', async () => {
  await withFixture(async (runtime) => {
    for (const bad of [{manifestPath: '../escape.json'}, {gitDependencies: 'not-a-list'}]) {
      const seen = observe(runtime, []);
      // A Project that does not exist: the argument error must win, with no read at all.
      await assert.rejects(
        exportProjectFileProjection({images: seen.images, imageId: IMG, projectId: 'no-such-project', ...bad}),
        {name: 'ProjectFileProjectionError'},
      );
      assert.deepEqual(seen.events, []);
    }
  });
});
