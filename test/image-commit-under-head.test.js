import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {
  BackendContractError,
  LagrangeBackend,
  MockBackend,
  PUBLICATION_NON_COMMIT_SETTLEMENT,
} from '../src/backend/index.js';
import {RELOCATED_RECORD_KIND} from '../src/graph/locator.js';
import {collectUnreachableImageRecords} from '../src/graph/reachability.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {IMAGE_COLLECTION, history, records} from '../src/image/storage-layout.js';
import {integerValue, objectRef, textValue} from '../src/value/index.js';
import {danglingReferences, heldTransactionBackend, historyDifferences, interleave, rawState} from './support/held-transaction-backend.js';
import {operationsOf, recordingBackend} from './support/recording-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Proposed ADR 0119, bead lagrange-images-78l3. A write that decides on other records of its
// Image takes the Image's history head FIRST and makes its decisive checks under it, in one
// backend transaction:
//
//   head -> (the occupant, where a check needs it) -> put at the caller's expected version
//        -> the checks, on what the transaction reads -> event built from the stored record
//
// Each test names the candidate it tells apart from this one. They run on the mock and on the
// Lagrange adapter over SQLite. Neither runs two transactions at once, so what they show is the
// order inside one transaction and the order of commits; that a second transaction on Core waits
// behind the head, and what its reads then see, is Core's to establish (bead lagrange-images-wy0d).

const IMAGE = 'head';
const H = history(IMAGE);
const R = records(IMAGE);
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];

const ref = (id) => objectRef(IMAGE, id);
const object = (id, shape = 'shape', next = integerValue(0)) => (shape === 'shape'
  ? {kind: 'object', id, shape: ref('shape'), slots: {n: integerValue(1), next}}
  : {kind: 'object', id, shape: ref(shape), slots: {n: integerValue(1)}});
const artifact = (id, dependencies = []) =>
  ({id, languageId: 'test-language', representation: 'source', content: textValue(id), dependencies});

// An Image whose root `r0` reaches only its Shape. Live and unreachable: the objects `a` and `b`,
// the Shape `s2`, the code artifacts `c` and `c2`, the environments `e1`, `env` and `env2`.
async function withImage(create, body, wrap = (inner) => inner) {
  const inner = create();
  await inner.start();
  try {
    const backend = wrap(inner);
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}, {id: 'next', name: 'next'}]});
    await images.putShape(IMAGE, {id: 's2', slots: [{id: 'n', name: 'n'}]});
    for (const id of ['r0', 'a', 'b']) await images.putObject(IMAGE, object(id));
    for (const id of ['c', 'c2']) await images.putCodeArtifact(IMAGE, artifact(id));
    for (const id of ['e1', 'env', 'env2']) await images.putLexicalEnvironment(IMAGE, {id, bindings: {}});
    await images.setRoot(IMAGE, 'r0');
    return await body({backend, images, inner});
  } finally {
    await inner.stop();
  }
}

