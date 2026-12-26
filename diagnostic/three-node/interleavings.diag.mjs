// DIAGNOSTIC, never to merge (bead lagrange-images-h457). The FULL set of ft9p interleavings as kept
// at commit 49225b8 (test/image-check-then-commit-interleavings.test.js there), including the cases
// that are red on main until their own steps of ADR 0116, with two changes: a refusal by a write's
// own check is accepted beside a contract conflict, and the cases at the end are added (mixed
// guarded and ordinary writes, rollback, a revision without its event, forward references). It is
// run by the diagnostic workflow only, once as the code is and once with each head-first switch
// (diagnostic/three-node/enable-experiment.mjs), and what is red in each is the finding.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../../test/ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend} from '../../src/backend/index.js';
import {collectUnreachableImageRecords} from '../../src/graph/reachability.js';
import {ImageService} from '../../src/image/graph-image-service.js';
import {history, records} from '../../src/image/storage-layout.js';
import {integerValue, objectRef, textValue} from '../../src/value/index.js';
import {danglingReferences, heldTransactionBackend, historyDifferences, interleave, rawState} from '../../test/support/held-transaction-backend.js';
import {createSqliteApplicationRuntime} from '../../test/support/sqlite-application-runtime.js';

// Bead lagrange-images-ft9p. A write checks other records of its Image (that they are live, of the
// right kind, not the root) BEFORE its backend transaction, and garbage collection sweeps records
// that an earlier plan found unreachable. If another writer commits in between, both are told ok
// and a live record, or the Image root, names a swept record.
//
// Each case is one deterministic interleaving (test/support/held-transaction-backend.js): one
// writer is held at the start of its transaction, after its checks, while the other runs to
// completion; then it goes on. Both commit orders are run. What must hold afterwards, whichever
// writer wins:
//   - no live record and not the root names a swept record of the Image;
//   - replaying the history gives exactly the stored records and Image record;
//   - one writer is told ok and the other is refused with a contract conflict, having written
//     nothing (it committed second, over a state it did not check);
//   - each writer ran its transaction once: nothing was run again.
//
// These run on the mock and on the Lagrange adapter over SQLite. Neither runs two transactions at
// once, so what they show is the order of commits, not Core's overlap handling.

const IMAGE = 'race';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const settleOnce = (run) => Promise.resolve().then(run).then((value) => ({ok: true, value}), (error) => ({ok: false, error}));
const CONFLICTS = new Set(['StreamRevisionConflictError', 'VersionConflictError']);

const shape = objectRef(IMAGE, 'shape');
const object = (id, next = integerValue(0)) => ({kind: 'object', id, shape, slots: {n: integerValue(1), next}});
const ref = (id) => objectRef(IMAGE, id);

// An Image whose root `r0` reaches only its Shape. `a` and `b` are live and unreachable, as are
// the Shape `s2`, the code artifact `c`, and the environments `e1` and `env`.
async function withImage(create, body) {
  const inner = create();
  await inner.start();
  try {
    const backend = heldTransactionBackend(inner);
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}, {id: 'next', name: 'next'}]});
    await images.putShape(IMAGE, {id: 's2', slots: [{id: 'n', name: 'n'}]});
    for (const id of ['r0', 'a', 'b']) await images.putObject(IMAGE, object(id));
    await images.putCodeArtifact(IMAGE, {id: 'c', languageId: 'test-language', representation: 'source', content: textValue('x')});
    await images.putLexicalEnvironment(IMAGE, {id: 'e1', bindings: {}});
    await images.putLexicalEnvironment(IMAGE, {id: 'env', bindings: {}});
    await images.setRoot(IMAGE, 'r0');
    const version = async (id) => (await images.getRecord(IMAGE, id))._version;
    return await body({backend, images, version});
  } finally {
    await inner.stop();
  }
}

