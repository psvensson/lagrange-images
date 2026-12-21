import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {history} from '../src/image/storage-layout.js';
import {migrateImageObjectsToShape} from '../src/object/migration.js';
import {
  addProjectMember,
  createProject,
  projectMemberObjectId,
  projectObjectId,
  readProjectDescriptor,
} from '../src/project/working-state.js';
import {
  createRuntime,
  ensureClassFromDeclaration,
  evaluateSymmetricSmalltalkBlock,
  evolveSmalltalkClassShape,
  installSymmetricSmalltalkStandardImage,
  publishSmalltalkClassGlobals,
} from '../src/runtime.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {historyDifferences, rawState} from './support/held-transaction-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Counterexamples for proposed ADR 0116 steps I1-I3, from the independent reviews of 856da75 and
// e5d2e11 (bead lagrange-images-inkr). Each of these operations writes several records in several
// transactions, so stating each record's version, the "one-line fix", would refuse the lost
// update and still leave, or show, a partial result. docs/domain-agent-rules.md:474: a change
// that spans several records commits as one conditional publication or not at all. Red on main.
//
// Every pause is at a point that exists before and after a repair: right after one of the
// operation's own decision reads, or at the entry of each transaction it runs. A pause at one of
// its writes would vanish with the repair and prove nothing.
//
//  M1 addProjectMember of k1, paused after it read the Project, while k2 is added in full: k1 is
//     refused as stale and leaves nothing. Today it has already written its member when refused.
//  M2 a member record that exists but is not linked (seeded): adding its key links it. Today the
//     existing-member path answers ok and never links it.
//  M3 migrateImageObjectsToShape: a reader at each of its transactions sees o1 and o2 on one
//     Shape, and there is one transaction, run once; and with a change to o2 committed after the migration listed the objects, the
//     migration is refused as stale and leaves nothing.
//  M4 evolveSmalltalkClassShape over a class with an instance and a subclass with an instance:
//     a reader at each of its transactions sees nothing of the evolution, and there is one
//     transaction, run once; and with a change to the
//     metaclass committed after the evolution read the class, the evolution is refused as stale
//     and leaves nothing. The unit is the whole evolution: class, metaclass, instance Shapes,
//     subclass registries, instances and subclasses.

const IMAGE = 'partial';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const ref = (id) => objectRef(IMAGE, id);
const settle = (promise) => promise.then((value) => ({ok: true, value}), (error) => ({ok: false, error}));
const said = (outcome) => (outcome?.ok ? 'ok' : `${outcome?.error?.name}: ${outcome?.error?.message}`);

function assertStale(outcome, expectedRevision, actualRevision, label) {
  assert.equal(outcome.ok, false, `${label} was told ok`);
  assert.equal(outcome.error?.name, 'StreamRevisionConflictError', `${label}: ${said(outcome)}`);
  assert.deepEqual([outcome.error.stream, outcome.error.expectedRevision, outcome.error.actualRevision],
    [history(IMAGE), expectedRevision, actualRevision], `${label}: ${said(outcome)}`);
}

// A view of `images` that is the service itself, except that the first call of `method` for which
// `when(args)` holds runs `meanwhile` to completion once the call has answered.
function pausedAfter(images, {method, when, meanwhile}) {
  const pause = {seen: false, meanwhile: null};
  const view = new Proxy(images, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property !== method) return value.bind(target);
      return async (...args) => {
        const answer = await value.apply(target, args);
        if (!pause.seen && when(args)) {
          pause.seen = true;
          pause.meanwhile = await meanwhile();
        }
        return answer;
      };
    },
  });
  return {view, pause};
}