// Every write of the service that commits under the head: what it writes and which records of
// the Image its decision depends on. `occupant` is read before the put replaces it.
const WRITES = {
  'createImage': {run: (images) => images.createImage({id: 'other'}), stream: history('other'), puts: [`${IMAGE_COLLECTION}/other`], reads: []},
  'putShape': {run: (images) => images.putShape(IMAGE, {id: 's3', slots: []}), puts: [`${R}/s3`], reads: []},
  'putObject': {run: (images) => images.putObject(IMAGE, object('x', 's2')), puts: [`${R}/x`], reads: [`${R}/s2`]},
  'putCodeArtifact': {
    run: (images) => images.putCodeArtifact(IMAGE, artifact('d', [{role: 'library', artifact: ref('c2')}])),
    puts: [`${R}/d`], reads: [`${R}/c2`],
  },
  'putLexicalEnvironment over an occupant': {
    // An environment's parent is part of its layout, so the occupant has the same one.
    prepare: (images) => images.putLexicalEnvironment(IMAGE, {id: 'kid', parent: ref('env2'), bindings: {}}),
    run: (images) => images.putLexicalEnvironment(IMAGE, {id: 'kid', parent: ref('env2'), bindings: {}, metadata: {again: true}}),
    puts: [`${R}/kid`], reads: [`${R}/env2`], occupant: `${R}/kid`,
  },
  'putBlock': {
    run: (images) => images.putBlock(IMAGE, {id: 'blk', code: ref('c2'), environment: ref('env2')}),
    puts: [`${R}/blk`], reads: [`${R}/c2`, `${R}/env2`],
  },
  'setRoot': {run: (images) => images.setRoot(IMAGE, 'b'), puts: [`${IMAGE_COLLECTION}/${IMAGE}`], reads: [`${R}/b`]},
  'putObjects': {
    run: (images) => images.putObjects(IMAGE, [object('p1', 's2'), object('p2', 's2')]),
    puts: [`${R}/p1`, `${R}/p2`], reads: [`${R}/s2`],
  },
  'createRecords': {
    run: (images) => images.createRecords(IMAGE, [
      {kind: 'shape', id: 'fresh', slots: [{id: 'n', name: 'n'}]},
      {kind: 'object', id: 'of-fresh', shape: ref('fresh'), slots: {n: integerValue(1)}},
      {kind: 'object', id: 'of-s2', shape: ref('s2'), slots: {n: integerValue(1)}},
    ]),
    puts: [`${R}/fresh`, `${R}/of-fresh`, `${R}/of-s2`], reads: [`${R}/s2`],
  },
  'sweepRecords': {
    run: (images) => images.sweepRecords(IMAGE, ['a', 'b']),
    puts: [`${R}/a`, `${R}/b`], reads: [`${IMAGE_COLLECTION}/${IMAGE}`], occupant: `${R}/a`,
  },
};

