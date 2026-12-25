import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {createBranch} from '../src/graph/branches.js';
import {collectUnreachableImageRecords, planImageGarbageCollection} from '../src/graph/reachability.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {history, records} from '../src/image/storage-layout.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {danglingReferences, heldTransactionBackend, historyDifferences, interleave, rawState} from './support/held-transaction-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Counterexamples for proposed ADR 0116, from the independent reviews of 856da75 and e5d2e11
// (beads lagrange-images-ft9p, lagrange-images-cp48). Each states what a repair must give, exactly:
// the outcome of every caller, the refusal's identity, that a refused caller leaves the Image's raw
// state as it was, and how many transactions it ran. Red on main where the current code differs.
// They decide what to propose; they are not a repair.
//
//  R  A removal can leave a surviving record naming what it removed: nothing checks the
//     survivors, so the frontier would serialize an unsafe removal just as well as a safe one.
//     R3 falsifies the narrowing in 856da75's Decision 4. The refusal message is R's proposal
//     (ADR 0116 Decision 4) and is part of its review.
//  K  A write can replace a LIVE record with one of another kind, so a checked position names the
//     wrong kind of record. Blind writes over a tombstone or a relocated marker are D2, not K.
//  P  How the publication classifies a refusal (S1): syntax first (P3: today a root refusal can
//     precede a duplicate in the same change loop); a refusal that depends on state
//     is held until the frontier is compared, so a stale request is refused as stale; inside the
//     one transaction, a change to the first victim meets the first put before any other change
//     meets the first conditional append, and each conflict keeps its own identity.
//  O  The collector's read order: a change committed during planning, after any one of its reads.
//  C  The collector at its transaction (C1); a branch pin (C2); controls for no-op and dry run in
//     sequence (C3, C4); the committed frontier apart from V1's observation (C5); and a dry run or
//     an empty plan while the head moves (C6, C7).
//  Exact outcomes hold for the orderings tested here, one writer at a time on the mock and SQLite;
//  on true overlap, ADR 0109's not-committed and unknown outcomes apply.

const IMAGE = 'cx';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const ref = (id) => objectRef(IMAGE, id);
const settle = (promise) => promise.then((value) => ({ok: true, value}), (error) => ({ok: false, error}));
const said = (outcome) => (outcome.ok ? 'ok' : `${outcome.error?.name}: ${outcome.error?.message}`);

const typeError = (message) => ({name: 'TypeError', message});
// It names the removed record only: a surviving referrer's identity stays internal unless the caller
// is authorized to learn it (review of ff90582).
const referencedRemoval = (id) => typeError(`cannot sweep a referenced record: ${IMAGE}/${id}`);
const kindChange = (id) => typeError(`record already exists with another kind: ${IMAGE}/${id}`);
const rootRemoval = (id) => typeError(`cannot sweep image rootObjectId: ${IMAGE}/${id}`);
const stale = (expectedRevision, actualRevision) =>
  ({name: 'StreamRevisionConflictError', stream: history(IMAGE), expectedRevision, actualRevision});
const versionConflict = (key, expectedVersion, actualVersion) =>
  ({name: 'VersionConflictError', collection: records(IMAGE), key, expectedVersion, actualVersion});

// The refusal, exactly: its name and every field stated.
function assertRefused(outcome, expected, label) {
  assert.equal(outcome.ok, false, `${label} was told ok`);
  assert.equal(outcome.error?.name, expected.name, `${label}: ${said(outcome)}`);
  for (const [field, value] of Object.entries(expected)) {
    if (field !== 'name') assert.deepEqual(outcome.error[field], value, `${label}: ${field}, from ${said(outcome)}`);
  }
}

// One call in sequence: its outcome, the raw state before it, and the transaction calls and runs
// of work it made.
async function observe(backend, action) {
  const before = await rawState(backend, IMAGE);
  const calls = backend.transactionCalls;
  const attempts = backend.transactionAttempts;
  const outcome = await settle(Promise.resolve().then(action));
  return {outcome, before, calls: backend.transactionCalls - calls, attempts: backend.transactionAttempts - attempts};
}