// A backend that, while `state.watch` is set, awaits it at the entry of every transaction() it is
// given, before the transaction starts, and counts those entries and every run of their work.
function entryWatched(inner) {
  const state = {watch: null, entries: 0, attempts: 0};
  const backend = new Proxy(inner, {
    get(target, property) {
      if (property === 'transaction') {
        return async (work, options) => {
          if (!state.watch) return await target.transaction(work, options);
          state.entries += 1;
          await state.watch();
          return await target.transaction((candidate) => {
            state.attempts += 1;
            return work(candidate);
          }, options);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {backend, state};
}

async function withService(create, body) {
  const {backend, state} = entryWatched(create());
  await backend.start();
  try {
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    return await body({backend, images, state});
  } finally {
    await backend.stop();
  }
}

for (const [backendName, create] of BACKENDS) {
  const add = (on, key, target) => addProjectMember({images: on, imageId: IMAGE, projectId: 'p', key, role: 'source', target: ref(target)});
  const linkedKeys = async (images) => (await readProjectDescriptor({images, imageId: IMAGE, projectId: 'p'})).members.map(({key}) => key).sort();
  async function projectWithTargets(images) {
    await createProject({images, imageId: IMAGE, projectId: 'p', name: 'p'});
    await images.putShape(IMAGE, {id: 'target-shape', slots: []});
    await images.putObject(IMAGE, {id: 't1', shape: ref('target-shape'), slots: {}});
    await images.putObject(IMAGE, {id: 't2', shape: ref('target-shape'), slots: {}});
  }

  test(`M1 ${backendName}: addProjectMember of k1, paused after reading the Project while k2 is added in full, is refused as stale and leaves nothing`, async () => {
    await withService(create, async ({backend, images}) => {
      await projectWithTargets(images);
      const frontier = await images.frontier(IMAGE);
      let afterB = null;
      const {view, pause} = pausedAfter(images, {
        method: 'getObject',
        when: ([imageId, objectId]) => imageId === IMAGE && objectId === projectObjectId('p'),
        meanwhile: async () => {
          const outcome = await settle(add(images, 'k2', 't2'));
          afterB = await rawState(backend, IMAGE);
          return outcome;
        },
      });
      const a = await settle(add(view, 'k1', 't1'));
      assert.equal(pause.meanwhile?.ok, true, `adding k2: ${said(pause.meanwhile)}`);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      const keys = await linkedKeys(images);
      const memberK1 = (await images.getObject(IMAGE, projectMemberObjectId('p', 'k1'))) ? 'stored' : 'absent';
      assert.deepEqual(await rawState(backend, IMAGE), afterB,
        `adding k1 (${said(a)}) changed stored state after k2 was added: member k1 ${memberK1}, linked keys ${keys}`);
      assertStale(a, frontier, afterB.head, 'adding k1');
    });
  });

  test(`M2 ${backendName}: adding the key of a stored but unlinked member links it`, async () => {
    await withService(create, async ({images}) => {
      await projectWithTargets(images);
      await add(images, 'k1', 't1');
      // The orphan, seeded: the member stays, and the Project's link to it is dropped.
      const project = await images.getObject(IMAGE, projectObjectId('p'));
      const memberId = projectMemberObjectId('p', 'k1');
      await images.putObject(IMAGE, {id: project.id, shape: project.shape, behavior: null, slots: project.slots,
        indexed: project.indexed.filter((entry) => entry?.objectId !== memberId), metadata: project.metadata},
      {expectedVersion: project._version});
      assert.ok(await images.getObject(IMAGE, memberId));
      assert.deepEqual(await linkedKeys(images), []);
      const again = await settle(add(images, 'k1', 't1'));
      assert.deepEqual(await linkedKeys(images), ['k1'], `adding k1 again: ${said(again)}`);
      assert.equal(again.ok, true, said(again));
    });
  });

  async function twoObjectsOnFrom(images) {
    await images.putShape(IMAGE, {id: 'from', slots: [{id: 'n', name: 'n'}]});
    await images.putShape(IMAGE, {id: 'to', slots: [{id: 'n', name: 'n'}]});
    for (const id of ['o1', 'o2']) await images.putObject(IMAGE, {id, shape: ref('from'), slots: {n: integerValue(1)}});
  }
  const migrate = (on) => migrateImageObjectsToShape({images: on, imageId: IMAGE, fromShapeId: 'from', toShapeId: 'to'});

  test(`M3 ${backendName}: a reader at each transaction of migrateImageObjectsToShape sees o1 and o2 on one Shape`, async () => {
    await withService(create, async ({images, state}) => {
      await twoObjectsOnFrom(images);
      const seen = [];
      state.watch = async () => {
        seen.push(await Promise.all(['o1', 'o2'].map(async (id) => (await images.getObject(IMAGE, id)).shape.objectId)));
      };
      const migration = await settle(migrate(images));
      state.watch = null;
      assert.equal(migration.ok, true, said(migration));
      assert.deepEqual(seen.filter(([o1, o2]) => o1 !== o2), [], `readers at the migration's ${state.entries} transactions saw ${JSON.stringify(seen)}`);
      assert.deepEqual(await Promise.all(['o1', 'o2'].map(async (id) => (await images.getObject(IMAGE, id)).shape.objectId)), ['to', 'to']);
      // An acceptance gate needs the count, not only the reader: one transaction, run once.
      assert.deepEqual([state.entries, state.attempts], [1, 1], 'the migration did not commit in one transaction run once');
    });
  });

  test(`M3 ${backendName}: migrateImageObjectsToShape, with a change to o2 committed after it listed the objects, is refused as stale and leaves nothing`, async () => {
    await withService(create, async ({backend, images}) => {
      await twoObjectsOnFrom(images);
      const frontier = await images.frontier(IMAGE);
      let afterChange = null;
      const {view, pause} = pausedAfter(images, {
        method: 'listObjects',
        when: ([imageId]) => imageId === IMAGE,
        meanwhile: async () => {
          const current = await images.getObject(IMAGE, 'o2');
          const outcome = await settle(images.putObject(IMAGE, {id: 'o2', shape: ref('from'), slots: {n: integerValue(42)}}, {expectedVersion: current._version}));
          afterChange = await rawState(backend, IMAGE);
          return outcome;
        },
      });
      const migration = await settle(migrate(view));
      assert.ok(pause.seen, `the migration never listed the objects: ${said(migration)}`);
      assert.equal(pause.meanwhile?.ok, true, `the change to o2: ${said(pause.meanwhile)}`);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      assert.deepEqual(await rawState(backend, IMAGE), afterChange,
        `the migration (${said(migration)}) changed stored state after o2 changed: o2 n=${(await images.getObject(IMAGE, 'o2')).slots.n.value}`);
      assertStale(migration, frontier, afterChange.head, 'the migration');
    });
  });

  // M4: Vec2 (x y) with an instance, and its subclass Vec3 (w) with an instance. The evolution
  // adds z to Vec2, with provenance, so it also rewrites the metaclass, the subclass registries,
  // the instances and Vec3.
  async function withClasses(body) {
    const {backend, state} = entryWatched(create());
    const runtime = await createRuntime({backend: {instance: backend}});
    try {
      const {images, compilation} = runtime;
      await images.createImage({id: IMAGE, name: 'partial class'});
      await installSymmetricSmalltalkStandardImage({images, compilation, imageId: IMAGE});
      const vec2 = await ensureClassFromDeclaration({images, imageId: IMAGE, name: 'Vec2', instanceVariables: ['x', 'y']});
      const vec3 = await ensureClassFromDeclaration({images, imageId: IMAGE, name: 'Vec3', superclassRef: vec2.classRef, instanceVariables: ['w']});
      await publishSmalltalkClassGlobals({images, imageId: IMAGE, names: ['Vec2', 'Vec3']});
      const instances = {
        Vec2: await evaluateSymmetricSmalltalkBlock({runtime, imageId: IMAGE, source: '[ Vec2 new ]'}),
        Vec3: await evaluateSymmetricSmalltalkBlock({runtime, imageId: IMAGE, source: '[ Vec3 new ]'}),
      };
      const classes = {Vec2: vec2.classRef.objectId, Vec3: vec3.classRef.objectId};
      // What a reader sees of the unit: each class's instance Shape, and its instance's Shape.
      const view = async () => {
        const seen = {};
        for (const name of ['Vec2', 'Vec3']) {
          seen[name] = {
            classShape: (await images.getObject(IMAGE, classes[name])).slots['behavior-instance-shape'].objectId,
            instanceShape: (await images.getObject(IMAGE, instances[name].objectId)).shape.objectId,
          };
        }
        return seen;
      };
      const evolve = (on) => evolveSmalltalkClassShape({images: on, imageId: IMAGE, classRef: vec2.classRef,
        instanceVariables: ['x', 'y', 'z'], provenance: {source: 'evolution'}});
      return await body({backend, state, images, classes, view, evolve});
    } finally {
      await backend.stop();
    }
  }

  test(`M4 ${backendName}: a reader at each transaction of evolveSmalltalkClassShape sees nothing of the evolution`, async () => {
    await withClasses(async ({state, view, evolve, images}) => {
      const before = await view();
      const seen = [];
      state.watch = async () => { seen.push(await view()); };
      const evolution = await settle(evolve(images));
      state.watch = null;
      assert.equal(evolution.ok, true, said(evolution));
      const after = await view();
      for (const name of ['Vec2', 'Vec3']) {
        assert.equal(after[name].classShape, after[name].instanceShape, `${name} after the evolution`);
        assert.notEqual(after[name].classShape, before[name].classShape, `${name} was not evolved`);
      }
      const partial = seen.findIndex((entry) => JSON.stringify(entry) !== JSON.stringify(before));
      assert.equal(partial, -1, `of ${state.entries} transactions, the reader at number ${partial + 1} saw part of the evolution: ${JSON.stringify(seen[partial])}`);
      assert.deepEqual([state.entries, state.attempts], [1, 1], 'the evolution did not commit in one transaction run once');
    });
  });

  test(`M4 ${backendName}: evolveSmalltalkClassShape, with a change to the metaclass committed after it read the class, is refused as stale and leaves nothing`, async () => {
    await withClasses(async ({backend, images, classes, evolve}) => {
      const metaclassId = (await images.getObject(IMAGE, classes.Vec2)).behavior.objectId;
      const frontier = await images.frontier(IMAGE);
      let afterChange = null;
      const {view, pause} = pausedAfter(images, {
        method: 'getObject',
        when: ([imageId, objectId]) => imageId === IMAGE && objectId === classes.Vec2,
        meanwhile: async () => {
          const metaclass = await images.getObject(IMAGE, metaclassId);
          const outcome = await settle(images.putObject(IMAGE, {id: metaclass.id, shape: metaclass.shape, behavior: metaclass.behavior,
            slots: metaclass.slots, ...(metaclass.indexed ? {indexed: metaclass.indexed} : {}),
            metadata: {...metaclass.metadata, provenance: {source: 'competing'}}}, {expectedVersion: metaclass._version}));
          afterChange = await rawState(backend, IMAGE);
          return outcome;
        },
      });
      const evolution = await settle(evolve(view));
      assert.ok(pause.seen, `the evolution never read the class: ${said(evolution)}`);
      assert.equal(pause.meanwhile?.ok, true, `the change to the metaclass: ${said(pause.meanwhile)}`);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      const changed = afterChange && (await rawState(backend, IMAGE)).events.length - afterChange.events.length;
      assert.deepEqual(await rawState(backend, IMAGE), afterChange,
        `the evolution (${said(evolution)}) changed stored state after the metaclass changed: ${changed} more event(s)`);
      assertStale(evolution, frontier, afterChange.head, 'the evolution');
    });
  });
}
