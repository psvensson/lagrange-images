import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BranchConflictError,
  advanceBranch,
  createBranch,
  createProject,
  createRuntime,
  forkImageFromBranch,
  mergeBranches,
  objectRef,
  textValue,
} from '../src/runtime.js';
import {history, records} from '../src/image/storage-layout.js';

// Applying a branch merge is one publication (bead lagrange-images-7pe2): its record writes, its
// removals and the advance of the target branch become visible together or not at all, and they
// are conditional on the target Image not having moved since the merge observed it.
//
// These witnesses say nothing about HOW the merge writes. They count whatever mutating calls the
// merge makes on the Image service, interrupt or interleave each one, and compare the target
// Image's raw stored state: every record with its version, tombstones included, and the head of
// its history.

const MAIN = 'main-img';
const FEATURE = 'feature-img';

const note = (imageId, id, label) => ({
  id,
  shape: objectRef(imageId, 'note-shape'),
  slots: {label: textValue(label)},
});

// MAIN holds `keep`, `change` and `drop` when FEATURE is forked from its branch `main`. FEATURE
// then changes `change`, adds `fresh` and removes `drop`; MAIN adds `local`. Merging `feature`
// into `main` writes `change` and `fresh`, removes `drop` and advances `main`.
async function withFixture(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    await images.createImage({id: MAIN});
    await images.putShape(MAIN, {id: 'note-shape', slots: [{id: 'label', name: 'label'}]});
    for (const id of ['keep', 'change', 'drop']) await images.putObject(MAIN, note(MAIN, id, `base-${id}`));
    await createProject({images, imageId: MAIN, projectId: 'app', name: 'app'});
    await createBranch({images, imageId: MAIN, name: 'main'});
    await createBranch({images, imageId: MAIN, name: 'other'});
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

// The raw stored state of an Image: every record entry (tombstones included) with its version,
// and the head of its history. Timestamps are left out so two runs of one scenario compare equal.
const TIMESTAMPS = new Set(['updatedAt', 'createdAt', 'sweptAt', 'at']);
async function storedState(runtime, imageId) {
  const entries = await runtime.backend.scan(records(imageId));
  const lines = entries
    .map((entry) => JSON.stringify(entry, (key, value) => (TIMESTAMPS.has(key) ? undefined : value)))
    .sort();
  return {head: await runtime.backend.streamHead(history(imageId)), records: lines};
}

const sameState = (a, b) => a.head === b.head && a.records.length === b.records.length
  && a.records.every((line, index) => line === b.records[index]);

// Every call that can change an Image, by name, so a merge that starts writing through a method
// that does not exist today is still counted. `before(index, name)` runs before the call is made,
// `after(index, name)` once it has returned.
const MUTATING = /^(put|create|sweep|apply|publish|commit|relocate|delete|remove)/;
function countingImages(images, {before = async () => {}, after = async () => {}} = {}) {
  let writes = 0;
  const proxy = new Proxy(images, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== 'function') return value;
      if (typeof property !== 'string' || !MUTATING.test(property)) return value.bind(target);
      return async (...args) => {
        writes += 1;
        const index = writes;
        await before(index, property);
        const result = await value.apply(target, args);
        await after(index, property);
        return result;
      };
    },
  });
  return {images: proxy, writeCount: () => writes};
}

const merge = (images) => mergeBranches({
  images, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature',
});

// What a complete merge leaves, and how many mutating calls it takes.
async function completeMerge() {
  return await withFixture(async (runtime) => {
    const before = await storedState(runtime, MAIN);
    const counting = countingImages(runtime.images);
    const result = await merge(counting.images);
    assert.equal(result.applied, true);
    const after = await storedState(runtime, MAIN);
    assert.equal(sameState(before, after), false, 'the fixture merge must change the target Image');
    return {before, after, writes: counting.writeCount()};
  });
}

test('the fixture merge writes the target Image through at least one counted call', async () => {
  const complete = await completeMerge();
  assert.ok(complete.writes >= 1, 'no mutating call was counted: every witness below would pass vacuously');
});

