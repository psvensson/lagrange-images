import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {collectUnreachableImageRecords, planImageGarbageCollection} from '../src/graph/reachability.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {records} from '../src/image/storage-layout.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {danglingReferences, heldTransactionBackend, historyDifferences, interleave, rawState} from './support/held-transaction-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Counterexamples for proposed ADR 0116, from the independent review of 856da75 (beads
// lagrange-images-ft9p, lagrange-images-cp48). Each states a property a repair would have to
// keep, and is red on main where the current code breaks it. They decide what to propose; they
// are not a repair.
//
//  R  A removal can leave a surviving record naming what it removed: nothing checks the
//     survivors, so the frontier would serialize an unsafe removal just as well as a safe one.
//     R3 falsifies the narrowing in 856da75's Decision 4.
//  K  A write can replace a live record with one of another kind, so a checked position names
//     the wrong kind of record.
//  P  Reusing the publication for a stale collection plan: its root refusal comes before its
//     frontier comparison.
//  O  The collector's read order: a change committed during planning, after any one of its reads.

const IMAGE = 'cx';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const ref = (id) => objectRef(IMAGE, id);
const settle = (promise) => promise.then((value) => ({ok: true, value}), (error) => ({ok: false, error}));
const said = (outcome) => (outcome.ok ? 'ok' : `${outcome.error?.name}: ${outcome.error?.message}`);

// Root r0 (Shape `shape`) names u in its `next` slot; u has Shape s2. `a` (Shape `shape`) and
// Shape s3 are live and unreachable.
async function withImage(create, body) {
  const inner = create();
  await inner.start();
  try {
    const backend = heldTransactionBackend(inner);
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}, {id: 'next', name: 'next'}]});
    await images.putShape(IMAGE, {id: 's2', slots: [{id: 'n', name: 'n'}]});
    await images.putShape(IMAGE, {id: 's3', slots: [{id: 'n', name: 'n'}]});
    await images.putObject(IMAGE, {id: 'u', shape: ref('s2'), slots: {n: integerValue(1)}});
    await images.putObject(IMAGE, {id: 'a', shape: ref('shape'), slots: {n: integerValue(1), next: integerValue(0)}});
    await images.putObject(IMAGE, {id: 'r0', shape: ref('shape'), slots: {n: integerValue(0), next: ref('u')}});
    await images.setRoot(IMAGE, 'r0');
    const version = async (id) => (await backend.get(records(IMAGE), id))._version;
    assert.deepEqual(await danglingReferences(backend, IMAGE), []);
    return await body({backend, images, version});
  } finally {
    await inner.stop();
  }
}