// Root r0 (Shape `shape`) names u in its `next` slot; u has Shape s2. `a` (Shape `shape`) and
// Shape s3 are live and unreachable.
async function withImage(create, body) {
  const inner = create();
  await inner.start();
  try {
    const backend = heldTransactionBackend(inner);
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}, {id: 'next', name: 'next'}]});
    await images.putShape(IMAGE, {id: 's2', slots: [{id: 'n', name: 'n'}]});
    await images.putShape(IMAGE, {id: 's3', slots: [{id: 'n', name: 'n'}]});
    await images.putObject(IMAGE, {id: 'u', shape: ref('s2'), slots: {n: integerValue(1)}});
    await images.putObject(IMAGE, {id: 'a', shape: ref('shape'), slots: {n: integerValue(1), next: integerValue(0)}});
    await images.putObject(IMAGE, {id: 'r0', shape: ref('shape'), slots: {n: integerValue(0), next: ref('u')}});
    await images.setRoot(IMAGE, 'r0');
    const version = async (id) => (await backend.get(records(IMAGE), id))._version;
    assert.deepEqual(await danglingReferences(backend, IMAGE), []);
    return await body({backend, images, version});
  } finally {
    await inner.stop();
  }
}

// Changes another writer commits in the P, O and C cases, through the original service.
const CHANGES = {
  'setRoot to a': ({images}) => images.setRoot(IMAGE, 'a'),
  'an edge from the root to a': async ({images, version}) => images.putObject(IMAGE,
    {id: 'r0', shape: ref('shape'), slots: {n: integerValue(0), next: ref('a')}}, {expectedVersion: await version('r0')}),
};
const changeToA = async ({images, version}) => images.putObject(IMAGE,
  {id: 'a', shape: ref('shape'), slots: {n: integerValue(7), next: integerValue(0)}}, {expectedVersion: await version('a')});
const twoNewObjects = ({images}) => images.putObjects(IMAGE, ['n1', 'n2'].map((id) =>
  ({id, shape: ref('shape'), slots: {n: integerValue(1), next: integerValue(0)}})));

