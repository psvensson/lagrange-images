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
  mergeBranches,
  objectRef,
  objectResource,
  parseImageResource,
  projectObjectId,
  textValue,
} from '../src/runtime.js';
import {OBJECT_EDGE_WRITE_OPERATION} from '../src/callable/image-creation-binding.js';
import {inspect} from 'node:util';
import {failingAt, withMutatingCalls, withTransaction} from './support/backend-transaction-probe.js';

// A branch-head grant is authority over the branch descriptor only (bead lagrange-images-qxga,
// ADR 0107). The branch diff and merge reconstruct whole Images from their event history, so
// they need `image-history/read` on each Image they reconstruct, demanded before the history is
// read. A merge that applies also needs `object/write` on every target record it may write or
// remove and on the target branch head, all demanded before its first mutation, and it applies
// the plan it was authorized for and no other. The apply is one publication (ADR 0109, bead
// lagrange-images-7pe2): one mutating call on the ImageService, naming every record it changes.

const MAIN = 'main-img';
const FEATURE = 'feature-img';
const PROJECT = 'app';

const read = (imageId, objectId) => ({operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, objectId)});
const write = (imageId, objectId) => ({operation: OBJECT_WRITE_OPERATION, resource: objectResource(imageId, objectId)});
const edgeWrite = (imageId, objectId) => ({operation: OBJECT_EDGE_WRITE_OPERATION, resource: objectResource(imageId, objectId)});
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

const MUTATING = /^(put|create|sweep|set|delete|remove|append|write|fork|publish)/;

// The record a change of a publication names (`publishRecordChangesAtFrontier`).
const changedId = (change) => change?.insert?.id ?? change?.update?.id ?? change?.remove ?? null;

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
        // The record ids a call names: the second argument is an id, a record with an id, a list
        // of ids, or the change list of a publication.
        const named = args[1];
        const ids = Array.isArray(named)
          ? named.map((item) => (typeof item === 'string' ? item : changedId(item)))
          : [typeof named === 'string' ? named : named?.id ?? null];
        if (onAccess) {
          await onAccess({method: String(property), mutating: MUTATING.test(String(property)), imageId: args[0], ids});
        }
        events.push({
          kind: 'access',
          method: String(property),
          mutating: MUTATING.test(String(property)),
          imageId: args[0],
          ids,
        });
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
    // Every record a mutating call names had `object/write` demanded on it before the call.
    assertEveryMutationWasDemanded() {
      const demanded = new Set();
      for (const event of events) {
        if (event.kind === 'demand') {
          if (event.operation === OBJECT_WRITE_OPERATION) demanded.add(event.resource);
        } else if (event.mutating) {
          for (const id of event.ids) {
            assert.equal(typeof id, 'string', `${event.method} does not name its record`);
            assert.ok(
              demanded.has(objectResource(event.imageId, id)),
              `${event.method} wrote ${JSON.stringify(event.imageId)}/${JSON.stringify(id)} without a write demand on it`,
            );
          }
        }
      }
    },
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
const MERGE_EDGE_WRITES = [edgeWrite(MAIN, 'note-shape')];
const MERGE_GRANTS = [...MERGE_READS, write(MAIN, head('main')), ...MERGE_RECORD_WRITES, ...MERGE_EDGE_WRITES];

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

