import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {MockBackend, LagrangeBackend, PUBLICATION_NON_COMMIT_SETTLEMENT} from '../src/backend/index.js';
import {
  ImageService,
  RecordPublicationNotCommittedError,
} from '../src/image/graph-image-service.js';
import {history, records} from '../src/image/storage-layout.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {blockingBackend, optimisticBackend} from './support/overlapping-test-backends.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';
import {
  CORE_OUTCOME,
  CORE_PROVENANCE,
  CORE_SETTLEMENT,
  FAILURE_MODES,
  IMMEDIATE_RETRY_TIMING,
  createCoreV044ErrorContract,
  createCoreV044TransactionalRuntime,
  failingAt,
  instrumented,
  withEveryRunFailingAt,
  withMutatingCalls,
  withRejectionEnvelope,
  withTransaction,
} from './support/backend-transaction-probe.js';
import {
  assertPublicationProofs, proveLostAnswerIsUnknown, proveOverlappingPublications,
} from '../fixtures/record-publication-overlap-scenario.js';

// ADR 0109, bead lagrange-images-7pe2: `publishRecordChangesAtFrontier` commits a mixed list of
// inserts, updates and removals with their history as ONE publication at an expected frontier,
// or nothing. These are the proofs of that operation on its own; the merge that uses it is
// witnessed in test/branch-merge-atomicity.test.js.
//
// State is compared on the raw backend: every stored entry with its version, tombstones
// included, every history event and the stream head. Timestamps are left out.

const IMAGE = 'pub';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];

const TIMESTAMPS = new Set(['updatedAt', 'createdAt', 'sweptAt', 'at']);
const plain = (value) => JSON.parse(JSON.stringify(value, (key, item) => (TIMESTAMPS.has(key) ? undefined : item)));
async function storedState(backend, imageId = IMAGE) {
  return plain({
    head: await backend.streamHead(history(imageId)),
    records: await backend.scan(records(imageId)),
    events: await backend.readStream(history(imageId)),
  });
}

const shape = objectRef(IMAGE, 'shape');
const numbered = (id, n) => ({kind: 'object', id, shape, slots: {n: integerValue(n)}});

// An Image holding a Shape and the Objects `a`, `b` and `gone`, and a publication that inserts a
// Shape and an Object of that fresh Shape, updates `a` and removes `gone`.
async function withImage(create, body) {
  const backend = create();
  await backend.start();
  try {
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
    for (const [id, n] of [['a', 1], ['b', 2], ['gone', 3]]) await images.putObject(IMAGE, numbered(id, n));
    const frontier = await images.frontier(IMAGE);
    const version = async (id) => (await images.getRecord(IMAGE, id))._version;
    const changes = [
      {insert: {kind: 'shape', id: 'fresh-shape', slots: [{id: 'm', name: 'm'}]}},
      {insert: {kind: 'object', id: 'fresh', shape: objectRef(IMAGE, 'fresh-shape'), slots: {m: integerValue(7)}}},
      {update: numbered('a', 10), expectedVersion: await version('a')},
      {remove: 'gone', expectedVersion: await version('gone')},
    ];
    return await body({backend, images, frontier, changes, before: await storedState(backend)});
  } finally {
    await backend.stop();
  }
}

// What the publication leaves, from one undisturbed run.
const published = (create) => withImage(create, async ({backend, images, frontier, changes}) => {
  await images.publishRecordChangesAtFrontier(IMAGE, changes, frontier);
  return await storedState(backend);
});

const named = (name) => (error) => {
  assert.equal(error?.name, name, `received ${error?.name}: ${error?.message}`);
  return true;
};