// A writer that depends on a record it checked, and the sweep of that record.
const WRITERS = {
  'setRoot to b': ({images}) => () => images.setRoot(IMAGE, 'b'),
  'putObject of the root naming b, at its stated version': async ({images, version}) => {
    const expectedVersion = await version('r0');
    return () => images.putObject(IMAGE, object('r0', ref('b')), {expectedVersion});
  },
  'putObject of a new object naming b': ({images}) => () => images.putObject(IMAGE, object('x', ref('b'))),
  'putObject of a new object of Shape s2': ({images}) => () =>
    images.putObject(IMAGE, {id: 'y', shape: ref('s2'), slots: {n: integerValue(2)}}),
  'createRecords of an object naming b': ({images}) => () => images.createRecords(IMAGE, [object('z', ref('b'))]),
  'createRecords of an object of Shape s2': ({images}) => () =>
    images.createRecords(IMAGE, [{kind: 'object', id: 'w', shape: ref('s2'), slots: {n: integerValue(3)}}]),
  'putBlock of code c': ({images}) => () => images.putBlock(IMAGE, {id: 'blk', code: ref('c'), environment: ref('env')}),
  'putLexicalEnvironment with parent e1': ({images}) => () =>
    images.putLexicalEnvironment(IMAGE, {id: 'e2', parent: ref('e1'), bindings: {}}),
};
// Whether the service checks, before writing, the record the writer names. Slot references are not
// checked at all (validateCandidateRecord resolves only an Object's Shape, a code artifact's
// dependencies, an environment's parent and a block's code and environment; setRoot checks its
// object). For those writers the only check a concurrent writer can invalidate is the collector's.
const CHECKED = new Set(['setRoot to b', 'putObject of a new object of Shape s2', 'createRecords of an object of Shape s2',
  'putBlock of code c', 'putLexicalEnvironment with parent e1']);
const SWEPT = {
  'setRoot to b': ['a', 'b'],
  'putObject of the root naming b, at its stated version': ['a', 'b'],
  'putObject of a new object naming b': ['b'],
  'putObject of a new object of Shape s2': ['s2'],
  'createRecords of an object naming b': ['b'],
  'createRecords of an object of Shape s2': ['s2'],
  'putBlock of code c': ['c'],
  'putLexicalEnvironment with parent e1': ['e1'],
};

function assertSafe(outcome, {heldName, otherName}) {
  return async (backend) => {
    assert.equal(outcome.heldReachedTransaction, true, `${heldName} settled before its transaction: ${outcome.held.error?.message}`);
    // History first: it holds on the current code, so a failure below is the reference, not the history.
    assert.deepEqual(await historyDifferences(backend, IMAGE), [], 'the stored records and the Image history disagree');
    assert.deepEqual(await danglingReferences(backend, IMAGE), [],
      `a reference names a swept record; ${heldName}: ${outcome.held.ok ? 'ok' : outcome.held.error?.name}, ${otherName}: ${outcome.other.ok ? 'ok' : outcome.other.error?.name}`);
    assert.equal(outcome.other.ok, true, `${otherName}, which committed first, was refused: ${outcome.other.error?.message}`);
    assert.equal(outcome.held.ok, false, `${heldName} committed second over a state it did not check, and was told ok`);
    // DIAGNOSTIC: the refusal a write makes for itself (its own check, made again inside its
    // transaction) is accepted beside a contract conflict; which it was is printed.
    console.log(`D-REFUSAL ${heldName} | after ${otherName} | ${outcome.held.error?.name}: ${String(outcome.held.error?.message).slice(0, 90)}`);
    assert.ok(CONFLICTS.has(outcome.held.error?.name) || outcome.held.error?.name === 'TypeError',
      `${heldName} was refused with ${outcome.held.error?.name}: ${outcome.held.error?.message}`);
    assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther, `the refused ${heldName} changed stored state`);
    assert.equal(outcome.transactionCalls, 2, 'each writer ran its transaction once');
    assert.equal(outcome.transactionAttempts, 2, 'each transaction ran its work once');
  };
}

