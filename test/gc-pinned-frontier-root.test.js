// Bead lagrange-images-nfhh. A pinned frontier keeps what was reachable AT that frontier, so its
// walk starts from the root the Image named then (ADR 0071 Q2), not from today's root.
//
// Each case tells apart a collector that walks a pinned frontier from today's root: after a root
// change such a collector removes what the pin reached, or keeps what it did not.
import assert from 'node:assert/strict';
import test from 'node:test';

import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {createBranch, deleteBranch} from '../src/graph/branches.js';
import {
  imageStateAtFrontierFromHistory,
  reconstructImageRecordsAtFrontier,
  reconstructImageStateAtFrontier,
} from '../src/graph/diff.js';
import {collectUnreachableImageRecords, planImageGarbageCollection} from '../src/graph/reachability.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

const IMAGE = 'switched';
const ref = (id) => objectRef(IMAGE, id);

const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];

async function withImage(createBackend, body) {
  const backend = createBackend();
  await backend.start();
  try {
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'next', name: 'next'}]});
    await body(images);
  } finally {
    await backend.stop();
  }
}

// An ordinary object whose one slot points at `next`, or at nothing.
const put = (images, id, next = null, options = {}) => images.putObject(IMAGE, {
  kind: 'object', id, shape: ref('shape'), slots: {next: next ? ref(next) : integerValue(0)},
}, options);

async function live(images, ids) {
  const found = [];
  for (const id of ids) if (await images.getObject(IMAGE, id)) found.push(id);
  return found;
}

const collect = (images, options = {}) => collectUnreachableImageRecords({images, imageId: IMAGE, ...options});

// Every plan below is checked twice: as a dry run that writes nothing, and as the collection.
async function dryRunWritesNothing(images, options) {
  const before = await images.frontier(IMAGE);
  const plan = await collect(images, {...options, dryRun: true});
  assert.equal(plan.dryRun, true);
  assert.deepEqual(plan.receipts, []);
  assert.equal(await images.frontier(IMAGE), before, 'a dry run wrote');
  return plan;
}

