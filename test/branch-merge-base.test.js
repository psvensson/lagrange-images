import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addProjectMember,
  advanceBranch,
  authorizedMergeBranches,
  createBranch,
  createProject,
  createRuntime,
  forkImageFromBranch,
  getBranch,
  mergeBranches,
  mergeProjectBranches,
  objectRef,
  textValue,
} from '../src/runtime.js';

// The base a three-way branch merge takes when the caller states none (ADR 0114, bead
// lagrange-images-7ut7). A base later than the common ancestor makes the plan read the target's
// own committed work as old content the source replaced, and the merge reverts it; a base before
// it reports conflicts nobody has. Each witness compares the records a merge leaves with what was
// committed on the two branches, next to the same merge with the base stated.

const MAIN = 'main-img';
const FEATURE = 'feature-img';

const note = (imageId, id, label) => ({
  id,
  shape: objectRef(imageId, 'note-shape'),
  slots: {label: textValue(label)},
});

async function withMain(body, {earlierEdits = 0} = {}) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const put = async (imageId, id, label) => {
      const current = await images.getObject(imageId, id);
      await images.putObject(imageId, note(imageId, id, label), {expectedVersion: current?._version ?? 0});
    };
    const shown = async (...ids) => {
      const out = {};
      // eslint-disable-next-line no-await-in-loop
      for (const id of ids) out[id] = (await images.getObject(MAIN, id))?.slots.label.value ?? null;
      return out;
    };
    const advance = (imageId, name, options = {}) => advanceBranch({images, imageId, name, ...options});
    await images.createImage({id: MAIN});
    await images.putShape(MAIN, {id: 'note-shape', slots: [{id: 'label', name: 'label'}]});
    for (let edit = 0; edit < earlierEdits; edit += 1) {
      // eslint-disable-next-line no-await-in-loop
      await put(MAIN, 'x', `x-early-${edit}`);
    }
    await put(MAIN, 'x', 'x-base');
    await put(MAIN, 'y', 'y-base');
    const main = await createBranch({images, imageId: MAIN, name: 'main'});
    return await body({images, put, shown, advance, mainStart: main.descriptor.frontier});
  } finally {
    await runtime.close();
  }
}

const actions = (result) => Object.fromEntries(
  result.mergePlan.appliedChanges.map(({id, action}) => [id, action]),
);

// ---- one Image: the earlier of the two branch frontiers ------------------------------------

const featureIntoMain = {imageId: MAIN, sourceBranch: 'feature', targetBranch: 'main'};

for (const [label, prepare] of [
  ['made before the source branch was created', async ({images, put}) => {
    await put(MAIN, 'x', 'x-work');
    await createBranch({images, imageId: MAIN, name: 'feature'});
  }],
  ['committed to the source branch before its last advance', async ({images, put, advance}) => {
    await createBranch({images, imageId: MAIN, name: 'feature'});
    await put(MAIN, 'x', 'x-work');
    await advance(MAIN, 'feature');
  }],
]) {
  test(`inside one Image, work ${label} is merged as the source's`, async () => {
    await withMain(async (fixture) => {
      const {images, put, shown, advance, mainStart} = fixture;
      await prepare(fixture);
      await put(MAIN, 'y', 'y-work');
      await advance(MAIN, 'feature');
      const plan = await mergeBranches({images, ...featureIntoMain, apply: false});
      assert.deepEqual(actions(plan), {x: 'modified-right', y: 'modified-right'});
      assert.equal(plan.mergePlan.baseFrontier, mainStart.revision);
      const frontier = await images.frontier(MAIN);
      assert.equal((await mergeBranches({images, ...featureIntoMain})).applied, true);
      assert.deepEqual(await shown('x', 'y'), {x: 'x-work', y: 'y-work'});
      assert.equal(await images.frontier(MAIN), frontier + 1, 'the advance alone');
    });
  });
}

test('inside one Image, a source moved back behind the target brings nothing and reverts nothing', async () => {
  await withMain(async ({images, put, shown, advance, mainStart}) => {
    await createBranch({images, imageId: MAIN, name: 'feature'});
    await put(MAIN, 'x', 'x-main');
    await advance(MAIN, 'main');
    await advance(MAIN, 'feature');
    const moved = await advance(MAIN, 'feature', {toFrontier: mainStart, allowNonFastForward: true});
    // What made this the dangerous case: the source's previous frontier is later than BOTH tips.
    const main = (await getBranch({images, imageId: MAIN, name: 'main'})).descriptor;
    assert.ok(moved.descriptor.parentRevision > main.frontier.revision);
    assert.ok(moved.descriptor.frontier.revision < main.frontier.revision);
    const result = await mergeBranches({images, ...featureIntoMain});
    assert.equal(result.applied, true);
    assert.deepEqual(actions(result), {x: 'modified-left'});
    assert.deepEqual(await shown('x', 'y'), {x: 'x-main', y: 'y-base'});
  });
});