test('an Image resource name is injective: ill-formed ids are refused, never replaced', () => {
  // A lone surrogate has no UTF-8 encoding. Encoding it anyway yields U+FFFD, the same bytes as
  // the id that really is U+FFFD, and a grant on one Image would then authorize the other.
  const REPLACEMENT = '\uFFFD';
  for (const illFormed of ['\uD800', '\uDC00', 'a\uD800b', 'a\uDFFF', '\uDC00\uD800']) {
    assert.throws(() => imageResource(illFormed), TypeError, JSON.stringify(illFormed));
  }
  assert.equal(imageResource(REPLACEMENT), '77-9');
  assert.deepEqual(parseImageResource('77-9'), {imageId: REPLACEMENT});
  // A well-formed surrogate pair is ordinary text.
  assert.deepEqual(parseImageResource(imageResource('a\u{1F600}b')), {imageId: 'a\u{1F600}b'});
  // A leading U+FEFF is part of the id, not a byte order mark to strip.
  for (const id of ['\uFEFF', '\uFEFFa', 'a\uFEFF']) {
    assert.deepEqual(parseImageResource(imageResource(id)), {imageId: id}, JSON.stringify(id));
  }
  // A name that is not the encoding of any accepted id: invalid UTF-8, or not canonical base64url.
  for (const name of ['_w', '7b-A', '77-9=', 'YQ==']) {
    assert.throws(() => parseImageResource(name), TypeError, name);
  }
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
    assert.ok(!explicit.accesses().some((event) => event.ids.includes(head('base'))), 'the base head is not read');
    assert.ok(seen.accesses().some((event) => event.ids.includes(head('base'))), 'the base head is read when it is the base');
  });
});

test('a granted merge demands every write before its first mutation and applies the plan', async () => {
  await withFixture(async (runtime) => {
    const seen = observe(runtime, MERGE_GRANTS);
    const result = await merge(seen);
    assert.equal(result.applied, true);
    assert.deepEqual(seen.demands(), [...MERGE_READS, write(MAIN, head('main')), ...MERGE_RECORD_WRITES, ...MERGE_EDGE_WRITES]);
    seen.assertDemandsPrecede([OBJECT_READ_OPERATION, IMAGE_HISTORY_READ_OPERATION]);
    seen.assertDemandsPrecede([OBJECT_WRITE_OPERATION, OBJECT_EDGE_WRITE_OPERATION], {mutatingOnly: true});
    // One publication, naming the records it changes and the target branch head, each demanded.
    assert.deepEqual(
      seen.mutations().map(({method, ids}) => ({method, ids})),
      [{method: 'publishRecordChangesAtFrontier', ids: ['change', 'fresh', 'drop', head('main')]}],
    );
    seen.assertEveryMutationWasDemanded();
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
    assert.deepEqual(seen.demands(), [...MERGE_READS, write(MAIN, head('main')), ...MERGE_RECORD_WRITES, ...MERGE_EDGE_WRITES]);
  });
});

// Another writer changes the target while the merge is prepared: right after the merge has read
// the target branch head (its very next call), during planning at its first history read, or
// during authorization. Each time the plan no longer describes the target, and the merge is
// refused before it writes. The first moment pins that the Image head is observed before the
// branch heads are read, not merely before the histories.
for (const [moment, hooks] of [
  ['the head reads', (writer) => {
    const state = {fired: false, sawTargetHead: false};
    state.options = {
      onAccess: async ({imageId, ids}) => {
        if (state.fired) return;
        if (!state.sawTargetHead) {
          state.sawTargetHead = imageId === MAIN && ids.includes(head('main'));
          return;
        }
        state.fired = true;
        await writer();
      },
    };
    return state;
  }],
  ['planning', (writer) => {
    const state = {fired: false};
    state.options = {
      onAccess: async ({method}) => {
        if (state.fired || method !== 'history') return;
        state.fired = true;
        await writer();
      },
    };
    return state;
  }],
  ['authorization', (writer) => {
    const state = whileAuthorizing(writer);
    state.options = {onDemand: state.onDemand};
    return state;
  }],
]) {
  test(`a target Image that changes during ${moment} refuses the merge with nothing written`, async () => {
    await withFixture(async (runtime) => {
      const {images} = runtime;
      const concurrent = hooks(() => images.putObject(MAIN, note(MAIN, 'intruder', 'main-intruder')));
      const seen = observe(runtime, MERGE_GRANTS, concurrent.options);
      await assert.rejects(() => merge(seen), {name: 'BranchConflictError'});
      assert.equal(concurrent.fired, true);
      assert.deepEqual(seen.mutations(), [], 'the merge wrote nothing');
      const state = await targetState(runtime);
      assert.deepEqual({change: state.change, fresh: state.fresh, drop: state.drop}, {change: 'base-change', fresh: null, drop: 'base-drop'});
    });
  });

  test(`a target branch that advances during ${moment} refuses the merge with nothing written`, async () => {
    await withFixture(async (runtime) => {
      const {images} = runtime;
      const before = (await getBranch({images, imageId: MAIN, name: 'main'})).descriptor.frontier.revision;
      const base = (await getBranch({images, imageId: MAIN, name: 'base'})).descriptor.frontier;
      const concurrent = hooks(() => advanceBranch({
        images,
        imageId: MAIN,
        name: 'main',
        toFrontier: base,
        allowNonFastForward: true,
      }));
      const seen = observe(runtime, MERGE_GRANTS, concurrent.options);
      await assert.rejects(() => merge(seen), {name: 'BranchConflictError'});
      assert.equal(concurrent.fired, true);
      assert.deepEqual(seen.mutations(), [], 'the merge wrote nothing');
      const state = await targetState(runtime);
      assert.notEqual(state.branch, before, 'the concurrent advance stands');
      assert.equal(state.branch, base.revision);
      assert.deepEqual({change: state.change, fresh: state.fresh, drop: state.drop}, {change: 'base-change', fresh: null, drop: 'base-drop'});
    });
  });
}

