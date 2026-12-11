import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IMAGE_HISTORY_READ_OPERATION,
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  advanceBranch,
  authorizedDiffBranches,
  authorizedDiffProjectBranches,
  authorizedMergeBranches,
  branchObjectId,
  createBranch,
  createProject,
  createRuntime,
  diffBranches,
  diffProjectBranches,
  forkImageFromBranch,
  getBranch,
  imageResource,
  objectRef,
  objectResource,
  parseImageResource,
  projectObjectId,
  textValue,
} from '../src/runtime.js';

// A branch-head grant is authority over the branch descriptor only (bead lagrange-images-qxga,
// ADR 0107). The branch diff and merge reconstruct whole Images from their event history, so
// they need `image-history/read` on each Image they reconstruct, demanded before the history is
// read. A merge that applies also needs `object/write` on every target record it may write or
// remove and on the target branch head, all demanded before its first mutation, and it applies
// the plan it was authorized for or nothing.

const MAIN = 'main-img';
const FEATURE = 'feature-img';
const PROJECT = 'app';

const read = (imageId, objectId) => ({operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, objectId)});
const write = (imageId, objectId) => ({operation: OBJECT_WRITE_OPERATION, resource: objectResource(imageId, objectId)});
const history = (imageId) => ({operation: IMAGE_HISTORY_READ_OPERATION, resource: imageResource(imageId)});
const head = (name) => branchObjectId(name);
const sameGrant = (a, b) => a.operation === b.operation && a.resource === b.resource;
const without = (grants, ...withheld) => grants.filter((grant) => !withheld.some((other) => sameGrant(grant, other)));

const note = (imageId, id, label) => ({
  id,
  shape: objectRef(imageId, 'note-shape'),
  slots: {label: textValue(label)},
});

