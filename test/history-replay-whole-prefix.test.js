// Bead lagrange-images-7tox. The records of an Image at a frontier are the fold of the WHOLE
// ordered prefix of its history through that frontier. The records-only replay refuses anything
// else, as the replay that also answers the root does (bead lagrange-images-o840): a history
// that lacks an event otherwise becomes a diff, a merge base, a merge's working records or the
// content of a fork that is silently wrong.
//
// The fault is injected where the Images layer hears its history. Nothing here says a backend
// answers a partial history.
import assert from 'node:assert/strict';
import test from 'node:test';

import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {
  advanceBranch,
  createBranch,
  createRuntime,
  diffBranches,
  forkImageFromBranch,
  forkImageFromFrontier,
  mergeBranches,
  objectRef,
  textValue,
} from '../src/runtime.js';
import {
  ImageHistoryIncompleteError,
  diffImageFrontiers,
  reconstructImageRecordsAtFrontier,
} from '../src/graph/diff.js';
import {IMAGE_COLLECTION, history, records} from '../src/image/storage-layout.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

const MAIN = 'main-img';
const FEATURE = 'feature-img';
const FORK = 'fork-img';

const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];

const note = (imageId, id, label) => ({
  id,
  shape: objectRef(imageId, 'note-shape'),
  slots: {label: textValue(label)},
});

// MAIN holds `keep`, `change` and `drop` when FEATURE is forked from its branch `main`. FEATURE
// changes `change`, adds `fresh` and removes `drop`; MAIN adds `local`. `fork-point` is the base.
async function withFixture(createBackend, body) {
  const runtime = await createRuntime({backend: {instance: createBackend()}});
  try {
    const {images} = runtime;
    await images.createImage({id: MAIN});
    await images.putShape(MAIN, {id: 'note-shape', slots: [{id: 'label', name: 'label'}]});
    for (const id of ['keep', 'change', 'drop']) await images.putObject(MAIN, note(MAIN, id, `base-${id}`));
    await createBranch({images, imageId: MAIN, name: 'main'});
    await createBranch({images, imageId: MAIN, name: 'fork-point'});
    await forkImageFromBranch({
      images, imageId: MAIN, branchName: 'main', targetImageId: FEATURE, createBranchName: 'feature',
    });
    const change = await images.getObject(FEATURE, 'change');
    await images.putObject(FEATURE, note(FEATURE, 'change', 'feature-change'), {expectedVersion: change._version});
    await images.putObject(FEATURE, note(FEATURE, 'fresh', 'feature-fresh'));
    await images.sweepRecords(FEATURE, ['drop']);
    await advanceBranch({images, imageId: FEATURE, name: 'feature'});
    await images.putObject(MAIN, note(MAIN, 'local', 'main-local'));
    await advanceBranch({images, imageId: MAIN, name: 'main'});
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

// Everything stored for an Image: its Image record, every record entry with its version, and the
// head of its history.
async function storedState(runtime, imageId) {
  return {
    image: await runtime.backend.get(IMAGE_COLLECTION, imageId) ?? null,
    head: await runtime.backend.streamHead(history(imageId)),
    records: (await runtime.backend.scan(records(imageId))).map((entry) => JSON.stringify(entry)).sort(),
  };
}

// The same service, with the history of `imageId` passed through `answer(events, call)`, where
// `call` counts the history reads of that Image from 1.
function withHistoryOf(images, imageId, answer) {
  const seen = {calls: 0};
  const service = new Proxy(images, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key !== 'history') return value.bind(target);
      return async (id, ...rest) => {
        const events = await target.history(id, ...rest);
        if (id !== imageId) return events;
        seen.calls += 1;
        return answer(events, seen.calls);
      };
    },
  });
  return {service, seen};
}

// Each takes the whole history and the frontier the prefix must reach, and answers a history
// that is not that prefix.
const FAULTS = {
  'an event of the prefix is missing, later events are there': (events) => events.filter(({revision}) => revision !== 3),
  'the event at the frontier is missing': (events, frontier) => events.filter(({revision}) => revision !== frontier),
  'an event of the prefix is there twice': (events) => [...events.slice(0, 3), events[2], ...events.slice(3)],
  'two events of the prefix are out of order': (events) => [events[0], events[2], events[1], ...events.slice(3)],
  'the prefix is short': (events, frontier) => events.slice(0, frontier - 1),
  'no events at all': () => [],
};

const refusedAsIncomplete = async (promise, label) => {
  const outcome = await promise.then(() => null, (error) => error);
  assert.ok(
    outcome instanceof ImageHistoryIncompleteError,
    `${label}: got ${outcome ? `${outcome.name}: ${outcome.message}` : 'an answer'}`,
  );
  return outcome;
};

