import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend, StreamRevisionConflictError} from '../src/backend/index.js';
import {RELOCATED_RECORD_KIND} from '../src/graph/locator.js';
import {collectUnreachableImageRecords, planImageGarbageCollection} from '../src/graph/reachability.js';
import {ImageCaptureIncompleteError, ImageService} from '../src/image/graph-image-service.js';
import {IMAGE_COLLECTION, history, records} from '../src/image/storage-layout.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {danglingReferences, heldTransactionBackend, historyDifferences, interleave, rawState} from './support/held-transaction-backend.js';
import {operationsOf, recordingBackend, writesSince} from './support/recording-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Proposed ADR 0119, bead lagrange-images-78l3. The collector decides what to remove from ONE
// capture of its Image: the history head F, the Image record with its root, every page of the
// record collection (the branch heads are among them), the history where a frontier is pinned, and
// F again, all read in one backend transaction through that transaction's own methods. Its plan is
// computed from what the capture answered, after the transaction completed. Anything the capture
// could not read whole discards everything: no plan, no removal. The publication is PR #438's: one
// conditional publication at F, each victim at the version the capture read.
//
// These run on the mock and on the Lagrange adapter over SQLite, which run one transaction at a
// time. They show what the consumer asks of its backend and what it does with each answer. That
// Core's transaction gives one view across the pages of one table, and what a complete read may
// cost, is Core's to establish (bead lagrange-images-wy0d); no test here stands in for that.

const IMAGE = 'capture';
const H = history(IMAGE);
const R = records(IMAGE);
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const ref = (id) => objectRef(IMAGE, id);
const object = (id, next = integerValue(0)) => ({kind: 'object', id, shape: ref('shape'), slots: {n: integerValue(1), next}});