// MAIN holds `keep`, `change` and `drop` when FEATURE is forked from its branch `main`; the
// branch `base` stays at that point. FEATURE then changes `change`, adds `fresh` and removes
// `drop`; MAIN adds `local`. Merging `feature` into `main` therefore writes `change` and `fresh`,
// removes `drop`, and may rewrite `local`.
async function withFixture(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    await images.createImage({id: MAIN});
    await images.putShape(MAIN, {id: 'note-shape', slots: [{id: 'label', name: 'label'}]});
    for (const id of ['keep', 'change', 'drop']) await images.putObject(MAIN, note(MAIN, id, `base-${id}`));
    await createProject({images, imageId: MAIN, projectId: PROJECT, name: 'app'});
    await createBranch({images, imageId: MAIN, name: 'main'});
    await createBranch({images, imageId: MAIN, name: 'base'});
    await forkImageFromBranch({
      images,
      imageId: MAIN,
      branchName: 'main',
      targetImageId: FEATURE,
      createBranchName: 'feature',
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

const MUTATING = /^(put|create|sweep|set|delete|remove|append|write|fork)/;

// One ordered log of demands and of every call made on the ImageService, so a test can tell which
// came first. `onDemand` starts a concurrent writer after a demand was granted; it finishes
// before the seam's next call on the ImageService.
function observe(runtime, grants, {onDemand = null, onAccess = null} = {}) {
  const events = [];
  const context = runtime.authority.issue({principal: 'caller', grants});
  const pending = [];
  const require = (demand) => {
    events.push({kind: 'demand', operation: demand.operation, resource: demand.resource});
    runtime.authority.require(context, demand);
    if (onDemand) pending.push(onDemand(demand));
  };
  const images = new Proxy(runtime.images, {
    get(target, property) {
      const value = target[property];
      if (typeof value !== 'function') return value;
      return async (...args) => {
        // A concurrent writer started by an earlier demand finishes before the next access.
        await Promise.all(pending.splice(0));
        if (onAccess) await onAccess({method: String(property), mutating: MUTATING.test(String(property))});
        events.push({kind: 'access', method: String(property), mutating: MUTATING.test(String(property))});
        return await value.apply(target, args);
      };
    },
  });
  const demands = () => events
    .filter((event) => event.kind === 'demand')
    .map(({operation, resource}) => ({operation, resource}));
  return {
    require,
    images,
    events,
    demands,
    accesses: () => events.filter((event) => event.kind === 'access'),
    mutations: () => events.filter((event) => event.kind === 'access' && event.mutating),
    // Every demand of `operations` precedes the first access (or the first mutating access).
    assertDemandsPrecede(operations, {mutatingOnly = false} = {}) {
      const first = events.findIndex((event) => event.kind === 'access' && (!mutatingOnly || event.mutating));
      const last = events.findLastIndex((event) => event.kind === 'demand' && operations.includes(event.operation));
      assert.ok(last >= 0, `a ${operations.join(' or ')} demand was made`);
      assert.ok(first > last, `every ${operations.join(' or ')} demand precedes the first ${mutatingOnly ? 'mutation' : 'image access'}`);
    },
  };
}

async function assertRefused(run, seen, demand, {noAccess = false} = {}) {
  await assert.rejects(run, (error) => {
    assert.equal(error.name, 'AuthorityError');
    assert.equal(error.operation, demand.operation);
    assert.equal(error.resource, demand.resource);
    return true;
  });
  if (noAccess) assert.deepEqual(seen.accesses(), [], 'nothing was read before the refusal');
  assert.deepEqual(seen.mutations(), [], 'nothing was written');
}

// Everything a caller could be granted short of Image-history authority: every branch head, the
// Project, and every record of both Images by name.
const EVERY_OBJECT_READ = [
  read(MAIN, head('main')), read(MAIN, head('base')), read(FEATURE, head('feature')),
  read(MAIN, projectObjectId(PROJECT)), read(FEATURE, projectObjectId(PROJECT)),
  ...[MAIN, FEATURE].flatMap((imageId) => ['note-shape', 'keep', 'change', 'drop', 'fresh', 'local']
    .map((id) => read(imageId, id))),
];

const diff = (seen) => authorizedDiffBranches({
  images: seen.images,
  imageId: MAIN,
  baseBranch: 'main',
  targetBranch: 'feature',
  targetImageId: FEATURE,
  require: seen.require,
});

const projectDiff = (seen) => authorizedDiffProjectBranches({
  images: seen.images,
  imageId: MAIN,
  projectId: PROJECT,
  leftBranch: 'main',
  rightBranch: 'feature',
  rightImageId: FEATURE,
  require: seen.require,
});

const merge = (seen, options = {}) => authorizedMergeBranches({
  images: seen.images,
  imageId: MAIN,
  baseBranch: 'base',
  sourceBranch: 'feature',
  sourceImageId: FEATURE,
  targetBranch: 'main',
  require: seen.require,
  ...options,
});

const MERGE_READS = [
  read(FEATURE, head('feature')),
  read(MAIN, head('base')),
  read(MAIN, head('main')),
  history(FEATURE),
  history(MAIN),
];
const MERGE_RECORD_WRITES = [write(MAIN, 'change'), write(MAIN, 'drop'), write(MAIN, 'fresh'), write(MAIN, 'local')];
const MERGE_GRANTS = [...MERGE_READS, write(MAIN, head('main')), ...MERGE_RECORD_WRITES];

async function targetState(runtime) {
  const {images} = runtime;
  const label = async (id) => (await images.getObject(MAIN, id))?.slots.label.value ?? null;
  return {
    frontier: await images.frontier(MAIN),
    branch: (await getBranch({images, imageId: MAIN, name: 'main'})).descriptor.frontier.revision,
    change: await label('change'),
    fresh: await label('fresh'),
    drop: await label('drop'),
  };
}

test('an Image resource names one Image and is never an object resource', () => {
  assert.deepEqual(parseImageResource(imageResource('a.b/c\0d')), {imageId: 'a.b/c\0d'});
  assert.notEqual(imageResource('a'), imageResource('a.'));
  assert.ok(!imageResource('a.b').includes('.'), 'an Image resource has no separator; an object resource has one');
  assert.throws(() => parseImageResource(objectResource('a', 'b')), TypeError);
  assert.throws(() => imageResource(''), TypeError);
});

for (const withheld of [MAIN, FEATURE]) {
  test(`a branch diff is refused before any read without Image-history authority on ${withheld}`, async () => {
    await withFixture(async (runtime) => {
      const seen = observe(runtime, [...EVERY_OBJECT_READ, history(withheld === MAIN ? FEATURE : MAIN)]);
      await assertRefused(() => diff(seen), seen, history(withheld), {noAccess: true});
    });
  });

  test(`a Project branch diff is refused before any read without Image-history authority on ${withheld}`, async () => {
    await withFixture(async (runtime) => {
      const seen = observe(runtime, [...EVERY_OBJECT_READ, history(withheld === MAIN ? FEATURE : MAIN)]);
      await assertRefused(() => projectDiff(seen), seen, history(withheld), {noAccess: true});
    });
  });

  test(`a merge plan is refused before any read without Image-history authority on ${withheld}`, async () => {
    await withFixture(async (runtime) => {
      const seen = observe(runtime, [...EVERY_OBJECT_READ, history(withheld === MAIN ? FEATURE : MAIN)]);
      await assertRefused(() => merge(seen, {apply: false}), seen, history(withheld), {noAccess: true});
    });
  });
}

test('a merge from a historical base frontier needs Image-history authority on the target Image', async () => {
  await withFixture(async (runtime) => {
    const base = (await getBranch({images: runtime.images, imageId: MAIN, name: 'base'})).descriptor.frontier;
    const seen = observe(runtime, [...EVERY_OBJECT_READ, history(FEATURE)]);
    await assertRefused(
      () => merge(seen, {apply: false, baseBranch: null, baseFrontier: base}),
      seen,
      history(MAIN),
      {noAccess: true},
    );
  });
});

test('a granted branch diff demands the heads and each Image history once, then reads', async () => {
  await withFixture(async (runtime) => {
    const grants = [read(FEATURE, head('feature')), read(MAIN, head('main')), history(FEATURE), history(MAIN)];
    const seen = observe(runtime, grants);
    const result = await diff(seen);
    assert.deepEqual(seen.demands(), grants);
    seen.assertDemandsPrecede([OBJECT_READ_OPERATION, IMAGE_HISTORY_READ_OPERATION]);
    assert.deepEqual(result, await diffBranches({
      images: runtime.images,
      imageId: MAIN,
      baseBranch: 'main',
      targetBranch: 'feature',
      targetImageId: FEATURE,
    }));

    const within = observe(runtime, [read(MAIN, head('base')), read(MAIN, head('main')), history(MAIN)]);
    await authorizedDiffBranches({
      images: within.images,
      imageId: MAIN,
      baseBranch: 'base',
      targetBranch: 'main',
      require: within.require,
    });
    assert.deepEqual(within.demands(), [read(MAIN, head('base')), read(MAIN, head('main')), history(MAIN)]);
  });
});

test('a granted Project branch diff demands the heads, the Project and each Image history, then reads', async () => {
  await withFixture(async (runtime) => {
    const grants = [
      read(FEATURE, head('feature')),
      read(FEATURE, projectObjectId(PROJECT)),
      read(MAIN, head('main')),
      read(MAIN, projectObjectId(PROJECT)),
      history(FEATURE),
      history(MAIN),
    ];
    const seen = observe(runtime, grants);
    const result = await projectDiff(seen);
    assert.deepEqual(seen.demands(), grants);
    seen.assertDemandsPrecede([OBJECT_READ_OPERATION, IMAGE_HISTORY_READ_OPERATION]);
    assert.deepEqual(result, await diffProjectBranches({
      images: runtime.images,
      imageId: MAIN,
      projectId: PROJECT,
      leftBranch: 'main',
      rightBranch: 'feature',
      rightImageId: FEATURE,
    }));
  });
});

test('a merge plan demands the base branch head only when it reads it, and writes nothing', async () => {
  await withFixture(async (runtime) => {
    const seen = observe(runtime, MERGE_READS);
    const plan = await merge(seen, {apply: false});
    assert.equal(plan.applied, false);
    assert.deepEqual(seen.demands(), MERGE_READS);
    seen.assertDemandsPrecede([OBJECT_READ_OPERATION, IMAGE_HISTORY_READ_OPERATION]);
    assert.deepEqual(seen.mutations(), []);

    // An explicit base frontier replaces the base branch: its head is not read, so not demanded.
    const base = (await getBranch({images: runtime.images, imageId: MAIN, name: 'base'})).descriptor.frontier;
    const explicit = observe(runtime, without(MERGE_READS, read(MAIN, head('base'))));
    await merge(explicit, {apply: false, baseFrontier: base});
    assert.deepEqual(explicit.demands(), without(MERGE_READS, read(MAIN, head('base'))));
  });
});

test('a granted merge demands every write before its first mutation and applies the plan', async () => {
  await withFixture(async (runtime) => {
    const seen = observe(runtime, MERGE_GRANTS);
    const result = await merge(seen);
    assert.equal(result.applied, true);
    assert.deepEqual(seen.demands(), [...MERGE_READS, write(MAIN, head('main')), ...MERGE_RECORD_WRITES]);
    seen.assertDemandsPrecede([OBJECT_READ_OPERATION, IMAGE_HISTORY_READ_OPERATION]);
    seen.assertDemandsPrecede([OBJECT_WRITE_OPERATION], {mutatingOnly: true});
    assert.ok(seen.mutations().length > 0);
    const state = await targetState(runtime);
    assert.deepEqual(
      {change: state.change, fresh: state.fresh, drop: state.drop},
      {change: 'feature-change', fresh: 'feature-fresh', drop: null},
    );
    assert.equal(result.targetBranch.frontier.revision, state.branch);
  });
});

for (const [label, withheld] of [
  ['a record the merge modifies', write(MAIN, 'change')],
  ['a record the merge creates', write(MAIN, 'fresh')],
  ['a record the merge removes', write(MAIN, 'drop')],
  ['a target record the merge may rewrite', write(MAIN, 'local')],
  ['the target branch head', write(MAIN, head('main'))],
]) {
  test(`a merge without write authority on ${label} is refused before any mutation`, async () => {
    await withFixture(async (runtime) => {
      const before = await targetState(runtime);
      const seen = observe(runtime, without(MERGE_GRANTS, withheld));
      await assertRefused(() => merge(seen), seen, withheld);
      assert.deepEqual(await targetState(runtime), before);
    });
  });
}

test('a merge within one Image demands that Image history once and the records it may write', async () => {
  await withFixture(async (runtime) => {
    const {images} = runtime;
    await createBranch({images, imageId: MAIN, name: 'old', frontier: (await getBranch({images, imageId: MAIN, name: 'base'})).descriptor.frontier});
    const seen = observe(runtime, [
      read(MAIN, head('old')), read(MAIN, head('main')), history(MAIN),
      write(MAIN, head('old')), write(MAIN, 'local'),
    ]);
    const result = await authorizedMergeBranches({
      images: seen.images,
      imageId: MAIN,
      sourceBranch: 'main',
      targetBranch: 'old',
      require: seen.require,
    });
    assert.equal(result.applied, true);
    assert.deepEqual(seen.demands(), [
      read(MAIN, head('old')), read(MAIN, head('main')), history(MAIN),
      write(MAIN, head('old')), write(MAIN, 'local'),
    ]);
    seen.assertDemandsPrecede([OBJECT_WRITE_OPERATION], {mutatingOnly: true});
  });
});

// The three tests below let another writer act while the merge is being authorized: after the
// first record write was granted and before the seam continues.
function whileAuthorizing(writer) {
  const state = {fired: false};
  state.onDemand = async (demand) => {
    if (state.fired || demand.operation !== OBJECT_WRITE_OPERATION) return;
    if (demand.resource === objectResource(MAIN, head('main'))) return;
    state.fired = true;
    await writer();
  };
  return state;
}

test('a source branch that advances during authorization does not broaden the merge', async () => {
  await withFixture(async (runtime) => {
    const {images} = runtime;
    const concurrent = whileAuthorizing(async () => {
      await images.putObject(FEATURE, note(FEATURE, 'late', 'feature-late'));
      await advanceBranch({images, imageId: FEATURE, name: 'feature'});
    });
    const seen = observe(runtime, [...MERGE_GRANTS, write(MAIN, 'late')], {onDemand: concurrent.onDemand});
    const result = await merge(seen);
    assert.equal(concurrent.fired, true, 'the source advanced after the plan was authorized');
    assert.equal(result.applied, true);
    assert.equal(await images.getObject(MAIN, 'late'), null, 'only the authorized plan was applied');
    assert.deepEqual(seen.demands(), [...MERGE_READS, write(MAIN, head('main')), ...MERGE_RECORD_WRITES]);
  });
});

test('a target Image that changes during authorization refuses the merge with nothing written', async () => {
  await withFixture(async (runtime) => {
    const {images} = runtime;
    const concurrent = whileAuthorizing(() => images.putObject(MAIN, note(MAIN, 'intruder', 'main-intruder')));
    const seen = observe(runtime, MERGE_GRANTS, {onDemand: concurrent.onDemand});
    await assert.rejects(() => merge(seen), {name: 'BranchConflictError'});
    assert.equal(concurrent.fired, true);
    assert.deepEqual(seen.mutations(), [], 'the merge wrote nothing');
    const state = await targetState(runtime);
    assert.deepEqual({change: state.change, fresh: state.fresh, drop: state.drop}, {change: 'base-change', fresh: null, drop: 'base-drop'});
  });
});

test('a target branch that advances during authorization refuses the merge with nothing written', async () => {
  await withFixture(async (runtime) => {
    const {images} = runtime;
    const before = (await getBranch({images, imageId: MAIN, name: 'main'})).descriptor.frontier.revision;
    const base = (await getBranch({images, imageId: MAIN, name: 'base'})).descriptor.frontier;
    const concurrent = whileAuthorizing(() => advanceBranch({
      images,
      imageId: MAIN,
      name: 'main',
      toFrontier: base,
      allowNonFastForward: true,
    }));
    const seen = observe(runtime, MERGE_GRANTS, {onDemand: concurrent.onDemand});
    await assert.rejects(() => merge(seen), {name: 'BranchConflictError'});
    assert.equal(concurrent.fired, true);
    assert.deepEqual(seen.mutations(), [], 'the merge wrote nothing');
    const state = await targetState(runtime);
    assert.notEqual(state.branch, before, 'the concurrent advance stands');
    assert.equal(state.branch, base.revision);
    assert.deepEqual({change: state.change, fresh: state.fresh, drop: state.drop}, {change: 'base-change', fresh: null, drop: 'base-drop'});
  });
});

test('a target branch advanced after the merge began writing is not overwritten by the merge', async () => {
  await withFixture(async (runtime) => {
    const {images} = runtime;
    const base = (await getBranch({images, imageId: MAIN, name: 'base'})).descriptor.frontier;
    // Another writer moves the target branch just as the merge makes its first write. The merge
    // advances the branch only from the head version its plan was made for, so it fails instead
    // of replacing that advance. Its record writes are not one atomic step with the advance
    // (bead lagrange-images-qxga records this as a separate finding), so they may have landed.
    let advanced = false;
    const seen = observe(runtime, MERGE_GRANTS, {
      onAccess: async ({mutating}) => {
        if (advanced || !mutating) return;
        advanced = true;
        await advanceBranch({images, imageId: MAIN, name: 'main', toFrontier: base, allowNonFastForward: true});
      },
    });
    await assert.rejects(() => merge(seen), {name: 'ObjectMutationConflictError'});
    assert.equal(advanced, true);
    assert.equal((await targetState(runtime)).branch, base.revision, 'the concurrent advance stands');
  });
});