for (const [backendName, create] of BACKENDS) {
  test(`${backendName}: a mixed publication commits every change and exactly its history at the expected frontier`, async () => {
    await withImage(create, async ({backend, images, frontier, changes, before}) => {
      const result = await images.publishRecordChangesAtFrontier(IMAGE, changes, frontier);
      assert.equal(result.frontier, frontier + 4);
      assert.equal(await images.frontier(IMAGE), frontier + 4);
      assert.deepEqual(result.records.map(({id, kind, _version}) => ({id, kind, _version})), [
        {id: 'fresh-shape', kind: 'shape', _version: 1},
        {id: 'fresh', kind: 'object', _version: 1},
        {id: 'a', kind: 'object', _version: 2},
        {id: 'gone', kind: 'swept', _version: 2},
      ]);

      // The Image holds exactly the published state, read through the ordinary service reads.
      assert.deepEqual(await images.getShape(IMAGE, 'fresh-shape'), result.records[0]);
      assert.deepEqual(await images.getObject(IMAGE, 'fresh'), result.records[1]);
      assert.deepEqual(await images.getObject(IMAGE, 'a'), result.records[2]);
      assert.deepEqual((await images.getObject(IMAGE, 'a')).slots.n, integerValue(10));
      assert.equal(await images.getRecord(IMAGE, 'gone'), null);
      assert.deepEqual(await backend.get(records(IMAGE), 'gone'), result.records[3]);
      assert.deepEqual((await images.getObject(IMAGE, 'b')).slots.n, integerValue(2), 'an untouched record is untouched');

      // History: the events that were there, then exactly one ordinary event per change, in
      // order, each carrying the entry that was stored.
      const events = await images.history(IMAGE);
      assert.deepEqual(plain(events.slice(0, frontier)), before.events);
      const fresh = events.slice(frontier);
      assert.deepEqual(fresh.map(({type, revision}) => ({type, revision})), [
        {type: 'shape.put', revision: frontier + 1},
        {type: 'object.put', revision: frontier + 2},
        {type: 'object.put', revision: frontier + 3},
        {type: 'record.swept', revision: frontier + 4},
      ]);
      assert.deepEqual(fresh[0].shape, result.records[0]);
      assert.deepEqual(fresh[1].object, result.records[1]);
      assert.deepEqual(fresh[2].object, result.records[2]);
      assert.deepEqual(
        {id: fresh[3].recordId, kind: fresh[3].recordKind, previous: fresh[3].previousVersion, sweep: fresh[3].sweepVersion, reason: fresh[3].reason},
        {id: 'gone', kind: 'object', previous: 1, sweep: 2, reason: 'unreachable'},
      );
      const at = new Set(fresh.map((event) => event.at));
      assert.equal(at.size, 1, 'one operation timestamp for the whole publication');
    });
  });

  test(`${backendName}: a failure at any mutating backend call of the publication leaves the Image untouched`, async () => {
    const complete = await published(create);
    // The publication makes one put and one append per change.
    let total = 0;
    await withImage(create, async ({backend, images, frontier, changes}) => {
      await withMutatingCalls(
        backend,
        (name, call) => { total += 1; return call(); },
        () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier),
      );
    });
    assert.equal(total, 8, 'four puts and four conditional appends');

    for (let failAt = 1; failAt <= total; failAt += 1) {
      for (const mode of FAILURE_MODES) {
        // eslint-disable-next-line no-await-in-loop
        await withImage(create, async ({backend, images, frontier, changes, before}) => {
          await withMutatingCalls(backend, failingAt(failAt, mode), async () => {
            // The failure is neither of the backend's contract conflicts, so the service does not
            // call it a refusal, although the backend rolled the transaction back.
            await assert.rejects(
              images.publishRecordChangesAtFrontier(IMAGE, changes, frontier),
              (error) => named('RecordPublicationOutcomeUnknownError')(error) && /injected failure/.test(error.cause?.message),
            );
          });
          const after = await storedState(backend);
          assert.deepEqual(after, before, `failure ${mode} ${failAt} of ${total} left something behind`);
          assert.notDeepEqual(after, complete);
          assert.equal(await images.getObject(IMAGE, 'fresh'), null);
        });
      }
    }
  });

  test(`${backendName}: a failure after the backend committed is an unknown outcome, never a refusal, and the Image is fully published`, async () => {
    const complete = await published(create);
    await withImage(create, async ({backend, images, frontier, changes}) => {
      const lostAcknowledgement = new Error('injected failure after commit');
      await withTransaction(backend, async (transact, work) => {
        await transact(work);
        throw lostAcknowledgement;
      }, async () => {
        await assert.rejects(images.publishRecordChangesAtFrontier(IMAGE, changes, frontier), (error) => {
          named('RecordPublicationOutcomeUnknownError')(error);
          assert.equal(error.cause, lostAcknowledgement);
          assert.deepEqual(
            {imageId: error.imageId, expectedFrontier: error.expectedFrontier, changeCount: error.changeCount},
            {imageId: IMAGE, expectedFrontier: frontier, changeCount: 4},
          );
          assert.match(error.message, /may or may not have been committed/);
          return true;
        });
      });
      assert.deepEqual(await storedState(backend), complete);
      // Publishing the same changes again cannot apply them twice: the frontier moved.
      await assert.rejects(
        images.publishRecordChangesAtFrontier(IMAGE, changes, frontier),
        named('StreamRevisionConflictError'),
      );
      assert.deepEqual(await storedState(backend), complete);
    });
  });

  test(`${backendName}: a frontier that moved refuses the publication, before it and at transaction entry`, async () => {
    for (const moment of ['before the publication', 'at transaction entry']) {
      // eslint-disable-next-line no-await-in-loop
      await withImage(create, async ({backend, images, frontier, changes}) => {
        const intrude = () => images.putObject(IMAGE, numbered('intruder', 99));
        const alone = await withImage(create, async (other) => {
          await other.images.putObject(IMAGE, numbered('intruder', 99));
          return await storedState(other.backend);
        });
        let intervened = false;
        const publish = () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier);
        if (moment === 'before the publication') {
          await intrude();
          intervened = true;
          await assert.rejects(publish(), named('StreamRevisionConflictError'));
        } else {
          // After the publication validated its changes and compared the frontier: only the
          // conditional append inside the transaction can refuse this.
          await withTransaction(backend, async (transact, work) => {
            if (!intervened) {
              intervened = true;
              await intrude();
            }
            return await transact(work);
          }, () => assert.rejects(publish(), (error) => {
            named('StreamRevisionConflictError')(error);
            assert.deepEqual(
              {expected: error.expectedRevision, actual: error.actualRevision},
              {expected: frontier, actual: frontier + 1},
            );
            return true;
          }));
        }
        assert.equal(intervened, true);
        assert.deepEqual(await storedState(backend), alone, 'the Image holds the other writer\'s change and nothing else');
        // A new observation is a new decision, never an automatic retry.
        const result = await images.publishRecordChangesAtFrontier(IMAGE, changes, frontier + 1);
        assert.equal(result.frontier, frontier + 5);
      });
    }
  });

  test(`${backendName}: a stored version other than the expected one refuses the publication`, async () => {
    for (const [label, stale] of [
      ['an update', (changes) => changes.map((change) => (change.update ? {...change, expectedVersion: change.expectedVersion + 1} : change))],
      ['a removal', (changes) => changes.map((change) => (change.remove ? {...change, expectedVersion: change.expectedVersion + 1} : change))],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await withImage(create, async ({backend, images, frontier, changes, before}) => {
        let transactions = 0;
        await withTransaction(backend, (transact, work) => {
          transactions += 1;
          return transact(work);
        }, () => assert.rejects(
          images.publishRecordChangesAtFrontier(IMAGE, stale(changes), frontier),
          named('VersionConflictError'),
          label,
        ));
        assert.equal(transactions, 0, 'refused before a transaction was begun');
        assert.deepEqual(await storedState(backend), before, label);
      });
    }

    // A raw backend write moves a record version and not the frontier. Made at transaction entry,
    // after every check of the publication, it is refused by the conditional put inside the
    // transaction, and the puts staged before it are rolled back with it.
    for (const id of ['a', 'gone']) {
      // eslint-disable-next-line no-await-in-loop
      await withImage(create, async ({backend, images, frontier, changes, before}) => {
        let intervened = false;
        await withTransaction(backend, async (transact, work) => {
          if (!intervened) {
            intervened = true;
            const {_version, ...current} = await backend.get(records(IMAGE), id);
            await transact((transaction) => transaction.put(records(IMAGE), id, current, {expectedVersion: _version}));
          }
          return await transact(work);
        }, () => assert.rejects(images.publishRecordChangesAtFrontier(IMAGE, changes, frontier), (error) => {
          named('VersionConflictError')(error);
          assert.deepEqual({key: error.key, expected: error.expectedVersion, actual: error.actualVersion}, {key: id, expected: 1, actual: 2});
          return true;
        }));
        assert.equal(intervened, true);
        const after = await storedState(backend);
        assert.equal(after.head, before.head, 'no history was appended');
        assert.deepEqual(after.events, before.events);
        assert.deepEqual(
          after.records.map(({key, value}) => [key, value._version]),
          before.records.map(({key, value}) => [key, key === id ? 2 : value._version]),
          'only the raw write is there',
        );
      });
    }
  });

  test(`${backendName}: an insert conflicts with a live record, and only an Object may replace a swept one`, async () => {
    await withImage(create, async ({backend, images, frontier, before}) => {
      await assert.rejects(
        images.publishRecordChangesAtFrontier(IMAGE, [{insert: numbered('fresh', 1)}, {insert: numbered('b', 20)}], frontier),
        (error) => named('VersionConflictError')(error) && error.key === 'b' && error.expectedVersion === 0 && error.actualVersion === 1,
      );
      await assert.rejects(
        images.publishRecordChangesAtFrontier(IMAGE, [{insert: {kind: 'shape', id: 'shape', slots: []}}], frontier),
        named('VersionConflictError'),
      );
      assert.deepEqual(await storedState(backend), before);

      await images.sweepRecords(IMAGE, ['gone']);
      const swept = await storedState(backend);
      await assert.rejects(
        images.publishRecordChangesAtFrontier(IMAGE, [{insert: {kind: 'shape', id: 'gone', slots: []}}], frontier + 1),
        /cannot be written at a swept id/,
      );
      await assert.rejects(
        images.publishRecordChangesAtFrontier(IMAGE, [{update: numbered('gone', 4), expectedVersion: 2}], frontier + 1),
        /record not found for update/,
      );
      await assert.rejects(
        images.publishRecordChangesAtFrontier(IMAGE, [{remove: 'gone', expectedVersion: 2}], frontier + 1),
        /record not found for sweep/,
      );
      assert.deepEqual(await storedState(backend), swept);
      // As `putObject` does today, an Object may be written where a record was swept.
      const result = await images.publishRecordChangesAtFrontier(IMAGE, [{insert: numbered('gone', 4)}], frontier + 1);
      assert.equal(result.records[0]._version, 3);
      assert.deepEqual(await images.getObject(IMAGE, 'gone'), result.records[0]);
    });
  });

  test(`${backendName}: a malformed or invalid change refuses the whole publication before any effect`, async () => {
    await withImage(create, async ({backend, images, frontier, changes, before}) => {
      await images.setRoot(IMAGE, 'b');
      const rooted = await storedState(backend);
      const head = frontier + 1;
      const [insertShape, insertFresh, updateA, removeGone] = changes;
      const refused = [
        [[], /non-empty array/],
        ['nope', /non-empty array/],
        [[null], /must be an object/],
        [[{}], /exactly one of insert, update or remove/],
        [[{insert: numbered('x', 1), remove: 'gone', expectedVersion: 1}], /exactly one of insert, update or remove/],
        [[{insert: numbered('x', 1), expectedVersion: 0}], /unknown .* fields: expectedVersion/],
        [[{update: numbered('a', 2)}], /expected version/],
        [[{update: numbered('a', 2), expectedVersion: 0}], /expected version/],
        [[{update: {kind: 'object', shape, slots: {n: integerValue(1)}}, expectedVersion: 1}], /must name the record it updates/],
        [[{remove: 'gone'}], /expected version/],
        [[{remove: '', expectedVersion: 1}], /non-empty record id/],
        [[{remove: 'gone', expectedVersion: 1, reason: ''}], /reason must be a non-empty string/],
        [[{insert: 'x'}], /record spec object/],
        [[{insert: {kind: 'unknown', id: 'x'}}], /unknown record kind/],
        [[{insert: {...numbered('x', 1), _version: 1}}], /must not supply _version/],
        [[{insert: {...numbered('x', 1), extra: true}}], /unknown generic object fields/],
        // One id, one change.
        [[insertFresh, insertShape, {insert: numbered('fresh', 2)}], /duplicate candidate id/],
        [[updateA, {remove: 'a', expectedVersion: 1}], /duplicate candidate id/],
        [[removeGone, {insert: numbered('gone', 2)}], /duplicate candidate id/],
        // Semantic refusals, read from the stored state.
        [[{remove: 'b', expectedVersion: 1}], /cannot sweep image rootObjectId/],
        [[{remove: 'missing', expectedVersion: 1}], /record not found for sweep/],
        [[{update: numbered('missing', 1), expectedVersion: 1}], /record not found for update/],
        [[{update: {kind: 'shape', id: 'shape', slots: []}, expectedVersion: 1}], /never replaced/],
        [[{update: {kind: 'lexical-environment', id: 'a'}, expectedVersion: 1}], /another kind/],
        // Relational validation over the batch, by the single-record owners: the fresh Object's
        // Shape is missing without its insert, a removed Shape is gone for an Object of the same
        // publication, and an Object must match its Shape.
        [[insertFresh], /shape not found/],
        [[{remove: 'shape', expectedVersion: 1}, {insert: numbered('x', 1)}], /shape not found/],
        [[updateA, {insert: {kind: 'object', id: 'x', shape, slots: {}}}], /slot/i],
      ];
      for (const [input, expected] of refused) {
        // eslint-disable-next-line no-await-in-loop
        await assert.rejects(images.publishRecordChangesAtFrontier(IMAGE, input, head), expected, JSON.stringify(input));
        // eslint-disable-next-line no-await-in-loop
        assert.deepEqual(await storedState(backend), rooted, JSON.stringify(input));
      }
      for (const bad of [undefined, null, -1, 1.5, '1', Infinity, Number.MAX_SAFE_INTEGER]) {
        // eslint-disable-next-line no-await-in-loop
        await assert.rejects(images.publishRecordChangesAtFrontier(IMAGE, changes, bad), /revision|frontier/i);
      }
      assert.deepEqual(await storedState(backend), rooted);
      assert.notDeepEqual(rooted, before);
      // The valid publication still goes through.
      assert.equal((await images.publishRecordChangesAtFrontier(IMAGE, changes, head)).frontier, head + 4);
    });
  });

  test(`${backendName}: an update never changes the kind of a stored record`, async () => {
    await withImage(create, async ({backend, images}) => {
      await images.putShape(IMAGE, {id: 'spare-shape', slots: []});
      await images.putLexicalEnvironment(IMAGE, {id: 'env', bindings: {}});
      const version = async (id) => (await backend.get(records(IMAGE), id))._version;
      const environment = (id) => ({kind: 'lexical-environment', id, bindings: {}});
      // Stored kind, then the candidate of another kind. Only Objects and lexical environments
      // are ever replaced, so these are all the kind changes an update could otherwise make.
      const refused = [
        ['spare-shape', numbered('spare-shape', 5)],
        // The Shape other Objects are made of, by an Object that names it as its own Shape.
        ['shape', numbered('shape', 5)],
        ['env', numbered('env', 5)],
        ['a', environment('a')],
        ['spare-shape', environment('spare-shape')],
      ];
      const before = await storedState(backend);
      const frontier = await images.frontier(IMAGE);
      for (const [id, candidate] of refused) {
        // eslint-disable-next-line no-await-in-loop
        await assert.rejects(
          images.publishRecordChangesAtFrontier(IMAGE, [{update: candidate, expectedVersion: await version(id)}], frontier),
          (error) => error instanceof TypeError && /record already exists with another kind/.test(error.message),
          `${candidate.kind} over the stored record ${id}`,
        );
        // eslint-disable-next-line no-await-in-loop
        assert.deepEqual(await storedState(backend), before, `${candidate.kind} over ${id}`);
      }
      // Controls: the same updates within the kind are published.
      const result = await images.publishRecordChangesAtFrontier(IMAGE, [
        {update: numbered('a', 5), expectedVersion: await version('a')},
        {update: environment('env'), expectedVersion: await version('env')},
      ], frontier);
      assert.deepEqual(result.records.map(({id, kind, _version}) => ({id, kind, _version})), [
        {id: 'a', kind: 'object', _version: 2},
        {id: 'env', kind: 'lexical-environment', _version: 2},
      ]);
    });
  });

  test(`${backendName}: a publication on an Image with peer topology is refused before any effect`, async () => {
    await withImage(create, async ({backend, images, frontier, changes, before}) => {
      const peer = new MockBackend();
      await peer.start();
      try {
        images.locator.registerPeer('peer', peer);
        await assert.rejects(
          images.publishRecordChangesAtFrontier(IMAGE, changes, frontier),
          /record publication requires a local Image with no peer topology/,
        );
        assert.deepEqual(await storedState(backend), before);
        assert.deepEqual(await peer.scan(records(IMAGE)), []);
      } finally {
        images.locator.unregisterPeer('peer');
        await peer.stop();
      }
      assert.equal((await images.publishRecordChangesAtFrontier(IMAGE, changes, frontier)).frontier, frontier + 4);
    });
  });

  test(`${backendName}: a publication refuses an adapter without conditional append before writing`, async () => {
    await withImage(create, async ({backend, images, frontier, changes, before}) => {
      await withTransaction(backend, (transact, work) => transact((transaction) => {
        const {appendAtRevision: omitted, ...ordinary} = transaction;
        return work(ordinary);
      }), () => assert.rejects(
        images.publishRecordChangesAtFrontier(IMAGE, changes, frontier),
        (error) => named('BackendContractError')(error) && /conditional append/i.test(error.message),
      ));
      assert.deepEqual(await storedState(backend), before);
    });
  });

  test(`${backendName}: a publication may reference a record of another Image, as the single-record puts may`, async () => {
    await withImage(create, async ({images, frontier}) => {
      await images.createImage({id: 'other'});
      await images.putShape('other', {id: 'foreign-shape', slots: [{id: 'n', name: 'n'}]});
      const foreign = {kind: 'object', id: 'foreign-edge', shape: objectRef('other', 'foreign-shape'), slots: {n: integerValue(1)}};
      const result = await images.publishRecordChangesAtFrontier(IMAGE, [{insert: foreign}], frontier);
      assert.deepEqual(result.records[0].shape, objectRef('other', 'foreign-shape'));
      assert.equal(await images.frontier('other'), 2, 'the other Image is read, never written');
    });
  });
}