for (const [name, createBackend] of BACKENDS) {
  test(`${name}: the records of a frontier are answered only from the whole prefix through it`, async () => {
    await withFixture(createBackend, async ({images}) => {
      const head = await images.frontier(MAIN);
      const frontier = head - 2;
      const whole = await reconstructImageRecordsAtFrontier({images, imageId: MAIN, frontier});
      assert.ok(Array.isArray(whole) && whole.length > 0);
      for (const [label, fault] of Object.entries(FAULTS)) {
        const {service} = withHistoryOf(images, MAIN, (events) => fault(events, frontier));
        const refused = await refusedAsIncomplete(reconstructImageRecordsAtFrontier({images: service, imageId: MAIN, frontier}), label);
        assert.equal(refused.frontier, frontier, label);
      }
      // Not a list of events at all is a programming error, not an incomplete history.
      const {service: none} = withHistoryOf(images, MAIN, () => null);
      await assert.rejects(reconstructImageRecordsAtFrontier({images: none, imageId: MAIN, frontier}), TypeError);

      // What follows the frontier is not this prefix's concern, and revision zero needs no event.
      const {service: later} = withHistoryOf(images, MAIN, (events) => events.filter(({revision}) => revision !== frontier + 1));
      assert.deepEqual(await reconstructImageRecordsAtFrontier({images: later, imageId: MAIN, frontier}), whole);
      const {service: exact} = withHistoryOf(images, MAIN, (events) => events.slice(0, frontier));
      assert.deepEqual(await reconstructImageRecordsAtFrontier({images: exact, imageId: MAIN, frontier}), whole);
      const {service: empty} = withHistoryOf(images, MAIN, () => []);
      assert.deepEqual(await reconstructImageRecordsAtFrontier({images: empty, imageId: MAIN, frontier: 0}), []);
    });
  });

  test(`${name}: a diff of two frontiers is refused when the prefix through either is not whole`, async () => {
    await withFixture(createBackend, async ({images}) => {
      const head = await images.frontier(MAIN);
      const whole = await diffImageFrontiers({images, imageId: MAIN, fromFrontier: 2, toFrontier: head});
      assert.equal(whole.identical, false);
      // Missing between the two frontiers: the prefix through the later one is not whole.
      const {service: between} = withHistoryOf(images, MAIN, (events) => events.filter(({revision}) => revision !== 4));
      await refusedAsIncomplete(diffImageFrontiers({images: between, imageId: MAIN, fromFrontier: 2, toFrontier: head}), 'between');
      await refusedAsIncomplete(diffImageFrontiers({images: between, imageId: MAIN, fromFrontier: head, toFrontier: 2}), 'between, reversed');
      // Missing before both.
      const {service: before} = withHistoryOf(images, MAIN, (events) => events.filter(({revision}) => revision !== 1));
      await refusedAsIncomplete(diffImageFrontiers({images: before, imageId: MAIN, fromFrontier: 2, toFrontier: 3}), 'before both');
      // Missing after both: neither prefix needs it.
      const {service: after} = withHistoryOf(images, MAIN, (events) => events.filter(({revision}) => revision !== head));
      assert.deepEqual(
        await diffImageFrontiers({images: after, imageId: MAIN, fromFrontier: 2, toFrontier: head - 1}),
        await diffImageFrontiers({images, imageId: MAIN, fromFrontier: 2, toFrontier: head - 1}),
      );
    });
  });

  // The reproducer of the fork: the put of `change` is missing from the history the fork reads.
  // Folding what is there gives a fork without `change`, stored as a new Image.
  // Tells apart: a fork that creates its target from whatever the history read answered.
  test(`${name}: a fork from a history that lacks an event is refused and leaves no target Image`, async () => {
    await withFixture(createBackend, async (runtime) => {
      const {images} = runtime;
      const events = await images.history(MAIN);
      const changePut = events.find((event) => event.type === 'object.put' && event.object?.id === 'change');
      assert.ok(changePut, 'the fixture has no put of change');
      const frontier = (await images.frontier(MAIN)) - 1;
      assert.ok(changePut.revision <= frontier);
      const nothing = {image: null, head: 0, records: []};
      const sourceBefore = await storedState(runtime, MAIN);

      const {service} = withHistoryOf(images, MAIN, (all) => all.filter(({revision}) => revision !== changePut.revision));
      for (const [label, fork] of [
        ['at a stated frontier', () => forkImageFromFrontier({images: service, sourceImageId: MAIN, frontier, targetImageId: FORK})],
        ['at the head', () => forkImageFromFrontier({images: service, sourceImageId: MAIN, targetImageId: FORK})],
        ['from a branch', () => forkImageFromBranch({images: service, imageId: MAIN, branchName: 'main', targetImageId: FORK})],
        ['with a branch in the target', () => forkImageFromFrontier({images: service, sourceImageId: MAIN, targetImageId: FORK, createBranchName: 'copy'})],
      ]) {
        await refusedAsIncomplete(fork(), label);
        assert.deepEqual(await storedState(runtime, FORK), nothing, `${label}: something of the target Image is stored`);
        assert.equal((await images.listImages()).some(({id}) => id === FORK), false, label);
      }
      assert.deepEqual(await storedState(runtime, MAIN), sourceBefore);

      // The whole history: the fork is made, with `change`.
      const made = await forkImageFromFrontier({images, sourceImageId: MAIN, frontier, targetImageId: FORK});
      assert.equal(made.targetImageId, FORK);
      assert.deepEqual((await images.getObject(FORK, 'change'))?.slots.label, textValue('base-change'));
    });
  });

  test(`${name}: a branch diff and a merge plan are refused when the history of a side is not whole`, async () => {
    await withFixture(createBackend, async (runtime) => {
      const {images} = runtime;
      const before = [await storedState(runtime, MAIN), await storedState(runtime, FEATURE)];
      for (const [imageId, label] of [[MAIN, 'the target Image'], [FEATURE, 'the source Image']]) {
        const {service} = withHistoryOf(images, imageId, (events) => events.filter(({revision}) => revision !== 2));
        await refusedAsIncomplete(diffBranches({
          images: service, imageId: MAIN, baseBranch: 'fork-point', targetBranch: 'feature', targetImageId: FEATURE,
        }), `diffBranches, ${label}`);
        for (const apply of [false, true]) {
          await refusedAsIncomplete(mergeBranches({
            images: service, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point', apply,
          }), `mergeBranches apply ${apply}, ${label}`);
        }
      }
      assert.deepEqual([await storedState(runtime, MAIN), await storedState(runtime, FEATURE)], before);
    });
  });

  // An applying merge reads the target Image's history once more than its plan does: for the
  // working records at the head, after base, target and source were reconstructed. Only THAT
  // read answers a history with an event missing.
  // Tells apart: a merge that applies its plan over working records folded from a partial history.
  test(`${name}: an applying merge whose working-head reconstruction hears a partial history applies nothing`, async () => {
    await withFixture(createBackend, async (runtime) => {
      const {images} = runtime;
      const merge = (service, options = {}) => mergeBranches({
        images: service, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point', ...options,
      });
      const before = [await storedState(runtime, MAIN), await storedState(runtime, FEATURE)];

      // How many times the plan reads the target's history, and how many times an applying merge
      // has read it when it tells its caller what it is about to write. Neither run writes.
      const planning = withHistoryOf(images, MAIN, (events) => events);
      assert.deepEqual({...await merge(planning.service, {apply: false})}.applied, false);
      const applying = withHistoryOf(images, MAIN, (events) => events);
      const stop = new Error('stopped before the first write');
      let readsWhenTold = null;
      await assert.rejects(merge(applying.service, {
        beforeApply: async () => { readsWhenTold = applying.seen.calls; throw stop; },
      }), (error) => error === stop);
      assert.equal(readsWhenTold, planning.seen.calls + 1, 'the working-head reconstruction is not one more read of the history');
      assert.deepEqual([await storedState(runtime, MAIN), await storedState(runtime, FEATURE)], before);

      // The other inputs succeed; the last read, the working records at the head, does not.
      const workingRead = readsWhenTold;
      let told = 0;
      const faulty = withHistoryOf(images, MAIN, (events, call) => (
        call === workingRead ? events.filter(({revision}) => revision !== 2) : events
      ));
      const refused = await refusedAsIncomplete(merge(faulty.service, {beforeApply: async () => { told += 1; }}), 'the working-head read');
      assert.equal(refused.frontier, before[0].head);
      assert.equal(faulty.seen.calls, workingRead, 'the merge went on reading after the refusal');
      assert.equal(told, 0, 'the caller was told of writes');
      assert.deepEqual([await storedState(runtime, MAIN), await storedState(runtime, FEATURE)], before);

      // The control: with its history whole, the same merge applies.
      const applied = await merge(images);
      assert.deepEqual({clean: applied.clean, applied: applied.applied}, {clean: true, applied: true});
      assert.deepEqual((await images.getObject(MAIN, 'change'))?.slots.label, textValue('feature-change'));
    });
  });
}