test('a conflict resolved with a record of another id demands and writes that record', async () => {
  await withFixture(async (runtime) => {
    const {images} = runtime;
    // Both sides changed `change`, so it conflicts; the caller resolves it with a record `other`.
    const current = await images.getObject(MAIN, 'change');
    await images.putObject(MAIN, note(MAIN, 'change', 'main-change'), {expectedVersion: current._version});
    await advanceBranch({images, imageId: MAIN, name: 'main'});
    const resolutions = {change: {kind: 'object', imageId: MAIN, ...note(MAIN, 'other', 'resolved'), behavior: null, metadata: {}}};
    const grants = [...MERGE_GRANTS, write(MAIN, 'other')];

    const refused = observe(runtime, without(grants, write(MAIN, 'other')));
    await assertRefused(() => merge(refused, {resolutions}), refused, write(MAIN, 'other'));

    const seen = observe(runtime, grants);
    const result = await merge(seen, {resolutions});
    assert.equal(result.applied, true);
    assert.ok(seen.demands().some((demand) => sameGrant(demand, write(MAIN, 'other'))));
    seen.assertEveryMutationWasDemanded();
    assert.equal((await images.getObject(MAIN, 'other')).slots.label.value, 'resolved');
  });
});

test('a target branch advanced just as the merge publishes refuses the merge with nothing written', async () => {
  await withFixture(async (runtime) => {
    const {images} = runtime;
    const base = (await getBranch({images, imageId: MAIN, name: 'base'})).descriptor.frontier;
    // Another writer moves the target branch after every check of the merge, just as it makes
    // its one mutating call. The publication is conditional on the Image the plan was made for
    // (ADR 0109), so it is refused whole: the advance stands and no record of the merge landed.
    let advanced = false;
    const seen = observe(runtime, MERGE_GRANTS, {
      onAccess: async ({mutating}) => {
        if (advanced || !mutating) return;
        advanced = true;
        await advanceBranch({images, imageId: MAIN, name: 'main', toFrontier: base, allowNonFastForward: true});
      },
    });
    await assert.rejects(() => merge(seen), {name: 'BranchConflictError'});
    assert.equal(advanced, true);
    assert.equal(seen.mutations().length, 1, 'the refused publication was the only mutating call');
    const state = await targetState(runtime);
    assert.equal(state.branch, base.revision, 'the concurrent advance stands');
    assert.deepEqual({change: state.change, fresh: state.fresh, drop: state.drop}, {change: 'base-change', fresh: null, drop: 'base-drop'});
  });
});

