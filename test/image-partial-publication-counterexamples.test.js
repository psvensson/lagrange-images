import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {ImageService} from '../src/image/graph-image-service.js';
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

// Counterexamples for proposed ADR 0116 steps I1-I3, from the independent review of 856da75
// (bead lagrange-images-inkr). Each of these operations writes several records in several
// transactions, so stating each record's version, the "one-line fix", would refuse the lost
// update and still leave, or show, a partial result. docs/domain-agent-rules.md:474: a change
// that spans several records commits as one conditional publication or not at all. Red on main.
//
//  M1 addProjectMember of two different keys: the refused call has already written its member.
//  M2 that orphan member is never linked: a later addProjectMember of its key answers ok.
//  M3 migrateImageObjectsToShape: between two of its writes a reader sees some objects migrated
//     and others not, and a change to a later object is replaced.
//  M4 evolveSmalltalkClassShape: between its class and metaclass writes a reader sees the class
//     naming its new Shape while the instances are on the old one, and a change to the
//     metaclass is replaced.

const IMAGE = 'partial';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const ref = (id) => objectRef(IMAGE, id);
const settle = (promise) => promise.then((value) => ({ok: true, value}), (error) => ({ok: false, error}));
const said = (outcome) => (outcome?.ok ? 'ok' : `${outcome?.error?.name}: ${outcome?.error?.message}`);

// A view of `images` that is the service itself, except that the first call of `method` for which
// `when(args)` holds runs `meanwhile` to completion first, after the call has read (`after: true`)
// or before the call is made (`after: false`).
function pausedView(images, {method, when, after, meanwhile}) {
  const pause = {seen: false, meanwhile: null};
  const view = new Proxy(images, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property !== method) return value.bind(target);
      return async (...args) => {
        const hit = !pause.seen && when(args);
        if (hit) pause.seen = true;
        if (hit && !after) pause.meanwhile = await meanwhile();
        const answer = await value.apply(target, args);
        if (hit && after) pause.meanwhile = await meanwhile();
        return answer;
      };
    },
  });
  return {view, pause};
}

async function withService(create, body) {
  const backend = create();
  await backend.start();
  try {
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    return await body({backend, images});
  } finally {
    await backend.stop();
  }
}