for (const [name, createBackend] of BACKENDS) {
  // A → child, B alone. Root A, pin, root B. The pin reached A and child.
  test(`${name}: a caller's pin keeps what the root of that revision reached, after the root changed`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'child');
      await put(images, 'A', 'child');
      await put(images, 'B');
      await put(images, 'orphan');
      await images.setRoot(IMAGE, 'A');
      const pin = await images.frontier(IMAGE);
      await images.setRoot(IMAGE, 'B');
      const historyBefore = await images.history(IMAGE);

      const plan = await dryRunWritesNothing(images, {pinnedFrontiers: [pin]});
      assert.deepEqual(plan.sweptIds, ['orphan']);
      assert.deepEqual(plan.pinnedByFrontierIds.filter((id) => ['A', 'B', 'child', 'orphan'].includes(id)), ['A', 'child']);

      // The control of the review: naming A as an extra root gives the same answer.
      assert.deepEqual((await dryRunWritesNothing(images, {pinnedFrontiers: [pin], roots: ['A']})).sweptIds, ['orphan']);

      const done = await collect(images, {pinnedFrontiers: [pin]});
      assert.deepEqual(done.sweptIds, ['orphan']);
      assert.deepEqual(await live(images, ['A', 'child', 'B', 'orphan']), ['A', 'child', 'B']);
      // Nothing of the history is lost, and the removal is in it.
      const historyAfter = await images.history(IMAGE);
      assert.deepEqual(historyAfter.slice(0, historyBefore.length), historyBefore);
      assert.deepEqual(historyAfter.slice(historyBefore.length).map(({type, recordId}) => [type, recordId]), [['record.swept', 'orphan']]);

      // The control: without its last pin, A and child are collectible.
      assert.deepEqual((await dryRunWritesNothing(images)).sweptIds, ['A', 'child']);
      assert.deepEqual((await collect(images)).sweptIds, ['A', 'child']);
      assert.deepEqual(await live(images, ['A', 'child', 'B']), ['B']);
    });
  });

  test(`${name}: a named branch keeps what the root of its revision reached, until it is deleted`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'child');
      await put(images, 'A', 'child');
      await put(images, 'B');
      await images.setRoot(IMAGE, 'A');
      const branch = await createBranch({images, imageId: IMAGE, name: 'release'});
      await images.setRoot(IMAGE, 'B');

      const plan = await dryRunWritesNothing(images);
      assert.ok(plan.pinnedFrontiers.includes(branch.descriptor.frontier.revision), 'the branch does not pin its revision');
      assert.deepEqual(plan.sweptIds.filter((id) => ['A', 'child', 'B'].includes(id)), []);
      await collect(images);
      assert.deepEqual(await live(images, ['A', 'child', 'B']), ['A', 'child', 'B']);

      // The branch policy is the caller's: a plan that does not preserve named branches keeps neither.
      const unpreserved = await planImageGarbageCollection({images, imageId: IMAGE, preserveNamedBranches: false});
      assert.deepEqual(unpreserved.sweptIds.filter((id) => ['A', 'child', 'B'].includes(id)), ['A', 'child']);

      assert.equal((await deleteBranch({images, imageId: IMAGE, name: 'release'})).deleted, true);
      assert.deepEqual((await dryRunWritesNothing(images)).sweptIds.filter((id) => ['A', 'child', 'B'].includes(id)), ['A', 'child']);
      await collect(images);
      assert.deepEqual(await live(images, ['A', 'child', 'B']), ['B']);
    });
  });

  // Roots A, then B, then C. Each pin keeps the reach of ITS root and of no other.
  test(`${name}: with several root changes, each pin keeps the reach of the root of its own revision`, async () => {
    await withImage(createBackend, async (images) => {
      for (const id of ['A', 'B', 'C']) {
        await put(images, `${id}-child`);
        await put(images, id, `${id}-child`);
      }
      const all = ['A', 'A-child', 'B', 'B-child', 'C', 'C-child'];
      await images.setRoot(IMAGE, 'A');
      const atA = await images.frontier(IMAGE);
      await images.setRoot(IMAGE, 'B');
      const atB = await images.frontier(IMAGE);
      await images.setRoot(IMAGE, 'C');

      const swept = async (pinnedFrontiers) => (await dryRunWritesNothing(images, {pinnedFrontiers})).sweptIds;
      assert.deepEqual(await swept([atA]), ['B', 'B-child']);
      assert.deepEqual(await swept([atB]), ['A', 'A-child']);
      assert.deepEqual(await swept([atA, atB]), []);
      assert.deepEqual(await swept([]), ['A', 'A-child', 'B', 'B-child']);

      assert.deepEqual((await collect(images, {pinnedFrontiers: [atB]})).sweptIds, ['A', 'A-child']);
      assert.deepEqual(await live(images, all), ['B', 'B-child', 'C', 'C-child']);
    });
  });

  // At the pin the Image has no root, and R points at X. Later R points at nothing and becomes
  // the root. Walked from today's root, the pin would keep X through what R was then.
  test(`${name}: a pin before the first root keeps nothing through a root the Image had not named yet`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'X');
      const first = await put(images, 'R', 'X');
      const pin = await images.frontier(IMAGE);
      await put(images, 'R', null, {expectedVersion: first._version});
      await images.setRoot(IMAGE, 'R');

      const plan = await dryRunWritesNothing(images, {pinnedFrontiers: [pin]});
      assert.deepEqual(plan.sweptIds, ['X']);
      assert.deepEqual((await collect(images, {pinnedFrontiers: [pin]})).sweptIds, ['X']);
      assert.deepEqual(await live(images, ['R', 'X']), ['R']);
    });
  });

  // Today's walk still starts from today's root, with or without pins.
  test(`${name}: today's walk starts from today's root`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'child');
      await put(images, 'A', 'child');
      await images.setRoot(IMAGE, 'A');
      const plan = await dryRunWritesNothing(images, {pinnedFrontiers: [1]});
      assert.deepEqual(plan.sweptIds, []);
      assert.ok(plan.plan.defaultRootIds.includes('A'));
      assert.deepEqual(plan.pinnedByFrontierIds, []);
    });
  });

  test(`${name}: the history owner answers the root and the records of one revision together`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'A');
      const beforeRoot = await images.frontier(IMAGE);
      await images.setRoot(IMAGE, 'A');
      const atA = await images.frontier(IMAGE);
      await put(images, 'B');
      await images.setRoot(IMAGE, 'B');
      const atB = await images.frontier(IMAGE);

      const state = (frontier) => reconstructImageStateAtFrontier({images, imageId: IMAGE, frontier});
      const summary = async (frontier) => {
        const {rootObjectId, records, frontier: answered} = await state(frontier);
        return [answered, rootObjectId, records.map(({id}) => id)];
      };
      assert.deepEqual(await summary(0), [0, null, []]);
      assert.deepEqual(await summary(1), [1, null, []]);
      assert.deepEqual(await summary(beforeRoot), [beforeRoot, null, ['A', 'shape']]);
      assert.deepEqual(await summary(atA), [atA, 'A', ['A', 'shape']]);
      assert.deepEqual(await summary(atA + 1), [atA + 1, 'A', ['A', 'B', 'shape']]);
      assert.deepEqual(await summary(atB), [atB, 'B', ['A', 'B', 'shape']]);
      await assert.rejects(state(atB + 1), RangeError);

      // The records-only reading is unchanged: an array of the same records.
      const records = await reconstructImageRecordsAtFrontier({images, imageId: IMAGE, frontier: atA});
      assert.ok(Array.isArray(records));
      assert.deepEqual(records, (await state(atA)).records);

      // From events a caller already holds, nothing is read.
      const events = await images.history(IMAGE);
      assert.deepEqual(imageStateAtFrontierFromHistory({events, currentFrontier: atB, frontier: atA}), await state(atA));
      assert.throws(() => imageStateAtFrontierFromHistory({events: null, currentFrontier: atB, frontier: atA}), TypeError);
    });
  });

  // The repair reads no more than the plan read before it: per pin, the head and the history once.
  test(`${name}: a plan with a pin reads the head and the history once for that pin, and nothing more`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'A');
      await images.setRoot(IMAGE, 'A');
      const pin = await images.frontier(IMAGE);
      const calls = {};
      const counted = new Proxy(images, {
        get(target, key) {
          const value = target[key];
          if (typeof value !== 'function') return value;
          return (...args) => {
            calls[key] = (calls[key] ?? 0) + 1;
            return value.apply(target, args);
          };
        },
      });
      await planImageGarbageCollection({images: counted, imageId: IMAGE, pinnedFrontiers: [pin], preserveNamedBranches: false});
      assert.deepEqual(calls, {getImage: 1, frontier: 2, listRecords: 1, history: 1});
    });
  });
}