// The mock commits a transaction by swapping in its draft, so a reader outside the transaction
// is a real concurrent reader. The SQLite stand-in has one connection, on which a read during an
// open transaction is a read inside it, so it cannot show this.
test('mock: a reader during the publication sees the Image as it was, never a subset', async () => {
  await withImage(() => new MockBackend(), async ({backend, images, frontier, changes, before}) => {
    const observed = [];
    await withMutatingCalls(backend, async (name, call) => {
      const result = await call();
      observed.push(await storedState(backend));
      return result;
    }, () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier));
    assert.equal(observed.length, 8);
    for (const state of observed) assert.deepEqual(state, before);
    assert.notDeepEqual(await storedState(backend), before);
  });
});

// The scenario the real Lagrange lane runs (fixtures/real-lagrange-backend-process.js). On the
// mock it proves the scenario's own bookkeeping only: the mock serializes transactions, so the two
// publications never overlap, the scenario must say so, and exactly one is still published. It
// establishes nothing about isolation between overlapping transactions.
test('mock: the overlap scenario reports truthfully that a serializing backend did not overlap', async () => {
  const backend = new MockBackend();
  await backend.start();
  try {
    const result = await proveOverlappingPublications(backend, {entryTimeoutMs: 50, holdTimeoutMs: 50, readTimeoutMs: 50});
    assert.equal(result.overlapped, false);
    assert.deepEqual(Object.values(result.outcomes).sort(), ['committed', 'refused: VersionConflictError']);
    await assert.rejects(
      proveOverlappingPublications(backend, {imageId: 'again', requireOverlap: true, entryTimeoutMs: 50, holdTimeoutMs: 50, readTimeoutMs: 50}),
      /did not overlap/,
    );
  } finally {
    await backend.stop();
  }
});