for (const [backendName, create] of BACKENDS) {
  // R1, in sequence: sweepRecords removes a Shape a live, reachable Object still names.
  test(`R1 ${backendName}: sweepRecords([s2]) while u, reachable, has Shape s2 is refused and changes nothing`, async () => {
    await withImage(create, async ({backend, images}) => {
      const {outcome, before, calls} = await observe(backend, () => images.sweepRecords(IMAGE, ['s2']));
      assert.deepEqual(await danglingReferences(backend, IMAGE), [], `sweepRecords([s2]): ${said(outcome)}`);
      assertRefused(outcome, referencedRemoval('s2'), 'sweepRecords([s2])');
      assert.deepEqual(await rawState(backend, IMAGE), before, 'the refused removal changed stored state');
      assert.equal(calls, 0, 'the refused removal ran a transaction');
    });
  });

  // R2, in sequence: the same removal through the frontier publication, at the right version and
  // frontier. Its staging checks only the records it names (graph-image-service.js:600-665).
  test(`R2 ${backendName}: publishRecordChangesAtFrontier removing s2 at its version is refused and changes nothing`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const changes = [{remove: 's2', expectedVersion: await version('s2')}];
      const frontier = await images.frontier(IMAGE);
      const {outcome, before, calls} = await observe(backend, () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier));
      assert.deepEqual(await danglingReferences(backend, IMAGE), [], `publication removing s2: ${said(outcome)}`);
      assertRefused(outcome, referencedRemoval('s2'), 'the publication removing s2');
      assert.deepEqual(await rawState(backend, IMAGE), before, 'the refused removal changed stored state');
      assert.equal(calls, 0, 'the refused removal ran a transaction');
    });
  });

  // R3: an update of u at its stated version that keeps its Shape s2, with sweepRecords([s2])
  // committed between its checks and its commit. u's version does not change, so the update's own
  // version does not cover its Shape. 856da75 claimed it did (Decision 4). Under R the removal is
  // refused, so the update must succeed.
  test(`R3 ${backendName}: an update of u keeping Shape s2 succeeds, and sweepRecords([s2]) committed between its checks and its commit is refused`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const expectedVersion = await version('u');
      const before = await rawState(backend, IMAGE);
      const outcome = await interleave(backend, {imageId: IMAGE,
        held: () => images.putObject(IMAGE, {id: 'u', shape: ref('s2'), slots: {n: integerValue(2)}}, {expectedVersion}),
        other: () => images.sweepRecords(IMAGE, ['s2'])});
      assert.equal(outcome.heldReachedTransaction, true);
      assert.deepEqual(await danglingReferences(backend, IMAGE), [],
        `update of u: ${said(outcome.held)}; sweepRecords([s2]): ${said(outcome.other)}`);
      assertRefused(outcome.other, referencedRemoval('s2'), 'sweepRecords([s2])');
      assert.deepEqual(outcome.afterOther, before, 'the refused removal changed stored state');
      assert.equal(outcome.held.ok, true, `the update of u: ${said(outcome.held)}`);
      const stored = await backend.get(records(IMAGE), 'u');
      // Read raw from the backend, an integer is its decimal text.
      assert.deepEqual([stored.kind, stored.shape?.objectId, String(stored.slots?.n?.value), stored._version],
        ['object', 's2', '2', expectedVersion + 1]);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      assert.deepEqual([outcome.transactionCalls, outcome.transactionAttempts], [1, 1]);
    });
  });

  // R4, controls that hold today: one publication that removes s2 and moves u to Shape s3, and
  // one that removes u and s2 and drops the root's edge to u. The final overlay names nothing
  // removed. Each checks that the removals and the retarget happened, so a call that did nothing
  // cannot pass.
  test(`R4 control ${backendName}: removing s2 while retargeting u to s3, in one publication, leaves nothing dangling`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const frontier = await images.frontier(IMAGE);
      const [s2Version, uVersion] = [await version('s2'), await version('u')];
      const result = await images.publishRecordChangesAtFrontier(IMAGE, [
        {remove: 's2', expectedVersion: s2Version},
        {update: {kind: 'object', id: 'u', shape: ref('s3'), slots: {n: integerValue(1)}}, expectedVersion: uVersion},
      ], frontier);
      assert.equal(result.frontier, frontier + 2);
      assert.equal(await images.frontier(IMAGE), frontier + 2);
      const [s2, u] = [await backend.get(records(IMAGE), 's2'), await backend.get(records(IMAGE), 'u')];
      assert.deepEqual([s2.kind, s2._version], ['swept', s2Version + 1]);
      assert.deepEqual([u.kind, u.shape?.objectId, u._version], ['object', 's3', uVersion + 1]);
      assert.deepEqual(await danglingReferences(backend, IMAGE), []);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });

  test(`R4 control ${backendName}: removing u and s2 while dropping the root's edge, in one publication, leaves nothing dangling`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const frontier = await images.frontier(IMAGE);
      const [uVersion, s2Version, r0Version] = [await version('u'), await version('s2'), await version('r0')];
      const result = await images.publishRecordChangesAtFrontier(IMAGE, [
        {remove: 'u', expectedVersion: uVersion},
        {remove: 's2', expectedVersion: s2Version},
        {update: {kind: 'object', id: 'r0', shape: ref('shape'), slots: {n: integerValue(0), next: integerValue(0)}}, expectedVersion: r0Version},
      ], frontier);
      assert.equal(result.frontier, frontier + 3);
      const [u, s2, r0] = [await backend.get(records(IMAGE), 'u'), await backend.get(records(IMAGE), 's2'), await backend.get(records(IMAGE), 'r0')];
      assert.deepEqual([u.kind, u._version, s2.kind, s2._version], ['swept', uVersion + 1, 'swept', s2Version + 1]);
      assert.deepEqual([r0.kind, String(r0.slots?.next?.value), r0._version], ['object', '0', r0Version + 1]);
      assert.equal((await images.getImage(IMAGE)).rootObjectId, 'r0');
      assert.deepEqual(await danglingReferences(backend, IMAGE), []);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });

  // K: an Object written at the id of the live Shape s2, with another valid Shape. u's Shape
  // position then names an Object. The refusal is the one the mixed publication gives today
  // (graph-image-service.js:632), from one owner.
  const shapeAsObject = {id: 's2', shape: ref('shape'), slots: {n: integerValue(9), next: integerValue(0)}};
  const KIND_WRITES = {
    'putObject without a stated version': ({images}) => images.putObject(IMAGE, shapeAsObject),
    'putObject at the Shape\'s version': async ({images, version}) => images.putObject(IMAGE, shapeAsObject, {expectedVersion: await version('s2')}),
    'putObjects at the Shape\'s version': async ({images, version}) => images.putObjects(IMAGE, [shapeAsObject], {expectedVersion: await version('s2')}),
  };
  for (const [name, write] of Object.entries(KIND_WRITES)) {
    test(`K ${backendName}: ${name} over the live Shape s2 is refused and changes nothing`, async () => {
      await withImage(create, async (context) => {
        const {outcome, before} = await observe(context.backend, () => write(context));
        assert.deepEqual(await danglingReferences(context.backend, IMAGE), [], `${name}: ${said(outcome)}`);
        assertRefused(outcome, kindChange('s2'), name);
        assert.deepEqual(await rawState(context.backend, IMAGE), before, 'the refused write changed stored state');
      });
    });
  }

  // K control, which holds today: the mixed publication refuses an update that changes the kind.
  test(`K control ${backendName}: a publication updating the Shape s2 to an Object is refused and changes nothing`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const changes = [{update: {kind: 'object', ...shapeAsObject}, expectedVersion: await version('s2')}];
      const frontier = await images.frontier(IMAGE);
      const {outcome, before, calls} = await observe(backend, () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier));
      assertRefused(outcome, kindChange('s2'), 'the publication');
      assert.deepEqual(await rawState(backend, IMAGE), before);
      assert.equal(calls, 0);
    });
  });

  // P1: a collection plan, then setRoot to `a`, which the plan found unreachable. Published as it
  // stands, at the plan's frontier and at the versions read with it, the stale plan must be
  // refused as stale. The publication refuses it as a request to sweep the root instead, because
  // that check (graph-image-service.js:574) precedes the frontier comparison (:672).
  test(`P1 ${backendName}: a stale collection plan published at its frontier is refused as stale, before any transaction`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const plan = await planImageGarbageCollection({images, imageId: IMAGE});
      assert.deepEqual(plan.sweptIds, ['a', 's3']);
      const removals = [];
      for (const id of plan.sweptIds) removals.push({remove: id, expectedVersion: await version(id)});
      await images.setRoot(IMAGE, 'a');
      const {outcome, before, calls} = await observe(backend, () => images.publishRecordChangesAtFrontier(IMAGE, removals, plan.frontier));
      assertRefused(outcome, stale(plan.frontier, before.head), 'the stale publication');
      assert.deepEqual(await rawState(backend, IMAGE), before);
      assert.equal(calls, 0);
    });
  });

  // P2, control: a removal of the current root at the current frontier stays a TypeError.
  test(`P2 control ${backendName}: removing the current root at the current frontier is refused as a request`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const changes = [{remove: 'r0', expectedVersion: await version('r0')}];
      const frontier = await images.frontier(IMAGE);
      const {outcome, before, calls} = await observe(backend, () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier));
      assertRefused(outcome, rootRemoval('r0'), 'the publication removing the root');
      assert.deepEqual(await rawState(backend, IMAGE), before);
      assert.equal(calls, 0);
    });
  });

  // P3: syntax is validated first, whatever the frontier and whatever the state. The control
  // holds today: a duplicate removal of s3 at a stale frontier is refused for its form. The case
  // does not: when the duplicate id is the root the stale frontier moved to, the first change's
  // root check (state) runs before the second change's duplicate check (form), in the same loop.
  for (const [label, id] of [['P3 control', 's3'], ['P3', 'a']]) {
    test(`${label} ${backendName}: a duplicate removal of ${id} at a stale frontier, after setRoot to a, is refused for its form`, async () => {
      await withImage(create, async ({backend, images, version}) => {
        const frontier = await images.frontier(IMAGE);
        const changes = [{remove: id, expectedVersion: await version(id)}, {remove: id, expectedVersion: await version(id)}];
        await images.setRoot(IMAGE, 'a');
        const {outcome, before, calls} = await observe(backend, () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier));
        assertRefused(outcome, typeError(`publishRecordChangesAtFrontier duplicate candidate id: ${IMAGE}/${id}`), 'the malformed publication');
        assert.deepEqual(await rawState(backend, IMAGE), before);
        assert.equal(calls, 0);
      });
    });
  }

  // P4 and P5, controls: a change committed after the publication compared its frontier, at the
  // entry of its one transaction. A change to the first victim meets the first put; any other
  // change meets the first conditional append. Neither error is converted, and nothing retries.
  // A stale refusal names the head the winner left, which is F plus the winner's event count, not
  // F+1: the batch of two new objects is a disjoint winner of two events. These hold for the
  // orderings tested here (one writer at a time); on true overlap ADR 0109's outcomes apply.
  const PAST_PREFLIGHT = {
    'a change to the first victim a': {change: changeToA, events: 1, refusal: ({vA}) => versionConflict('a', vA, vA + 1)},
    ...Object.fromEntries(Object.entries(CHANGES).map(([name, change]) =>
      [name, {change, events: 1, refusal: ({frontier, head}) => stale(frontier, head)}])),
    'two new objects in one batch': {change: twoNewObjects, events: 2, refusal: ({frontier, head}) => stale(frontier, head)},
  };
  for (const [changeName, {change, events, refusal}] of Object.entries(PAST_PREFLIGHT)) {
    test(`P4/P5 control ${backendName}: the publication removing a and s3, with ${changeName} committed at its transaction's entry`, async () => {
      await withImage(create, async (context) => {
        const {backend, images, version} = context;
        const frontier = await images.frontier(IMAGE);
        const vA = await version('a');
        const removals = [{remove: 'a', expectedVersion: vA}, {remove: 's3', expectedVersion: await version('s3')}];
        const outcome = await interleave(backend, {imageId: IMAGE,
          held: () => images.publishRecordChangesAtFrontier(IMAGE, removals, frontier),
          other: () => change(context)});
        assert.equal(outcome.heldReachedTransaction, true);
        assert.equal(outcome.other.ok, true, `${changeName}: ${said(outcome.other)}`);
        assert.equal(outcome.afterOther.head, frontier + events, `${changeName} wrote ${events} event(s)`);
        assertRefused(outcome.held, refusal({vA, frontier, head: outcome.afterOther.head}), 'the publication');
        assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther, 'the refused publication changed stored state');
        assert.deepEqual([outcome.transactionCalls, outcome.transactionAttempts], [2, 2]);
        assert.deepEqual(await danglingReferences(backend, IMAGE), []);
      });
    });
  }

  // O: the collector's read order. Each case lets planning go on after one of its reads only once
  // another writer has committed a change through the original service: the root moved to `a`,
  // or an edge from the root to `a`. A held transaction cannot test this; the pause is at the read.
  // The assertions are in order of what they establish:
  //  - nothing dangles: safety, which the current code breaks only where no later read of the
  //    plan sees the change (an edge after listRecords());
  //  - the collection is refused as stale, at the frontier read before the change, removes
  //    nothing and runs no transaction: what step S1 must give for a change after ANY read, since
  //    it reads the frontier before all of them. Today a moved root is refused only by
  //    sweepRecords' root check, as a TypeError, and a change a later read saw is collected
  //    around, which is safe.
  const PLAN_READS = ['getImage', 'frontier', 'listRecords'];
  for (const read of PLAN_READS) {
    for (const [changeName, change] of Object.entries(CHANGES)) {
      test(`O ${backendName}: collectUnreachableImageRecords, with ${changeName} committed after its plan's ${read}()`, async () => {
        await withImage(create, async (context) => {
          const {backend, images} = context;
          const frontier = await images.frontier(IMAGE);
          const paused = await pausedAfter(images, read, async () => {
            const changed = await settle(Promise.resolve().then(() => change(context)));
            return {changed, afterChange: await rawState(backend, IMAGE), calls: backend.transactionCalls};
          });
          const outcome = await settle(collectUnreachableImageRecords({images: paused.view, imageId: IMAGE}));
          const {changed, afterChange, calls} = paused.result() ?? {};
          assert.equal(changed?.ok, true, `${changeName} did not commit: ${changed && said(changed)}`);
          assert.deepEqual(await historyDifferences(backend, IMAGE), []);
          assert.deepEqual(await danglingReferences(backend, IMAGE), [], `collection: ${said(outcome)}`);
          assertRefused(outcome, stale(frontier, afterChange.head), 'the collection');
          assert.deepEqual(await rawState(backend, IMAGE), afterChange, 'the refused collection changed stored state');
          assert.equal(backend.transactionCalls, calls, 'the refused collection ran a transaction');
        });
      });
    }
  }

  // C1: the collector at its transaction's entry. Same classification as P4 and P5. Today
  // sweepRecords reads each victim inside its transaction, so it tombstones a changed `a` at its
  // new version, and it checked the root before.
  for (const [changeName, {change, events, refusal}] of Object.entries(PAST_PREFLIGHT)) {
    test(`C1 ${backendName}: collectUnreachableImageRecords, with ${changeName} committed at its transaction's entry`, async () => {
      await withImage(create, async (context) => {
        const {backend, images, version} = context;
        const frontier = await images.frontier(IMAGE);
        const vA = await version('a');
        assert.deepEqual((await planImageGarbageCollection({images, imageId: IMAGE})).sweptIds, ['a', 's3']);
        const outcome = await interleave(backend, {imageId: IMAGE,
          held: () => collectUnreachableImageRecords({images, imageId: IMAGE}),
          other: () => change(context)});
        assert.equal(outcome.heldReachedTransaction, true);
        assert.equal(outcome.other.ok, true, `${changeName}: ${said(outcome.other)}`);
        assert.deepEqual(await danglingReferences(backend, IMAGE), [], `collection: ${said(outcome.held)}`);
        assert.equal(outcome.afterOther.head, frontier + events, `${changeName} wrote ${events} event(s)`);
        assertRefused(outcome.held, refusal({vA, frontier, head: outcome.afterOther.head}), 'the collection');
        assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther, 'the refused collection changed stored state');
        assert.deepEqual([outcome.transactionCalls, outcome.transactionAttempts], [2, 2]);
      });
    });
  }

  // C2: a branch that pins a frontier at which `a` was reachable, created during planning, after
  // the plan listed the records. The plan did not see it, so the collection is stale.
  test(`C2 ${backendName}: collectUnreachableImageRecords, with a branch pinning a frontier that reaches a created after its listRecords()`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      await images.putObject(IMAGE, {id: 'r0', shape: ref('shape'), slots: {n: integerValue(0), next: ref('a')}}, {expectedVersion: await version('r0')});
      const reachesA = await images.frontier(IMAGE);
      await images.putObject(IMAGE, {id: 'r0', shape: ref('shape'), slots: {n: integerValue(0), next: ref('u')}}, {expectedVersion: await version('r0')});
      const frontier = await images.frontier(IMAGE);
      const paused = await pausedAfter(images, 'listRecords', async () => {
        const changed = await settle(createBranch({images, imageId: IMAGE, name: 'keep', frontier: reachesA}));
        return {changed, afterChange: await rawState(backend, IMAGE), calls: backend.transactionCalls};
      });
      const outcome = await settle(collectUnreachableImageRecords({images: paused.view, imageId: IMAGE}));
      const {changed, afterChange, calls} = paused.result() ?? {};
      assert.equal(changed?.ok, true, `createBranch did not commit: ${changed && said(changed)}`);
      assertRefused(outcome, stale(frontier, afterChange.head), 'the collection');
      assert.deepEqual(await rawState(backend, IMAGE), afterChange, 'the refused collection changed stored state');
      assert.equal(backend.transactionCalls, calls, 'the refused collection ran a transaction');
    });
  });

  // C3, control: nothing to collect. No transaction, nothing changes, both frontiers the head.
  test(`C3 control ${backendName}: a collection with nothing unreachable runs no transaction`, async () => {
    await withImage(create, async ({backend, images}) => {
      await collectUnreachableImageRecords({images, imageId: IMAGE});
      const head = await images.frontier(IMAGE);
      const {outcome, before, calls} = await observe(backend, () => collectUnreachableImageRecords({images, imageId: IMAGE}));
      assert.equal(outcome.ok, true, said(outcome));
      assert.deepEqual([outcome.value.sweptCount, outcome.value.beforeFrontier, outcome.value.afterFrontier], [0, head, head]);
      assert.equal(outcome.value.committedFrontier, null, 'a collection that removed nothing committed at no frontier');
      assert.deepEqual(await rawState(backend, IMAGE), before);
      assert.equal(calls, 0);
    });
  });

  // C4, control: a dry run reports the plan and changes nothing.
  test(`C4 control ${backendName}: a dry-run collection reports a and s3 and runs no transaction`, async () => {
    await withImage(create, async ({backend, images}) => {
      const head = await images.frontier(IMAGE);
      const {outcome, before, calls} = await observe(backend, () => collectUnreachableImageRecords({images, imageId: IMAGE, dryRun: true}));
      assert.equal(outcome.ok, true, said(outcome));
      assert.deepEqual([outcome.value.dryRun, outcome.value.sweptIds, outcome.value.beforeFrontier, outcome.value.afterFrontier],
        [true, ['a', 's3'], head, head]);
      assert.equal(outcome.value.committedFrontier, null, 'a dry run committed at no frontier');
      assert.deepEqual(await rawState(backend, IMAGE), before);
      assert.equal(calls, 0);
    });
  });

  // C5: the receipt tells the frontier the collection committed at apart from what it observed.
  // Another write commits as soon as the removal returns. V1's afterFrontier keeps its meaning, a
  // read after the collection (here F+3); the committed frontier, F+2, is reported on its own. Its
  // name, committedFrontier, is a proposal of S1's review.
  test(`C5 ${backendName}: the receipt reports the committed frontier apart from its afterFrontier observation`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const frontier = await images.frontier(IMAGE);
      let afterRemoval = null;
      const view = new Proxy(images, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (typeof value !== 'function') return value;
          if (property !== 'sweepRecords' && property !== 'publishRecordChangesAtFrontier') return value.bind(target);
          return async (...args) => {
            const answer = await value.apply(target, args);
            await images.putObject(IMAGE, {id: 'u', shape: ref('s2'), slots: {n: integerValue(5)}}, {expectedVersion: await version('u')});
            afterRemoval = await images.frontier(IMAGE);
            return answer;
          };
        },
      });
      const receipt = await collectUnreachableImageRecords({images: view, imageId: IMAGE});
      assert.equal(afterRemoval, frontier + 3, 'the later write did not commit after the removal');
      assert.deepEqual([receipt.sweptIds, receipt.beforeFrontier, receipt.afterFrontier], [['a', 's3'], frontier, frontier + 3]);
      assert.equal(receipt.committedFrontier, frontier + 2, 'the receipt does not report the frontier the collection committed at');
      assert.deepEqual(receipt.receipts.map(({id, kind}) => [id, kind]), [['a', 'swept'], ['s3', 'swept']]);
    });
  });
}

