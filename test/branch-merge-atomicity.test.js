import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BranchConflictError,
  advanceBranch,
  branchObjectId,
  createBranch,
  createProject,
  createRuntime,
  deleteBranch,
  diffBranches,
  forkImageFromBranch,
  getBranch,
  mergeBranches,
  objectRef,
  textValue,
} from '../src/runtime.js';
import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {history, records} from '../src/image/storage-layout.js';
import {
  FAILURE_MODES,
  IMMEDIATE_RETRY_TIMING,
  createCoreV044TransactionalRuntime,
  failingAt,
  withEveryRunFailingAt,
  withMutatingCalls,
  withRejectionEnvelope,
  withTransaction,
} from './support/backend-transaction-probe.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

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
// into `main` writes `change` and `fresh`, removes `drop` and advances `main`. The branch
// `fork-point` stays at the frontier FEATURE was forked from: it is the base every merge between
// the two Images states (ADR 0114). `create` builds
// the backend; left out, it is the mock. `baseIds` are further records MAIN holds before the fork,
// and `targetChanges` further changes MAIN makes before it advances `main`: those are on the
// target branch and not on the source.
async function withFixture(body, {create = null, baseIds = [], targetChanges = async () => {}} = {}) {
  const runtime = await createRuntime({backend: create ? {instance: create()} : {mode: 'mock'}});
  try {
    const {images} = runtime;
    await images.createImage({id: MAIN});
    await images.putShape(MAIN, {id: 'note-shape', slots: [{id: 'label', name: 'label'}]});
    for (const id of ['keep', 'change', 'drop', ...baseIds]) await images.putObject(MAIN, note(MAIN, id, `base-${id}`));
    await createProject({images, imageId: MAIN, projectId: 'app', name: 'app'});
    await createBranch({images, imageId: MAIN, name: 'main'});
    await createBranch({images, imageId: MAIN, name: 'other'});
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
    await targetChanges(images);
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
  images, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point',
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

// ---------------------------------------------------------------------------------------------
// ADR 0109: the merge is ONE publication through `publishRecordChangesAtFrontier`. The witnesses
// below look inside that publication, at the backend transaction, on the mock and on the SQL
// adapter over SQLite. Neither says anything about isolation between overlapping transactions on
// a distributed backend: that is the real Lagrange lane's proof
// (fixtures/record-publication-overlap-scenario.js).

const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];

// The whole raw stored state of an Image: every record entry with its version, tombstones
// included, every history event, and the stream head. Timestamps are left out.
const plain = (value) => JSON.parse(JSON.stringify(value, (key, item) => (TIMESTAMPS.has(key) ? undefined : item)));
async function rawState(runtime, imageId = MAIN) {
  return plain({
    head: await runtime.backend.streamHead(history(imageId)),
    records: await runtime.backend.scan(records(imageId)),
    events: await runtime.backend.readStream(history(imageId)),
  });
}

const recordOf = (state, id) => state.records.find(({key}) => key === id)?.value ?? null;
const MAIN_HEAD = branchObjectId('main');
const MERGED_IDS = ['change', 'fresh', 'drop', MAIN_HEAD];

// What the undisturbed merge leaves on a backend.
const undisturbed = (create) => withFixture(async (runtime) => {
  const before = await rawState(runtime);
  const result = await merge(runtime.images);
  assert.equal(result.applied, true);
  return {before, after: await rawState(runtime), result};
}, {create});

const named = (name) => (error) => {
  assert.equal(error?.name, name, `received ${error?.name}: ${error?.message}`);
  return true;
};

for (const [backendName, create] of BACKENDS) {
  test(`${backendName}: the merge is one publication of its records, its removal, their history and the branch advance`, async () => {
    await withFixture(async (runtime) => {
      const before = await rawState(runtime);
      const frontier = before.head;
      const counting = countingImages(runtime.images);
      let backendCalls = 0;
      let transactions = 0;
      const result = await withTransaction(runtime.backend, (transact, work) => {
        transactions += 1;
        return transact(work);
      }, () => withMutatingCalls(runtime.backend, (name, call) => { backendCalls += 1; return call(); }, () => merge(counting.images)));
      assert.equal(counting.writeCount(), 1, 'one mutating call on the Image service');
      assert.equal(transactions, 1, 'one backend transaction');
      assert.equal(backendCalls, 8, 'four puts and four conditional appends');

      const after = await rawState(runtime);
      assert.equal(after.head, frontier + 4);
      assert.deepEqual(after.events.slice(0, frontier), before.events);
      assert.deepEqual(
        after.events.slice(frontier).map((event) => ({type: event.type, id: event.objectId ?? event.recordId, revision: event.revision})),
        [
          {type: 'object.put', id: 'change', revision: frontier + 1},
          {type: 'object.put', id: 'fresh', revision: frontier + 2},
          {type: 'record.swept', id: 'drop', revision: frontier + 3},
          {type: 'object.put', id: MAIN_HEAD, revision: frontier + 4},
        ],
      );
      // The branch records the frontier the Image has once the records and the removal are
      // published, and its own head record is the publication's last event.
      assert.equal(result.targetBranch.frontier.revision, frontier + 3);
      assert.deepEqual((await getBranch({images: runtime.images, imageId: MAIN, name: 'main'})).descriptor, result.targetBranch);
      assert.equal(recordOf(after, 'drop').kind, 'swept');
      assert.equal(recordOf(after, 'local')._version, 1, 'a record only the target changed is not rewritten');
      // Every record the publication did not name is stored exactly as it was.
      for (const {key, value} of before.records) {
        if (!MERGED_IDS.includes(key)) assert.deepEqual(recordOf(after, key), value, key);
      }
    }, {create});
  });

  // What `beforeApply` was told is what the one publication commits, at the frontier the plan was
  // made against. The publication is observed at the Image service: its change list and its
  // expected frontier.
  const observedPublication = (images, onCall = () => {}) => {
    const calls = [];
    const proxy = new Proxy(images, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== 'function') return value;
        if (property !== 'publishRecordChangesAtFrontier') return value.bind(target);
        return async (imageId, changes, expectedFrontier) => {
          onCall();
          calls.push({imageId, changes: plain(changes), expectedFrontier});
          return await target.publishRecordChangesAtFrontier(imageId, changes, expectedFrontier);
        };
      },
    });
    return {images: proxy, calls};
  };
  const announcedMerge = (images, during = async () => {}) => {
    const announced = [];
    const run = mergeBranches({
      images, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point',
      beforeApply: async (told) => {
        announced.push(told);
        await during();
      },
    });
    return {announced, run};
  };

  test(`${backendName}: the publication commits exactly what beforeApply was told, at the frontier the plan was made against`, async () => {
    // Control: the undisturbed merge.
    const control = await withFixture(async (runtime) => {
      const frontier = await runtime.images.frontier(MAIN);
      const headVersion = (await runtime.backend.get(records(MAIN), MAIN_HEAD))._version;
      let authorized = false;
      const seen = observedPublication(runtime.images, () => {
        assert.equal(authorized, true, 'the publication was asked for before beforeApply returned');
      });
      const {announced, run} = announcedMerge(seen.images, async () => { authorized = true; });
      const result = await run;
      assert.equal(result.applied, true);
      assert.equal(announced.length, 1, 'beforeApply was called once');
      assert.deepEqual(plain(announced[0]), {
        writeIds: ['change', 'fresh', 'local'],
        removeIds: ['drop'],
        foreignReads: [],
        edgeWriteTargets: [{imageId: MAIN, objectId: 'note-shape'}],
      });
      assert.equal(seen.calls.length, 1, 'one publication');
      const [{imageId, changes, expectedFrontier}] = seen.calls;
      assert.equal(imageId, MAIN);
      assert.equal(expectedFrontier, frontier, 'conditional on the frontier read before the plan was made');
      // Every put names an announced write, every removal an announced removal, and the one
      // remaining change is the target branch head, from the version read for the plan.
      const puts = changes.slice(0, -1).filter((change) => !('remove' in change));
      const removes = changes.slice(0, -1).filter((change) => 'remove' in change);
      for (const change of puts) assert.ok(announced[0].writeIds.includes((change.update ?? change.insert).id));
      assert.deepEqual(removes.map((change) => change.remove), announced[0].removeIds);
      const last = changes.at(-1);
      assert.equal(last.update.id, MAIN_HEAD);
      assert.equal(last.expectedVersion, headVersion);
      // What is published for each record is the plan's record, not something read again.
      const planned = new Map(plain(result.mergePlan.mergedRecords).map((record) => [record.id, record]));
      for (const change of puts) {
        const spec = change.update ?? change.insert;
        assert.deepEqual(spec.slots, planned.get(spec.id).slots, spec.id);
      }
      return {announced: plain(announced[0]), changes, expectedFrontier, after: await rawState(runtime)};
    }, {create});

    // The source branch moves while the caller authorizes: what is published is still the plan
    // that was announced, not a plan made again from the newer source.
    await withFixture(async (runtime) => {
      const {images} = runtime;
      const seen = observedPublication(images);
      const {announced, run} = announcedMerge(seen.images, async () => {
        await images.putObject(FEATURE, note(FEATURE, 'late', 'feature-late'));
        const fresh = await images.getObject(FEATURE, 'fresh');
        await images.putObject(FEATURE, note(FEATURE, 'fresh', 'feature-later'), {expectedVersion: fresh._version});
        await advanceBranch({images, imageId: FEATURE, name: 'feature'});
      });
      assert.equal((await run).applied, true);
      assert.deepEqual(plain(announced[0]), control.announced);
      assert.deepEqual(seen.calls, [{imageId: MAIN, changes: control.changes, expectedFrontier: control.expectedFrontier}]);
      assert.deepEqual(await rawState(runtime), control.after);
    }, {create});

    // The target moves while the caller authorizes: the authorized plan is for another state,
    // and no publication is asked for. The target holds the other writer's change alone.
    const alone = await withFixture(async (runtime) => {
      await advanceBranch({images: runtime.images, imageId: MAIN, name: 'other'});
      return await rawState(runtime);
    }, {create});
    await withFixture(async (runtime) => {
      const {images} = runtime;
      const seen = observedPublication(images);
      const {run} = announcedMerge(seen.images, () => advanceBranch({images, imageId: MAIN, name: 'other'}));
      await assert.rejects(run, (error) => error instanceof BranchConflictError);
      assert.deepEqual(seen.calls, []);
      assert.deepEqual(await rawState(runtime), alone);
    }, {create});

    // A refusal by the caller: nothing is published and the target is untouched.
    await withFixture(async (runtime) => {
      const before = await rawState(runtime);
      const seen = observedPublication(runtime.images);
      const {run} = announcedMerge(seen.images, async () => { throw new Error('not authorized'); });
      await assert.rejects(run, /not authorized/);
      assert.deepEqual(seen.calls, []);
      assert.deepEqual(await rawState(runtime), before);
    }, {create});
  });

  test(`${backendName}: a failure at any mutating backend call of the merge's publication leaves the target byte-identical, and a new merge then applies`, async () => {
    const complete = await undisturbed(create);
    for (let failAt = 1; failAt <= 8; failAt += 1) {
      for (const mode of FAILURE_MODES) {
        // eslint-disable-next-line no-await-in-loop
        await withFixture(async (runtime) => {
          const before = await rawState(runtime);
          assert.deepEqual(before, complete.before);
          await withMutatingCalls(runtime.backend, failingAt(failAt, mode), () => assert.rejects(
            merge(runtime.images),
            // Not a conflict and not a refusal: the backend failed with something that is not one
            // of its contract conflicts, so the merge does not claim that nothing was written.
            (error) => named('RecordPublicationOutcomeUnknownError')(error) && !(error instanceof BranchConflictError),
          ));
          assert.deepEqual(await rawState(runtime), before, `failure ${mode} ${failAt} left something in the target`);
          // The caller reads the Image and merges again: the whole merge, once.
          assert.equal((await merge(runtime.images)).applied, true);
          assert.deepEqual(await rawState(runtime), complete.after);
        }, {create});
      }
    }
  });

  test(`${backendName}: a failure after the backend committed is an unknown outcome, the target is fully merged, and merging again applies nothing twice`, async () => {
    const complete = await undisturbed(create);
    await withFixture(async (runtime) => {
      await withTransaction(runtime.backend, async (transact, work) => {
        await transact(work);
        throw new Error('injected failure after commit');
      }, () => assert.rejects(merge(runtime.images), (error) => {
        named('RecordPublicationOutcomeUnknownError')(error);
        assert.ok(!(error instanceof BranchConflictError), 'an unknown outcome is not a conflict');
        assert.match(error.message, /may or may not have been committed/);
        return true;
      }));
      // The merge was committed whole, although the caller was told the outcome is unknown.
      assert.deepEqual(await rawState(runtime), complete.after);

      // The caller cannot know, so it merges again. Every record is already in its merged
      // state: the second merge publishes the branch advance and nothing else.
      const again = await merge(runtime.images);
      assert.equal(again.applied, true);
      const after = await rawState(runtime);
      assert.equal(after.head, complete.after.head + 1);
      assert.deepEqual(after.events.slice(0, complete.after.head), complete.after.events);
      assert.deepEqual(
        after.events.slice(complete.after.head).map(({type, objectId}) => ({type, objectId})),
        [{type: 'object.put', objectId: MAIN_HEAD}],
      );
      for (const {key, value} of complete.after.records) {
        if (key !== MAIN_HEAD) assert.deepEqual(recordOf(after, key), value, `${key} was written again`);
      }
      assert.equal(again.targetBranch.frontier.revision, complete.after.head);
    }, {create});
  });

  // Another writer that acts after every check of the merge, at the entry of the publication's
  // transaction. Only the conditions inside the transaction can refuse it. The last one writes
  // the target branch head on the raw backend: its version moves and the Image frontier does not.
  const AT_ENTRY = {
    ...COMPETITORS,
    'the target branch head rewritten without history': async (images, runtime) => {
      const {_version, ...current} = await runtime.backend.get(records(MAIN), MAIN_HEAD);
      await runtime.backend.put(records(MAIN), MAIN_HEAD, current, {expectedVersion: _version});
    },
  };
  for (const [label, compete] of Object.entries(AT_ENTRY)) {
    test(`${backendName}: ${label} at the entry of the publication's transaction refuses the whole merge`, async () => {
      const alone = await withFixture(async (runtime) => {
        await compete(runtime.images, runtime);
        return await rawState(runtime);
      }, {create});
      await withFixture(async (runtime) => {
        const before = await rawState(runtime);
        let intervened = false;
        await withTransaction(runtime.backend, async (transact, work) => {
          if (!intervened) {
            intervened = true;
            await compete(runtime.images, runtime);
          }
          return await transact(work);
        }, () => assert.rejects(merge(runtime.images), (error) => {
          assert.ok(error instanceof BranchConflictError, `received ${error?.name}: ${error?.message}`);
          assert.equal(error.cause, undefined, 'the backend conflict is translated, not attached');
          return true;
        }));
        assert.equal(intervened, true);
        const after = await rawState(runtime);
        assert.notDeepEqual(after, before, 'the other writer really wrote');
        assert.deepEqual(after, alone, 'the target holds the other writer\'s change and nothing of the merge');
      }, {create});
    });
  }

  test(`${backendName}: a merge on an Image with peer topology is refused before any effect; the diff and the plan stay available`, async () => {
    await withFixture(async (runtime) => {
      const {images} = runtime;
      const before = await rawState(runtime);
      const peer = new MockBackend();
      await peer.start();
      try {
        images.locator.registerPeer('peer', peer);
        const counting = countingImages(images);
        await assert.rejects(merge(counting.images), /requires a local Image with no peer topology/);
        assert.deepEqual(await rawState(runtime), before);
        assert.deepEqual(await peer.scan(records(MAIN)), []);
        const plan = await mergeBranches({
          images, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point', apply: false,
        });
        assert.deepEqual({clean: plan.clean, applied: plan.applied}, {clean: true, applied: false});
        const diff = await diffBranches({images, imageId: MAIN, baseBranch: 'main', targetBranch: 'feature', targetImageId: FEATURE});
        assert.equal(diff.identical, false);
        assert.deepEqual(await rawState(runtime), before);
      } finally {
        images.locator.unregisterPeer('peer');
        await peer.stop();
      }
      assert.equal((await merge(images)).applied, true);
    }, {create});
  });

  test(`${backendName}: branch bookkeeping since the target branch frontier is not divergence`, async () => {
    const complete = await undisturbed(create);
    await withFixture(async (runtime) => {
      const {images} = runtime;
      // Every kind of record the branch machinery writes: an advance of another branch, a new
      // branch (its head and, in an Image that had none, the head Shape) and a deleted one.
      await advanceBranch({images, imageId: MAIN, name: 'other'});
      await createBranch({images, imageId: MAIN, name: 'extra'});
      await deleteBranch({images, imageId: MAIN, name: 'other'});
      const before = await rawState(runtime);
      assert.ok(before.head > complete.before.head, 'the Image head moved past the target branch frontier');
      const result = await merge(images);
      assert.equal(result.applied, true);
      const after = await rawState(runtime);
      for (const id of ['change', 'fresh', 'drop']) assert.deepEqual(recordOf(after, id), recordOf(complete.after, id), id);
      assert.equal(after.head, before.head + 4);
    }, {create});
  });

  // Each working change is made after the target branch was last advanced and is on neither
  // branch. `diverged` names the records the merge must refuse over.
  const WORKING_CHANGES = {
    'a record the merge does not touch, added': {
      change: (images) => images.putObject(MAIN, note(MAIN, 'stray', 'working-stray')),
      diverged: ['stray'],
    },
    'a record the merge does not touch, changed': {
      change: async (images) => {
        const keep = await images.getObject(MAIN, 'keep');
        await images.putObject(MAIN, note(MAIN, 'keep', 'working-keep'), {expectedVersion: keep._version});
      },
      diverged: ['keep'],
    },
    'a record the merge does not touch, removed': {
      change: (images) => images.sweepRecords(MAIN, ['keep']),
      diverged: ['keep'],
    },
    'a record the merge writes, changed': {
      change: async (images) => {
        const change = await images.getObject(MAIN, 'change');
        await images.putObject(MAIN, note(MAIN, 'change', 'working-change'), {expectedVersion: change._version});
      },
      diverged: ['change'],
    },
    'a record the merge creates, created with other content': {
      change: (images) => images.putObject(MAIN, note(MAIN, 'fresh', 'working-fresh')),
      diverged: ['fresh'],
    },
  };
  for (const [label, {change, diverged}] of Object.entries(WORKING_CHANGES)) {
    test(`${backendName}: working divergence (${label}) refuses the merge before any effect`, async () => {
      // Control: the same merge, announced and applied, when there is no working change.
      await withFixture(async (runtime) => {
        await advanceBranch({images: runtime.images, imageId: MAIN, name: 'other'});
        const counting = countingImages(runtime.images);
        let asked = false;
        const result = await mergeBranches({
          images: counting.images, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point',
          beforeApply: () => { asked = true; },
        });
        assert.deepEqual({applied: result.applied, asked, writes: counting.writeCount()}, {applied: true, asked: true, writes: 1});
      }, {create});
      await withFixture(async (runtime) => {
        const {images} = runtime;
        await change(images);
        // Bookkeeping on top changes nothing about the answer.
        await advanceBranch({images, imageId: MAIN, name: 'other'});
        const before = await rawState(runtime);
        const counting = countingImages(images);
        let asked = false;
        await assert.rejects(mergeBranches({
          images: counting.images, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point',
          beforeApply: () => { asked = true; },
        }), (error) => {
          named('BranchDivergenceError')(error);
          assert.ok(!(error instanceof BranchConflictError), 'divergence is not a conflict with another writer');
          assert.deepEqual(error.divergedIds, diverged);
          assert.equal(error.branchName, 'main');
          return true;
        });
        assert.equal(counting.writeCount(), 0, 'no mutating call was made');
        assert.equal(asked, false, 'the apply was never announced');
        assert.deepEqual(await rawState(runtime), before);
        // The plan itself stays available.
        const plan = await mergeBranches({
          images, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point', apply: false,
        });
        assert.equal(plan.applied, false);
      }, {create});
    });
  }

  test(`${backendName}: a working change committed to the target branch, or already the merged state, is not divergence`, async () => {
    const complete = await undisturbed(create);
    // Committed: the branch is advanced over the working change, which is then the branch's.
    await withFixture(async (runtime) => {
      const {images} = runtime;
      await images.putObject(MAIN, note(MAIN, 'stray', 'working-stray'));
      await assert.rejects(merge(images), named('BranchDivergenceError'));
      await advanceBranch({images, imageId: MAIN, name: 'main'});
      assert.equal((await merge(images)).applied, true);
      const after = await rawState(runtime);
      for (const id of ['change', 'fresh', 'drop']) assert.deepEqual(recordOf(after, id), recordOf(complete.after, id), id);
      assert.equal(recordOf(after, 'stray')._version, 1);
    }, {create});
    // Already merged: the working record holds exactly what the plan would write, so nothing is
    // written for it.
    await withFixture(async (runtime) => {
      const {images} = runtime;
      await images.putObject(MAIN, note(MAIN, 'fresh', 'feature-fresh'));
      const frontier = await images.frontier(MAIN);
      assert.equal((await merge(images)).applied, true);
      const after = await rawState(runtime);
      assert.equal(recordOf(after, 'fresh')._version, 1, 'the record was not written again');
      assert.deepEqual(
        after.events.slice(frontier).map((event) => event.objectId ?? event.recordId),
        ['change', 'drop', MAIN_HEAD],
      );
    }, {create});
  });

  test(`${backendName}: a merge inside one Image publishes the advance alone when the Image already holds the source branch`, async () => {
    await withFixture(async (runtime) => {
      const {images} = runtime;
      // `other` is still where `main` was before MAIN added `local`; `main` is ahead of it, and the
      // Image's working records are the records of `main`.
      const frontier = await images.frontier(MAIN);
      const sameImage = (service) => mergeBranches({images: service, imageId: MAIN, targetBranch: 'other', sourceBranch: 'main'});
      const result = await sameImage(images);
      assert.equal(result.applied, true);
      const after = await rawState(runtime);
      assert.deepEqual(
        after.events.slice(frontier).map(({type, objectId}) => ({type, objectId})),
        [{type: 'object.put', objectId: branchObjectId('other')}],
      );
      assert.equal(result.targetBranch.frontier.revision, frontier);

      // A working change on neither branch still refuses it.
      await images.putObject(MAIN, note(MAIN, 'stray', 'working-stray'));
      const before = await rawState(runtime);
      await assert.rejects(sameImage(images), (error) => named('BranchDivergenceError')(error) && error.divergedIds.join() === 'stray');
      assert.deepEqual(await rawState(runtime), before);
    }, {create});
  });
  test(`${backendName}: a merge that would change the kind of a target record is refused with nothing written`, async () => {
    // The source removed the record at `x` and put an Object there. The plan carries that Object
    // for `x`; published as an update it would replace the target's Shape or lexical environment.
    const kindFixture = async ({base, source}, body) => {
      const runtime = await createRuntime({backend: {instance: create()}});
      try {
        const {images} = runtime;
        await images.createImage({id: MAIN});
        await images.putShape(MAIN, {id: 'note-shape', slots: [{id: 'label', name: 'label'}]});
        await base(images);
        await createBranch({images, imageId: MAIN, name: 'main'});
        await createBranch({images, imageId: MAIN, name: 'fork-point'});
        await forkImageFromBranch({
          images, imageId: MAIN, branchName: 'main', targetImageId: FEATURE, createBranchName: 'feature',
        });
        await source(images);
        await advanceBranch({images, imageId: FEATURE, name: 'feature'});
        return await body(runtime);
      } finally {
        await runtime.close();
      }
    };
    const becomesObject = async (images) => {
      await images.sweepRecords(FEATURE, ['x']);
      await images.putObject(FEATURE, note(FEATURE, 'x', 'now-an-object'));
    };
    const CASES = {
      'a lexical environment': {
        base: (images) => images.putLexicalEnvironment(MAIN, {id: 'x', bindings: {}}),
        // Control: a change within the kind.
        within: async (images) => {
          const x = await images.getLexicalEnvironment(FEATURE, 'x');
          await images.putLexicalEnvironment(FEATURE, {id: 'x', bindings: {}, metadata: {note: 'changed'}}, {expectedVersion: x._version});
        },
      },
      'a Shape that a target Object is made of': {
        base: async (images) => {
          await images.putShape(MAIN, {id: 'x', slots: []});
          await images.putObject(MAIN, {id: 'user', shape: objectRef(MAIN, 'x'), slots: {}});
        },
        // Control: another record of the source changes; the Shape stays.
        within: (images) => images.putObject(FEATURE, note(FEATURE, 'added', 'feature-added')),
      },
    };
    for (const [label, {base, within}] of Object.entries(CASES)) {
      // eslint-disable-next-line no-await-in-loop
      await kindFixture({base, source: within}, async (runtime) => {
        const before = await rawState(runtime);
        assert.equal((await merge(runtime.images)).applied, true, `control for ${label}`);
        assert.notDeepEqual(await rawState(runtime), before);
        assert.equal(recordOf(await rawState(runtime), 'x').kind, recordOf(before, 'x').kind);
      });
      // eslint-disable-next-line no-await-in-loop
      await kindFixture({base, source: becomesObject}, async (runtime) => {
        const before = await rawState(runtime);
        await assert.rejects(
          merge(runtime.images),
          (error) => error instanceof TypeError && /record already exists with another kind/.test(error.message),
          label,
        );
        assert.deepEqual(await rawState(runtime), before, label);
      });
    }
  });

  // The source branch's content excuses a working record only where the SOURCE changed that
  // record since the base. Where only the target branch changed it (the plan's `added-left`,
  // `modified-left` and `removed-left`), the source still holds the base content, and a working
  // record holding it is a working change of its own: a revert, a re-creation or a deletion that
  // the merge would silently undo.
  const targetOnly = async (images) => {
    const keep = await images.getObject(MAIN, 'keep');
    await images.putObject(MAIN, note(MAIN, 'keep', 'main-keep'), {expectedVersion: keep._version});
    await images.sweepRecords(MAIN, ['gone-here']);
  };
  // `gone-here` is in both Images at the fork; only the target branch removes it.
  const withTargetOnlyChanges = (body) => withFixture(body, {create, baseIds: ['gone-here'], targetChanges: targetOnly});
  const TARGET_ONLY_WORKING_CHANGES = {
    'a revert of a record only the target branch modified': {
      change: async (images) => {
        const keep = await images.getObject(MAIN, 'keep');
        await images.putObject(MAIN, note(MAIN, 'keep', 'base-keep'), {expectedVersion: keep._version});
      },
      diverged: ['keep'],
    },
    'a re-creation of a record only the target branch removed': {
      change: (images) => images.putObject(MAIN, note(MAIN, 'gone-here', 'base-gone-here')),
      diverged: ['gone-here'],
    },
    'a deletion of a record only the target branch added': {
      change: (images) => images.sweepRecords(MAIN, ['local']),
      diverged: ['local'],
    },
  };
  for (const [label, {change, diverged}] of Object.entries(TARGET_ONLY_WORKING_CHANGES)) {
    test(`${backendName}: working divergence (${label}) is refused although the source branch holds that content`, async () => {
      // Control: the same fixture without the working change applies, and leaves the target
      // branch's own changes as they are.
      await withTargetOnlyChanges(async (runtime) => {
        const {images} = runtime;
        assert.equal((await merge(images)).applied, true);
        assert.equal((await images.getObject(MAIN, 'keep')).slots.label.value, 'main-keep');
        assert.equal(await images.getObject(MAIN, 'gone-here'), null);
        assert.equal((await images.getObject(MAIN, 'local')).slots.label.value, 'main-local');
        assert.equal((await images.getObject(MAIN, 'change')).slots.label.value, 'feature-change');
      });
      await withTargetOnlyChanges(async (runtime) => {
        const {images} = runtime;
        await change(images);
        const before = await rawState(runtime);
        const counting = countingImages(images);
        await assert.rejects(merge(counting.images), (error) => {
          named('BranchDivergenceError')(error);
          assert.deepEqual(error.divergedIds, diverged);
          return true;
        });
        assert.equal(counting.writeCount(), 0, 'no mutating call was made');
        assert.deepEqual(await rawState(runtime), before);
      });
    });
  }

  test(`${backendName}: a working record equal to what the source changed it to is not divergence`, async () => {
    // The positive side of the same rule: `change` was modified by the source, and the working
    // record already holds the source's content.
    await withTargetOnlyChanges(async (runtime) => {
      const {images} = runtime;
      const current = await images.getObject(MAIN, 'change');
      await images.putObject(MAIN, note(MAIN, 'change', 'feature-change'), {expectedVersion: current._version});
      assert.equal((await merge(images)).applied, true);
      assert.equal((await images.getObject(MAIN, 'change'))._version, current._version + 1, 'not written again');
    });
  });

  test(`${backendName}: inside one Image, work the plan reads as changed by the target only is not overwritten with the target branch's content`, async () => {
    // main is created; x is changed in the working records; feature is created and so starts
    // from that x; y is changed and feature advanced. With a stated base LATER than `main`, here
    // the source's previous frontier, the plan reads x as changed by the TARGET only and would
    // write main's old x over the working x. (The default base is not later: ADR 0114,
    // test/branch-merge-base.test.js.)
    // `earlier` says where the earlier work on x is: nowhere, before `feature` was created, or on
    // `feature` itself, committed by an advance before its last one.
    const flow = async (earlier, body) => {
      const runtime = await createRuntime({backend: {instance: create()}});
      try {
        const {images} = runtime;
        await images.createImage({id: MAIN});
        await images.putShape(MAIN, {id: 'note-shape', slots: [{id: 'label', name: 'label'}]});
        await images.putObject(MAIN, note(MAIN, 'x', 'x-at-main'));
        await images.putObject(MAIN, note(MAIN, 'y', 'y-at-main'));
        await createBranch({images, imageId: MAIN, name: 'main'});
        const put = async (id, label) => {
          const current = await images.getObject(MAIN, id);
          await images.putObject(MAIN, note(MAIN, id, label), {expectedVersion: current._version});
        };
        if (earlier === 'before the source branch existed') await put('x', 'x-work');
        await createBranch({images, imageId: MAIN, name: 'feature'});
        if (earlier === 'on the source branch, before its previous advance') {
          await put('x', 'x-work');
          await advanceBranch({images, imageId: MAIN, name: 'feature'});
        }
        await put('y', 'y-work');
        const feature = await advanceBranch({images, imageId: MAIN, name: 'feature'});
        const late = {baseFrontier: {imageId: MAIN, revision: feature.descriptor.parentRevision}};
        return await body(runtime, (options = late) => mergeBranches({
          images, imageId: MAIN, targetBranch: 'main', sourceBranch: 'feature', ...options,
        }));
      } finally {
        await runtime.close();
      }
    };
    // Control: without the earlier work the merge applies, and publishes the advance alone.
    await flow('nowhere', async (runtime, mergeFeature) => {
      const frontier = await runtime.images.frontier(MAIN);
      assert.equal((await mergeFeature()).applied, true);
      assert.equal(await runtime.images.frontier(MAIN), frontier + 1);
      assert.equal((await runtime.images.getObject(MAIN, 'y')).slots.label.value, 'y-work');
    });
    for (const earlier of ['before the source branch existed', 'on the source branch, before its previous advance']) {
      // eslint-disable-next-line no-await-in-loop
      await flow(earlier, async (runtime, mergeFeature) => {
        const before = await rawState(runtime);
        await assert.rejects(mergeFeature(), (error) => {
          named('BranchDivergenceError')(error);
          assert.deepEqual(error.divergedIds, ['x'], earlier);
          // The message says what is true here (x IS on the source branch) and names the way
          // out, with no record content in it.
          assert.match(error.message, /differ from branch main/);
          assert.match(error.message, /earlier work of feature itself.*baseBranch or baseFrontier/);
          assert.doesNotMatch(error.message, /x-work|x-at-main|neither on branch/);
          return true;
        });
        assert.deepEqual(await rawState(runtime), before, earlier);
        assert.equal((await runtime.images.getObject(MAIN, 'x')).slots.label.value, 'x-work');
        // With the default base, which is not later than the target, the plan reads x as changed
        // by the source, and the same merge applies: the advance alone, the working records kept.
        assert.equal((await mergeFeature({})).applied, true, earlier);
        assert.equal(await runtime.images.frontier(MAIN), before.head + 1, earlier);
        assert.equal((await runtime.images.getObject(MAIN, 'x')).slots.label.value, 'x-work');
        assert.equal((await runtime.images.getObject(MAIN, 'y')).slots.label.value, 'y-work');
      });
    }
  });

  test(`${backendName}: a working record holding the source branch's content is replaced only where the plan decides it`, async () => {
    // Inside one Image: `main` holds keep = left, the working record and the branch `side` hold
    // keep = right, and both changed it since `other`. The merge of `side` into `main` conflicts
    // on `keep`.
    const conflicted = async (body) => withFixture(async (runtime) => {
      const {images} = runtime;
      const put = async (label) => {
        const keep = await images.getObject(MAIN, 'keep');
        await images.putObject(MAIN, note(MAIN, 'keep', label), {expectedVersion: keep._version});
      };
      await put('left-keep');
      await advanceBranch({images, imageId: MAIN, name: 'main'});
      await put('right-keep');
      await createBranch({images, imageId: MAIN, name: 'side'});
      const sideIntoMain = (options) => mergeBranches({
        images, imageId: MAIN, targetBranch: 'main', sourceBranch: 'side', baseBranch: 'other', ...options,
      });
      return await body(runtime, sideIntoMain);
    }, {create});

    // Unresolved and applied with allowConflicts, the plan does not decide `keep`. Advancing
    // `main` over the working record would take the source's side of an unresolved conflict
    // into the branch: refused.
    await conflicted(async (runtime, sideIntoMain) => {
      const before = await rawState(runtime);
      assert.equal((await sideIntoMain({apply: false})).clean, false);
      await assert.rejects(
        sideIntoMain({allowConflicts: true}),
        (error) => named('BranchDivergenceError')(error) && error.divergedIds.join() === 'keep',
      );
      assert.deepEqual(await rawState(runtime), before);
    });

    // Resolved, the plan decides `keep`, and the working record holds an input of this merge:
    // the plan's answer replaces it.
    await conflicted(async (runtime, sideIntoMain) => {
      const result = await sideIntoMain({resolutions: {keep: 'left'}});
      assert.equal(result.applied, true);
      assert.equal((await runtime.images.getObject(MAIN, 'keep')).slots.label.value, 'left-keep');
    });
  });

  // The source branch's content excuses a working record only when the source is a branch of the
  // target Image itself, where the Image's working records ARE that branch's content. When the
  // source is another Image, a target working record that happens to equal the source's content
  // is a working change of the target, made by someone there, and the plan would overwrite it.
  //
  // MAIN holds p, q, r and s when FEATURE is forked. FEATURE changes p, removes q and r and sets
  // the slot `extra` of s; MAIN changes p, q and the slot `label` of s, and advances `main`. The
  // merge conflicts on p and q, both resolved to the target's side, removes r and merges the two
  // slots of s.
  const crossImage = async (working, body) => {
    const runtime = await createRuntime({backend: {instance: create()}});
    try {
      const {images} = runtime;
      const two = (imageId, id, label, extra = '') => ({
        id, shape: objectRef(imageId, 'note-shape'), slots: {label: textValue(label), extra: textValue(extra)},
      });
      const put = async (imageId, id, label, extra) => {
        const current = await images.getObject(imageId, id);
        await images.putObject(imageId, two(imageId, id, label, extra), {expectedVersion: current._version});
      };
      await images.createImage({id: MAIN});
      await images.putShape(MAIN, {id: 'note-shape', slots: [{id: 'label', name: 'label'}, {id: 'extra', name: 'extra'}]});
      for (const id of ['p', 'q', 'r', 's']) await images.putObject(MAIN, two(MAIN, id, `base-${id}`));
      await createBranch({images, imageId: MAIN, name: 'main'});
      await createBranch({images, imageId: MAIN, name: 'fork-point'});
      await forkImageFromBranch({
        images, imageId: MAIN, branchName: 'main', targetImageId: FEATURE, createBranchName: 'feature',
      });
      await put(FEATURE, 'p', 'feature-p');
      await images.sweepRecords(FEATURE, ['q', 'r']);
      await put(FEATURE, 's', 'base-s', 'feature-extra');
      await advanceBranch({images, imageId: FEATURE, name: 'feature'});
      await put(MAIN, 'p', 'main-p');
      await put(MAIN, 'q', 'main-q');
      await put(MAIN, 's', 'main-s');
      await advanceBranch({images, imageId: MAIN, name: 'main'});
      await working({images, put});
      return await body(runtime, (options = {}) => mergeBranches({
        images, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point',
        resolutions: {p: 'left', q: 'left'}, ...options,
      }));
    } finally {
      await runtime.close();
    }
  };
  const shown = async (images) => {
    const out = {};
    for (const id of ['p', 'q', 'r', 's']) {
      // eslint-disable-next-line no-await-in-loop
      const object = await images.getObject(MAIN, id);
      out[id] = object ? `${object.slots.label.value}/${object.slots.extra.value}` : null;
    }
    return out;
  };
  const MERGED_ACROSS = {p: 'main-p/', q: 'main-q/', r: null, s: 'main-s/feature-extra'};
  const SOURCE_CONTENT_WORKING_CHANGES = {
    'the source side of a conflict resolved to the target side': {
      change: ({put}) => put(MAIN, 'p', 'feature-p'),
      diverged: ['p'],
    },
    'a deletion the source also made, resolved to keep the target record': {
      change: ({images}) => images.sweepRecords(MAIN, ['q']),
      diverged: ['q'],
    },
    'the source content of a record the plan merges by slot': {
      change: ({put}) => put(MAIN, 's', 'base-s', 'feature-extra'),
      diverged: ['s'],
    },
  };
  for (const [label, {change, diverged}] of Object.entries(SOURCE_CONTENT_WORKING_CHANGES)) {
    test(`${backendName}: across Images, a working record holding the source's content (${label}) is refused, not replaced`, async () => {
      // Control: the same merge without the working change applies, as one publication.
      await crossImage(async () => {}, async (runtime, mergeFeature) => {
        const frontier = await runtime.images.frontier(MAIN);
        assert.equal((await mergeFeature()).applied, true);
        assert.deepEqual(await shown(runtime.images), MERGED_ACROSS);
        // r removed, s merged, and the advance of `main`: p and q stay as the target has them.
        assert.equal(await runtime.images.frontier(MAIN), frontier + 3);
      });
      await crossImage(change, async (runtime, mergeFeature) => {
        const before = await rawState(runtime);
        const held = await shown(runtime.images);
        const counting = countingImages(runtime.images);
        let asked = false;
        await assert.rejects(mergeBranches({
          images: counting.images, imageId: MAIN, targetBranch: 'main', sourceImageId: FEATURE, sourceBranch: 'feature', baseBranch: 'fork-point',
          resolutions: {p: 'left', q: 'left'}, beforeApply: () => { asked = true; },
        }), (error) => {
          named('BranchDivergenceError')(error);
          assert.deepEqual(error.divergedIds, diverged);
          return true;
        });
        assert.equal(counting.writeCount(), 0, 'no mutating call was made');
        assert.equal(asked, false, 'the apply was never announced');
        assert.deepEqual(await rawState(runtime), before);
        assert.deepEqual(await shown(runtime.images), held, 'the working change is still there');
        // The plan stays available, and committing the working change to the target branch makes
        // it the branch's own: the merge then applies.
        assert.equal((await mergeFeature({apply: false})).applied, false);
        await advanceBranch({images: runtime.images, imageId: MAIN, name: 'main'});
        assert.equal((await mergeFeature()).applied, true);
      });
    });
  }

  test(`${backendName}: across Images, a working record already in its merged state, or removed as the plan removes it, is not divergence`, async () => {
    // The other side of the same rule: what the head holds is what the plan leaves there.
    await crossImage(async ({images, put}) => {
      await put(MAIN, 's', 'main-s', 'feature-extra');
      await images.sweepRecords(MAIN, ['r']);
    }, async (runtime, mergeFeature) => {
      const frontier = await runtime.images.frontier(MAIN);
      assert.equal((await mergeFeature()).applied, true);
      assert.deepEqual(await shown(runtime.images), MERGED_ACROSS);
      assert.equal(await runtime.images.frontier(MAIN), frontier + 1, 'the advance alone');
    });
  });
}