// A confirmed non-commit is a third answer, distinct from a contract conflict and from an unknown
// outcome, and preserves truthful settlement ('rolled-back' vs 'cleanup-pending' vs 'unspecified')
// without disclosing backend internals. Only a backend that authoritatively says so confirms it:
// the Lagrange adapter via Core v0.4.4's public `ApplicationDatabaseError` and
// `recoverApplicationCallbackError` contract (proven in test/lagrange-backend.test.js).
test('a failure the backend confirms as not committed preserves settlement status, and anything less stays unknown', async () => {
  const attemptOnCore = (mode, {failAt = 3, failureOrigin = 'statement'} = {}) => {
    const harness = createCoreV044TransactionalRuntime({mode: 'rolled_back', failureOrigin});
    const create = () => new LagrangeBackend({
      runtime: harness.runtime,
      ApplicationDatabaseError: harness.contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: harness.contract.recoverApplicationCallbackError,
      transactionRetryTiming: IMMEDIATE_RETRY_TIMING,
    });
    return withImage(create, async ({backend, images, frontier, changes, before}) => {
      harness.setMode(mode, {failureOrigin});
      const earlier = harness.transactionCount();
      const error = await withEveryRunFailingAt(
        backend, failAt, 'before the call',
        () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier).then(() => null, (thrown) => thrown),
      );
      const lastTx = harness.lastTransaction();
      const aborted = harness.transactionIds().slice(earlier);
      assert.deepEqual(await storedState(backend), before, 'records, history, and frontier are preserved');
      if (mode === 'abort_decided_cleanup_pending') {
        // Genuine durable abort with cleanup pending: no participant can subsequently prepare
        // or commit any attempt's aborted transaction, and recovery cleanup finishes cleanly.
        assert.equal(aborted.length, 3);
        for (const txId of aborted) {
          assert.equal(harness.decisionOf(txId).decision, 'ROLLBACK');
          for (const participantId of ['p1', 'p2']) {
            assert.equal(harness.attemptParticipantPrepare(participantId, txId).failureCode, 'TERMINAL');
            assert.equal(harness.attemptParticipantCommit(participantId, txId).failureCode, 'TERMINAL');
          }
        }
        assert.deepEqual(harness.pendingRecoveryIds(), aborted);
        assert.deepEqual(harness.runRecoveryCleanup(), aborted);
        assert.deepEqual(harness.pendingRecoveryIds(), []);
      }
      // Whatever was reported, after cleanup the same publication goes through whole.
      harness.setMode('rolled_back');
      assert.equal((await images.publishRecordChangesAtFrontier(IMAGE, changes, frontier)).frontier, frontier + 4);
      return {error, frontier, harness, lastTx};
    });
  };

  // Completed rollback at every mutating call, plus COMMIT failed before its commit point.
  for (let failAt = 1; failAt <= 8; failAt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const {error, frontier} = await attemptOnCore('rolled_back', {failAt, failureOrigin: 'statement'});
    named('RecordPublicationNotCommittedError')(error);
    assert.equal(error.settlement, PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK);
    assert.throws(() => { error.settlement = 'cleanup-pending'; }, TypeError, 'settlement is read-only');
    assert.deepEqual(
      {imageId: error.imageId, expectedFrontier: error.expectedFrontier, changeCount: error.changeCount},
      {imageId: IMAGE, expectedFrontier: frontier, changeCount: 4},
    );
    assert.match(error.message, /was not committed/);
    assert.equal(error.cause.name, 'ApplicationDatabaseError');
  }
  const beforeCommitPoint = await attemptOnCore('commit_before_commit_point');
  named('RecordPublicationNotCommittedError')(beforeCommitPoint.error);
  assert.equal(beforeCommitPoint.error.settlement, PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK);

  // Genuine durable abort with cleanup pending (statement failure).
  const cleanupPendingStatement = await attemptOnCore('abort_decided_cleanup_pending', {failureOrigin: 'statement'});
  named('RecordPublicationNotCommittedError')(cleanupPendingStatement.error);
  assert.equal(cleanupPendingStatement.error.settlement, PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING);
  assert.throws(() => { cleanupPendingStatement.error.settlement = 'rolled-back'; }, TypeError);
  assert.match(cleanupPendingStatement.error.message, /cleanup pending/);
  assert.equal(cleanupPendingStatement.error.cause.transactionSettlement, CORE_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING);

  // Genuine durable abort with cleanup pending when the callback threw a real StreamRevisionConflictError:
  // MUST NOT unwrap the conflict; MUST report RecordPublicationNotCommittedError with 'cleanup-pending'
  // and preserve records, history, and frontier!
  {
    const harness = createCoreV044TransactionalRuntime({mode: 'rolled_back', failureOrigin: 'callback'});
    const create = () => new LagrangeBackend({
      runtime: harness.runtime,
      ApplicationDatabaseError: harness.contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: harness.contract.recoverApplicationCallbackError,
    });
    await withImage(create, async ({backend, images, frontier, changes}) => {
      let intervened = false;
      const error = await withTransaction(backend, async (transact, work) => {
        if (!intervened) {
          intervened = true;
          await images.putObject(IMAGE, numbered('intruder', 1));
          harness.setMode('abort_decided_cleanup_pending', {failureOrigin: 'callback'});
        }
        return await transact(work);
      }, () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier).then(() => null, (thrown) => thrown));

      assert.equal(intervened, true);
      named('RecordPublicationNotCommittedError')(error);
      assert.equal(error.settlement, PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING);
      assert.equal(error.cause instanceof harness.contract.ApplicationDatabaseError, true);
      assert.equal(error.cause.transactionSettlement, CORE_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING);
      assert.equal(harness.contract.recoverApplicationCallbackError(error.cause).recovered, false);
      const lastTx = harness.lastTransaction();
      assert.equal(lastTx.original.name, 'StreamRevisionConflictError');
      for (const participantId of ['p1', 'p2']) {
        assert.equal(harness.attemptParticipantPrepare(participantId, lastTx.txId).failureCode, 'TERMINAL');
        assert.equal(harness.attemptParticipantCommit(participantId, lastTx.txId).failureCode, 'TERMINAL');
      }
      // Only the intruder's write is present; none of the aborted publication's changes landed.
      assert.equal(await images.frontier(IMAGE), frontier + 1);
      assert.equal(await images.getObject(IMAGE, 'fresh'), null);
      assert.equal((await images.getObject(IMAGE, 'a')).slots.n.value, '1');
      // After recovery cleanup, a fresh publication at the new frontier succeeds cleanly.
      assert.deepEqual(harness.runRecoveryCleanup(), [lastTx.txId]);
      harness.setMode('rolled_back', {failureOrigin: 'callback'});
      const retried = await images.publishRecordChangesAtFrontier(IMAGE, changes, frontier + 1);
      assert.equal(retried.frontier, frontier + 5);
    });
  }

  // Unresolved rollback, commit decided during rollback, and unknown commit outcome all stay unknown.
  for (const [label, mode] of [
    ['unresolved rollback', 'unresolved_rollback'],
    ['commit decided during rollback', 'commit_decided'],
    ['unknown commit outcome', 'commit_unknown'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const {error} = await attemptOnCore(mode);
    assert.equal(error.name, 'RecordPublicationOutcomeUnknownError', label);
  }

  // Negative controls at publishRecordChangesAtFrontier: forged plain objects, copied fields,
  // prototype-manipulated errors, proxies, and caller-constructed ApplicationDatabaseError are
  // NEVER trusted as confirmed non-commits.
  {
    const contract = createCoreV044ErrorContract();
    const authentic = contract.createCoreError('DISTRIBUTED_PARTICIPANT_FAILURE', 'rolled back', {
      operation: 'query',
      provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY,
      transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
      transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
      storageRetrySafe: true,
      rollbackError: null,
    });
    const forgedCandidates = {
      'forged plain object': () => Object.freeze(Object.assign(new Error('forged'), {
        name: 'ApplicationDatabaseError',
        code: 'DISTRIBUTED_PARTICIPANT_FAILURE',
        operation: 'query',
        provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
        storageRetrySafe: true,
        rollbackError: null,
      })),
      'copied fields': () => Object.freeze({...authentic}),
      'prototype-manipulated': () => Object.freeze(Object.defineProperties(
        Object.create(contract.ApplicationDatabaseError.prototype),
        Object.getOwnPropertyDescriptors(authentic),
      )),
      'Proxy over authentic error': () => new Proxy(authentic, {}),
      'caller-constructed ApplicationDatabaseError': () => new contract.ApplicationDatabaseError('caller', {
        code: 'DISTRIBUTED_PARTICIPANT_FAILURE',
        provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
        storageRetrySafe: true,
        rollbackError: null,
      }),
      'plain error without envelope': (original) => original,
    };
    for (const [label, makeError] of Object.entries(forgedCandidates)) {
      // Inject directly at `runtime.openApplicationDatabase().transaction()` so each forged
      // candidate passes through `LagrangeBackend.transaction()` itself (testing Core branding
      // refusal, not only outer-wrapper rejection).
      const sqlite = createSqliteApplicationRuntime();
      const rejectingRuntime = {
        ...sqlite,
        openApplicationDatabase(...args) {
          const database = sqlite.openApplicationDatabase(...args);
          return Object.freeze({
            query: (sql, params) => database.query(sql, params),
            async transaction(work) {
              try {
                return await database.transaction(work);
              } catch (original) {
                throw makeError(original);
              }
            },
          });
        },
      };
      // eslint-disable-next-line no-await-in-loop
      await withImage(() => new LagrangeBackend({
        runtime: rejectingRuntime,
        ApplicationDatabaseError: contract.ApplicationDatabaseError,
        recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
      }), async ({backend, images, frontier, changes, before}) => {
        const error = await withMutatingCalls(
          backend, failingAt(3, 'before the call'),
          () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier).then(() => null, (thrown) => thrown),
        );
        assert.equal(error?.name, 'RecordPublicationOutcomeUnknownError', `${label} must stay unknown`);
        assert.deepEqual(await storedState(backend), before, label);
      });
    }

    // Transaction-association negative controls at publishRecordChangesAtFrontier:
    // (a) cross-backend authentic Core error, (b) extracted outerErr.rollbackError, and
    // (c) callback throwing a previously captured authentic Core error on a non-wrapping runtime
    // must ALL stay RecordPublicationOutcomeUnknownError.
    const otherHarness = createCoreV044TransactionalRuntime({
      contract,
      mode: 'abort_decided_cleanup_pending',
      failureOrigin: 'statement',
    });
    const otherBackend = new LagrangeBackend({
      runtime: otherHarness.runtime,
      ApplicationDatabaseError: contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
    });
    await otherBackend.start();
    let crossBackendError;
    try {
      crossBackendError = await otherBackend.transaction(async () => {
        throw new Error('other backend failure');
      }).then(() => null, (thrown) => thrown);
      assert.equal(otherBackend.nonCommitSettlement(crossBackendError), PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING);
    } finally {
      await otherBackend.stop();
    }

    for (const [label, unassociatedError] of [
      ['cross-backend authentic Core error', crossBackendError],
      ['extracted rollbackError from authentic Core error', crossBackendError.rollbackError],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await withImage(() => new LagrangeBackend({
        runtime: createSqliteApplicationRuntime(),
        ApplicationDatabaseError: contract.ApplicationDatabaseError,
        recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
      }), async ({backend, images, frontier, changes, before}) => {
        const error = await withRejectionEnvelope(backend, () => unassociatedError, () => withMutatingCalls(
          backend, failingAt(3, 'before the call'),
          () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier).then(() => null, (thrown) => thrown),
        ));
        assert.equal(error?.name, 'RecordPublicationOutcomeUnknownError', `${label} must stay unknown`);
        assert.equal(error.cause, unassociatedError);
        assert.deepEqual(await storedState(backend), before, label);
      });
    }

    // Callback throwing a previously captured authentic Core error on a non-wrapping runtime.
    await withImage(() => new LagrangeBackend({
      runtime: createSqliteApplicationRuntime(),
      ApplicationDatabaseError: contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
    }), async ({backend, images, frontier, changes, before}) => {
      let calls = 0;
      const error = await withMutatingCalls(backend, (name, call) => {
        calls += 1;
        if (calls !== 3) return call();
        throw crossBackendError;
      }, () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier).then(() => null, (thrown) => thrown));
      assert.equal(error?.name, 'RecordPublicationOutcomeUnknownError');
      assert.equal(error.cause, crossBackendError);
      assert.deepEqual(await storedState(backend), before);
    });

    // A backend that does not confirm anything (the mock) leaves even an authentic Core error unknown.
    await withImage(BACKENDS[0][1], async ({backend, images, frontier, changes}) => {
      const error = await withRejectionEnvelope(backend, () => authentic, () => withMutatingCalls(
        backend, failingAt(3, 'before the call'),
        () => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier).then(() => null, (thrown) => thrown),
      ));
      assert.equal(error?.name, 'RecordPublicationOutcomeUnknownError');
      assert.equal(error.cause, authentic);
    });
  }

  // RecordPublicationNotCommittedError refuses any settlement outside the closed vocabulary.
  assert.throws(
    () => new RecordPublicationNotCommittedError({imageId: IMAGE, expectedFrontier: 1, changeCount: 1, settlement: 'leaked-detail'}),
    /invalid record publication non-commit settlement/,
  );

  // A contract conflict stays a conflict after completed rollback on Core v0.4.4.
  {
    const harness = createCoreV044TransactionalRuntime({mode: 'rolled_back', failureOrigin: 'callback'});
    const create = () => new LagrangeBackend({
      runtime: harness.runtime,
      ApplicationDatabaseError: harness.contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: harness.contract.recoverApplicationCallbackError,
    });
    await withImage(create, async ({backend, images, frontier, changes}) => {
      let intervened = false;
      await withTransaction(backend, async (transact, work) => {
        if (!intervened) {
          intervened = true;
          await images.putObject(IMAGE, numbered('intruder', 1));
        }
        return await transact(work);
      }, () => assert.rejects(images.publishRecordChangesAtFrontier(IMAGE, changes, frontier), named('StreamRevisionConflictError')));
      assert.equal(intervened, true);
    });
  }
});