for (const [backendName, create] of BACKENDS) {
  // M1/M2: A adds member k1, B adds member k2, to the same Project. A is paused right after it read
  // the Project; B commits in full.
  async function raceTwoKeys({backend, images}) {
    await createProject({images, imageId: IMAGE, projectId: 'p', name: 'p'});
    await images.putShape(IMAGE, {id: 'target-shape', slots: []});
    await images.putObject(IMAGE, {id: 't1', shape: ref('target-shape'), slots: {}});
    await images.putObject(IMAGE, {id: 't2', shape: ref('target-shape'), slots: {}});
    const add = (on, key, target) => addProjectMember({images: on, imageId: IMAGE, projectId: 'p', key, role: 'source', target: ref(target)});
    let afterB = null;
    const {view, pause} = pausedView(images, {
      method: 'getObject', after: true,
      when: ([imageId, objectId]) => imageId === IMAGE && objectId === projectObjectId('p'),
      meanwhile: async () => {
        const outcome = await settle(add(images, 'k2', 't2'));
        afterB = await rawState(backend, IMAGE);
        return outcome;
      },
    });
    const a = await settle(add(view, 'k1', 't1'));
    return {a, b: pause.meanwhile, afterB, add};
  }

  test(`M1 ${backendName}: addProjectMember of k1, paused after reading the Project while k2 is added, either links k1 or writes nothing`, async () => {
    await withService(create, async ({backend, images}) => {
      const {a, b, afterB} = await raceTwoKeys({backend, images});
      assert.equal(b?.ok, true, `adding k2: ${said(b)}`);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      const keys = (await readProjectDescriptor({images, imageId: IMAGE, projectId: 'p'})).members.map(({key}) => key).sort();
      if (a.ok) {
        assert.deepEqual(keys, ['k1', 'k2']);
      } else {
        assert.deepEqual(await rawState(backend, IMAGE), afterB,
          `adding k1 was refused (${said(a)}) after it had written: member k1 is ${
            (await images.getObject(IMAGE, projectMemberObjectId('p', 'k1'))) ? 'stored' : 'absent'}, linked keys ${keys}`);
      }
    });
  });

  test(`M2 ${backendName}: after a refused addProjectMember left member k1 unlinked, adding k1 again links it`, async () => {
    await withService(create, async ({backend, images}) => {
      const {a, add} = await raceTwoKeys({backend, images});
      assert.equal(a.ok, false, `this case needs the refusal of M1: adding k1 was ${said(a)}`);
      const again = await settle(add(images, 'k1', 't1'));
      const keys = (await readProjectDescriptor({images, imageId: IMAGE, projectId: 'p'})).members.map(({key}) => key).sort();
      assert.deepEqual(keys, ['k1', 'k2'], `adding k1 again: ${said(again)}, linked keys ${keys}`);
    });
  });

  // M3: two objects on Shape `from`. The migration is paused before its write of o2, after its
  // write of o1; meanwhile a reader looks, and a stated-version change to o2 commits.
  test(`M3 ${backendName}: migrateImageObjectsToShape shows no partial migration, and does not replace a change to a later object`, async () => {
    await withService(create, async ({backend, images}) => {
      await images.putShape(IMAGE, {id: 'from', slots: [{id: 'n', name: 'n'}]});
      await images.putShape(IMAGE, {id: 'to', slots: [{id: 'n', name: 'n'}]});
      for (const id of ['o1', 'o2']) await images.putObject(IMAGE, {id, shape: ref('from'), slots: {n: integerValue(1)}});
      let seen = null;
      const {view, pause} = pausedView(images, {
        method: 'putObject', after: false,
        when: ([imageId, record]) => imageId === IMAGE && record?.id === 'o2',
        meanwhile: async () => {
          seen = Object.fromEntries(await Promise.all(['o1', 'o2'].map(async (id) => [id, (await images.getObject(IMAGE, id)).shape.objectId])));
          const current = await images.getObject(IMAGE, 'o2');
          return settle(images.putObject(IMAGE, {id: 'o2', shape: ref('from'), slots: {n: integerValue(42)}}, {expectedVersion: current._version}));
        },
      });
      const migration = await settle(migrateImageObjectsToShape({images: view, imageId: IMAGE, fromShapeId: 'from', toShapeId: 'to'}));
      assert.ok(pause.seen, 'the migration never wrote o2');
      assert.equal(pause.meanwhile?.ok, true, `the change to o2: ${said(pause.meanwhile)}`);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      const problems = [];
      if (seen.o1 !== seen.o2) problems.push(`a reader between two writes of the migration saw o1 on ${seen.o1} and o2 on ${seen.o2}`);
      if ((await images.getObject(IMAGE, 'o2')).slots.n.value !== 42n) {
        problems.push(`the change to o2 committed during the migration was replaced (migration: ${said(migration)})`);
      }
      assert.deepEqual(problems, []);
    });
  });

  // M4: a class with an instance. The evolution (new instance variable, with provenance, so it
  // also rewrites the metaclass) is paused before its write of the metaclass; meanwhile a reader
  // looks, and a stated-version change to the metaclass commits.
  test(`M4 ${backendName}: evolveSmalltalkClassShape shows no partial class change, and does not replace a change to its metaclass`, async () => {
    const backend = create();
    const runtime = await createRuntime({backend: {instance: backend}});
    try {
      const {images, compilation} = runtime;
      await images.createImage({id: IMAGE, name: 'partial class'});
      await installSymmetricSmalltalkStandardImage({images, compilation, imageId: IMAGE});
      const vec = await ensureClassFromDeclaration({images, imageId: IMAGE, name: 'Vec2', instanceVariables: ['x', 'y']});
      await publishSmalltalkClassGlobals({images, imageId: IMAGE, names: ['Vec2']});
      const instance = await evaluateSymmetricSmalltalkBlock({runtime, imageId: IMAGE, source: '[ Vec2 new ]'});
      const classId = vec.classRef.objectId;
      const metaclassId = (await images.getObject(IMAGE, classId)).behavior.objectId;
      let seen = null;
      const {view, pause} = pausedView(images, {
        method: 'putObject', after: false,
        when: ([imageId, record]) => imageId === IMAGE && record?.id === metaclassId,
        meanwhile: async () => {
          const classShape = (await images.getObject(IMAGE, classId)).slots['behavior-instance-shape'].objectId;
          const instanceShape = (await images.getObject(IMAGE, instance.objectId)).shape.objectId;
          seen = {classShape, instanceShape};
          const metaclass = await images.getObject(IMAGE, metaclassId);
          return settle(images.putObject(IMAGE, {id: metaclass.id, shape: metaclass.shape, behavior: metaclass.behavior,
            slots: metaclass.slots, ...(metaclass.indexed ? {indexed: metaclass.indexed} : {}),
            metadata: {...metaclass.metadata, provenance: {source: 'competing'}}}, {expectedVersion: metaclass._version}));
        },
      });
      const evolution = await settle(evolveSmalltalkClassShape({images: view, imageId: IMAGE, classRef: vec.classRef,
        instanceVariables: ['x', 'y', 'z'], provenance: {source: 'evolution'}}));
      assert.ok(pause.seen, `the evolution never wrote the metaclass: ${said(evolution)}`);
      assert.equal(pause.meanwhile?.ok, true, `the change to the metaclass: ${said(pause.meanwhile)}`);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      const problems = [];
      const short = (id) => (id.length > 40 ? `${id.slice(0, 40)}...` : id);
      if (seen.classShape !== seen.instanceShape) {
        problems.push(`a reader between two writes of the evolution saw the class naming ${short(seen.classShape)} and its instance on ${short(seen.instanceShape)}`);
      }
      if ((await images.getObject(IMAGE, metaclassId)).metadata.provenance?.source !== 'competing') {
        problems.push(`the change to the metaclass committed during the evolution was replaced (evolution: ${said(evolution)})`);
      }
      assert.deepEqual(problems, []);
    } finally {
      await backend.stop();
    }
  });
}