// Recovery after a partial failure has three distinct answers at the merge: a conflict (the Image
// moved, nothing written), a confirmed non-commit (the backend failed and confirms either completed
// rollback or durable abort with cleanup pending), and an unknown outcome. Shown on the SQL adapter
// wired with the Core v0.4.4 vault-branded runtime stand-in; the mock confirms nothing, so the same
// failure there is unknown.
test('a merge whose backend confirms non-commit reports truthful settlement, not a conflict and not an unknown outcome', async () => {
  const [, mock] = BACKENDS[0];
  const [, sql] = BACKENDS[1];
  const complete = await undisturbed(sql);
  const failedMergeOnCore = (mode, options = {}) => {
    const harness = createCoreV044TransactionalRuntime({mode, ...options});
    const create = () => new LagrangeBackend({
      runtime: harness.runtime,
      ApplicationDatabaseError: harness.contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: harness.contract.recoverApplicationCallbackError,
      transactionRetryTiming: IMMEDIATE_RETRY_TIMING,
    });
    return withFixture(async (runtime) => {
      const before = await rawState(runtime);
      harness.setMode(mode, options);
      const earlier = harness.transactionCount();
      const error = await withEveryRunFailingAt(
        runtime.backend, 5, 'after the call returned',
        () => merge(runtime.images).then(() => null, (thrown) => thrown),
      );
      assert.deepEqual(await rawState(runtime), before, 'the backend rolled back');
      if (mode === 'abort_decided_cleanup_pending') {
        const aborted = harness.transactionIds().slice(earlier);
        assert.equal(aborted.length, 3);
        for (const txId of aborted) {
          assert.equal(harness.attemptParticipantCommit('p2', txId).failureCode, 'TERMINAL');
        }
        assert.deepEqual(harness.runRecoveryCleanup(), aborted);
      }
      // Control and recovery: the same merge then applies whole.
      harness.setMode('rolled_back');
      assert.equal((await merge(runtime.images)).applied, true);
      return {error, after: await rawState(runtime)};
    }, {create});
  };

  const rolledBack = await failedMergeOnCore('rolled_back', {failureOrigin: 'statement'});
  named('RecordPublicationNotCommittedError')(rolledBack.error);
  assert.equal(rolledBack.error.settlement, 'rolled-back');
  assert.ok(!(rolledBack.error instanceof BranchConflictError));
  assert.deepEqual(rolledBack.after, complete.after);

  const cleanupPending = await failedMergeOnCore('abort_decided_cleanup_pending', {failureOrigin: 'statement'});
  named('RecordPublicationNotCommittedError')(cleanupPending.error);
  assert.equal(cleanupPending.error.settlement, 'cleanup-pending');
  assert.ok(!(cleanupPending.error instanceof BranchConflictError));
  assert.deepEqual(cleanupPending.after, complete.after);

  const unresolved = await failedMergeOnCore('unresolved_rollback', {failureOrigin: 'statement'});
  named('RecordPublicationOutcomeUnknownError')(unresolved.error);

  const commitDecided = await failedMergeOnCore('commit_decided', {failureOrigin: 'statement'});
  named('RecordPublicationOutcomeUnknownError')(commitDecided.error);

  const commitUnknown = await failedMergeOnCore('commit_unknown', {failureOrigin: 'statement'});
  named('RecordPublicationOutcomeUnknownError')(commitUnknown.error);

  // Mock confirms nothing, even if an authentic Core v0.4.4 rolled-back error is thrown above it.
  const harness = createCoreV044TransactionalRuntime({mode: 'rolled_back', failureOrigin: 'statement'});
  const authenticError = harness.contract.createCoreError('DISTRIBUTED_PARTICIPANT_FAILURE', 'rolled back', {
    operation: 'query',
    provenance: 'infrastructure_authority',
    transactionOutcome: 'not_committed',
    transactionSettlement: 'rolled_back',
    storageRetrySafe: true,
    rollbackError: null,
  });
  const unconfirming = await withFixture(async (runtime) => {
    const error = await withRejectionEnvelope(runtime.backend, () => authenticError, () => withMutatingCalls(
      runtime.backend, failingAt(5, 'after the call returned'),
      () => merge(runtime.images).then(() => null, (thrown) => thrown),
    ));
    return {error};
  }, {create: mock});
  named('RecordPublicationOutcomeUnknownError')(unconfirming.error);
});