// The conflict is decided BEFORE the backend is asked whether it confirms a non-commit. The
// adapters never confirm a contract conflict's error, so that order needs a backend that does:
// here every backend is made to confirm every failure.
for (const [backendName, create] of BACKENDS) {
  test(`${backendName}: a contract conflict stays a conflict on a backend that would confirm its error as not committed`, async () => {
    const confirmingAll = () => {
      const backend = create();
      const asked = [];
      backend.confirmsNoCommit = (error) => { asked.push(error?.name); return true; };
      return Object.assign(backend, {asked});
    };
    const publish = ({images, changes, frontier}) => images.publishRecordChangesAtFrontier(IMAGE, changes, frontier)
      .then(() => null, (thrown) => thrown);

    // Control: this backend IS asked, and its answer is taken, for a failure that is no conflict.
    await withImage(confirmingAll, async (fixture) => {
      const error = await withMutatingCalls(fixture.backend, failingAt(3, 'before the call'), () => publish(fixture));
      named('RecordPublicationNotCommittedError')(error);
      assert.equal(error.settlement, PUBLICATION_NON_COMMIT_SETTLEMENT.UNSPECIFIED);
      assert.deepEqual(fixture.backend.asked, ['Error']);
      assert.deepEqual(await storedState(fixture.backend), fixture.before);
    });

    // Another writer between the frontier comparison and the transaction: the first put is
    // issued, then the conditional append meets the moved frontier.
    await withImage(confirmingAll, async (fixture) => {
      let intervened = false;
      const mutating = [];
      const error = await withTransaction(fixture.backend, async (transact, work) => {
        if (!intervened) {
          intervened = true;
          await fixture.images.putObject(IMAGE, numbered('intruder', 1));
          return await transact((transaction) => work(instrumented(transaction, (name, call) => {
            mutating.push(name);
            return call();
          })));
        }
        return await transact(work);
      }, () => publish(fixture));
      named('StreamRevisionConflictError')(error);
      assert.deepEqual(mutating, ['put', 'appendAtRevision'], 'the conflict came after the first put was issued');
      assert.deepEqual(fixture.backend.asked, [], 'a conflict is never offered for confirmation');
      assert.equal(await fixture.images.frontier(IMAGE), fixture.frontier + 1, 'the other writer\'s event alone');
      assert.ok(!(await fixture.images.getRecord(IMAGE, 'fresh-shape')), 'the issued put was rolled back');
    });

    // A version conflict raised by the backend after the first put, matched by name.
    await withImage(confirmingAll, async (fixture) => {
      let calls = 0;
      const error = await withMutatingCalls(fixture.backend, (name, call) => {
        calls += 1;
        if (calls !== 3) return call();
        throw Object.assign(new Error('a newer version is stored'), {name: 'VersionConflictError'});
      }, () => publish(fixture));
      named('VersionConflictError')(error);
      assert.deepEqual(fixture.backend.asked, []);
      assert.deepEqual(await storedState(fixture.backend), fixture.before);
    });
  });
}