test('inside one Image, a source branch that was never advanced does not revert what the target committed', async () => {
  await withMain(async ({images, put, shown, advance}) => {
    const feature = await createBranch({images, imageId: MAIN, name: 'feature'});
    assert.equal(feature.descriptor.parentRevision, null);
    await put(MAIN, 'x', 'x-main');
    await advance(MAIN, 'main');
    const result = await mergeBranches({images, ...featureIntoMain});
    assert.equal(result.applied, true);
    assert.deepEqual(actions(result), {x: 'modified-left'});
    assert.deepEqual(await shown('x', 'y'), {x: 'x-main', y: 'y-base'});
  });
});

test('inside one Image, a source the target already contains does not conflict with later target work', async () => {
  await withMain(async ({images, put, shown, advance}) => {
    await createBranch({images, imageId: MAIN, name: 'feature'});
    await put(MAIN, 'x', 'x-1');
    await advance(MAIN, 'feature');
    await put(MAIN, 'x', 'x-2');
    await advance(MAIN, 'main');
    const result = await mergeBranches({images, ...featureIntoMain});
    assert.deepEqual({clean: result.clean, applied: result.applied}, {clean: true, applied: true});
    assert.deepEqual(await shown('x', 'y'), {x: 'x-2', y: 'y-base'});
  });
});

test('inside one Image, a working change on neither branch is still refused with the default base', async () => {
  await withMain(async ({images, put, shown, advance}) => {
    await createBranch({images, imageId: MAIN, name: 'feature'});
    await put(MAIN, 'y', 'y-work');
    await advance(MAIN, 'feature');
    await put(MAIN, 'x', 'x-stray');
    await assert.rejects(
      mergeBranches({images, ...featureIntoMain}),
      (error) => error.name === 'BranchDivergenceError' && error.divergedIds.join() === 'x',
    );
    assert.deepEqual(await shown('x', 'y'), {x: 'x-stray', y: 'y-work'});
  });
});

test('a Project branch merge inside one Image keeps a member added before the source branch was created', async () => {
  await withMain(async ({images, advance}) => {
    const project = {images, imageId: MAIN, projectId: 'app'};
    const add = (key) => addProjectMember({...project, key, role: 'doc', target: objectRef(MAIN, key)});
    await createProject({...project, name: 'App'});
    await advance(MAIN, 'main');
    await add('x');
    await createBranch({images, imageId: MAIN, name: 'feature'});
    await add('y');
    await advance(MAIN, 'feature');
    const sides = {...project, leftBranch: 'main', rightBranch: 'feature'};
    const merged = await mergeProjectBranches(sides);
    assert.equal(merged.clean, true);
    assert.deepEqual(merged.mergedDescriptor.members.map(({key}) => key), ['x', 'y']);
    // A stated base is the one used: `feature` as its own base means it changed nothing.
    const stated = await mergeProjectBranches({...sides, baseBranch: 'feature'});
    assert.equal(stated.baseFrontier.revision, stated.rightBranch.frontier.revision);
    assert.notEqual(stated.baseFrontier.revision, merged.baseFrontier.revision);
    assert.deepEqual(stated.mergedDescriptor.members, []);
  });
});

// ---- two Images: no order between their revisions, so the base is stated or the merge refused --

const acrossImages = {imageId: MAIN, sourceImageId: FEATURE, sourceBranch: 'feature', targetBranch: 'main'};

// FEATURE is forked from `main`. The source changes y, the target commits a change to x: a merge
// must end with both, whatever the revision numbers of the two Images happen to be.
const FORKS = {
  'the source advanced once': {advances: 1},
  'the source advanced twice': {advances: 2},
  'the target edited before the fork': {advances: 1, earlierEdits: 2},
  'the source branch created over its work, never advanced': {advances: 0},
};
for (const [label, {advances, earlierEdits = 0}] of Object.entries(FORKS)) {
  test(`across Images (${label}), a merge without a stated base is refused and one with it keeps both sides`, async () => {
    await withMain(async ({images, put, shown, advance}) => {
      const fork = await forkImageFromBranch({
        images, imageId: MAIN, branchName: 'main', targetImageId: FEATURE, createBranchName: 'feature',
      });
      if (advances === 0) {
        await put(FEATURE, 'y', 'y-feature');
        await createBranch({images, imageId: FEATURE, name: 'feature', overwrite: true});
      }
      for (let step = 1; step <= advances; step += 1) {
        // eslint-disable-next-line no-await-in-loop
        await put(FEATURE, 'y', step === advances ? 'y-feature' : `y-feature-${step}`);
        // eslint-disable-next-line no-await-in-loop
        await advance(FEATURE, 'feature');
      }
      await put(MAIN, 'x', 'x-main');
      await advance(MAIN, 'main');

      const frontier = await images.frontier(MAIN);
      for (const apply of [true, false]) {
        // eslint-disable-next-line no-await-in-loop
        await assert.rejects(
          mergeBranches({images, ...acrossImages, apply}),
          {name: 'TypeError', message: /no common ancestor.*baseBranch or baseFrontier/},
        );
      }
      assert.equal(await images.frontier(MAIN), frontier, 'nothing was written');
      assert.deepEqual(await shown('x', 'y'), {x: 'x-main', y: 'y-base'});

      const result = await mergeBranches({images, ...acrossImages, baseFrontier: fork.sourceFrontier});
      assert.equal(result.applied, true);
      assert.deepEqual(actions(result), {x: 'modified-left', y: 'modified-right'});
      assert.deepEqual(await shown('x', 'y'), {x: 'x-main', y: 'y-feature'});
    }, {earlierEdits});
  });
}