// The publication's failures other than a conflict carry the backend's own failure as `cause`
// (ADR 0109). A caller restricted to its grants must not receive backend-derived text, so the
// authorized seam raises the same class with the same closed fields and no cause, as it already
// strips the backend's conflicts down to a BranchConflictError.
for (const [label, {name, expectedSettlement, inject}] of Object.entries({
  'an unknown outcome': {
    name: 'RecordPublicationOutcomeUnknownError',
    expectedSettlement: undefined,
    // The backend commits, and its answer is lost.
    inject: (runtime, body) => withTransaction(runtime.backend, async (transact, work) => {
      await transact(work);
      throw new Error('backend detail: node 7 lost the reply for lagrange_images_records');
    }, body),
  },
  'a confirmed non-commit (unspecified settlement)': {
    name: 'RecordPublicationNotCommittedError',
    expectedSettlement: 'unspecified',
    // The backend fails inside the transaction, rolls back, and confirms it via boolean confirmsNoCommit.
    inject: async (runtime, body) => {
      runtime.backend.confirmsNoCommit = () => true;
      try {
        return await withMutatingCalls(runtime.backend, async (operation, call) => {
          await call();
          throw new Error('backend detail: node 7 refused lagrange_images_records');
        }, body);
      } finally {
        delete runtime.backend.confirmsNoCommit;
      }
    },
  },
  'a confirmed non-commit with completed rollback': {
    name: 'RecordPublicationNotCommittedError',
    expectedSettlement: 'rolled-back',
    inject: async (runtime, body) => {
      runtime.backend.confirmsNoCommit = () => true;
      runtime.backend.nonCommitSettlement = () => 'rolled-back';
      try {
        return await withMutatingCalls(runtime.backend, async (operation, call) => {
          await call();
          throw new Error('backend detail: node 7 rolled back lagrange_images_records');
        }, body);
      } finally {
        delete runtime.backend.confirmsNoCommit;
        delete runtime.backend.nonCommitSettlement;
      }
    },
  },
  'a confirmed non-commit with cleanup pending': {
    name: 'RecordPublicationNotCommittedError',
    expectedSettlement: 'cleanup-pending',
    inject: async (runtime, body) => {
      runtime.backend.confirmsNoCommit = () => true;
      runtime.backend.nonCommitSettlement = () => 'cleanup-pending';
      try {
        return await withMutatingCalls(runtime.backend, async (operation, call) => {
          await call();
          throw new Error('backend detail: node 7 aborted lagrange_images_records with cleanup pending');
        }, body);
      } finally {
        delete runtime.backend.confirmsNoCommit;
        delete runtime.backend.nonCommitSettlement;
      }
    },
  },
})) {
  test(`${label} reaches the authorized caller without the backend's failure`, async () => {
    const leaks = (error) => /backend detail|node 7|lagrange_images_records/.test(`${inspect(error, {depth: 6})} ${error.stack}`);
    // Control: the trusted merge raises the class with the backend's failure attached.
    await withFixture(async (runtime) => {
      const error = await inject(runtime, () => mergeBranches({
        images: runtime.images, imageId: MAIN, baseBranch: 'base', sourceBranch: 'feature', sourceImageId: FEATURE, targetBranch: 'main',
      }).then(() => null, (thrown) => thrown));
      assert.equal(error?.name, name);
      assert.equal(error.settlement, expectedSettlement);
      assert.match(error.cause.message, /backend detail/);
      assert.equal(leaks(error), true);
    });
    await withFixture(async (runtime) => {
      const seen = observe(runtime, MERGE_GRANTS);
      const error = await inject(runtime, () => merge(seen).then(() => null, (thrown) => thrown));
      assert.equal(error?.name, name);
      assert.equal(error.settlement, expectedSettlement);
      if (expectedSettlement !== undefined) {
        assert.throws(() => { error.settlement = 'rolled-back'; }, TypeError, 'settlement is read-only');
      }
      assert.equal(error.cause, undefined);
      assert.equal(Object.hasOwn(error, 'cause'), false);
      assert.equal(leaks(error), false, inspect(error, {depth: 6}));
      // The closed fields stay: which Image, at which frontier, how many changes.
      assert.equal(error.imageId, MAIN);
      assert.equal(Number.isSafeInteger(error.expectedFrontier), true);
      assert.equal(error.changeCount, 4);
      assert.equal(seen.mutations().length, 1, 'the publication was reached');
    });
  });
}