// The merge observes the target Image frontier once, before it reads anything, and everything it
// reads, checks and publishes is bound to that observation. So a writer that acts just before
// ANY read of the target frontier the merge makes, the first or a later one, can never be merged
// over: the merge is refused, as a conflict, or as divergence when the writer came before the
// observation and its record is a working change.
test('another writer at any read of the target frontier never lets the merge complete over it', async () => {
  const alone = await withFixture(async (runtime) => {
    await runtime.images.putObject(MAIN, note(MAIN, 'intruder', 'written-by-another-writer'));
    return await rawState(runtime);
  });
  let reads = 0;
  for (let at = 1; ; at += 1) {
    let fired = false;
    // eslint-disable-next-line no-await-in-loop
    await withFixture(async (runtime) => {
      let seen = 0;
      const images = new Proxy(runtime.images, {
        get(target, property) {
          const value = Reflect.get(target, property);
          if (typeof value !== 'function') return value;
          if (property !== 'frontier') return value.bind(target);
          return async (imageId) => {
            if (imageId === MAIN) {
              seen += 1;
              if (seen === at) {
                fired = true;
                await target.putObject(MAIN, note(MAIN, 'intruder', 'written-by-another-writer'));
              }
            }
            return await target.frontier(imageId);
          };
        },
      });
      let outcome = 'completed';
      await merge(images).catch((error) => { outcome = error.name; });
      if (!fired) return;
      reads = at;
      assert.ok(['BranchConflictError', 'BranchDivergenceError'].includes(outcome), `writer at frontier read ${at}: merge ${outcome}`);
      assert.deepEqual(await rawState(runtime), alone, `writer at frontier read ${at}`);
    });
    if (!fired) break;
  }
  assert.ok(reads >= 2, 'the merge reads the target frontier at least twice, and a writer was tried at every read');
});