for (const [backendName, create] of BACKENDS) {
  // R1, in sequence: sweepRecords removes a Shape a live, reachable Object still names.
  test(`R1 ${backendName}: sweepRecords([s2]) while u, reachable, has Shape s2: the removal is refused`, async () => {
    await withImage(create, async ({backend, images}) => {
      const outcome = await settle(images.sweepRecords(IMAGE, ['s2']));
      assert.deepEqual(await danglingReferences(backend, IMAGE), [], `sweepRecords([s2]): ${said(outcome)}`);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });

  // R2, in sequence: the same removal through the frontier publication, at the right version and
  // frontier. Its staging checks only the records it names (graph-image-service.js:600-665).
  test(`R2 ${backendName}: publishRecordChangesAtFrontier removing s2 at its version: the removal is refused`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const outcome = await settle(images.publishRecordChangesAtFrontier(IMAGE,
        [{remove: 's2', expectedVersion: await version('s2')}], await images.frontier(IMAGE)));
      assert.deepEqual(await danglingReferences(backend, IMAGE), [], `publication removing s2: ${said(outcome)}`);
    });
  });

  // R3: an update of u at its stated version that keeps its Shape s2, with sweepRecords([s2])
  // committed between its checks and its commit. u's version does not change, so the update's own
  // version does not cover its Shape. 856da75 claimed it did (Decision 4).
  test(`R3 ${backendName}: an update of u keeping Shape s2, with sweepRecords([s2]) committed between its checks and its commit`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const expectedVersion = await version('u');
      const outcome = await interleave(backend, {imageId: IMAGE,
        held: () => images.putObject(IMAGE, {id: 'u', shape: ref('s2'), slots: {n: integerValue(2)}}, {expectedVersion}),
        other: () => images.sweepRecords(IMAGE, ['s2'])});
      assert.equal(outcome.heldReachedTransaction, true);
      assert.deepEqual(await danglingReferences(backend, IMAGE), [],
        `update of u: ${said(outcome.held)}; sweepRecords([s2]): ${said(outcome.other)}`);
    });
  });

  // R4, controls that hold today: one publication that removes s2 and moves u to Shape s3, and
  // one that removes u and s2 and drops the root's edge to u. The final overlay names nothing
  // removed.
  test(`R4 control ${backendName}: removing s2 while retargeting u to s3, in one publication, leaves nothing dangling`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      await images.publishRecordChangesAtFrontier(IMAGE, [
        {remove: 's2', expectedVersion: await version('s2')},
        {update: {kind: 'object', id: 'u', shape: ref('s3'), slots: {n: integerValue(1)}}, expectedVersion: await version('u')},
      ], await images.frontier(IMAGE));
      assert.deepEqual(await danglingReferences(backend, IMAGE), []);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });

  test(`R4 control ${backendName}: removing u and s2 while dropping the root's edge, in one publication, leaves nothing dangling`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      await images.publishRecordChangesAtFrontier(IMAGE, [
        {remove: 'u', expectedVersion: await version('u')},
        {remove: 's2', expectedVersion: await version('s2')},
        {update: {kind: 'object', id: 'r0', shape: ref('shape'), slots: {n: integerValue(0), next: integerValue(0)}}, expectedVersion: await version('r0')},
      ], await images.frontier(IMAGE));
      assert.deepEqual(await danglingReferences(backend, IMAGE), []);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });

  // K: an Object written at the id of the live Shape s2, with another valid Shape. u's Shape
  // position then names an Object.
  const shapeAsObject = {id: 's2', shape: ref('shape'), slots: {n: integerValue(9), next: integerValue(0)}};
  const KIND_WRITES = {
    'putObject without a stated version': ({images}) => images.putObject(IMAGE, shapeAsObject),
    'putObject at the Shape\'s version': async ({images, version}) => images.putObject(IMAGE, shapeAsObject, {expectedVersion: await version('s2')}),
    'putObjects at the Shape\'s version': async ({images, version}) => images.putObjects(IMAGE, [shapeAsObject], {expectedVersion: await version('s2')}),
  };
  for (const [name, write] of Object.entries(KIND_WRITES)) {
    test(`K ${backendName}: ${name} over the live Shape s2 is refused`, async () => {
      await withImage(create, async (context) => {
        const outcome = await settle(Promise.resolve().then(() => write(context)));
        assert.deepEqual(await danglingReferences(context.backend, IMAGE), [], `${name}: ${said(outcome)}`);
        assert.equal(outcome.ok, false, `${name} replaced a Shape with an Object and was told ok`);
      });
    });
  }

  // K control, which holds today: the mixed publication refuses an update that changes the kind
  // (graph-image-service.js:632).
  test(`K control ${backendName}: a publication updating the Shape s2 to an Object is refused`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      await assert.rejects(images.publishRecordChangesAtFrontier(IMAGE,
        [{update: {kind: 'object', ...shapeAsObject}, expectedVersion: await version('s2')}], await images.frontier(IMAGE)),
      /record already exists with another kind/);
      assert.deepEqual(await danglingReferences(backend, IMAGE), []);
    });
  });

  // P: a collection plan, then setRoot to `a`, which the plan found unreachable. Published as it
  // stands, at the plan's frontier and at the versions read with it, the stale plan must be
  // refused as stale (the frontier moved). The publication refuses it as a request to sweep the
  // root instead, because that check (graph-image-service.js:574) precedes the frontier
  // comparison (:672).
  test(`P ${backendName}: a stale collection plan published at its frontier is refused as stale, not as a root removal`, async () => {
    await withImage(create, async ({images, version}) => {
      const plan = await planImageGarbageCollection({images, imageId: IMAGE});
      assert.ok(plan.sweptIds.includes('a'), `plan: ${plan.sweptIds}`);
      const removals = [];
      for (const id of plan.sweptIds) removals.push({remove: id, expectedVersion: await version(id)});
      await images.setRoot(IMAGE, 'a');
      const outcome = await settle(images.publishRecordChangesAtFrontier(IMAGE, removals, plan.frontier));
      assert.equal(outcome.ok, false);
      assert.equal(outcome.error?.name, 'StreamRevisionConflictError', said(outcome));
    });
  });

  // O: the collector's read order. Each case lets planning go on after one of its reads only once
  // another writer has committed a change through the original service: the root moved to `a`,
  // or an edge from the root to `a`. A held transaction cannot test this; the pause is at the read.
  // The assertions are in order of what they establish:
  //  - nothing dangles: safety, which the current code breaks only where no later read of the
  //    plan sees the change (an edge after listRecords());
  //  - the collection is refused as stale, StreamRevisionConflictError, and removes nothing: what
  //    step S1 must give for a change after ANY read, since it reads the frontier before all of
  //    them. Today a moved root is refused only by sweepRecords' root check, as a TypeError, and a
  //    change a later read saw is collected around, which is safe.
  const PLAN_READS = ['getImage', 'frontier', 'listRecords'];
  const CHANGES = {
    'setRoot to a': ({images}) => images.setRoot(IMAGE, 'a'),
    'an edge from the root to a': async ({images, version}) => images.putObject(IMAGE,
      {id: 'r0', shape: ref('shape'), slots: {n: integerValue(0), next: ref('a')}}, {expectedVersion: await version('r0')}),
  };
  for (const read of PLAN_READS) {
    for (const [changeName, change] of Object.entries(CHANGES)) {
      test(`O ${backendName}: collectUnreachableImageRecords, with ${changeName} committed after its plan's ${read}()`, async () => {
        await withImage(create, async (context) => {
          const {backend, images} = context;
          let afterChange = null;
          let changed = null;
          const view = new Proxy(images, {
            get(target, property) {
              const value = Reflect.get(target, property, target);
              if (typeof value !== 'function') return value;
              if (property !== read) return value.bind(target);
              return async (...args) => {
                const answer = await value.apply(target, args);
                if (changed === null) {
                  changed = await settle(Promise.resolve().then(() => change(context)));
                  afterChange = await rawState(backend, IMAGE);
                }
                return answer;
              };
            },
          });
          const outcome = await settle(collectUnreachableImageRecords({images: view, imageId: IMAGE}));
          assert.equal(changed?.ok, true, `${changeName} did not commit: ${changed && said(changed)}`);
          assert.deepEqual(await historyDifferences(backend, IMAGE), []);
          assert.deepEqual(await danglingReferences(backend, IMAGE), [], `collection: ${said(outcome)}`);
          assert.equal(outcome.ok, false, 'the collection was told ok over a change made during its planning');
          assert.equal(outcome.error?.name, 'StreamRevisionConflictError', said(outcome));
          assert.deepEqual(await rawState(backend, IMAGE), afterChange, 'the refused collection changed stored state');
        });
      });
    }
  }
}