// C6 and C7, for each backend: a dry run, and a plan with nothing to remove, while the head moves
// during planning. Its report would be labelled F and built from reads made at F and after it, a
// mixture of states. Proposed: the plan reads the head again after its last decision read and is
// refused as stale when it moved, with no transaction and no change.
for (const [backendName, create] of BACKENDS) {
  const MOVING = {
    'C6: a dry run, with an edge from the root to a committed after its listRecords()': {
      setup: async () => {},
      collect: (images) => collectUnreachableImageRecords({images, imageId: IMAGE, dryRun: true}),
      change: async ({images, version}) => images.putObject(IMAGE,
        {id: 'r0', shape: ref('shape'), slots: {n: integerValue(0), next: ref('a')}}, {expectedVersion: await version('r0')}),
    },
    'C7: a collection with nothing to remove, with a new unreachable object committed after its listRecords()': {
      setup: ({images}) => collectUnreachableImageRecords({images, imageId: IMAGE}),
      collect: (images) => collectUnreachableImageRecords({images, imageId: IMAGE}),
      change: ({images}) => images.putObject(IMAGE, {id: 'z', shape: ref('shape'), slots: {n: integerValue(1), next: integerValue(0)}}),
    },
  };
  for (const [name, {setup, collect, change}] of Object.entries(MOVING)) {
    test(`${name.slice(0, 2)} ${backendName}${name.slice(2)}: refused as stale, with no transaction`, async () => {
      await withImage(create, async (context) => {
        const {backend, images} = context;
        await setup(context);
        const frontier = await images.frontier(IMAGE);
        const paused = await pausedAfter(images, 'listRecords', async () => {
          const changed = await settle(Promise.resolve().then(() => change(context)));
          return {changed, afterChange: await rawState(backend, IMAGE), calls: backend.transactionCalls};
        });
        const outcome = await settle(collect(paused.view));
        const {changed, afterChange, calls} = paused.result() ?? {};
        assert.equal(changed?.ok, true, `the change did not commit: ${changed && said(changed)}`);
        assertRefused(outcome, stale(frontier, afterChange.head), 'the collection');
        assert.deepEqual(await rawState(backend, IMAGE), afterChange, 'the refused collection changed stored state');
        assert.equal(backend.transactionCalls, calls, 'the refused collection ran a transaction');
      });
    });
  }
}

// A view of the service that, after the first call of `read` has answered, runs `meanwhile` once
// before planning goes on. `result()` answers what `meanwhile` returned, or null if it never ran.
async function pausedAfter(images, read, meanwhile) {
  let result = null;
  const view = new Proxy(images, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property !== read) return value.bind(target);
      return async (...args) => {
        const answer = await value.apply(target, args);
        if (result === null) result = await meanwhile();
        return answer;
      };
    },
  });
  return {view, result: () => result};
}