// The Image service with every capture read in pages of `pageSize`.
function paged(images, pageSize, more = {}) {
  return new Proxy(images, {
    get(target, property) {
      if (property === 'captureImageState') {
        return (imageId, options = {}) => target.captureImageState(imageId, {...options, pageSize, ...more});
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// Counts the publications a collector asks for.
function countingPublications(images) {
  const counted = {publications: 0};
  const proxy = new Proxy(images, {
    get(target, property) {
      if (property === 'publishRecordChangesAtFrontier') {
        return (...args) => { counted.publications += 1; return target.publishRecordChangesAtFrontier(...args); };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {images: proxy, counted};
}

// Root `a-root` names `zz-holder`, whose only slot reference names `b-kept`: the one edge to
// `b-kept` is in the record that is LAST in storage order. Unreachable: `m1`..`m4` and `victim`.
// The ids are chosen so that their order as text in a locale (a, ä, B, z) is not their storage
// order (B, a, z, ä).
async function withImage(create, body, wrap = recordingBackend) {
  const inner = create();
  await inner.start();
  try {
    const backend = wrap(inner);
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}, {id: 'next', name: 'next'}]});
    await images.putObject(IMAGE, object('b-kept'));
    await images.putObject(IMAGE, object('zz-holder', ref('b-kept')));
    await images.putObject(IMAGE, object('a-root', ref('zz-holder')));
    for (const id of ['m1', 'm2', 'm3', 'm4', 'victim', 'B-upper', 'ä-umlaut']) await images.putObject(IMAGE, object(id));
    await images.setRoot(IMAGE, 'a-root');
    return await body({backend, images, inner});
  } finally {
    await inner.stop();
  }
}

const transactionsOf = (entries) => [...new Set(entries.filter(({scope}) => scope === 'tx').map(({tx}) => tx))];
const settle = (promise) => promise.then((value) => ({ok: true, value}), (error) => ({ok: false, error}));

for (const [backendName, create] of BACKENDS) {
  // Tells apart: PR #438's plan, whose reads are separate calls of the Image service outside any
  // transaction; a capture that calls the Image service from inside its transaction (those reads
  // leave the transaction); and a plan that reads again after the capture.
  test(`${backendName}: a plan reads the Image in one transaction, through the transaction, and reads nothing else`, async () => {
    await withImage(create, async ({backend, images}) => {
      for (const [label, options, wantsHistory] of [['no pinned frontier', {}, false], ['a pinned frontier', {pinnedFrontiers: [3]}, true]]) {
        const from = backend.log.length;
        const plan = await planImageGarbageCollection({images: paged(images, 3), imageId: IMAGE, ...options});
        const entries = backend.log.slice(from);
        assert.deepEqual(entries.filter(({scope}) => scope === 'backend'), [], `${label}: a read outside the transaction`);
        const transactions = transactionsOf(entries);
        assert.equal(transactions.length, 1, `${label}: one transaction`);
        const operations = operationsOf(backend.log, transactions[0]);
        assert.equal(operations[0], `streamHead ${H}`, `${label}: the head is read first`);
        assert.equal(operations[1], `get ${IMAGE_COLLECTION}/${IMAGE}`, `${label}: then the Image and its root`);
        assert.equal(operations.at(-1), `streamHead ${H}`, `${label}: the head is read again last`);
        const middle = operations.slice(2, -1);
        const pages = middle.filter((line) => line === `scanPage ${R}`);
        assert.equal(pages.length, 4, `${label}: eleven records in pages of three`);
        // The history, where a frontier is pinned: after the last page of records, in pages too.
        const frontier = await images.frontier(IMAGE);
        assert.deepEqual(middle.slice(pages.length),
          wantsHistory ? Array.from({length: Math.ceil(frontier / 3)}, () => `readStream ${H}`) : [], `${label}: ${middle.join(' | ')}`);
        assert.deepEqual(middle.slice(0, pages.length), pages, `${label}: the records are read before the history`);
        assert.equal(entries.at(-1).committed, true);
        assert.deepEqual(writesSince(backend.log, from), []);
        assert.deepEqual([...plan.sweptIds].sort(), ['B-upper', 'm1', 'm2', 'm3', 'm4', 'victim', 'ä-umlaut'].sort(), label);
      }
    });
  });

  // Tells apart: a page cursor taken from the last logical key after sorting, or from the last
  // entry the caller keeps. Either repeats or skips records when storage order is not key order.
  test(`${backendName}: pages of any size read every stored entry exactly once, in storage order`, async () => {
    await withImage(create, async ({backend, images, inner}) => {
      await images.sweepRecords(IMAGE, ['m1', 'm2', 'm3', 'm4']);
      const whole = (await inner.scan(R)).map(({key, value}) => [key, value]);
      for (const pageSize of [1, 2, 3, 5, 1000]) {
        const from = backend.log.length;
        const capture = await images.captureImageState(IMAGE, {pageSize});
        const keys = capture.entries.map(({key}) => key);
        assert.equal(new Set(keys).size, keys.length, `pages of ${pageSize} repeat an entry`);
        const byKey = (left, right) => (left[0] < right[0] ? -1 : 1);
        assert.deepEqual(capture.entries.map(({key, value}) => [key, value]).sort(byKey), [...whole].sort(byKey), `pages of ${pageSize}`);
        assert.deepEqual(keys, [...keys].sort((left, right) => (left < right ? -1 : 1)), 'storage order is code-unit order of the key here');
        // Each page continues from the cursor the backend answered for the page before.
        const cursors = backend.log.slice(from).filter(({op}) => op === 'scanPage').map(({after}) => after);
        assert.equal(cursors[0], null);
        assert.equal(new Set(cursors).size, cursors.length, 'a cursor was used twice');
        assert.equal(cursors.length, Math.max(1, Math.ceil(keys.length / pageSize)));
      }
    });
  });

  // Tells apart: a capture that stops at a page with nothing live in it, and a plan that differs
  // with the page size.
  test(`${backendName}: a page that holds only tombstones does not end the capture`, async () => {
    await withImage(create, async ({backend, images}) => {
      await images.sweepRecords(IMAGE, ['m1', 'm2', 'm3', 'm4']);
      const capture = await images.captureImageState(IMAGE, {pageSize: 2});
      const keys = capture.entries.map(({key}) => key);
      const tombstones = capture.entries.filter(({value}) => value.kind === 'swept').map(({key}) => key);
      assert.deepEqual(tombstones, ['m1', 'm2', 'm3', 'm4']);
      // Four adjacent tombstones and pages of two: at least one page is tombstones only.
      assert.ok(keys.indexOf('m4') - keys.indexOf('m1') === 3 && keys.indexOf('victim') > keys.indexOf('m4'));
      assert.ok(keys.includes('zz-holder') && keys.includes('ä-umlaut'), 'the records after the tombstones are captured');
      const whole = await planImageGarbageCollection({images, imageId: IMAGE});
      for (const pageSize of [1, 2, 3]) {
        assert.deepEqual(await planImageGarbageCollection({images: paged(images, pageSize), imageId: IMAGE}), whole, `pages of ${pageSize}`);
      }
      assert.deepEqual([...whole.sweptIds].sort(), ['B-upper', 'victim', 'ä-umlaut'].sort());
      assert.ok(backend.log.length > 0);
    });
  });

  // Tells apart: a capture cut at a bound, and a collector that plans from the pages it has. The
  // only edge to `b-kept` is in the last record; a view without it would remove `b-kept`.
  test(`${backendName}: a late page holding the only edge to a record keeps it, and a capture cut short is refused, never planned from`, async () => {
    await withImage(create, async ({backend, images}) => {
      const keys = (await images.captureImageState(IMAGE, {pageSize: 2})).entries.map(({key}) => key);
      assert.equal(keys.indexOf('zz-holder'), 9, 'the holder is the tenth of eleven records in storage order');
      const plan = await planImageGarbageCollection({images: paged(images, 2), imageId: IMAGE});
      assert.ok(plan.retainedIds.includes('b-kept') && !plan.sweptIds.includes('b-kept'));

      const before = await rawState(backend, IMAGE);
      const from = backend.log.length;
      const {images: counting, counted} = countingPublications(paged(images, 2, {recordLimit: 9}));
      const outcome = await settle(collectUnreachableImageRecords({images: counting, imageId: IMAGE}));
      assert.ok(outcome.error instanceof ImageCaptureIncompleteError, `got ${outcome.ok ? 'a receipt' : outcome.error?.message}`);
      assert.match(outcome.error.message, /more than 9 records/);
      assert.equal(counted.publications, 0);
      assert.deepEqual(writesSince(backend.log, from), []);
      assert.deepEqual(await rawState(backend, IMAGE), before);
    });
  });

  // Tells apart: deciding from the first page that no history is needed. The branch head is the
  // last record in storage order; the frontier it pins is the one at which `victim` was the root's.
  test(`${backendName}: a branch head on a later page pins its frontier, and the history is read for it`, async () => {
    await withImage(create, async ({backend, images}) => {
      await images.putShape(IMAGE, {id: 'lagrange-branch/head-shape/v1', slots: [{id: 'branch-revision', name: 'branch-revision'}]});
      const rooted = await images.putObject(IMAGE, object('a-root', ref('victim')), {expectedVersion: 1});
      const pinned = await images.frontier(IMAGE);
      await images.putObject(IMAGE, object('a-root', ref('zz-holder')), {expectedVersion: rooted._version});
      await images.putObject(IMAGE, {
        kind: 'object', id: 'ö-branch', shape: ref('lagrange-branch/head-shape/v1'), slots: {'branch-revision': integerValue(pinned)},
      });
      const from = backend.log.length;
      const plan = await planImageGarbageCollection({images: paged(images, 2), imageId: IMAGE});
      const operations = operationsOf(backend.log, transactionsOf(backend.log.slice(from))[0]);
      assert.equal((await images.captureImageState(IMAGE, {pageSize: 2})).entries.at(-1).key, 'ö-branch');
      assert.ok(operations.includes(`readStream ${H}`), 'the history is read once the branch head is seen');
      assert.ok(operations.indexOf(`readStream ${H}`) > operations.lastIndexOf(`scanPage ${R}`));
      assert.deepEqual(plan.pinnedFrontiers, [pinned]);
      assert.ok(plan.pinnedByFrontierIds.includes('victim') && !plan.sweptIds.includes('victim'), 'what the pinned frontier reaches is kept');
    });
  });

  // Whatever the capture cannot establish discards everything: no plan, no removal, no
  // publication. Tells apart: a collector that goes on with what it has, one that does not read
  // the head again, and one that replays whatever events it was answered.
  const failure = (code) => Object.assign(new Error(`refused: ${code}`), {code});
  const nth = (op, n, decide) => {
    let seen = 0;
    return (entry, args) => (entry.op === op && (seen += 1) === n ? decide(entry, args) : null);
  };
  const FAULTS = {
    'the first read of the head fails': {intercept: () => nth('streamHead', 1, () => ({fail: failure('READ_REFUSED')})), code: 'READ_REFUSED'},
    'the read of the Image and its root fails': {intercept: () => nth('get', 1, () => ({fail: failure('READ_REFUSED')})), code: 'READ_REFUSED'},
    'a page times out': {intercept: () => nth('scanPage', 1, () => ({fail: failure('TRANSACTION_TIMEOUT')})), code: 'TRANSACTION_TIMEOUT'},
    'a later page is refused by a partition split': {intercept: () => nth('scanPage', 3, () => ({fail: failure('STALE_PARTITION_EPOCH')})), code: 'STALE_PARTITION_EPOCH'},
    'a page is answered without its entries': {intercept: () => nth('scanPage', 2, () => ({answer: {next: null}})), incomplete: /not answered as asked/},
    'a page answers more than was asked': {
      intercept: (inner) => nth('scanPage', 2, () => ({answer: inner.scan(R).then((all) => ({entries: all, next: null}))})),
      incomplete: /not answered as asked/,
    },
    'a page repeats the entries of the page before': {
      intercept: (inner) => nth('scanPage', 2, () => ({answer: inner.scan(R).then((all) => ({
        entries: [...all].sort((left, right) => (left.key < right.key ? -1 : 1)).slice(0, 2), next: null,
      }))})),
      incomplete: /repeats or lacks an entry/,
    },
    // The page contract (bead j15s): `next` is the continuation or an explicit null. A page that
    // does not say whether more follows is not the last page. Tells apart: `page.next == null`,
    // which ended the capture on the first page and let the collector remove `b-kept`, whose
    // only edge is in a later page.
    'the first page omits its continuation': {
      intercept: () => nth('scanPage', 1, () => ({change: ({entries}) => ({entries})})), incomplete: /not answered as asked/,
    },
    'the first page answers its continuation as undefined': {
      intercept: () => nth('scanPage', 1, () => ({change: ({entries}) => ({entries, next: undefined})})), incomplete: /not answered as asked/,
    },
    'a page answers a continuation that is no cursor': {
      intercept: () => nth('scanPage', 1, () => ({change: ({entries}) => ({entries, next: 0})})), incomplete: /not answered as asked/,
    },
    'a page answers an empty continuation': {
      intercept: () => nth('scanPage', 2, () => ({change: ({entries}) => ({entries, next: ''})})), incomplete: /not answered as asked/,
    },
    'a page that is not full names a continuation': {
      intercept: () => nth('scanPage', 1, () => ({change: ({entries, next}) => ({entries: entries.slice(0, 2), next})})),
      incomplete: /not answered as asked/,
    },
    'a page is no object': {intercept: () => nth('scanPage', 1, () => ({answer: null})), incomplete: /not answered as asked/},
    'the history asked for is answered as null': {intercept: () => nth('readStream', 1, () => ({answer: null})), incomplete: /history/},
    'the history asked for is answered as undefined': {intercept: () => nth('readStream', 1, () => ({answer: undefined})), incomplete: /history/},
    'the head is answered as no revision, both times': {
      intercept: () => (entry) => (entry.op === 'streamHead' ? {answer: undefined} : null), incomplete: /head/,
    },
    'the Image is answered as no record': {intercept: () => nth('get', 1, () => ({answer: 'image'})), incomplete: /Image record/},
    'the read of the history fails': {intercept: () => nth('readStream', 1, () => ({fail: failure('READ_REFUSED')})), code: 'READ_REFUSED'},
    // The history is read in pages of the same size and is complete by count against the head.
    'a page of the history skips a revision': {
      intercept: (inner) => nth('readStream', 2, (entry, [stream, {afterRevision, limit}]) => ({
        answer: inner.readStream(stream, {afterRevision: afterRevision + 1, limit}),
      })),
      incomplete: /history is not the revisions/,
    },
    'a page of the history comes back short': {
      intercept: () => nth('readStream', 2, () => ({change: (events) => events.slice(0, -1)})),
      incomplete: /history is not the revisions/,
    },
    'a page of the history comes back empty': {
      intercept: () => nth('readStream', 3, () => ({answer: []})), incomplete: /history is not the revisions/,
    },
    'the backend ignores the page size and answers the whole history': {
      intercept: (inner) => nth('readStream', 1, () => ({answer: inner.readStream(H)})), incomplete: /history is not the revisions/,
    },
    'a later page of the history fails': {intercept: () => nth('readStream', 3, () => ({fail: failure('READ_REFUSED')})), code: 'READ_REFUSED'},
    'the head moved while the capture read': {
      intercept: (inner) => nth('streamHead', 2, () => ({answer: inner.streamHead(H).then((head) => head + 1)})),
      conflict: true,
    },
    'the read of the head again fails': {intercept: () => nth('streamHead', 2, () => ({fail: failure('READ_REFUSED')})), code: 'READ_REFUSED'},
    'the transaction does not complete': {failCompletion: () => failure('COMMIT_REFUSED'), code: 'COMMIT_REFUSED'},
  };
  for (const [name, fault] of Object.entries(FAULTS)) {
    test(`${backendName}: when ${name}, the collector discards everything and removes nothing`, async () => {
      await withImage(create, async ({backend, images, inner}) => {
        const before = await rawState(inner, IMAGE);
        const from = backend.log.length;
        const {images: counting, counted} = countingPublications(paged(images, 3));
        backend.hooks.intercept = fault.intercept?.(inner) ?? null;
        backend.hooks.failCompletion = fault.failCompletion ?? null;
        const outcome = await settle(collectUnreachableImageRecords({images: counting, imageId: IMAGE, pinnedFrontiers: [3]}));
        backend.hooks.intercept = null;
        backend.hooks.failCompletion = null;
        assert.equal(outcome.ok, false, 'the collector answered a receipt');
        if (fault.code) assert.equal(outcome.error.code, fault.code, `got ${outcome.error?.name}: ${outcome.error?.message}`);
        if (fault.incomplete) {
          assert.ok(outcome.error instanceof ImageCaptureIncompleteError, `got ${outcome.error?.name}: ${outcome.error?.message}`);
          assert.match(outcome.error.message, fault.incomplete);
        }
        if (fault.conflict) assert.ok(outcome.error instanceof StreamRevisionConflictError, `got ${outcome.error?.name}: ${outcome.error?.message}`);
        assert.equal(counted.publications, 0, 'a publication was asked for');
        assert.deepEqual(writesSince(backend.log, from), []);
        assert.equal(transactionsOf(backend.log.slice(from)).length, 1, 'nothing was run again');
        assert.deepEqual(await rawState(inner, IMAGE), before);
      });
    });
  }

  // The bounds are refusal thresholds: over one, nothing is answered. No statement asks for a
  // whole Image or a whole history. Tells apart: a default page as large as the record limit
  // (one statement asking for 50,001 rows), and a history read in one unbounded statement.
  test(`${backendName}: a capture reads records and history in bounded pages and refuses what is over its thresholds`, async () => {
    await withImage(create, async ({backend, images, inner}) => {
      const head = await images.frontier(IMAGE);
      let from = backend.log.length;
      const whole = await images.captureImageState(IMAGE, {withHistory: true, pageSize: 4});
      const reads = backend.log.slice(from).filter(({scope}) => scope === 'tx');
      assert.deepEqual(whole.events.map(({revision}) => revision), Array.from({length: head}, (_, index) => index + 1));
      assert.deepEqual(whole.events, await inner.readStream(H));
      assert.equal(reads.filter(({op}) => op === 'readStream').length, Math.ceil(head / 4));
      assert.equal(reads.filter(({op}) => op === 'scanPage').length, Math.ceil((whole.entries.length + 1) / 4));

      // What the default asks of the backend in one statement.
      const asked = [];
      backend.hooks.intercept = (entry, args) => {
        if (entry.op === 'scanPage' || entry.op === 'readStream') asked.push(args[1]?.limit);
        return null;
      };
      await images.captureImageState(IMAGE, {withHistory: true});
      backend.hooks.intercept = null;
      assert.ok(asked.length >= 2 && asked.every((limit) => Number.isSafeInteger(limit) && limit <= 256), `asked for ${asked}`);

      from = backend.log.length;
      await assert.rejects(images.captureImageState(IMAGE, {withHistory: true, historyLimit: head - 1}),
        (error) => error instanceof ImageCaptureIncompleteError && /history holds more than/.test(error.message));
      assert.ok(!backend.log.slice(from).some(({op}) => op === 'readStream'), 'an oversized history was read');
      assert.equal((await images.captureImageState(IMAGE, {withHistory: true, historyLimit: head})).events.length, head);
      // A history over its threshold does not refuse a capture that needs no history.
      assert.equal((await images.captureImageState(IMAGE, {historyLimit: 1})).events, null);
      await assert.rejects(images.captureImageState(IMAGE, {recordLimit: whole.entries.length - 1}),
        (error) => error instanceof ImageCaptureIncompleteError && /holds more than/.test(error.message));
      assert.equal((await images.captureImageState(IMAGE, {recordLimit: whole.entries.length, pageSize: 4})).entries.length, whole.entries.length);
      for (const bad of [{pageSize: 0}, {historyLimit: 0}, {recordLimit: 1.5}]) {
        await assert.rejects(images.captureImageState(IMAGE, bad), RangeError);
      }
      await assert.rejects(images.captureImageState(IMAGE, {withHistory: () => 'yes'}), /must answer a boolean/);
      // An Image that is not there is "not found", as everywhere else; it is not an incomplete capture.
      await assert.rejects(images.captureImageState('no-such-image'), (error) => error instanceof TypeError && /image not found: no-such-image/.test(error.message));
    });
  });

  // The reachability owner checks what it asked for, whoever answers the capture. Tells apart: a
  // planner that reads a history it did not get as "nothing is pinned".
  test(`${backendName}: the planner refuses a capture that lacks what it asked for`, async () => {
    await withImage(create, async ({backend, images, inner}) => {
      const before = await rawState(inner, IMAGE);
      const lacking = (change) => new Proxy(images, {
        get(target, property) {
          if (property === 'captureImageState') return async (...args) => change(await target.captureImageState(...args));
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const cases = {
        'no history where a frontier is pinned': [(capture) => ({...capture, events: null}), {pinnedFrontiers: [3]}],
        'a history shorter than the frontier': [(capture) => ({...capture, events: capture.events.slice(0, -1)}), {pinnedFrontiers: [3]}],
        'no frontier': [(capture) => ({...capture, frontier: undefined}), {}],
        'no entries': [(capture) => ({...capture, entries: undefined}), {}],
        'no Image': [(capture) => ({...capture, image: null}), {}],
        'nothing': [() => undefined, {}],
      };
      for (const [name, [change, options]] of Object.entries(cases)) {
        const from = backend.log.length;
        const {images: counting, counted} = countingPublications(lacking(change));
        const outcome = await settle(collectUnreachableImageRecords({images: counting, imageId: IMAGE, ...options}));
        assert.equal(outcome.ok, false, `${name}: the collector answered a receipt`);
        assert.match(outcome.error.message, /capture/, `${name}: ${outcome.error.message}`);
        assert.equal(counted.publications, 0, name);
        assert.deepEqual(writesSince(backend.log, from), [], name);
      }
      assert.deepEqual(await rawState(inner, IMAGE), before);
    });
  });

  // `afterFrontier` is an observation made after the collection, apart from the plan (at
  // `beforeFrontier`) and from the publication (`committedFrontier`). Where it cannot be made it
  // is null. Tells apart: a collector whose failed observation hides a removal that committed.
  test(`${backendName}: a failed read of the later frontier does not hide a committed removal, and a dry run stays a report`, async () => {
    await withImage(create, async ({backend, images, inner}) => {
      const unobservable = new Proxy(images, {
        get(target, property) {
          if (property === 'frontier') return async () => { throw failure('READ_REFUSED'); };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const head = await images.frontier(IMAGE);
      const before = await rawState(inner, IMAGE);
      let from = backend.log.length;
      const dry = await collectUnreachableImageRecords({images: unobservable, imageId: IMAGE, dryRun: true});
      assert.deepEqual([dry.sweptCount, dry.beforeFrontier, dry.afterFrontier, dry.committedFrontier], [7, head, null, null]);
      assert.deepEqual(writesSince(backend.log, from), []);
      assert.deepEqual(await rawState(inner, IMAGE), before);

      from = backend.log.length;
      const receipt = await collectUnreachableImageRecords({images: unobservable, imageId: IMAGE});
      assert.deepEqual([receipt.sweptCount, receipt.beforeFrontier, receipt.afterFrontier, receipt.committedFrontier], [7, head, null, head + 7]);
      assert.equal(receipt.receipts.length, 7);
      assert.equal(await images.frontier(IMAGE), head + 7, 'the removal committed');
      assert.equal(await images.getObject(IMAGE, 'victim'), null);
      assert.ok(await images.getObject(IMAGE, 'b-kept'));
      assert.deepEqual(await danglingReferences(inner, IMAGE), []);

      // Nothing left to remove: the report is still answered.
      const empty = await collectUnreachableImageRecords({images: unobservable, imageId: IMAGE});
      assert.deepEqual([empty.sweptCount, empty.beforeFrontier, empty.afterFrontier, empty.committedFrontier], [0, head + 7, null, null]);
    });
  });

  // The dry run and the empty plan, with the read transaction: zero mutations, no publication.
  test(`${backendName}: a dry run and a plan that removes nothing issue no mutation and no publication`, async () => {
    await withImage(create, async ({backend, images, inner}) => {
      const before = await rawState(inner, IMAGE);
      let from = backend.log.length;
      let {images: counting, counted} = countingPublications(images);
      const dry = await collectUnreachableImageRecords({images: counting, imageId: IMAGE, dryRun: true});
      assert.equal(dry.sweptCount, 7);
      assert.deepEqual([dry.receipts.length, dry.committedFrontier, dry.afterFrontier], [0, null, dry.beforeFrontier]);
      assert.equal(counted.publications, 0);
      assert.deepEqual(writesSince(backend.log, from), []);
      assert.equal(transactionsOf(backend.log.slice(from)).length, 1, 'the dry run is one read transaction');
      assert.deepEqual(await rawState(inner, IMAGE), before);

      // Removing what is unreachable leaves a plan that removes nothing.
      await collectUnreachableImageRecords({images, imageId: IMAGE});
      const collected = await rawState(inner, IMAGE);
      from = backend.log.length;
      ({images: counting, counted} = countingPublications(images));
      const empty = await collectUnreachableImageRecords({images: counting, imageId: IMAGE});
      assert.deepEqual([empty.sweptCount, empty.receipts.length, empty.committedFrontier], [0, 0, null]);
      assert.equal(counted.publications, 0);
      assert.deepEqual(writesSince(backend.log, from), []);
      assert.equal(transactionsOf(backend.log.slice(from)).length, 1);
      assert.deepEqual(await rawState(inner, IMAGE), collected);
    });
  });

  // PR #438's publication is unchanged: a writer that commits between the capture and the
  // publication refuses the whole collection. Tells apart: a publication that states no frontier
  // or no versions, and a collector that plans again and goes on.
  test(`${backendName}: a writer between the capture and the publication refuses the collection`, async () => {
    await withImage(create, async ({backend, images}) => {
      const outcome = await interleave(backend, {
        imageId: IMAGE, skip: 1,
        held: () => collectUnreachableImageRecords({images, imageId: IMAGE}),
        other: () => images.setRoot(IMAGE, 'victim'),
      });
      assert.equal(outcome.heldReachedTransaction, true);
      assert.equal(outcome.other.ok, true, outcome.other.error?.message);
      assert.ok(outcome.held.error instanceof StreamRevisionConflictError, `got ${outcome.held.ok ? 'a receipt' : outcome.held.error?.message}`);
      assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther);
      assert.deepEqual(await danglingReferences(backend, IMAGE), []);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      // The capture, the writer, and the publication that was refused: none ran twice.
      assert.deepEqual([outcome.transactionCalls, outcome.transactionAttempts], [3, 3]);
    }, heldTransactionBackend);
  });

  // One Image on one backend. Tells apart: a capture that resolves a record on another node through
  // the Image service, outside its transaction.
  test(`${backendName}: a capture refuses peer topology and a record that lives on another node`, async () => {
    await withImage(create, async ({backend, images, inner}) => {
      const elsewhere = new ImageService({backend, locator: {locate: async () => null}});
      await assert.rejects(elsewhere.captureImageState(IMAGE), /requires a local Image with no peer topology/);
      await inner.put(R, 'moved', {kind: RELOCATED_RECORD_KIND, id: 'moved', imageId: IMAGE, recordKind: 'object', node: 'n2'}, {expectedVersion: 0});
      const from = backend.log.length;
      const outcome = await settle(collectUnreachableImageRecords({images, imageId: IMAGE}));
      assert.ok(outcome.error instanceof ImageCaptureIncompleteError, `got ${outcome.ok ? 'a receipt' : outcome.error?.message}`);
      assert.match(outcome.error.message, /lives on another node/);
      assert.deepEqual(writesSince(backend.log, from), []);
    });
  });
}