// Controls for the scenario's overlapping paths, on test backends whose transactions really are
// open at the same time (test/support/overlapping-test-backends.js). They show that the scenario
// overlaps two transactions when the backend lets it, holds a completed one before its commit,
// classifies a refused and an unknown loser, and FAILS on a backend that lets both commit. They
// say nothing about real Core, whose behaviour only the real lane observes.
const QUICK = {requireOverlap: true, entryTimeoutMs: 500, holdTimeoutMs: 50, readTimeoutMs: 50};
const overlapOn = async (backend, options = QUICK) => {
  await backend.start();
  try {
    return await proveOverlappingPublications(backend, options);
  } finally {
    await backend.stop();
  }
};

const answers = (result) => ({
  overlapped: result.overlapped,
  settled: result.bodiesSettledBeforeRelease,
  outsideRead: result.outsideRead,
  loser: result.outcomes[result.loser],
  winner: result.outcomes[result.winner],
});

for (const disjoint of [false, true]) {
  const pair = disjoint ? 'disjoint pair' : 'colliding pair';

  test(`overlap scenario control, ${pair}: first-committer-wins without confirmation leaves an unknown loser, resolved by reading`, async () => {
    const result = await overlapOn(optimisticBackend(), {...QUICK, disjoint});
    assert.deepEqual(answers(result), {
      overlapped: true, settled: true, outsideRead: 'the Image as it was',
      loser: 'unknown, resolved by reading: not committed', winner: 'committed',
    });
    assert.match(result.failures[result.loser].message, /serialization failure/);
    // The same backend fails the scenario when the loser must be told.
    await assert.rejects(
      overlapOn(optimisticBackend(), {...QUICK, disjoint, requireConfirmedLoser: true}),
      /was not told that nothing was committed/,
    );
  });

  test(`overlap scenario control, ${pair}: a backend that confirms its rollback leaves a confirmed non-commit`, async () => {
    const result = await overlapOn(optimisticBackend({confirms: true}), {...QUICK, disjoint, requireConfirmedLoser: true});
    assert.deepEqual(answers(result), {
      overlapped: true, settled: true, outsideRead: 'the Image as it was',
      loser: 'not committed, confirmed by the backend', winner: 'committed',
    });
    assert.equal(result.settlements[result.loser], PUBLICATION_NON_COMMIT_SETTLEMENT.UNSPECIFIED);
    assert.ok('provenance' in result.failures[result.loser]);
    assert.ok('transactionOutcome' in result.failures[result.loser]);
    assert.ok('transactionSettlement' in result.failures[result.loser]);
    assert.ok('storageRetrySafe' in result.failures[result.loser]);
  });

  test(`overlap scenario control, ${pair}: a blocking backend leaves a contract conflict`, async () => {
    const result = await overlapOn(blockingBackend(), {...QUICK, disjoint, requireConfirmedLoser: true});
    assert.deepEqual(answers(result), {
      overlapped: true, settled: false, outsideRead: 'the Image as it was',
      // The colliding pair meets at a record version; the disjoint pair has only the frontier.
      loser: disjoint ? 'refused: StreamRevisionConflictError' : 'refused: VersionConflictError', winner: 'committed',
    });
  });

  test(`overlap scenario control, ${pair}: a backend on which both overlapping publications commit fails the scenario`, async () => {
    await assert.rejects(overlapOn(optimisticBackend({detectConflicts: false}), {...QUICK, disjoint}), /both publications reported a commit/);
  });
}