// The mock commits a transaction by swapping in its draft and runs one transaction at a time, so
// a writer started while the publication's transaction is open is a real concurrent writer whose
// write lands after it. The SQLite stand-in has one connection and cannot begin a second
// transaction inside an open one, so it cannot show this.
test('mock: writers started at every mutating backend call of the publication land after it, never inside it', async () => {
  const create = () => new MockBackend();
  const complete = await undisturbed(create);
  const frontier = complete.before.head;
  for (let at = 1; at <= 8; at += 1) {
    // eslint-disable-next-line no-await-in-loop
    await withFixture(async (runtime) => {
      let calls = 0;
      let started = null;
      const result = await withMutatingCalls(runtime.backend, (name, call) => {
        calls += 1;
        // Every other writer starts now, inside the open transaction, and none is awaited here.
        if (calls === at && started === null) {
          started = Object.values(COMPETITORS).map((compete) => compete(runtime.images));
          for (const writer of started) writer.catch(() => {});
        }
        return call();
      }, () => merge(runtime.images));
      assert.equal(result.applied, true);
      const outcomes = (await Promise.allSettled(started)).map(({status}) => status);
      // The unrelated put and the advance of another branch land; the change to a record the
      // merge wrote and the removal of the record it removed meet the merged state and fail.
      assert.deepEqual(outcomes, ['fulfilled', 'rejected', 'rejected', 'fulfilled'], `writers started at call ${at}`);
      const after = await rawState(runtime);
      // The publication's events are contiguous and exactly the undisturbed merge's.
      assert.deepEqual(after.events.slice(0, frontier + 4), complete.after.events, `writers started at call ${at}`);
      for (const id of MERGED_IDS) assert.deepEqual(recordOf(after, id), recordOf(complete.after, id), id);
      assert.deepEqual(
        after.events.slice(frontier + 4).map((event) => event.objectId).sort(),
        ['intruder', branchObjectId('other')].sort(),
      );
      assert.equal(after.head, frontier + 6);
    });
  }
});