for (const [backendName, create] of BACKENDS) {
  for (const [name, write] of Object.entries(WRITES)) {
    // Tells apart: a write that reads a dependency before it has the head (today's order, where
    // the append comes last); one that reads the head; one that puts after its checks; and one
    // that leaves a revision without its event.
    test(`${backendName}: ${name} takes the history head first and reads what it decides from under it`, async () => {
      await withImage(create, async ({backend, images}) => {
        const stream = write.stream ?? H;
        await write.prepare?.(images);
        const before = backend.log.length;
        await write.run(images);
        const transactions = [...new Set(backend.log.slice(before).filter(({scope}) => scope === 'tx').map(({tx}) => tx))];
        assert.equal(transactions.length, 1, 'one transaction');
        const operations = operationsOf(backend.log, transactions[0]);
        assert.equal(operations[0], `appendAfter ${stream}`, `the first operation is the head: ${operations.join(' | ')}`);
        assert.equal(operations.at(-1), `appendAfter:stored ${stream}`, 'the last operation stores an event');
        assert.equal(operations.filter((line) => line === `appendAfter ${stream}`).length, write.puts.length, 'one event for each record written');
        assert.deepEqual(operations.filter((line) => /^(append|appendAtRevision|streamHead|scan|readStream) /.test(line)), [],
          'the head is taken, never read, and no event is appended outside the one operation');
        const firstStored = operations.indexOf(`appendAfter:stored ${stream}`);
        const underHead = operations.slice(1, firstStored);
        // Every put and every read the decision rests on is between the head and its first event.
        assert.deepEqual(underHead.filter((line) => line.startsWith('put ')), write.puts.map((key) => `put ${key}`));
        const gets = underHead.filter((line) => line.startsWith('get ')).map((line) => line.slice(4));
        for (const key of write.reads) assert.ok(gets.includes(key), `${key} is read under the head: ${operations.join(' | ')}`);
        assert.deepEqual(operations.slice(firstStored + 1).filter((line) => /^(get|put) /.test(line)), [], 'nothing is read or put after the first event');
        const firstPut = underHead.findIndex((line) => line.startsWith('put '));
        if (write.occupant) {
          assert.ok(underHead.indexOf(`get ${write.occupant}`) > -1 && underHead.indexOf(`get ${write.occupant}`) < underHead.indexOf(`put ${write.occupant}`),
            `what is stored at ${write.occupant} is read under the head before it is replaced: ${operations.join(' | ')}`);
        }
        if (name !== 'sweepRecords') {
          for (const key of write.reads) {
            assert.ok(underHead.indexOf(`get ${key}`) > firstPut, `${key} is read after the put, so a version conflict comes first`);
          }
        }
        // Outside the transaction nothing was written.
        assert.deepEqual(backend.log.slice(before).filter(({scope, op}) => scope === 'backend' && /^(put|append)/.test(op)), []);
        if (stream === H) {
          assert.deepEqual(await historyDifferences(backend, IMAGE), []);
          assert.deepEqual(await danglingReferences(backend, IMAGE), []);
        }
      }, recordingBackend);
    });
  }

  // Tells apart: an event built from the candidate, or before the put, which cannot carry the
  // version the backend assigned.
  test(`${backendName}: the event is built from the stored record, at the revision the head was advanced to`, async () => {
    await withImage(create, async ({backend, images}) => {
      const head = await backend.streamHead(H);
      const created = await images.putObject(IMAGE, object('x', 's2'));
      const updated = await images.putObject(IMAGE, {...object('x', 's2'), slots: {n: integerValue(7)}}, {expectedVersion: created._version});
      const events = await backend.readStream(H, {afterRevision: head});
      assert.deepEqual(events.map(({type, revision, objectVersion}) => [type, revision, objectVersion]),
        [['object.put', head + 1, 1], ['object.put', head + 2, 2]]);
      assert.deepEqual(events[0].object, created);
      assert.deepEqual(events[1].object, updated);
      assert.equal(await backend.streamHead(H), head + 2);
    });
  });

  // Tells apart: a write that takes its expected version from what it reads under the head. It
  // would replace, unasked, what another writer stored after this writer's own read.
  test(`${backendName}: the put states the version its caller observed, never one read under the head`, async () => {
    await withImage(create, async ({backend, images}) => {
      const outcome = await interleave(backend, {
        imageId: IMAGE,
        held: () => images.putLexicalEnvironment(IMAGE, {id: 'e1', bindings: {}, metadata: {writer: 'held'}}),
        other: () => images.putLexicalEnvironment(IMAGE, {id: 'e1', bindings: {}, metadata: {writer: 'other'}}),
      });
      assert.equal(outcome.other.ok, true);
      assert.equal(outcome.held.error?.name, 'VersionConflictError', `got ${outcome.held.error?.message}`);
      assert.deepEqual([outcome.held.error.expectedVersion, outcome.held.error.actualVersion], [1, 2]);
      assert.equal((await images.getLexicalEnvironment(IMAGE, 'e1')).metadata.writer, 'other');
      assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther);
    }, heldTransactionBackend);
  });

  // Tells apart: checks made before the put. A write that states a version and lost it is then
  // told that its Shape is missing, where it is told today that its version is stale.
  test(`${backendName}: a stale stated version is refused as a version conflict, before any check under the head`, async () => {
    await withImage(create, async ({backend, images}) => {
      const outcome = await interleave(backend, {
        imageId: IMAGE,
        held: () => images.putObject(IMAGE, object('a', 's2'), {expectedVersion: 1}),
        other: async () => {
          await images.putObject(IMAGE, object('a'), {expectedVersion: 1});
          await images.sweepRecords(IMAGE, ['s2']);
        },
      });
      assert.equal(outcome.other.ok, true, outcome.other.error?.message);
      assert.equal(outcome.held.error?.name, 'VersionConflictError', `got ${outcome.held.error?.name}: ${outcome.held.error?.message}`);
      assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther);
    }, heldTransactionBackend);
  });

  // The checks before the transaction are unchanged: a request they refuse never reaches one.
  test(`${backendName}: a request its earlier checks refuse opens no transaction`, async () => {
    await withImage(create, async ({backend, images}) => {
      const cases = [
        [() => images.putObject(IMAGE, object('x', 'no-such-shape')), /shape not found/],
        [() => images.setRoot(IMAGE, 'no-such-object'), /root object not found/],
        [() => images.putBlock(IMAGE, {id: 'blk', code: ref('e1')}), /must reference a code-artifact/],
        [() => images.sweepRecords(IMAGE, ['r0']), /cannot sweep image rootObjectId/],
        [() => images.createRecords(IMAGE, [object('x', 'no-such-shape')]), /shape not found/],
      ];
      for (const [run, message] of cases) {
        const before = backend.transactionCalls;
        await assert.rejects(run(), (error) => error instanceof TypeError && message.test(error.message));
        assert.equal(backend.transactionCalls, before, `${message}: no transaction`);
      }
    }, heldTransactionBackend);
  });

  // A reference stored as an identity is not a dependency: nothing reads it, so a forward
  // reference stays legal (bead lagrange-images-cp48 is not decided here).
  test(`${backendName}: a slot may name a record that does not exist, and the write reads nothing there`, async () => {
    await withImage(create, async ({backend, images}) => {
      const before = backend.log.length;
      await images.putObject(IMAGE, object('x', 'shape', ref('not-written-yet')));
      assert.deepEqual(backend.log.slice(before).filter(({key}) => key === 'not-written-yet'), []);
      assert.equal((await images.getObject(IMAGE, 'x')).slots.next.objectId, 'not-written-yet');
    }, recordingBackend);
  });

  // The races of bead ft9p that the writer loses: it is held after its own checks, which it made
  // before its transaction, while what it depends on is removed. Under the head it is refused with
  // its own check's refusal and leaves nothing.
  //
  // Tells apart: today's order (all of these commit, and a live record or the root names a swept
  // record), and a candidate that takes the head and does not make the check again under it.
  const DEPENDENTS = {
    'putObject of a new object of Shape s2': [(images) => images.putObject(IMAGE, object('x', 's2')), 's2', /shape not found/],
    'putObjects of objects of Shape s2': [(images) => images.putObjects(IMAGE, [object('p1', 's2'), object('p2', 's2')]), 's2', /shape not found/],
    'createRecords of an object of Shape s2': [(images) => images.createRecords(IMAGE, [object('w', 's2')]), 's2', /shape not found/],
    'putBlock of code c2': [(images) => images.putBlock(IMAGE, {id: 'blk', code: ref('c2'), environment: ref('env')}), 'c2', /block (code|environment) must reference/],
    'putBlock in environment env2': [(images) => images.putBlock(IMAGE, {id: 'blk', code: ref('c'), environment: ref('env2')}), 'env2', /block (code|environment) must reference/],
    'putLexicalEnvironment with parent env2': [(images) => images.putLexicalEnvironment(IMAGE, {id: 'e9', parent: ref('env2'), bindings: {}}), 'env2', /parent must reference a lexical-environment/],
    'putCodeArtifact depending on c2': [(images) => images.putCodeArtifact(IMAGE, artifact('d', [{role: 'library', artifact: ref('c2')}])), 'c2', /must reference a code-artifact/],
    'setRoot to b': [(images) => images.setRoot(IMAGE, 'b'), 'b', /root object not found/],
  };
  const REMOVERS = {
    'sweepRecords': (images, id) => images.sweepRecords(IMAGE, [id]),
    'the collector': (images) => collectUnreachableImageRecords({images, imageId: IMAGE}),
    'a publication at the frontier': async (images, id) => images.publishRecordChangesAtFrontier(
      IMAGE, [{remove: id, expectedVersion: (await images.getRecord(IMAGE, id))._version, reason: 'test'}], await images.frontier(IMAGE)),
  };
  for (const [writerName, [write, dependency, refusal]] of Object.entries(DEPENDENTS)) {
    for (const [removerName, remove] of Object.entries(REMOVERS)) {
      test(`${backendName}: ${writerName}, held after its checks while ${removerName} removes ${dependency}, is refused by its own check`, async () => {
        await withImage(create, async ({backend, images}) => {
          const outcome = await interleave(backend, {imageId: IMAGE, held: () => write(images), other: () => remove(images, dependency)});
          assert.equal(outcome.heldReachedTransaction, true, `the writer settled before its transaction: ${outcome.held.error?.message}`);
          assert.equal(outcome.other.ok, true, `${removerName} was refused: ${outcome.other.error?.message}`);
          assert.equal((await backend.get(R, dependency)).kind, 'swept', `${dependency} was removed`);
          assert.equal(outcome.held.ok, false, `${writerName} committed over a state it did not check, and was told ok`);
          assert.ok(outcome.held.error instanceof TypeError && refusal.test(outcome.held.error.message),
            `${writerName} was refused with ${outcome.held.error?.name}: ${outcome.held.error?.message}`);
          assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther, 'the refused writer changed stored state');
          assert.deepEqual(await danglingReferences(backend, IMAGE), []);
          assert.deepEqual(await historyDifferences(backend, IMAGE), []);
          assert.equal(outcome.transactionAttempts, outcome.transactionCalls, 'no transaction ran its work twice');
        }, heldTransactionBackend);
      });
    }
  }

  // The direct sweep and the root, in both orders. Tells apart: a sweep that rests on the root it
  // read before its transaction.
  test(`${backendName}: sweepRecords of b, held while setRoot names b, is refused under the head`, async () => {
    await withImage(create, async ({backend, images}) => {
      const outcome = await interleave(backend, {imageId: IMAGE, held: () => images.sweepRecords(IMAGE, ['b']), other: () => images.setRoot(IMAGE, 'b')});
      assert.equal(outcome.heldReachedTransaction, true);
      assert.equal(outcome.other.ok, true, outcome.other.error?.message);
      assert.ok(outcome.held.error instanceof TypeError && /cannot sweep image rootObjectId/.test(outcome.held.error.message),
        `got ${outcome.held.ok ? 'ok' : outcome.held.error?.message}`);
      assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther);
      assert.deepEqual(await danglingReferences(backend, IMAGE), []);
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
    }, heldTransactionBackend);
  });

  // A read that FAILS under the head is the failure of the write, with its own identity. It is
  // never the verdict "not found": that would refuse a valid write, and in a check for absence it
  // would admit an invalid one. Tells apart: a candidate that reads a failed or empty answer as an
  // absent record.
  const FAILED_READS = {
    'the Shape of putObject': [(images) => images.putObject(IMAGE, object('x', 's2')), `${R}/s2`],
    'the object of setRoot': [(images) => images.setRoot(IMAGE, 'b'), `${R}/b`],
    'the occupant of putLexicalEnvironment': [(images) => images.putLexicalEnvironment(IMAGE, {id: 'e1', bindings: {}}), `${R}/e1`],
    'the code of putBlock': [(images) => images.putBlock(IMAGE, {id: 'blk', code: ref('c2')}), `${R}/c2`],
    'the root read of sweepRecords': [(images) => images.sweepRecords(IMAGE, ['a']), `${IMAGE_COLLECTION}/${IMAGE}`],
    'the record sweepRecords replaces': [(images) => images.sweepRecords(IMAGE, ['a']), `${R}/a`],
  };
  for (const [name, [run, failing]] of Object.entries(FAILED_READS)) {
    test(`${backendName}: a failed read of ${name} fails the write as itself and is not read as "not found"`, async () => {
      await withImage(create, async ({backend, images}) => {
        const failure = new Error('the read was refused: PREPARED_READ_BARRIER_TIMEOUT');
        const before = await rawState(backend, IMAGE);
        backend.hooks.intercept = ({op, target, key}) => (op === 'get' && `${target}/${key}` === failing ? {fail: failure} : null);
        const error = await run(images).then(() => null, (thrown) => thrown);
        backend.hooks.intercept = null;
        assert.equal(error, failure, `got ${error?.name}: ${error?.message}`);
        assert.deepEqual(await rawState(backend, IMAGE), before, 'a write whose read failed stored something');
      }, recordingBackend);
    });
  }

  // A transaction in which the head was taken and the work then failed cannot commit, whatever
  // its callback makes of the failure. Tells apart: a head advance the caller can keep without
  // its event, which leaves a gap in the history.
  test(`${backendName}: a transaction that took the head and swallowed the failure of its work commits nothing`, async () => {
    await withImage(create, async ({backend}) => {
      const before = await rawState(backend, IMAGE);
      await assert.rejects(backend.transaction(async (transaction) => {
        await transaction.put(R, 'left-behind', {kind: 'object', id: 'left-behind'}, {expectedVersion: 0});
        await transaction.appendAfter(H, async () => { throw new Error('the work failed'); }).catch(() => {});
        return 'told ok';
      }), (error) => error instanceof BackendContractError || error?.cause instanceof BackendContractError
        || /revision was taken and its event was not stored/.test(String(error?.message)));
      assert.deepEqual(await rawState(backend, IMAGE), before);
    });
  });
}