test('the authorized merge and the Project branch merge refuse an unstated base across Images too', async () => {
  await withMain(async ({images, advance}) => {
    const project = {images, imageId: MAIN, projectId: 'app'};
    await createProject({...project, name: 'App'});
    await advance(MAIN, 'main');
    const fork = await forkImageFromBranch({
      images, imageId: MAIN, branchName: 'main', targetImageId: FEATURE, createBranchName: 'feature',
    });
    const authorized = (options = {}) => authorizedMergeBranches({
      images, ...acrossImages, apply: false, require: () => {}, ...options,
    });
    const projects = (options = {}) => mergeProjectBranches({
      ...project, leftBranch: 'main', rightBranch: 'feature', rightImageId: FEATURE, ...options,
    });
    for (const run of [authorized, projects]) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(run(), {name: 'TypeError', message: /no common ancestor/});
      // eslint-disable-next-line no-await-in-loop
      assert.equal((await run({baseFrontier: fork.sourceFrontier})).clean, true);
    }
  });
});

test('a stated base that names another Image is refused; its number is not read on the target history', async () => {
  await withMain(async ({images}) => {
    const fork = await forkImageFromBranch({
      images, imageId: MAIN, branchName: 'main', targetImageId: FEATURE, createBranchName: 'feature',
    });
    // The fork answers two frontiers. The base of a merge INTO main is the one on main's history;
    // the other one is the base of a merge of main into the fork.
    await assert.rejects(
      mergeBranches({images, ...acrossImages, apply: false, baseFrontier: fork.targetFrontier}),
      {name: 'TypeError', message: /baseFrontier names image feature-img.*history of main-img/},
    );
    assert.equal((await mergeBranches({
      images, ...acrossImages, apply: false, baseFrontier: fork.sourceFrontier,
    })).clean, true);
    assert.equal((await mergeBranches({
      images, imageId: FEATURE, sourceImageId: MAIN, sourceBranch: 'main', targetBranch: 'feature',
      apply: false, baseFrontier: fork.targetFrontier,
    })).clean, true);
  });
});

test('a base branch whose head records a frontier of another Image is refused like such a frontier', async () => {
  await withMain(async ({images, put, advance, mainStart}) => {
    // `includeBranches` copies the branch heads as they are: in FEATURE, `main` still names a
    // revision of MAIN. A head is written after the frontier it records, so `main` is advanced
    // once for its first head to be part of what is forked.
    const project = {images, projectId: 'app'};
    await createProject({...project, imageId: MAIN, name: 'App'});
    await advance(MAIN, 'main');
    const fork = await forkImageFromBranch({
      images, imageId: MAIN, branchName: 'main', targetImageId: FEATURE, createBranchName: 'feature', includeBranches: true,
    });
    await createBranch({images, imageId: FEATURE, name: 'fork-point', frontier: fork.targetFrontier});
    const copied = (await getBranch({images, imageId: FEATURE, name: 'main'})).descriptor;
    assert.deepEqual(copied.frontier, mainStart);
    await put(FEATURE, 'x', 'x-feature');
    await advance(FEATURE, 'feature');
    await put(MAIN, 'y', 'y-main');
    await advance(MAIN, 'main');
    const mainIntoFork = {images, imageId: FEATURE, sourceImageId: MAIN, sourceBranch: 'main', targetBranch: 'feature'};
    const frontier = await images.frontier(FEATURE);
    const projects = ({baseBranch}) => mergeProjectBranches({
      ...project, imageId: FEATURE, leftBranch: 'feature', rightBranch: 'main', rightImageId: MAIN, baseBranch,
    });
    for (const run of [mergeBranches, (options) => authorizedMergeBranches({...options, require: () => {}}), projects]) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(
        run({...mainIntoFork, baseBranch: 'main'}),
        {name: 'TypeError', message: /base branch main names image main-img.*history of feature-img/},
      );
    }
    assert.equal(await images.frontier(FEATURE), frontier, 'nothing was written');
    // Control: a branch of the fork at its own start is the base, and both sides are kept.
    assert.equal((await projects({baseBranch: 'fork-point'})).clean, true);
    assert.equal((await mergeBranches({...mainIntoFork, baseBranch: 'fork-point'})).applied, true);
    const label = async (id) => (await images.getObject(FEATURE, id)).slots.label.value;
    assert.deepEqual([await label('x'), await label('y')], ['x-feature', 'y-main']);
  });
});
