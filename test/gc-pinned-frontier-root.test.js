// Bead lagrange-images-nfhh. A pinned frontier keeps what was reachable AT that frontier, so its
// walk starts from the root the Image named then (ADR 0071 Q2), not from today's root.
//
// Each case tells apart a collector that walks a pinned frontier from today's root: after a root
// change such a collector removes what the pin reached, or keeps what it did not.
//
// Here the collector reads its Image in ONE capture (proposed ADR 0119), so it never asks the
// Image service for its history: a fault in the history is injected where the capture's
// transaction answers `readStream`, or in the answer of the capture, and each case says that the
// fault fired. The standalone readings of the history owner are tested as they are on main.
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
import {ImageCaptureIncompleteError, ImageService} from '../src/image/graph-image-service.js';
import {history} from '../src/image/storage-layout.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {operationsOf, recordingBackend, writesSince} from './support/recording-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

const IMAGE = 'switched';
const H = history(IMAGE);
const ref = (id) => objectRef(IMAGE, id);

const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];

// `body` also gets the backend, which records every operation issued through it and can change
// or fail what a transaction answers (`backend.hooks.intercept`).
async function withImage(createBackend, body) {
  const inner = createBackend();
  await inner.start();
  try {
    const backend = recordingBackend(inner);
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'next', name: 'next'}]});
    await body(images, backend);
  } finally {
    await inner.stop();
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

// The same service, with one of its methods replaced.
const withMethod = (images, name, method) => new Proxy(images, {
  get(target, key) {
    if (key === name) return method(target);
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
// With its history answered by `answer`: what the standalone readings of the history owner hear.
const withHistory = (images, answer) => withMethod(images, 'history', () => answer);
// With the answer of its capture passed through `change`: what the planner hears.
const withCapture = (images, change) => withMethod(
  images, 'captureImageState', (target) => async (...args) => change(await target.captureImageState(...args)),
);
// With every history page a capture's transaction reads passed through `change`.
function withHistoryPages(backend, change) {
  const fault = {fired: 0};
  backend.hooks.intercept = (entry) => (entry.op === 'readStream' && entry.target === H
    ? {change: (page) => { fault.fired += 1; return change(page); }}
    : null);
  return fault;
}
// Counts the publications a collector asks for.
function countingPublications(images) {
  const counted = {publications: 0};
  const service = withMethod(images, 'publishRecordChangesAtFrontier', (target) => (...args) => {
    counted.publications += 1;
    return target.publishRecordChangesAtFrontier(...args);
  });
  return {service, counted};
}
const transactionsOf = (entries) => [...new Set(entries.filter(({scope}) => scope === 'tx').map(({tx}) => tx))];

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

  // Bead lagrange-images-o840, for a collector that reads ONE capture. A history that lacks an
  // event of the prefix through the pin can look exactly like a valid prefix without a root, and
  // then the pin keeps nothing. Root A → X is pinned; today A → Y and A is still the root, so only
  // the pin keeps X. Three owners refuse a history that is not whole, each at its own boundary:
  //  - the capture, a history page that is not the revisions it asked for, anywhere up to the head;
  //  - the planner, a capture ANSWER whose history is not the revisions 1 to its frontier;
  //  - the history owner's fold, events that are not the whole prefix through the pin (below, and
  //    in the standalone tests: nothing that passed the planner's check can fail it).
  // Tells apart: a capture or a planner that folds whatever events it is given.
  test(`${name}: a history that is not whole is refused at the capture and by the planner, before any plan or removal`, async () => {
    await withImage(createBackend, async (images, backend) => {
      await put(images, 'X');
      const first = await put(images, 'A', 'X');
      await put(images, 'B');
      await images.setRoot(IMAGE, 'A');
      const pin = await images.frontier(IMAGE);
      await put(images, 'Y');
      await put(images, 'A', 'Y', {expectedVersion: first._version});
      const whole = await images.history(IMAGE);
      const head = await images.frontier(IMAGE);
      assert.equal(whole[pin - 1].type, 'image.root-set');
      assert.equal(head, pin + 2);

      const inThePrefix = {
        'the root event at the pin is missing, later events are there': whole.filter(({revision}) => revision !== pin),
        'an event inside the prefix is missing': whole.filter(({revision}) => revision !== 3),
        'an event of the prefix is there twice': [...whole.slice(0, 3), whole[2], ...whole.slice(3)],
        'two events of the prefix are out of order': [whole[0], whole[2], whole[1], ...whole.slice(3)],
        'the prefix is short': whole.slice(0, pin - 1),
        'no events at all': [],
        'the answer is not a list of events': null,
      };
      // After the pin, at or before the head: the fold for the pin alone takes these.
      const afterThePin = {
        'an event after the pin is missing': whole.filter(({revision}) => revision !== pin + 1),
        'an event after the pin is another event': whole.map((event) => (event.revision === pin + 1 ? whole[pin + 1] : event)),
      };
      const atThePin = imageStateAtFrontierFromHistory({events: whole, currentFrontier: head, frontier: pin});
      assert.deepEqual([atThePin.rootObjectId, atThePin.records.map(({id}) => id)], ['A', ['A', 'B', 'X', 'shape']]);
      for (const [label, events] of Object.entries(afterThePin)) {
        assert.deepEqual(imageStateAtFrontierFromHistory({events, currentFrontier: head, frontier: pin}), atThePin, label);
      }
      for (const [label, events] of Object.entries(inThePrefix)) {
        assert.throws(
          () => imageStateAtFrontierFromHistory({events, currentFrontier: head, frontier: pin}),
          events === null ? TypeError : ImageHistoryIncompleteError, label,
        );
      }

      const records = await images.listRecords(IMAGE);
      // Each fault three times: a plan, a dry run and a collection. `refusal` judges the error.
      const refusedThrice = async (label, service, refusal) => {
        const {service: counting, counted} = countingPublications(service);
        const from = backend.log.length;
        const input = {images: counting, imageId: IMAGE, pinnedFrontiers: [pin]};
        for (const [step, run] of [
          ['plan', () => planImageGarbageCollection(input)],
          ['dry run', () => collectUnreachableImageRecords({...input, dryRun: true})],
          ['collection', () => collectUnreachableImageRecords(input)],
        ]) {
          const outcome = await run().then(() => null, (error) => error);
          assert.ok(
            outcome !== null && refusal(outcome),
            `${label}, ${step}: got ${outcome ? `${outcome.name}: ${outcome.message}` : 'an answer'}`,
          );
        }
        assert.equal(counted.publications, 0, `${label}: a publication was asked for`);
        assert.deepEqual(writesSince(backend.log, from), [], `${label}: something was written`);
        assert.equal(await images.frontier(IMAGE), head, `${label}: the head moved`);
        assert.deepEqual(await images.listRecords(IMAGE), records, `${label}: the live records changed`);
      };

      // The capture: the fault is in the page its transaction answers.
      for (const [label, events] of Object.entries({...inThePrefix, ...afterThePin})) {
        const fault = withHistoryPages(backend, () => events);
        try {
          await refusedThrice(`a page, ${label}`, images, (error) => error instanceof ImageCaptureIncompleteError);
        } finally {
          backend.hooks.intercept = null;
        }
        assert.equal(fault.fired, 3, `${label}: the fault did not fire once for each attempt`);
      }

      // The planner: the fault is in what the capture answered, whoever answered it.
      for (const [label, events] of Object.entries({...inThePrefix, ...afterThePin})) {
        let answered = 0;
        const service = withCapture(images, (capture) => { answered += 1; return {...capture, events}; });
        await refusedThrice(
          `a capture answer, ${label}`, service,
          (error) => error instanceof TypeError && /the capture of image switched lacks its history/.test(error.message),
        );
        assert.equal(answered, 3, `${label}: the fault did not fire once for each attempt`);
      }

      // The whole history: only B goes.
      const receipt = await collect(images, {pinnedFrontiers: [pin], dryRun: true});
      assert.deepEqual(receipt.sweptIds, ['B']);
      assert.deepEqual(receipt.pinnedByFrontierIds.filter((id) => ['A', 'X', 'Y'].includes(id)), ['A', 'X']);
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

  // The standalone reading checks a pin against the head BEFORE it reads the history: a failing
  // history read must not be what its caller hears about an invalid pin. The collector has no head
  // before its capture: head, records and history are read in the one transaction, and each pin is
  // judged against the captured head after it. So the collector refuses an invalid pin as that
  // from ONE capture and no other read, and a capture that fails is what its caller hears,
  // whatever the pin.
  test(`${name}: a pin beyond the head is refused before the standalone history read, and by the collector from its one capture`, async () => {
    await withImage(createBackend, async (images, backend) => {
      await put(images, 'A');
      const head = await images.frontier(IMAGE);
      let reads = 0;
      const failing = withHistory(images, async () => { reads += 1; throw new Error('the history read failed'); });
      await assert.rejects(reconstructImageStateAtFrontier({images: failing, imageId: IMAGE, frontier: head + 50}), RangeError);
      await assert.rejects(reconstructImageStateAtFrontier({images: failing, imageId: IMAGE, frontier: -1}), TypeError);
      assert.equal(reads, 0);
      // A valid frontier does read it, and hears its failure.
      await assert.rejects(reconstructImageStateAtFrontier({images: failing, imageId: IMAGE, frontier: head}), /the history read failed/);
      assert.equal(reads, 1);

      const input = {images, imageId: IMAGE, pinnedFrontiers: [head + 50]};
      for (const [step, run] of [
        ['plan', () => planImageGarbageCollection(input)],
        ['dry run', () => collectUnreachableImageRecords({...input, dryRun: true})],
        ['collection', () => collectUnreachableImageRecords(input)],
      ]) {
        const from = backend.log.length;
        await assert.rejects(run(), RangeError, step);
        const entries = backend.log.slice(from);
        assert.equal(transactionsOf(entries).length, 1, `${step}: one capture`);
        assert.deepEqual(entries.filter(({scope}) => scope === 'backend'), [], `${step}: a read outside the capture`);
        assert.deepEqual(writesSince(backend.log, from), [], step);
      }

      // The history read of the capture fails: that is heard, for a valid pin and for an invalid one.
      let fired = 0;
      backend.hooks.intercept = (entry) => {
        if (entry.op !== 'readStream' || entry.target !== H) return null;
        fired += 1;
        return {fail: new Error('the history read failed')};
      };
      try {
        for (const pin of [head, head + 50]) {
          const from = backend.log.length;
          await assert.rejects(planImageGarbageCollection({images, imageId: IMAGE, pinnedFrontiers: [pin]}), /the history read failed/);
          assert.equal(transactionsOf(backend.log.slice(from)).length, 1);
        }
      } finally {
        backend.hooks.intercept = null;
      }
      assert.equal(fired, 2);
    });
  });

  // One capture, however many frontiers are pinned: the plan asks the Image service for one capture
  // and for nothing else, the capture is one transaction, and three pins read exactly the
  // operations one pin reads. The pins still decide: each keeps the reach of its own root.
  test(`${name}: a plan with several pins reads one capture, and nothing more for three pins than for one`, async () => {
    await withImage(createBackend, async (images, backend) => {
      await put(images, 'A');
      await images.setRoot(IMAGE, 'A');
      const first = await images.frontier(IMAGE);
      await put(images, 'B');
      await images.setRoot(IMAGE, 'B');
      const second = await images.frontier(IMAGE);
      await put(images, 'C');
      await images.setRoot(IMAGE, 'C');
      const third = await images.frontier(IMAGE);
      await put(images, 'D');
      await images.setRoot(IMAGE, 'D');

      const planned = async (pinnedFrontiers) => {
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
        const from = backend.log.length;
        const plan = await planImageGarbageCollection({images: counted, imageId: IMAGE, pinnedFrontiers, preserveNamedBranches: false});
        const entries = backend.log.slice(from);
        assert.deepEqual(calls, {captureImageState: 1});
        assert.deepEqual(entries.filter(({scope}) => scope === 'backend'), [], 'a read outside the capture');
        const transactions = transactionsOf(entries);
        assert.equal(transactions.length, 1, 'one transaction');
        return {plan, operations: operationsOf(backend.log, transactions[0])};
      };
      const mine = (ids) => ids.filter((id) => ['A', 'B', 'C', 'D'].includes(id));
      const one = await planned([first]);
      const three = await planned([first, second, third]);
      assert.deepEqual(three.operations, one.operations);
      assert.equal(one.operations.filter((line) => line === `readStream ${H}`).length, 1, one.operations.join(' | '));
      assert.deepEqual(three.plan.pinnedFrontiers, [first, second, third]);
      assert.deepEqual(mine(one.plan.pinnedByFrontierIds), ['A']);
      assert.deepEqual(mine(one.plan.sweptIds), ['B', 'C']);
      assert.deepEqual(mine(three.plan.pinnedByFrontierIds), ['A', 'B', 'C']);
      assert.deepEqual(mine(three.plan.sweptIds), []);
    });
  });
}