// A backend that wraps what a failed transaction rejected with, as Core's public session does, and
// answers what it knows of the outcome. The refusal of a check under the head is the caller's
// answer only where a completed rollback is confirmed.
function wrappingBackend(inner, settlement) {
  const wrapped = new WeakSet();
  return new Proxy(inner, {
    get(target, property) {
      if (property === 'transaction') {
        return async (work, options) => {
          try {
            return await target.transaction(work, options);
          } catch (cause) {
            const error = new Error('the transaction was rejected', {cause});
            wrapped.add(error);
            throw error;
          }
        };
      }
      if (property === 'nonCommitSettlement') return (error) => (wrapped.has(error) ? settlement() : null);
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// Tells apart: a service that always answers its own refusal (and so says "nothing was written"
// of an outcome the backend calls unknown), and one that never does (and so answers a dependency
// refusal as a backend failure, as PR #442 measured on real Core: QUERY_FAILED).
test('the refusal of a check under the head crosses a wrapping backend only with a confirmed completed rollback', async () => {
  const {ROLLED_BACK, CLEANUP_PENDING} = PUBLICATION_NON_COMMIT_SETTLEMENT;
  for (const [settlement, answersRefusal] of [[ROLLED_BACK, true], [CLEANUP_PENDING, false], [null, false]]) {
    const inner = new MockBackend();
    const base = new ImageService({backend: inner});
    await base.createImage({id: IMAGE});
    await base.putShape(IMAGE, {id: 's2', slots: [{id: 'n', name: 'n'}]});
    const held = heldTransactionBackend(wrappingBackend(inner, () => settlement));
    const images = new ImageService({backend: held});
    const outcome = await interleave(held, {
      held: () => images.putObject(IMAGE, object('x', 's2')),
      other: () => base.sweepRecords(IMAGE, ['s2']),
    });
    assert.equal(outcome.held.ok, false);
    if (answersRefusal) {
      assert.ok(outcome.held.error instanceof TypeError && /shape not found/.test(outcome.held.error.message), `${settlement}: ${outcome.held.error?.message}`);
    } else {
      assert.equal(outcome.held.error.message, 'the transaction was rejected', `${settlement}: the backend's rejection stands`);
      assert.match(outcome.held.error.cause.message, /shape not found/);
    }
    assert.equal(await inner.get(R, 'x'), undefined);
  }
});

test('a failed read under the head stays the backend\'s rejection even where the rollback is confirmed', async () => {
  const inner = new MockBackend();
  const failure = new Error('the read was refused');
  const recording = recordingBackend(inner);
  const backend = wrappingBackend(recording, () => PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK);
  const images = new ImageService({backend});
  await images.createImage({id: IMAGE});
  await images.putShape(IMAGE, {id: 's2', slots: [{id: 'n', name: 'n'}]});
  recording.hooks.intercept = ({op, key}) => (op === 'get' && key === 's2' ? {fail: failure} : null);
  const error = await images.putObject(IMAGE, object('x', 's2')).then(() => null, (thrown) => thrown);
  assert.equal(error?.message, 'the transaction was rejected');
  assert.equal(error.cause, failure);
});

// The adapter's own reads. Tells apart: `rows(result)`, which reads an answer that carries no rows
// as "no row", so that a read which did not answer says the record is absent.
test('the SQL adapter refuses a read that answered without rows, and does not read it as an absent record', async () => {
  const sqlite = createSqliteApplicationRuntime();
  let answerNothing = null;
  const runtime = {
    ...sqlite,
    openApplicationDatabase(...args) {
      const database = sqlite.openApplicationDatabase(...args);
      const guarded = (session) => ({
        query: async (sql, params) => (answerNothing?.(sql, params) ? {success: true} : await session.query(sql, params)),
      });
      return Object.freeze({
        ...guarded(database),
        transaction: (work) => database.transaction((session) => work(Object.freeze(guarded(session)))),
      });
    },
  };
  const backend = new LagrangeBackend({runtime});
  await backend.start();
  try {
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 's2', slots: [{id: 'n', name: 'n'}]});
    const before = await rawState(backend, IMAGE);
    let transactional = false;
    const database = backend.database;
    const transaction = database.transaction;
    // Only reads inside a transaction go unanswered: the write's earlier checks pass.
    backend.database = Object.freeze({...database, transaction: async (work) => {
      transactional = true;
      try { return await transaction(work); } finally { transactional = false; }
    }});
    answerNothing = (sql) => transactional && /^SELECT version, payload FROM lagrange_images_records/.test(sql);
    const error = await images.putObject(IMAGE, object('x', 's2')).then(() => null, (thrown) => thrown);
    answerNothing = null;
    assert.ok(error instanceof BackendContractError, `got ${error?.name}: ${error?.message}`);
    assert.match(error.message, /answered without rows/);
    assert.deepEqual(await rawState(backend, IMAGE), before);
  } finally {
    await backend.stop();
  }
});

// The statements the adapter issues. Tells apart: today's append, which SELECTs the head row and
// then updates it on condition. Core has then seen the transaction read the row it writes, and
// two writers of one Image refuse each other where one could wait (PR #442). Under the head the
// first statement of the transaction is the head's own update, with no read of any table before it.
test('on the SQL adapter the first statement of a write is the update of the history head, and the last stores the event', async () => {
  const sqlite = createSqliteApplicationRuntime();
  let statements = null;
  const runtime = {
    ...sqlite,
    openApplicationDatabase(...args) {
      const database = sqlite.openApplicationDatabase(...args);
      return Object.freeze({
        ...database,
        transaction: (work) => database.transaction((session) => work(Object.freeze({
          query: async (sql, params) => { statements?.push(sql); return await session.query(sql, params); },
        }))),
      });
    },
  };
  const backend = new LagrangeBackend({runtime});
  await backend.start();
  try {
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}, {id: 'next', name: 'next'}]});
    await images.putObject(IMAGE, object('gone'));
    const writes = {
      putObject: () => images.putObject(IMAGE, object('x')),
      setRoot: () => images.setRoot(IMAGE, 'x'),
      putObjects: () => images.putObjects(IMAGE, [object('y'), object('z')]),
      createRecords: () => images.createRecords(IMAGE, [{kind: 'object', ...object('w')}]),
      sweepRecords: () => images.sweepRecords(IMAGE, ['gone']),
    };
    const head = /^UPDATE lagrange_images_stream_heads SET revision = revision \+ 1 WHERE id = \?$/;
    for (const [name, write] of Object.entries(writes)) {
      statements = [];
      await write();
      const issued = statements;
      statements = null;
      assert.match(issued[0], head, `${name}: the first statement is ${issued[0]}`);
      assert.match(issued.at(-1), /^INSERT INTO lagrange_images_events /, `${name}: the last statement is ${issued.at(-1)}`);
      const firstRecordStatement = issued.findIndex((sql) => /lagrange_images_records/.test(sql));
      assert.ok(firstRecordStatement > 0, `${name}: no record is read or written before the head`);
      // The head is never read before it is taken, and never updated on a condition read earlier.
      const heads = issued.filter((sql) => /lagrange_images_stream_heads/.test(sql));
      assert.ok(heads.every((sql, index) => (index % 2 === 0 ? head.test(sql) : /^SELECT revision FROM/.test(sql))),
        `${name}: ${heads.join(' | ')}`);
      assert.equal(heads.length, 2 * issued.filter((sql) => /^INSERT INTO lagrange_images_events /.test(sql)).length, name);
    }
  } finally {
    await backend.stop();
  }
});

