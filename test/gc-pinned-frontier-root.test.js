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
  ImageHistoryIncompleteError,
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

// The same service, with its history answered by `history`.
const withHistory = (images, history) => new Proxy(images, {
  get(target, key) {
    if (key === 'history') return history;
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});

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

  // The stronger control of the review of d1f2ca6. The pin reached A → X. Today A points at Y and
  // the root is B. The pin keeps A and X; Y stays because today's A, which the pin keeps, points
  // at it. The two sets are checked apart: Y is retained without being pinned.
  test(`${name}: a pin keeps what its root reached then, and today's record of a kept object keeps what it points at now`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'X');
      const first = await put(images, 'A', 'X');
      await put(images, 'B');
      await put(images, 'loose');
      await images.setRoot(IMAGE, 'A');
      const pin = await images.frontier(IMAGE);
      await put(images, 'Y');
      await put(images, 'A', 'Y', {expectedVersion: first._version});
      await images.setRoot(IMAGE, 'B');

      const mine = (ids) => ids.filter((id) => ['A', 'B', 'X', 'Y', 'loose'].includes(id));
      const receipt = await dryRunWritesNothing(images, {pinnedFrontiers: [pin]});
      assert.deepEqual(mine(receipt.pinnedByFrontierIds), ['A', 'X']);
      assert.deepEqual(mine(receipt.retainedIds), ['A', 'B', 'X', 'Y']);
      assert.deepEqual(receipt.sweptIds, ['loose']);

      assert.deepEqual((await collect(images, {pinnedFrontiers: [pin]})).sweptIds, ['loose']);
      assert.deepEqual(await live(images, ['A', 'B', 'X', 'Y', 'loose']), ['A', 'B', 'X', 'Y']);
    });
  });

  // Bead lagrange-images-o840. A history that lacks an event of the prefix through the pin can
  // look exactly like a valid prefix without a root, and then the pin keeps nothing. Root A → X is
  // pinned; today A → Y and A is still the root, so only the pin keeps X.
  // Tells apart: a replay that folds whatever events it is given.
  test(`${name}: a history that is not the whole prefix through the pin is refused before any plan or removal`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'X');
      const first = await put(images, 'A', 'X');
      await put(images, 'B');
      await images.setRoot(IMAGE, 'A');
      const pin = await images.frontier(IMAGE);
      await put(images, 'Y');
      await put(images, 'A', 'Y', {expectedVersion: first._version});
      const whole = await images.history(IMAGE);
      assert.equal(whole[pin - 1].type, 'image.root-set');

      const faults = {
        'the root event at the pin is missing, later events are there': whole.filter(({revision}) => revision !== pin),
        'an event inside the prefix is missing': whole.filter(({revision}) => revision !== 3),
        'an event of the prefix is there twice': [...whole.slice(0, 3), whole[2], ...whole.slice(3)],
        'two events of the prefix are out of order': [whole[0], whole[2], whole[1], ...whole.slice(3)],
        'the prefix is short': whole.slice(0, pin - 1),
        'no events at all': [],
        'the answer is not a list of events': null,
      };
      const head = await images.frontier(IMAGE);
      const records = await images.listRecords(IMAGE);
      for (const [label, events] of Object.entries(faults)) {
        const faulty = withHistory(images, async () => events);
        const input = {images: faulty, imageId: IMAGE, pinnedFrontiers: [pin]};
        for (const [step, run] of [
          ['plan', () => planImageGarbageCollection(input)],
          ['dry run', () => collectUnreachableImageRecords({...input, dryRun: true})],
          ['collection', () => collectUnreachableImageRecords(input)],
        ]) {
          const outcome = await run().then(() => null, (error) => error);
          assert.ok(
            outcome instanceof (events === null ? TypeError : ImageHistoryIncompleteError),
            `${label}, ${step}: got ${outcome ? `${outcome.name}: ${outcome.message}` : 'an answer'}`,
          );
          if (events !== null) {
            assert.equal(outcome.frontier, pin, `${label}, ${step}`);
          }
        }
        assert.equal(await images.frontier(IMAGE), head, `${label}: something was written`);
        assert.deepEqual(await images.listRecords(IMAGE), records, `${label}: the live records changed`);
      }

      // The whole history: only B goes. A fault AFTER the pin is outside the prefix this pin needs.
      const laterFault = withHistory(images, async () => whole.filter(({revision}) => revision !== pin + 1));
      for (const service of [laterFault, images]) {
        const receipt = await collect(service, {pinnedFrontiers: [pin], dryRun: true});
        assert.deepEqual(receipt.sweptIds, ['B']);
        assert.deepEqual(receipt.pinnedByFrontierIds.filter((id) => ['A', 'X', 'Y'].includes(id)), ['A', 'X']);
      }
      assert.deepEqual((await collect(images, {pinnedFrontiers: [pin]})).sweptIds, ['B']);
      assert.deepEqual(await live(images, ['A', 'B', 'X', 'Y']), ['A', 'X', 'Y']);
    });
  });

  // A valid prefix without a root, and revision zero, are whole prefixes.
  test(`${name}: revision zero and a prefix before the first root are whole prefixes`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'A');
      const beforeRoot = await images.frontier(IMAGE);
      await images.setRoot(IMAGE, 'A');
      const events = await images.history(IMAGE);
      const currentFrontier = await images.frontier(IMAGE);
      const at = (frontier, given = events) => imageStateAtFrontierFromHistory({events: given, currentFrontier, frontier});
      assert.deepEqual([at(0).rootObjectId, at(0).records], [null, []]);
      assert.deepEqual([at(0, []).rootObjectId, at(0, []).records], [null, []]);
      assert.deepEqual([at(beforeRoot).rootObjectId, at(beforeRoot).records.map(({id}) => id)], [null, ['A', 'shape']]);
      // Exactly the prefix, without anything after it, is enough.
      assert.deepEqual(at(beforeRoot, events.slice(0, beforeRoot)), at(beforeRoot));
      assert.throws(() => at(beforeRoot, events.slice(0, beforeRoot - 1)), ImageHistoryIncompleteError);
      assert.throws(() => at(beforeRoot, events.slice(1)), ImageHistoryIncompleteError);
      for (const pin of [0, beforeRoot]) {
        assert.deepEqual((await dryRunWritesNothing(images, {pinnedFrontiers: [pin]})).sweptIds, []);
      }
    });
  });

  // A pin beyond the head is refused from the head alone, before the history is read: a failing
  // history read must not be what the caller hears about an invalid pin.
  test(`${name}: a pin beyond the head is refused before the history is read`, async () => {
    await withImage(createBackend, async (images) => {
      await put(images, 'A');
      const head = await images.frontier(IMAGE);
      let reads = 0;
      const failing = withHistory(images, async () => { reads += 1; throw new Error('the history read failed'); });
      await assert.rejects(planImageGarbageCollection({images: failing, imageId: IMAGE, pinnedFrontiers: [head + 50]}), RangeError);
      await assert.rejects(reconstructImageStateAtFrontier({images: failing, imageId: IMAGE, frontier: head + 50}), RangeError);
      await assert.rejects(reconstructImageStateAtFrontier({images: failing, imageId: IMAGE, frontier: -1}), TypeError);
      assert.equal(reads, 0);
      // A valid pin does read it, and hears its failure.
      await assert.rejects(planImageGarbageCollection({images: failing, imageId: IMAGE, pinnedFrontiers: [head]}), /the history read failed/);
      assert.equal(reads, 1);
    });
  });

  // The repair reads no more than the plan read before it: per pin, the head and the history once.
  // The third head read is the plan's own: it reads the head before its first read and again after
  // its last, and refuses a plan whose head moved in between (proposed ADR 0116, step S1).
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
      assert.deepEqual(calls, {getImage: 1, frontier: 3, listRecords: 1, history: 1});
    });
  });
}