test('a merge interrupted at any write leaves the target Image exactly as it was or exactly merged', async () => {
  const complete = await completeMerge();
  const partial = [];
  for (let failAt = 1; failAt <= complete.writes; failAt += 1) {
    for (const mode of ['before the write', 'after the write returned']) {
      // eslint-disable-next-line no-await-in-loop
      await withFixture(async (runtime) => {
        const before = await storedState(runtime, MAIN);
        const fault = async (index, name) => {
          if (index === failAt) throw new Error(`injected failure ${mode} at call ${index} (${name})`);
        };
        const counting = countingImages(runtime.images, mode === 'before the write' ? {before: fault} : {after: fault});
        await assert.rejects(merge(counting.images), /injected failure/);
        const after = await storedState(runtime, MAIN);
        // The fixture is deterministic, so every run starts from the same stored state.
        assert.equal(sameState(before, complete.before), true);
        if (!sameState(after, before) && !sameState(after, complete.after)) {
          partial.push(`failure ${mode} at call ${failAt} of ${complete.writes}: head ${before.head} -> ${after.head}`
            + ` (complete merge: ${complete.after.head})`);
        }
      });
    }
  }
  assert.deepEqual(partial, [], 'a partially applied merge was left in the target Image');
});

// A writer that gets in between the merge's last check and any of its writes. The merge was
// planned against the Image as it was observed, so it must refuse, and the target Image must then
// hold what it held before plus exactly what the other writer did.
const COMPETITORS = {
  'an unrelated record written in the target Image': async (images) => {
    await images.putObject(MAIN, note(MAIN, 'intruder', 'written-by-another-writer'));
  },
  'a record the merge writes, changed by another writer': async (images) => {
    const change = await images.getObject(MAIN, 'change');
    await images.putObject(MAIN, note(MAIN, 'change', 'changed-by-another-writer'), {expectedVersion: change._version});
  },
  'a record the merge removes, removed by another writer': async (images) => {
    await images.sweepRecords(MAIN, ['drop']);
  },
  'another branch of the target Image advanced': async (images) => {
    await advanceBranch({images, imageId: MAIN, name: 'other'});
  },
};

for (const [label, compete] of Object.entries(COMPETITORS)) {
  test(`${label} before any write of the merge refuses the whole merge`, async () => {
    const complete = await completeMerge();
    const violations = [];
    for (let at = 1; at <= complete.writes; at += 1) {
      // What the other writer alone leaves in the target Image.
      // eslint-disable-next-line no-await-in-loop
      const alone = await withFixture(async (runtime) => {
        await compete(runtime.images);
        return await storedState(runtime, MAIN);
      });
      // eslint-disable-next-line no-await-in-loop
      await withFixture(async (runtime) => {
        const counting = countingImages(runtime.images, {
          before: async (index) => { if (index === at) await compete(runtime.images); },
        });
        let outcome = 'completed';
        try {
          await merge(counting.images);
        } catch (error) {
          outcome = error instanceof BranchConflictError ? 'BranchConflictError' : `${error.name}: ${error.message}`;
        }
        const after = await storedState(runtime, MAIN);
        if (outcome !== 'BranchConflictError' || !sameState(after, alone)) {
          violations.push(`other writer before call ${at} of ${complete.writes}: merge ${outcome};`
            + ` target ${sameState(after, alone) ? 'holds only the other writer\'s change' : 'holds a mix'}`);
        }
      });
    }
    assert.deepEqual(violations, []);
  });
}

test('a write in the source Image during the apply does not disturb the merge', async () => {
  const complete = await completeMerge();
  for (let at = 1; at <= complete.writes; at += 1) {
    // eslint-disable-next-line no-await-in-loop
    await withFixture(async (runtime) => {
      const counting = countingImages(runtime.images, {
        before: async (index) => {
          if (index === at) await runtime.images.putObject(FEATURE, note(FEATURE, 'later', 'after-the-plan'));
        },
      });
      const result = await merge(counting.images);
      assert.equal(result.applied, true);
      assert.equal(sameState(await storedState(runtime, MAIN), complete.after), true,
        `a source write before call ${at} changed what the merge left in the target`);
    });
  }
});
