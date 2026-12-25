import test from 'node:test';
import assert from 'node:assert/strict';
import {MockBackend} from '../src/backend/mock-backend.js';
import {LagrangeBackend} from '../src/backend/lagrange-backend.js';
import {PlacementPolicy} from '../src/graph/placement.js';
import {collectUnreachableImageRecords, planImageGarbageCollection} from '../src/graph/reachability.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {integerValue, objectRef} from '../src/value/scalars.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Collection of an Image whose records live on more than one node (proposed ADR 0117, bead
// lagrange-images-q5m4). Two backends in one process, as the other placement tests build them.
// `home` holds the Image, its root and its history; object `u`, of Shape `s2`, is moved to `peer`.
// `g` is an unreachable object at home, so a collection has something to remove.

const IMAGE = 'spread';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const ref = (id) => objectRef(IMAGE, id);
const settle = (promise) => promise.then((value) => ({ok: true, value}), (error) => ({ok: false, error}));
const said = (outcome) => (outcome.ok ? 'ok' : `${outcome.error?.name}: ${outcome.error?.message}`);

async function withSpreadImage(create, body) {
  const homeBackend = create();
  const peerBackend = create();
  await homeBackend.start();
  await peerBackend.start();
  try {
    const home = new ImageService({backend: homeBackend});
    const peer = new ImageService({backend: peerBackend});
    await home.createImage({id: IMAGE});
    await home.putShape(IMAGE, {id: 'shape', slots: [{id: 'next', name: 'next'}]});
    await home.putShape(IMAGE, {id: 's2', slots: [{id: 'n', name: 'n'}]});
    await home.putObject(IMAGE, {id: 'u', shape: ref('s2'), slots: {n: integerValue(1)}});
    await home.putObject(IMAGE, {id: 'r0', shape: ref('shape'), slots: {next: ref('u')}});
    await home.putObject(IMAGE, {id: 'g', shape: ref('shape'), slots: {next: integerValue(0)}});
    await home.setRoot(IMAGE, 'r0');
    const placement = new PlacementPolicy({nodes: {home, peer}});
    await placement.relocateObject({ref: ref('u'), fromNode: 'home', toNode: 'peer'});
    await body({home, peer, homeBackend, peerBackend});
  } finally {
    await homeBackend.stop();
    await peerBackend.stop();
  }
}

for (const [backendName, create] of BACKENDS) {
  // H1. A service on the home backend that was given no peers reads the forwarding record of `u`
  // as nothing, so its plan has no `u` and finds `s2`, which only `u` names, unreachable.
  test(`H1 ${backendName}: a collection by a service with no peers registered leaves the Shape of an object that lives on a peer`, async () => {
    await withSpreadImage(create, async ({home, homeBackend}) => {
      const alone = new ImageService({backend: homeBackend});
      const outcome = await settle(collectUnreachableImageRecords({images: alone, imageId: IMAGE}));
      const moved = await home.getObject(IMAGE, 'u');
      assert.equal(moved?.shape?.objectId, 's2', 'u is still read through the peer');
      assert.notEqual(await home.getShape(IMAGE, 's2'), null,
        `the Shape s2 of u, which lives on the peer, was swept (collection: ${said(outcome)}`
          + `${outcome.ok ? `, swept ${JSON.stringify(outcome.value.sweptIds)}` : ''})`);
    });
  });

  // H2, the premise: a write to a record that lives on a peer does not move the home frontier, so
  // no check of the home frontier can see it.
  test(`H2 premise ${backendName}: a write to an object that lives on a peer does not move the home frontier`, async () => {
    await withSpreadImage(create, async ({home}) => {
      const before = await home.frontier(IMAGE);
      const current = await home.getObject(IMAGE, 'u');
      await home.putObject(IMAGE, {id: 'u', shape: ref('s2'), slots: {n: integerValue(2)}}, {expectedVersion: current._version});
      assert.equal((await home.getObject(IMAGE, 'u')).slots.n.value, '2');
      assert.equal(await home.frontier(IMAGE), before);
    });
  });

  // H3, what step S1 of ADR 0116 does today: with peers registered a collection that has
  // something to remove is refused before any effect, and a plan is still made.
  test(`H3 control ${backendName}: with peers registered, a collection with something to remove is refused and changes nothing`, async () => {
    await withSpreadImage(create, async ({home}) => {
      const plan = await planImageGarbageCollection({images: home, imageId: IMAGE});
      assert.deepEqual([...plan.sweptIds], ['g']);
      const before = await home.frontier(IMAGE);
      const outcome = await settle(collectUnreachableImageRecords({images: home, imageId: IMAGE}));
      assert.equal(outcome.ok, false, said(outcome));
      assert.equal(outcome.error?.name, 'TypeError');
      assert.match(outcome.error?.message ?? '', /requires a local Image with no peer topology/);
      assert.equal(await home.frontier(IMAGE), before);
      assert.notEqual(await home.getObject(IMAGE, 'g'), null);
    });
  });
}