// Peer topology is outside what a commit under the head decides (proposed ADR 0119, "Scope").
// What it must not do is answer a misleading absence: the write's earlier check follows the
// locator to the node where the record lives, while the transaction reads the home collection,
// where a moved record has left a forwarding marker. Tells apart: a check under the head that
// reads the marker as "not found" for a root, or a Shape, that is live on another node. The write
// is refused for what it is, with nothing stored.
test('a dependency that lives on another node is refused as unsupported topology under the head, never as absent', async () => {
  const {PlacementPolicy, createRuntime} = await import('../src/runtime.js');
  const [home, away] = [await createRuntime({backend: {mode: 'mock'}}), await createRuntime({backend: {mode: 'mock'}})];
  try {
    const images = home.images;
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}, {id: 'next', name: 'next'}]});
    await images.putObject(IMAGE, object('moved'));
    await images.putObject(IMAGE, object('stays'));
    const placement = new PlacementPolicy({nodes: {home, away}});
    await placement.relocateObject({ref: ref('moved'), fromNode: 'home', toNode: 'away'});
    assert.equal((await home.backend.get(R, 'moved')).kind, RELOCATED_RECORD_KIND, 'the home collection holds a forwarding marker');
    assert.equal((await images.getObject(IMAGE, 'moved'))?.id, 'moved', 'the object is live through the locator');

    // The root: valid, and it lives on the other node.
    const before = [await images.frontier(IMAGE), (await images.getImage(IMAGE))._version];
    const refused = await images.setRoot(IMAGE, 'moved').then(() => null, (error) => error);
    assert.ok(refused instanceof TypeError, 'a root on another node was set under this head');
    assert.match(refused.message, /head\/moved lives on another node/);
    assert.doesNotMatch(refused.message, /not found/);
    assert.deepEqual([await images.frontier(IMAGE), (await images.getImage(IMAGE))._version], before);
    assert.equal((await images.getImage(IMAGE)).rootObjectId ?? null, null);
    // What is absent everywhere is still refused as absent, before any transaction.
    await assert.rejects(images.setRoot(IMAGE, 'nowhere'), /root object not found: nowhere/);
    // A root that lives here is set as before.
    assert.equal((await images.setRoot(IMAGE, 'stays')).rootObjectId, 'stays');
  } finally {
    await home.close();
    await away.close();
  }
});
