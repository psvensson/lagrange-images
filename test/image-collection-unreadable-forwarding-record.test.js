import test from 'node:test';
import assert from 'node:assert/strict';
import {MockBackend} from '../src/backend/mock-backend.js';
import {LagrangeBackend} from '../src/backend/lagrange-backend.js';
import {PlacementPolicy} from '../src/graph/placement.js';
import {collectUnreachableImageRecords, planImageGarbageCollection} from '../src/graph/reachability.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {integerValue, objectRef} from '../src/value/scalars.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Bead lagrange-images-ftav. A plan that cannot read a record does not know what that record
// names. Two backends in one process, as the other placement tests build them: `home` holds the
// Image, its root `r0` and its history; object `u`, of Shape `s2`, is moved to `peer`, so home
// holds a forwarding record for it. Only `u` names `s2`. `g` is unreachable at home.

const IMAGE = 'spread';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const ref = (id) => objectRef(IMAGE, id);
const settle = (promise) => promise.then((value) => ({ok: true, value}), (error) => ({ok: false, error}));
const said = (outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.value?.sweptIds)}` : `${outcome.error?.name}: ${outcome.error?.message}`);
const UNREADABLE = {
  name: 'TypeError',
  message: `cannot read the whole image: no live record behind the forwarding record ${IMAGE}/u`,
};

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
    // A second service on the home backend that was given no peers: it cannot reach `u`.
    const alone = new ImageService({backend: homeBackend});
    await body({home, peer, alone, homeBackend});
  } finally {
    await homeBackend.stop();
    await peerBackend.stop();
  }
}

// Nothing was removed and nothing was appended, as the service that reaches every node sees it.
async function assertUntouched(home, frontierBefore) {
  assert.equal(await home.frontier(IMAGE), frontierBefore, 'the home frontier moved');
  assert.notEqual(await home.getShape(IMAGE, 's2'), null, 'the Shape s2 of u was swept');
  assert.notEqual(await home.getObject(IMAGE, 'g'), null, 'g was swept by a refused collection');
  assert.equal((await home.getObject(IMAGE, 'u'))?.shape?.objectId, 's2');
}

for (const [backendName, create] of BACKENDS) {
  test(`ftav ${backendName}: a collection that cannot reach a record on a peer is refused and changes nothing`, async () => {
    await withSpreadImage(create, async ({home, alone}) => {
      const before = await home.frontier(IMAGE);
      const outcome = await settle(collectUnreachableImageRecords({images: alone, imageId: IMAGE}));
      await assertUntouched(home, before);
      assert.equal(outcome.ok, false, said(outcome));
      assert.equal(outcome.error?.name, UNREADABLE.name, said(outcome));
      assert.equal(outcome.error?.message, UNREADABLE.message);
    });
  });

  for (const [name, plan] of [
    ['planImageGarbageCollection', (images) => planImageGarbageCollection({images, imageId: IMAGE})],
    ['a dry run', (images) => collectUnreachableImageRecords({images, imageId: IMAGE, dryRun: true})],
  ]) {
    test(`ftav ${backendName}: ${name} that cannot reach a record on a peer is refused`, async () => {
      await withSpreadImage(create, async ({home, alone}) => {
        const before = await home.frontier(IMAGE);
        const outcome = await settle(plan(alone));
        await assertUntouched(home, before);
        assert.equal(outcome.ok, false, said(outcome));
        assert.equal(outcome.error?.name, UNREADABLE.name, said(outcome));
        assert.equal(outcome.error?.message, UNREADABLE.message);
      });
    });
  }

  // Having a peer is not reaching the record. Tells apart: a refusal only where no peer is
  // registered.
  test(`ftav ${backendName}: a plan is refused where the registered peer is not the one that holds the record`, async () => {
    await withSpreadImage(create, async ({home, homeBackend}) => {
      const otherBackend = create();
      await otherBackend.start();
      try {
        const misled = new ImageService({backend: homeBackend});
        misled.locator.registerPeer('other', otherBackend);
        const before = await home.frontier(IMAGE);
        const outcome = await settle(planImageGarbageCollection({images: misled, imageId: IMAGE}));
        await assertUntouched(home, before);
        assert.equal(outcome.ok, false, said(outcome));
        assert.equal(outcome.error?.message, UNREADABLE.message);
      } finally {
        await otherBackend.stop();
      }
    });
  });

  test(`ftav ${backendName}: a plan is refused where the record was swept at the peer and its forwarding record is left`, async () => {
    await withSpreadImage(create, async ({home, peer}) => {
      await peer.sweepRecords(IMAGE, ['u']);
      const outcome = await settle(planImageGarbageCollection({images: home, imageId: IMAGE}));
      assert.equal(outcome.ok, false, said(outcome));
      assert.equal(outcome.error?.message, UNREADABLE.message);
      assert.notEqual(await home.getShape(IMAGE, 's2'), null);
    });
  });

  // Control: only a caller that asks for the whole Image is refused.
  // Tells apart: a listRecords that always refuses.
  test(`ftav control ${backendName}: listRecords without the option leaves the unreachable record out`, async () => {
    await withSpreadImage(create, async ({alone}) => {
      assert.deepEqual((await alone.listRecords(IMAGE)).map(({id}) => id).sort(), ['g', 'r0', 's2', 'shape']);
      await assert.rejects(alone.listRecords(IMAGE, {whole: true}), {name: UNREADABLE.name, message: UNREADABLE.message});
    });
  });

  // Control, which holds without the repair: the service that reaches the peer reads `u` there,
  // so its plan keeps `s2` and finds only `g`.
  test(`ftav control ${backendName}: the plan of a service that reaches the peer keeps the Shape of the object there`, async () => {
    await withSpreadImage(create, async ({home}) => {
      const plan = await planImageGarbageCollection({images: home, imageId: IMAGE});
      assert.deepEqual([...plan.sweptIds], ['g']);
    });
  });

  // Control: an Image with no forwarding record is planned and collected as before.
  test(`ftav control ${backendName}: an Image with every record at home is collected`, async () => {
    const backend = create();
    await backend.start();
    try {
      const images = new ImageService({backend});
      await images.createImage({id: IMAGE});
      await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'next', name: 'next'}]});
      await images.putObject(IMAGE, {id: 'r0', shape: ref('shape'), slots: {next: integerValue(0)}});
      await images.putObject(IMAGE, {id: 'g', shape: ref('shape'), slots: {next: integerValue(0)}});
      await images.setRoot(IMAGE, 'r0');
      const receipt = await collectUnreachableImageRecords({images, imageId: IMAGE});
      assert.deepEqual([...receipt.sweptIds], ['g']);
      assert.equal(await images.getObject(IMAGE, 'g'), null);
    } finally {
      await backend.stop();
    }
  });
}