// The two checks must be able to fail: a seeded violation of each is reported.
test('ft9p checks: a record written without its event, an event without its record, a reference to a swept record and a checked position of the wrong kind are reported', async () => {
  await withImage(() => new MockBackend(), async ({backend, images}) => {
    assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    assert.deepEqual(await danglingReferences(backend, IMAGE), []);
    const stored = await backend.get(records(IMAGE), 'a');
    await backend.put(records(IMAGE), 'a', {...stored, slots: {...stored.slots, n: integerValue(9)}, _version: undefined},
      {expectedVersion: stored._version});
    assert.match((await historyDifferences(backend, IMAGE)).join('\n'), /^a: stored object v\d+, history object v\d+$/m);
  });
  await withImage(() => new MockBackend(), async ({backend}) => {
    const stored = await backend.get(records(IMAGE), 'a');
    await backend.append(history(IMAGE), {type: 'object.put', objectId: 'ghost', object: {...stored, id: 'ghost'}});
    assert.deepEqual(await historyDifferences(backend, IMAGE), [`ghost: stored undefined vundefined, history object v${stored._version}`]);
  });
  // The dangling edge is seeded in the backend itself, not through sweepRecords, so the self-test
  // does not depend on the service allowing the defect: a tombstone and its event, as a sweep writes them.
  await withImage(() => new MockBackend(), async ({backend, images}) => {
    await images.putObject(IMAGE, object('r0', ref('a')), {expectedVersion: (await images.getRecord(IMAGE, 'r0'))._version});
    const stored = await backend.get(records(IMAGE), 'a');
    const saved = await backend.put(records(IMAGE), 'a', {kind: 'swept', id: 'a', imageId: IMAGE, previousKind: 'object',
      previousVersion: stored._version, reason: 'seeded'}, {expectedVersion: stored._version});
    await backend.append(history(IMAGE), {type: 'record.swept', recordId: 'a', recordKind: 'object',
      previousVersion: stored._version, sweepVersion: saved._version, reason: 'seeded'});
    assert.deepEqual(await danglingReferences(backend, IMAGE), ['r0 -> a (swept)']);
    assert.deepEqual(await historyDifferences(backend, IMAGE), []);
  });
  // And a checked position naming a record of the wrong kind, seeded the same way.
  await withImage(() => new MockBackend(), async ({backend}) => {
    const stored = await backend.get(records(IMAGE), 's2');
    await backend.put(records(IMAGE), 's2', {kind: 'object', id: 's2', imageId: IMAGE, shape: ref('shape'),
      behavior: null, slots: {n: integerValue(1), next: integerValue(0)}, metadata: {}}, {expectedVersion: stored._version});
    await backend.put(records(IMAGE), 'y', {kind: 'object', id: 'y', imageId: IMAGE, shape: ref('s2'),
      behavior: null, slots: {n: integerValue(1)}, metadata: {}});
    assert.deepEqual(await danglingReferences(backend, IMAGE), ['y -> s2 (object, expected shape)']);
  });
});