for (const [backendName, create] of [...BACKENDS, ['confirming test backend', () => optimisticBackend({confirms: true})]]) {
  test(`${backendName}: a committed publication whose answer is lost is reported unknown, never as not committed`, async () => {
    const backend = create();
    await backend.start();
    try {
      assert.deepEqual(await proveLostAnswerIsUnknown(backend), {reported: 'unknown', stored: 'committed'});
    } finally {
      await backend.stop();
    }
  });
}

// The gate the real Lagrange lane applies to its child's report, exercised here on reports made
// by the test backends: it passes a report whose claims were all exercised and refuses each way
// a claim can be vacuous.
test('the report gate of the real lane passes complete proofs and refuses every vacuous one', async () => {
  const reportOn = async (create) => {
    const backend = create();
    await backend.start();
    try {
      return {
        publicationOverlap: await proveOverlappingPublications(backend, QUICK),
        publicationOverlapDisjoint: await proveOverlappingPublications(backend, {...QUICK, disjoint: true}),
        publicationLostAnswer: await proveLostAnswerIsUnknown(backend),
      };
    } finally {
      await backend.stop();
    }
  };
  const good = await reportOn(() => optimisticBackend({confirms: true}));
  assertPublicationProofs(good);

  const changed = (key, fields) => ({...good, [key]: fields === null ? undefined : {...good[key], ...fields}});
  const loserOf = (key, outcome) => ({outcomes: {...good[key].outcomes, [good[key].loser]: outcome}});
  const refusedReports = {
    'no colliding proof': [changed('publicationOverlap', null), /did not run for the colliding pair/],
    'no disjoint proof': [changed('publicationOverlapDisjoint', null), /did not run for the disjoint pair/],
    'the colliding proof twice': [{...good, publicationOverlapDisjoint: good.publicationOverlap}, /did not run for the disjoint pair/],
    'not overlapped': [changed('publicationOverlap', {overlapped: false}), /did not overlap/],
    'disjoint not overlapped': [changed('publicationOverlapDisjoint', {overlapped: false}), /did not overlap/],
    'nothing was held for the reader': [changed('publicationOverlap', {outsideRead: 'no completed transaction was held'}), /vacuous or false/],
    'the reader was blocked': [changed('publicationOverlapDisjoint', {outsideRead: 'blocked or failed until a commit'}), /vacuous or false/],
    'a commit released early': [changed('publicationOverlap', {bodiesSettledBeforeRelease: false}), /released before both.*colliding pair/],
    'a disjoint commit released early': [
      changed('publicationOverlapDisjoint', {bodiesSettledBeforeRelease: false}), /released before both.*disjoint pair/,
    ],
    'an unknown loser': [
      changed('publicationOverlap', loserOf('publicationOverlap', 'unknown, resolved by reading: not committed')),
      /was not told that nothing was committed/,
    ],
    'an unknown disjoint loser': [
      changed('publicationOverlapDisjoint', loserOf('publicationOverlapDisjoint', 'unknown, resolved by reading: not committed')),
      /was not told that nothing was committed/,
    ],
    'no lost-answer proof': [changed('publicationLostAnswer', null), /lost answer was not reported unknown/],
    'a lost answer reported as not committed': [
      changed('publicationLostAnswer', {reported: 'not committed, confirmed by the backend'}), /lost answer was not reported unknown/,
    ],
    'no report': [undefined, /did not run/],
  };
  for (const [label, [report, expected]] of Object.entries(refusedReports)) {
    assert.throws(() => assertPublicationProofs(report), expected, label);
  }
  // A blocking backend's loser is a contract conflict, which also counts as told; but neither of
  // its pairs has both transactions run before a commit, which the gate refuses for each.
  const blocking = await reportOn(() => blockingBackend());
  assert.match(blocking.publicationOverlapDisjoint.outcomes[blocking.publicationOverlapDisjoint.loser], /^refused: /);
  assert.throws(() => assertPublicationProofs(blocking), /released before both.*colliding pair/);
  assert.throws(
    () => assertPublicationProofs({...blocking, publicationOverlap: good.publicationOverlap}),
    /released before both.*disjoint pair/,
  );
  // With that one field as the only difference, the same blocking report passes: the contract
  // conflict of its losers is accepted.
  const run = (proof) => ({...proof, bodiesSettledBeforeRelease: true});
  assertPublicationProofs({
    ...blocking,
    publicationOverlap: run(blocking.publicationOverlap),
    publicationOverlapDisjoint: run(blocking.publicationOverlapDisjoint),
  });
  // A backend that does not confirm leaves the loser unknown: refused.
  await assert.rejects(reportOn(() => optimisticBackend()).then(assertPublicationProofs), /was not told that nothing was committed/);
});