for (const [backendName, create] of BACKENDS) {
  const collect = (images) => () => collectUnreachableImageRecords({images, imageId: IMAGE});

  for (const [writerName, prepare] of Object.entries(WRITERS)) {
    const swept = SWEPT[writerName];
    const sweepName = `sweepRecords([${swept.join(', ')}])`;

    // The collector's check: its plan found the named record unreachable. A race for every writer.
    test(`ft9p ${backendName}: collectUnreachableImageRecords, with ${writerName} committed between its plan and its sweep`, async () => {
      await withImage(create, async (context) => {
        const write = await prepare(context);
        const outcome = await interleave(context.backend, {imageId: IMAGE, held: collect(context.images), other: write});
        await assertSafe(outcome, {heldName: 'collectUnreachableImageRecords', otherName: writerName})(context.backend);
      });
    });

    // Control, without an interleaving, which holds on the current code: the writer first, and the
    // collector's plan sees the new reference.
    test(`ft9p control ${backendName}: ${writerName} and then collectUnreachableImageRecords: nothing dangles`, async () => {
      await withImage(create, async (context) => {
        const write = await prepare(context);
        await write();
        await collect(context.images)();
        assert.deepEqual(await danglingReferences(context.backend, IMAGE), []);
        assert.deepEqual(await historyDifferences(context.backend, IMAGE), []);
      });
    });

    if (CHECKED.has(writerName)) {
      // The writer's own check: the record it names is live.
      test(`ft9p ${backendName}: ${writerName}, with ${sweepName} committed between its checks and its commit`, async () => {
        await withImage(create, async (context) => {
          const write = await prepare(context);
          const outcome = await interleave(context.backend, {imageId: IMAGE, held: write, other: () => context.images.sweepRecords(IMAGE, swept)});
          await assertSafe(outcome, {heldName: writerName, otherName: sweepName})(context.backend);
        });
      });

      test(`ft9p ${backendName}: ${writerName}, with collectUnreachableImageRecords committed between its checks and its commit`, async () => {
        await withImage(create, async (context) => {
          const write = await prepare(context);
          const outcome = await interleave(context.backend, {imageId: IMAGE, held: write, other: collect(context.images)});
          await assertSafe(outcome, {heldName: writerName, otherName: 'collectUnreachableImageRecords'})(context.backend);
        });
      });

      // Control, which holds on the current code: the sweep first, and the writer's check refuses.
      test(`ft9p control ${backendName}: ${sweepName} and then ${writerName}: the writer refuses`, async () => {
        await withImage(create, async (context) => {
          const write = await prepare(context);
          await context.images.sweepRecords(IMAGE, swept);
          await assert.rejects(write(), TypeError);
          assert.deepEqual(await danglingReferences(context.backend, IMAGE), []);
          assert.deepEqual(await historyDifferences(context.backend, IMAGE), []);
        });
      });
    } else {
      // D1, not a race: nothing checks a slot reference, so the writer names a record swept before
      // it began. No frontier changes this; it is the separate question of which reference
      // positions a write must check.
      test(`ft9p D1 ${backendName}: ${sweepName} and then ${writerName}: a slot reference to a swept record is refused`, async () => {
        await withImage(create, async (context) => {
          const write = await prepare(context);
          await context.images.sweepRecords(IMAGE, swept);
          const outcome = await settleOnce(write);
          assert.deepEqual(await danglingReferences(context.backend, IMAGE), [],
            `${writerName} after the sweep: ${outcome.ok ? 'ok' : outcome.error?.name}`);
        });
      });
    }
  }

  // Control, green on the current code in both orders: an update at its stated version that keeps
  // its Shape `s2`, against the COLLECTOR, which sweeps `u` and `s2` together (changing the version
  // the update states). It once supported a narrowing of ADR 0116 (Decision 4 of 856da75), now
  // withdrawn: removing `s2` ALONE dangles (R1-R3 in test/image-removal-and-kind-counterexamples.test.js),
  // so this pair proves nothing about removals other than the collector's.
  for (const heldIsUpdate of [true, false]) {
    const updateName = 'putObject of u at its stated version, keeping its Shape s2';
    test(`ft9p control ${backendName}: ${heldIsUpdate ? `${updateName}, with collectUnreachableImageRecords committed in between`
      : `collectUnreachableImageRecords, with ${updateName} committed in between`}: nothing dangles`, async () => {
      await withImage(create, async (context) => {
        await context.images.putObject(IMAGE, {id: 'u', shape: ref('s2'), slots: {n: integerValue(1)}});
        const expectedVersion = await context.version('u');
        const update = () => context.images.putObject(IMAGE, {id: 'u', shape: ref('s2'), slots: {n: integerValue(2)}}, {expectedVersion});
        const outcome = await interleave(context.backend, heldIsUpdate
          ? {held: update, other: collect(context.images)} : {held: collect(context.images), other: update});
        assert.equal(outcome.heldReachedTransaction, true);
        assert.deepEqual(await historyDifferences(context.backend, IMAGE), []);
        assert.deepEqual(await danglingReferences(context.backend, IMAGE), []);
        assert.equal(outcome.transactionCalls, 2);
        if (heldIsUpdate) assert.equal(outcome.held.error?.name, 'VersionConflictError');
      });
    });
  }

  // sweepRecords' own check: it refuses to sweep the root, which it reads before its transaction.
  test(`ft9p ${backendName}: sweepRecords([a, b]), with setRoot to b committed between its checks and its commit`, async () => {
    await withImage(create, async (context) => {
      const outcome = await interleave(context.backend, {imageId: IMAGE,
        held: () => context.images.sweepRecords(IMAGE, ['a', 'b']),
        other: () => context.images.setRoot(IMAGE, 'b'),
      });
      await assertSafe(outcome, {heldName: 'sweepRecords([a, b])', otherName: 'setRoot to b'})(context.backend);
    });
  });

}

// ---- Added for the head-first investigation ----
const MODE = globalThis.__lagrangeImagesDiagnostic?.writeGuard ?? 'off';
for (const [backendName, create] of BACKENDS) {
  const publishAt = (images, changes) => async () => images.publishRecordChangesAtFrontier(IMAGE, changes, await images.frontier(IMAGE));
  const plainObject = (id) => ({kind: 'object', id, shape: ref('shape'), slots: {n: integerValue(1), next: integerValue(0)}});

  // Mixed: a guarded publication planned at a frontier, an ordinary write committed in between.
  test(`mixed ${backendName}: a publication at a frontier, with an ordinary putObject committed in between, is refused whole`, async () => {
    await withImage(create, async ({backend, images}) => {
      const frontier = await images.frontier(IMAGE);
      const outcome = await interleave(backend, {imageId: IMAGE,
        held: () => images.publishRecordChangesAtFrontier(IMAGE, [{insert: plainObject('p1')}, {insert: plainObject('p2')}], frontier),
        other: () => images.putObject(IMAGE, object('q')),
      });
      assert.equal(outcome.other.ok, true, outcome.other.error?.message);
      assert.equal(outcome.held.ok, false, 'the publication committed although the head had moved');
      assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther, 'the refused publication changed stored state');
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });

  // Mixed, the other order: an ordinary write held after its checks while an unrelated guarded
  // publication commits. Nothing the write depends on changed.
  test(`mixed ${backendName}: an ordinary putObject, with an unrelated publication committed in between: both stored, history consistent`, async () => {
    await withImage(create, async ({backend, images}) => {
      const before = await images.frontier(IMAGE);
      const outcome = await interleave(backend, {imageId: IMAGE,
        held: () => images.putObject(IMAGE, object('q')),
        other: publishAt(images, [{insert: plainObject('p1')}, {insert: plainObject('p2')}]),
      });
      console.log(`D-MIXED ${backendName} | ordinary write after an unrelated publication | ${outcome.held.ok ? 'ok' : `${outcome.held.error?.name}: ${outcome.held.error?.message}`}`);
      assert.equal(outcome.other.ok, true, outcome.other.error?.message);
      assert.equal(outcome.held.ok, true, `the ordinary write was refused: ${outcome.held.error?.name}: ${outcome.held.error?.message}`);
      assert.equal(await images.frontier(IMAGE), before + 3);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      assert.deepEqual(await danglingReferences(backend, IMAGE), []);
    });
  });

  // Mixed: the publication removes the Shape the held write was checked against.
  test(`mixed ${backendName}: putObject of Shape s2, with a publication removing s2 committed in between, is refused and changes nothing`, async () => {
    await withImage(create, async ({backend, images, version}) => {
      const expectedVersion = await version('s2');
      const outcome = await interleave(backend, {imageId: IMAGE,
        held: () => images.putObject(IMAGE, {id: 'y', shape: ref('s2'), slots: {n: integerValue(2)}}),
        other: publishAt(images, [{remove: 's2', expectedVersion, reason: 'test'}]),
      });
      await assertSafe(outcome, {heldName: 'putObject of a new object of Shape s2', otherName: 'a publication removing s2'})(backend);
    });
  });

  test(`mixed ${backendName}: createRecordsAtFrontier, with setRoot committed in between, is refused whole`, async () => {
    await withImage(create, async ({backend, images}) => {
      const frontier = await images.frontier(IMAGE);
      const outcome = await interleave(backend, {imageId: IMAGE,
        held: () => images.createRecordsAtFrontier(IMAGE, [plainObject('g1'), plainObject('g2')], frontier),
        other: () => images.setRoot(IMAGE, 'a'),
      });
      assert.equal(outcome.other.ok, true, outcome.other.error?.message);
      assert.equal(outcome.held.ok, false, 'the creation committed although the head had moved');
      assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther, 'the refused creation changed stored state');
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });

  // Rollback: a write refused by its stated version, after the head was taken, changes nothing.
  test(`rollback ${backendName}: putObject at a stale stated version is refused and leaves the raw state as it was`, async () => {
    await withImage(create, async ({backend, images}) => {
      const before = await rawState(backend, IMAGE);
      const outcome = await settleOnce(() => images.putObject(IMAGE, object('a', integerValue(7)), {expectedVersion: 99}));
      assert.equal(outcome.ok, false);
      assert.equal(outcome.error?.name, 'VersionConflictError');
      assert.deepEqual(await rawState(backend, IMAGE), before, 'a refused write changed stored state');
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });

  // A revision without its event. The one backend operation takes the revision and stores the
  // event; when the work between them fails and the caller goes on regardless, the transaction
  // must not commit.
  test(`one operation ${backendName}: work that fails inside appendAfter leaves a transaction that cannot commit, whatever the caller does`, async () => {
    await withImage(create, async ({backend}) => {
      const before = await rawState(backend, IMAGE);
      const outcome = await settleOnce(() => backend.transaction(async (transaction) => {
        try {
          await transaction.appendAfter(history(IMAGE), async () => {
            await transaction.put(records(IMAGE), 'orphan', {kind: 'object', id: 'orphan', imageId: IMAGE}, {expectedVersion: 0});
            throw new Error('the work fails after the revision was taken');
          });
        } catch { /* the caller swallows the failure and returns normally */ }
        return 'returned normally';
      }));
      console.log(`D-ONE-OPERATION ${backendName} | ${outcome.ok ? `COMMITTED: ${outcome.value}` : `${outcome.error?.name}: ${outcome.error?.message}`}`);
      assert.equal(outcome.ok, false, 'a transaction that took a revision and stored no event committed');
      assert.deepEqual(await rawState(backend, IMAGE), before, 'a revision or a record was left behind');
    });
  });
  test(`one operation ${backendName}: appendAfter stores the event at the next revision, after the work's own put`, async () => {
    await withImage(create, async ({backend}) => {
      const head = await backend.streamHead(history(IMAGE));
      const stored = await backend.transaction(async (transaction) => transaction.appendAfter(history(IMAGE), async () => {
        const saved = await transaction.put(records(IMAGE), 'viaOp', {kind: 'object', id: 'viaOp', imageId: IMAGE, shape: ref('shape'),
          behavior: null, slots: {n: integerValue(1), next: integerValue(0)}, metadata: {}}, {expectedVersion: 0});
        return {type: 'object.put', objectId: 'viaOp', object: saved, objectVersion: saved._version};
      }));
      assert.equal(stored.revision, head + 1);
      assert.equal(await backend.streamHead(history(IMAGE)), head + 1);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });

  // Forward references stay legal: a slot may name a record that does not exist yet, and a write
  // makes no read of it.
  test(`identity ${backendName}: putObject naming a record that does not exist yet is stored (mode ${MODE})`, async () => {
    await withImage(create, async ({backend, images}) => {
      const outcome = await settleOnce(() => images.putObject(IMAGE, object('fwd', ref('not-yet'))));
      assert.equal(outcome.ok, true, `${outcome.error?.name}: ${outcome.error?.message}`);
      await images.putObject(IMAGE, object('not-yet'));
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    });
  });
}
