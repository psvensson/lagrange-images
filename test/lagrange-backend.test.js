import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BackendContractError,
  LAGRANGE_IMAGE_TABLES,
  LagrangeBackend,
  PUBLICATION_NON_COMMIT_SETTLEMENT,
  StreamRevisionConflictError,
  VersionConflictError,
} from '../src/backend/index.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {registerBackendConformanceTests} from './support/backend-conformance.js';
import {
  CORE_OUTCOME,
  CORE_PROVENANCE,
  CORE_SETTLEMENT,
  createCoreV044ErrorContract,
  createCoreV044TransactionalRuntime,
} from './support/backend-transaction-probe.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

function createBackend(filename = ':memory:') {
  return new LagrangeBackend({runtime: createSqliteApplicationRuntime(filename)});
}

registerBackendConformanceTests({
  name: 'Lagrange SQL adapter',
  createBackend,
  VersionConflictError,
});

test('Lagrange backend creates only its five owned schema tables', async () => {
  const runtime = createSqliteApplicationRuntime();
  const backend = new LagrangeBackend({runtime});
  await backend.start();
  try {
    assert.deepEqual(runtime.listTables(), Object.values(LAGRANGE_IMAGE_TABLES).sort());
  } finally {
    await backend.stop();
  }
});

test('Lagrange backend isolates encoded collections, image IDs and prefixes', async () => {
  const backend = createBackend();
  await backend.start();
  try {
    await backend.put('image:a/b:objects', 'same/key', {value: 1}, {expectedVersion: 0});
    await backend.put('image:a:objects', 'b/same/key', {value: 2}, {expectedVersion: 0});
    await backend.put('odd\' collection ?', 'å/key', {value: 3}, {expectedVersion: 0});
    await backend.put('odd\' collection ?', 'other', {value: 4}, {expectedVersion: 0});
    await backend.put('images', '😀/one', {value: 5}, {expectedVersion: 0});
    await backend.put('images', 'other', {value: 6}, {expectedVersion: 0});

    assert.equal((await backend.get('image:a/b:objects', 'same/key')).value, 1);
    assert.equal((await backend.get('image:a:objects', 'b/same/key')).value, 2);
    assert.deepEqual(
      await backend.scan('odd\' collection ?', {prefix: 'å/'}),
      [{key: 'å/key', value: {value: 3, _version: 1}}],
    );
    assert.deepEqual(
      await backend.scan('images', {prefix: '😀/'}),
      [{key: '😀/one', value: {value: 5, _version: 1}}],
    );
  } finally {
    await backend.stop();
  }
});

test('Lagrange backend persists the neutral graph and history through the image service', async () => {
  const backend = createBackend();
  await backend.start();
  try {
    const images = new ImageService({backend, clock: () => new Date('2026-08-16T00:00:00.000Z')});
    await images.createImage({id: 'durable'});
    await images.putShape('durable', {id: 'shape', slots: []});
    await images.putObject('durable', {
      id: 'root',
      shape: {kind: 'ref', imageId: 'durable', objectId: 'shape'},
      slots: {},
    });
    await images.setRoot('durable', 'root');

    assert.equal((await images.getImage('durable')).rootObjectId, 'root');
    assert.deepEqual(
      (await images.history('durable')).map(({type, revision}) => ({type, revision})),
      [
        {type: 'image.created', revision: 1},
        {type: 'shape.put', revision: 2},
        {type: 'object.put', revision: 3},
        {type: 'image.root-set', revision: 4},
      ],
    );
  } finally {
    await backend.stop();
  }
});

test('Lagrange backend transaction handles expire after callback settlement', async () => {
  const backend = createBackend();
  await backend.start();
  let escaped;
  try {
    await backend.transaction(async (transaction) => {
      escaped = transaction;
      await transaction.put('things', 'one', {value: 1}, {expectedVersion: 0});
    });
    await assert.rejects(
      escaped.put('things', 'two', {value: 2}, {expectedVersion: 0}),
      /transaction is no longer active/,
    );
    assert.equal(await backend.get('things', 'two'), undefined);
  } finally {
    await backend.stop();
  }
});

function createCoreBackend(options = {}) {
  const harness = createCoreV044TransactionalRuntime(options);
  const backend = new LagrangeBackend({
    runtime: harness.runtime,
    ApplicationDatabaseError: harness.contract.ApplicationDatabaseError,
    recoverApplicationCallbackError: harness.contract.recoverApplicationCallbackError,
  });
  return {harness, backend};
}

// Wrap a SQLite runtime so `transaction()` throws a caller-controlled error after SQLite rolls
// back, for negative-control proofs (forged plain objects, copied errors, prototype-manipulated
// objects, proxies, caller-constructed `new ApplicationDatabaseError(...)`, and equal copies).
function rejectingRuntime(makeRejection) {
  const sqlite = createSqliteApplicationRuntime();
  const seen = {};
  const runtime = {
    ...sqlite,
    openApplicationDatabase(...args) {
      const database = sqlite.openApplicationDatabase(...args);
      return {
        ...database,
        async transaction(work) {
          try {
            return await database.transaction(work);
          } catch (original) {
            seen.original = original;
            seen.thrown = makeRejection(original);
            throw seen.thrown;
          }
        },
      };
    },
  };
  return {runtime, seen};
}

test('SQL adapter recovers only its exact contract conflict after Core v0.4.4 completed rollback via recoverApplicationCallbackError', async () => {
  const staleAppend = (backend) => backend.transaction(async (tx) => {
    await tx.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 0});
    await tx.appendAtRevision('guarded-stream', 0, {type: 'stale'});
  });
  const stalePutAfterStagedWrite = (backend) => backend.transaction(async (tx) => {
    await tx.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 0});
    await tx.put('guarded-records', 'existing', {value: 'stale'}, {expectedVersion: 0});
  });
  const staleDirectPut = (backend) => backend.put('guarded-records', 'existing', {value: 'stale'}, {expectedVersion: 0});
  const directPutExpectingAbsentRecord = (backend) => backend.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 1});
  const rejectAfterStagedWrite = (makeError) => (backend) => backend.transaction(async (tx) => {
    await tx.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 0});
    throw makeError();
  });

  const cases = [
    {thrown: 'StreamRevisionConflictError', contractConflict: true, run: staleAppend},
    {thrown: 'VersionConflictError', contractConflict: true, run: stalePutAfterStagedWrite},
    {thrown: 'VersionConflictError', contractConflict: true, run: staleDirectPut},
    {thrown: 'VersionConflictError', contractConflict: true, run: directPutExpectingAbsentRecord},
    // Unrelated callback errors and lookalikes stay inside Core's ApplicationDatabaseError envelope.
    {thrown: 'Error', contractConflict: false, run: rejectAfterStagedWrite(() => new Error('unrelated callback failure'))},
    {
      thrown: 'VersionConflictError',
      contractConflict: false,
      run: rejectAfterStagedWrite(() => Object.assign(new Error('lookalike'), {name: 'VersionConflictError'})),
    },
  ];

  // Authentic Core v0.4.4 transaction settlement modes:
  //   - ONLY 'rolled_back' recovers a contract conflict;
  //   - 'abort_decided_cleanup_pending' MUST NOT unwrap a callback conflict;
  //   - 'unresolved_rollback', 'commit_decided', 'commit_unknown' MUST NOT unwrap.
  const modes = [
    ['rolled_back', true],
    ['abort_decided_cleanup_pending', false],
    ['unresolved_rollback', false],
    ['commit_decided', false],
    ['commit_unknown', false],
  ];

  for (const {thrown, contractConflict, run} of cases) {
    for (const [mode, recoverable] of modes) {
      const {harness, backend} = createCoreBackend({mode: 'rolled_back', failureOrigin: 'callback'});
      await backend.start();
      try {
        await backend.append('guarded-stream', {type: 'original'});
        const existing = await backend.put('guarded-records', 'existing', {value: 'original'}, {expectedVersion: 0});
        const beforeCount = harness.transactionCount();
        harness.setMode(mode, {failureOrigin: 'callback'});
        await assert.rejects(run(backend), (error) => {
          const last = harness.lastTransaction();
          assert.equal(last.original.name, thrown);
          assert.equal(
            error,
            contractConflict && recoverable ? last.original : last.thrown,
            `${thrown}, mode=${mode}`,
          );
          if (mode === 'abort_decided_cleanup_pending') {
            // Even for a real VersionConflictError / StreamRevisionConflictError, pending cleanup
            // MUST NOT unwrap; Core's recoverApplicationCallbackError refuses it, and the adapter
            // classifies settlement as 'cleanup-pending'.
            assert.equal(error instanceof harness.contract.ApplicationDatabaseError, true);
            assert.equal(error.transactionOutcome, CORE_OUTCOME.NOT_COMMITTED);
            assert.equal(error.transactionSettlement, CORE_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING);
            assert.equal(error.storageRetrySafe, true);
            assert.equal(harness.contract.recoverApplicationCallbackError(error).recovered, false);
            assert.equal(backend.nonCommitSettlement(error), PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING);
            assert.equal(backend.confirmsNoCommit(error), true);
            // Durable ROLLBACK decision + participant abort tombstones prevent any participant from
            // subsequently preparing or committing the aborted transaction.
            for (const participantId of ['p1', 'p2']) {
              const delayedPrepare = harness.attemptParticipantPrepare(participantId, last.txId);
              assert.equal(delayedPrepare.success, false);
              assert.equal(delayedPrepare.failureCode, 'TERMINAL');
              assert.equal(delayedPrepare.outcome, 'NOT_COMMITTED');
              const delayedCommit = harness.attemptParticipantCommit(participantId, last.txId);
              assert.equal(delayedCommit.success, false);
              assert.equal(delayedCommit.failureCode, 'TERMINAL');
              assert.equal(delayedCommit.outcome, 'NOT_COMMITTED');
            }
          }
          return true;
        });
        assert.equal(harness.transactionCount() - beforeCount, 1, 'no automatic callback replay');
        assert.equal(await backend.get('guarded-records', 'uncommitted'), undefined);
        assert.deepEqual(await backend.get('guarded-records', 'existing'), existing);
        assert.equal(await backend.streamHead('guarded-stream'), 1);
      } finally {
        await backend.stop();
      }
    }
  }
});

test('SQL adapter rejects all forged, copied, prototype-manipulated, proxied, caller-constructed, and legacy-envelope errors', async () => {
  const contract = createCoreV044ErrorContract();
  const buildAuthenticRolledBack = (original) => contract.createCoreError('QUERY_FAILED', original.message, {
    cause: original,
    operation: 'transaction',
    provenance: CORE_PROVENANCE.APPLICATION_CALLBACK,
    transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
    transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
    storageRetrySafe: true,
    rollbackError: null,
    hasCallbackException: true,
    callbackException: original,
  });

  const negativeControls = {
    'legacy fdfeb23 plain envelope (operation query + cause)': (original) => Object.freeze(Object.assign(
      new Error(original.message, {cause: original}),
      {name: 'ApplicationDatabaseError', code: 'QUERY_FAILED', operation: 'query', deferred: false, rollbackError: null},
    )),
    'forged plain object with v0.4.4 fields': (original) => Object.freeze(Object.assign(
      new Error(original.message, {cause: original}),
      {
        name: 'ApplicationDatabaseError',
        code: 'QUERY_FAILED',
        operation: 'transaction',
        provenance: CORE_PROVENANCE.APPLICATION_CALLBACK,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
        storageRetrySafe: true,
        deferred: false,
        rollbackError: null,
      },
    )),
    'shallow spread copy of authentic Core error': (original) => Object.freeze({
      ...buildAuthenticRolledBack(original),
      cause: original,
    }),
    'descriptor clone with ApplicationDatabaseError prototype': (original) => {
      const authentic = buildAuthenticRolledBack(original);
      return Object.freeze(Object.defineProperties(
        Object.create(Object.getPrototypeOf(authentic)),
        Object.getOwnPropertyDescriptors(authentic),
      ));
    },
    'Object.create(ApplicationDatabaseError.prototype) forged': (original) => Object.freeze(Object.assign(
      Object.create(contract.ApplicationDatabaseError.prototype),
      {
        name: 'ApplicationDatabaseError',
        message: original.message,
        code: 'QUERY_FAILED',
        operation: 'transaction',
        provenance: CORE_PROVENANCE.APPLICATION_CALLBACK,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
        storageRetrySafe: true,
        deferred: false,
        rollbackError: null,
        cause: original,
      },
    )),
    'Proxy wrapping authentic Core error': (original) => new Proxy(buildAuthenticRolledBack(original), {}),
    'caller-constructed new ApplicationDatabaseError(...)': (original) => new contract.ApplicationDatabaseError(
      original.message,
      {
        code: 'QUERY_FAILED',
        operation: 'transaction',
        provenance: CORE_PROVENANCE.APPLICATION_CALLBACK,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
        storageRetrySafe: true,
        rollbackError: null,
        cause: original,
      },
    ),
    'authentic error carrying an equal copy of conflict in vault (different identity)': (original) => {
      const copy = Object.defineProperties(
        Object.create(Object.getPrototypeOf(original)),
        Object.getOwnPropertyDescriptors(original),
      );
      return contract.createCoreError('QUERY_FAILED', original.message, {
        cause: copy,
        operation: 'transaction',
        provenance: CORE_PROVENANCE.APPLICATION_CALLBACK,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
        storageRetrySafe: true,
        rollbackError: null,
        hasCallbackException: true,
        callbackException: copy,
      });
    },
    'authentic error from a different Core contract instance': (original) => {
      const foreign = createCoreV044ErrorContract();
      return foreign.createCoreError('QUERY_FAILED', original.message, {
        cause: original,
        operation: 'transaction',
        provenance: CORE_PROVENANCE.APPLICATION_CALLBACK,
        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
        storageRetrySafe: true,
        rollbackError: null,
        hasCallbackException: true,
        callbackException: original,
      });
    },
  };

  for (const [label, makeRejection] of Object.entries(negativeControls)) {
    const {runtime, seen} = rejectingRuntime(makeRejection);
    const backend = new LagrangeBackend({
      runtime,
      ApplicationDatabaseError: contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
    });
    await backend.start();
    try {
      await backend.put('guarded-records', 'existing', {value: 'original'}, {expectedVersion: 0});
      const caught = await backend.put('guarded-records', 'existing', {value: 'stale'}, {expectedVersion: 0})
        .then(() => null, (error) => error);
      assert.equal(caught, seen.thrown, `${label}: must NEVER unwrap conflict`);
      assert.notEqual(caught, seen.original, `${label}: must NEVER return callback conflict`);
      if (!label.includes('equal copy')) {
        assert.equal(backend.nonCommitSettlement(caught), null, `${label}: must NEVER classify non-commit settlement`);
        assert.equal(backend.confirmsNoCommit(caught), false, `${label}: must NEVER confirm non-commit`);
      }
    } finally {
      await backend.stop();
    }
  }

  // Zero legacy fallback: a LagrangeBackend constructed without Core v0.4.4 error exports
  // neither unwraps nor confirms even an authentic Core error.
  const {runtime, seen} = rejectingRuntime(buildAuthenticRolledBack);
  const unwired = new LagrangeBackend({runtime});
  await unwired.start();
  try {
    await unwired.put('guarded-records', 'existing', {value: 'original'}, {expectedVersion: 0});
    const caught = await unwired.put('guarded-records', 'existing', {value: 'stale'}, {expectedVersion: 0})
      .then(() => null, (error) => error);
    assert.equal(caught, seen.thrown, 'unwired backend never unwraps without Core v0.4.4 exports');
    assert.equal(unwired.nonCommitSettlement(caught), null);
    assert.equal(unwired.confirmsNoCommit(caught), false);
  } finally {
    await unwired.stop();
  }
});

test('SQL adapter reports an earlier failed statement, not a conflict the callback rejects with later', async () => {
  // Core dooms a transaction at its FIRST statement failure even when the callback catches it, and
  // rejects with that statement's error after rollback (`provenance: 'infrastructure_authority'`,
  // no callback exception in vault). `recoverApplicationCallbackError` refuses with
  // `not_callback_failure`, so the storage failure wins.
  for (const conflict of [
    () => new VersionConflictError({collection: 'guarded-records', key: 'existing', expectedVersion: 0, actualVersion: 1}),
    () => new StreamRevisionConflictError({stream: 'guarded-stream', expectedRevision: 0, actualRevision: 1}),
  ]) {
    const contract = createCoreV044ErrorContract();
    const sqlite = createSqliteApplicationRuntime();
    let statementFailure;
    let thrown;
    const runtime = {
      ...sqlite,
      openApplicationDatabase(...args) {
        const database = sqlite.openApplicationDatabase(...args);
        return {
          ...database,
          async transaction(work) {
            try {
              return await database.transaction((transaction) => work({
                async query(sql, params) {
                  if (sql.startsWith('INSERT')) {
                    statementFailure = contract.createCoreError(
                      'INJECTED_STORAGE_FAILURE',
                      'injected storage failure',
                      {
                        operation: 'query',
                        provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY,
                        transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
                        transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
                        storageRetrySafe: true,
                        rollbackError: null,
                      },
                    );
                    throw statementFailure;
                  }
                  return await transaction.query(sql, params);
                },
              }));
            } catch (error) {
              if (statementFailure) throw statementFailure;
              throw error;
            }
          },
        };
      },
    };
    const backend = new LagrangeBackend({
      runtime,
      ApplicationDatabaseError: contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
    });
    await backend.start();
    try {
      await assert.rejects(backend.transaction(async (tx) => {
        await assert.rejects(tx.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 0}));
        thrown = conflict();
        throw thrown;
      }), (error) => {
        assert.ok(statementFailure, 'the injected statement failure was reached');
        assert.equal(error, statementFailure, `${thrown.name}: the storage failure is what the caller receives`);
        assert.equal(backend.nonCommitSettlement(error), PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK);
        return true;
      });
    } finally {
      await backend.stop();
    }
  }
});

test('non-owning Lagrange attachment requires a caller-supplied runtime', () => {
  assert.throws(
    () => new LagrangeBackend({createEmbeddedLagrange() {}, ownsRuntime: false}),
    /ownsRuntime false requires an existing runtime/,
  );
  assert.throws(
    () => new LagrangeBackend({runtime: createSqliteApplicationRuntime(), recoverApplicationCallbackError: 'nope'}),
    /recoverApplicationCallbackError must be a function or null/,
  );
  assert.throws(
    () => new LagrangeBackend({runtime: createSqliteApplicationRuntime(), ApplicationDatabaseError: 'nope'}),
    /ApplicationDatabaseError must be a constructor function or null/,
  );
});

test('attached Lagrange backends do not own a caller-managed shared runtime', async () => {
  const runtime = createSqliteApplicationRuntime();
  await runtime.start();
  const first = new LagrangeBackend({runtime, ownsRuntime: false, namespace: 'shared-images'});
  const second = new LagrangeBackend({runtime, ownsRuntime: false, namespace: 'shared-images'});
  await first.start();
  await second.start();
  try {
    await first.put('things', 'one', {value: 'shared'}, {expectedVersion: 0});
    assert.deepEqual(await second.get('things', 'one'), {value: 'shared', _version: 1});

    await first.stop();
    assert.deepEqual(
      await second.get('things', 'one'),
      {value: 'shared', _version: 1},
      'stopping one attached backend leaves the caller-owned runtime and sibling session usable',
    );
  } finally {
    await second.stop();
    await runtime.stop();
  }
});

// ADR 0109 (+ Core v0.4.4 amendment): authoritative settlement classification.
// Only authentic Core-branded ApplicationDatabaseError instances with
// `transactionOutcome === 'not_committed'` and `storageRetrySafe === true` confirm non-commit,
// preserving the distinction between `rolled_back` ('rolled-back') and
// `abort_decided_cleanup_pending` ('cleanup-pending'). Every unresolved, committed, not_started,
// or non-authentic error returns null / false.
test('SQL adapter classifies Core v0.4.4 non-commit settlements truthfully and rejects non-authoritative states', async () => {
  const cases = [
    {label: 'completed rollback of a rejected callback', mode: 'rolled_back', failureOrigin: 'callback', expected: PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK},
    {label: 'completed rollback of a failed statement', mode: 'rolled_back', failureOrigin: 'statement', expected: PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK},
    {label: 'COMMIT failed before its commit point', mode: 'commit_before_commit_point', failureOrigin: 'statement', expected: PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK},
    {label: 'durable abort with cleanup pending (callback)', mode: 'abort_decided_cleanup_pending', failureOrigin: 'callback', expected: PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING},
    {label: 'durable abort with cleanup pending (statement)', mode: 'abort_decided_cleanup_pending', failureOrigin: 'statement', expected: PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING},
    {label: 'unresolved rollback failure', mode: 'unresolved_rollback', failureOrigin: 'statement', expected: null},
    {label: 'commit decided during rollback', mode: 'commit_decided', failureOrigin: 'statement', expected: null},
    {label: 'COMMIT outcome unknown', mode: 'commit_unknown', failureOrigin: 'statement', expected: null},
    {label: 'BEGIN failed (not_started)', mode: 'begin_failed', failureOrigin: 'statement', expected: null},
  ];

  for (const {label, mode, failureOrigin, expected} of cases) {
    const {harness, backend} = createCoreBackend({mode: 'rolled_back', failureOrigin});
    await backend.start();
    try {
      harness.setMode(mode, {failureOrigin});
      const failure = await backend.transaction(async (tx) => {
        await tx.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 0});
        throw new Error('transaction failure');
      }).then(() => null, (error) => error);
      const last = harness.lastTransaction();
      assert.equal(failure, last.thrown, label);
      assert.equal(backend.nonCommitSettlement(failure), expected, label);
      assert.equal(backend.confirmsNoCommit(failure), expected !== null, label);
      assert.equal(await backend.get('guarded-records', 'uncommitted'), undefined, label);
      if (mode === 'abort_decided_cleanup_pending') {
        assert.deepEqual(harness.pendingRecoveryIds(), [last.txId]);
        assert.deepEqual(harness.runRecoveryCleanup(), [last.txId]);
        assert.deepEqual(harness.pendingRecoveryIds(), []);
        assert.equal(harness.decisionOf(last.txId).status, 'ROLLED_BACK');
      }
    } finally {
      await backend.stop();
    }
  }

  // Contradictory Core-branded errors rejected directly by `database.transaction()` (so they ARE
  // associated with `this.transaction()`) must still be rejected by field checks.
  const contract = createCoreV044ErrorContract();
  const contradictoryCases = {
    'rolled_back with non-null rollbackError': () => contract.createCoreError('QUERY_FAILED', 'contradictory', {
      operation: 'transaction',
      provenance: CORE_PROVENANCE.APPLICATION_CALLBACK,
      transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
      transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
      storageRetrySafe: true,
      rollbackError: contract.createCoreError('ROLLBACK_FAILED', 'rollback broke', {
        operation: 'rollback',
        provenance: CORE_PROVENANCE.ROLLBACK_FAILURE,
        transactionOutcome: CORE_OUTCOME.UNKNOWN,
        transactionSettlement: CORE_SETTLEMENT.UNRESOLVED,
        storageRetrySafe: false,
      }),
    }),
    'abort_decided_cleanup_pending with storageRetrySafe false': () => contract.createCoreError('QUERY_FAILED', 'unsafe retry', {
      operation: 'transaction',
      provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY,
      transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
      transactionSettlement: CORE_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING,
      storageRetrySafe: false,
    }),
    'ambiguous_outcome provenance with not_committed': () => contract.createCoreError('QUERY_FAILED', 'ambiguous', {
      operation: 'transaction',
      provenance: CORE_PROVENANCE.AMBIGUOUS_OUTCOME,
      transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
      transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
      storageRetrySafe: true,
      rollbackError: null,
    }),
  };
  for (const [label, makeError] of Object.entries(contradictoryCases)) {
    const {runtime, seen} = rejectingRuntime(makeError);
    const backend = new LagrangeBackend({
      runtime,
      ApplicationDatabaseError: contract.ApplicationDatabaseError,
      recoverApplicationCallbackError: contract.recoverApplicationCallbackError,
    });
    await backend.start();
    try {
      const failure = await backend.transaction(async () => {
        throw new Error('trigger rejection');
      }).then(() => null, (error) => error);
      assert.equal(failure, seen.thrown, label);
      assert.equal(backend.nonCommitSettlement(failure), null, label);
      assert.equal(backend.confirmsNoCommit(failure), false, label);
    } finally {
      await backend.stop();
    }
  }

  // Non-envelopes and contract conflicts never confirm.
  const {backend} = createCoreBackend();
  for (const value of [
    undefined,
    null,
    'ApplicationDatabaseError',
    new Error('plain'),
    {},
    new VersionConflictError({collection: 'c', key: 'k', expectedVersion: 0, actualVersion: 1}),
  ]) {
    assert.equal(backend.nonCommitSettlement(value), null);
    assert.equal(backend.confirmsNoCommit(value), false);
  }
});

test('SQL adapter binds nonCommitSettlement and confirmsNoCommit strictly to errors rejected by this backend\'s transaction()', async () => {
  const sharedContract = createCoreV044ErrorContract();
  const {harness: harnessA, backend: backendA} = createCoreBackend({
    contract: sharedContract,
    mode: 'rolled_back',
    failureOrigin: 'statement',
  });
  const {backend: backendB} = createCoreBackend({
    contract: sharedContract,
    mode: 'rolled_back',
    failureOrigin: 'statement',
  });
  await backendA.start();
  await backendB.start();
  try {
    // Positive controls on backendA: authentic rolled_back and abort_decided_cleanup_pending errors
    // actually rejected by backendA.transaction() are classified truthfully on backendA.
    harnessA.setMode('rolled_back', {failureOrigin: 'statement'});
    const rolledBackFromA = await backendA.transaction(async (tx) => {
      await tx.put('assoc', 'k1', {value: 1}, {expectedVersion: 0});
      throw new Error('rolled back on A');
    }).then(() => null, (error) => error);
    assert.equal(backendA.nonCommitSettlement(rolledBackFromA), PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK);
    assert.equal(backendA.confirmsNoCommit(rolledBackFromA), true);

    harnessA.setMode('abort_decided_cleanup_pending', {failureOrigin: 'statement'});
    const cleanupPendingFromA = await backendA.transaction(async (tx) => {
      await tx.put('assoc', 'k2', {value: 2}, {expectedVersion: 0});
      throw new Error('cleanup pending on A');
    }).then(() => null, (error) => error);
    assert.equal(backendA.nonCommitSettlement(cleanupPendingFromA), PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING);
    assert.equal(backendA.confirmsNoCommit(cleanupPendingFromA), true);

    // (a) Cross-backend negative control: backendB shares the exact same Core contract exports,
    // yet refuses errors that rejected on backendA.transaction().
    assert.equal(backendB.nonCommitSettlement(rolledBackFromA), null);
    assert.equal(backendB.confirmsNoCommit(rolledBackFromA), false);
    assert.equal(backendB.nonCommitSettlement(cleanupPendingFromA), null);
    assert.equal(backendB.confirmsNoCommit(cleanupPendingFromA), false);

    // (c) Extracted outerErr.rollbackError negative control: even though rollbackError is itself
    // a Core-branded ApplicationDatabaseError with not_committed / abort_decided_cleanup_pending /
    // storageRetrySafe: true, it was never the rejection of backendA.transaction() itself.
    assert.ok(cleanupPendingFromA.rollbackError instanceof sharedContract.ApplicationDatabaseError);
    assert.equal(cleanupPendingFromA.rollbackError.transactionOutcome, CORE_OUTCOME.NOT_COMMITTED);
    assert.equal(cleanupPendingFromA.rollbackError.transactionSettlement, CORE_SETTLEMENT.ABORT_DECIDED_CLEANUP_PENDING);
    assert.equal(cleanupPendingFromA.rollbackError.storageRetrySafe, true);
    assert.equal(backendA.nonCommitSettlement(cleanupPendingFromA.rollbackError), null);
    assert.equal(backendA.confirmsNoCommit(cleanupPendingFromA.rollbackError), false);

    // Direct unassociated Core-branded error never thrown by backendA.transaction().
    const unassociated = sharedContract.createCoreError('DISTRIBUTED_PARTICIPANT_FAILURE', 'never in tx', {
      operation: 'query',
      provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY,
      transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
      transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
      storageRetrySafe: true,
      rollbackError: null,
    });
    assert.equal(backendA.nonCommitSettlement(unassociated), null);
    assert.equal(backendA.confirmsNoCommit(unassociated), false);

    // (b) Autocommit query() error outside transaction(): rejected by database.query() via get(),
    // never by transaction().
    const autocommitSqlite = createSqliteApplicationRuntime();
    let failGet = false;
    let autocommitError = null;
    const autocommitRuntime = {
      ...autocommitSqlite,
      openApplicationDatabase(...args) {
        const database = autocommitSqlite.openApplicationDatabase(...args);
        return Object.freeze({
          async query(sql, params) {
            if (failGet) {
              autocommitError = sharedContract.createCoreError('DISTRIBUTED_PARTICIPANT_FAILURE', 'autocommit failure', {
                operation: 'query',
                provenance: CORE_PROVENANCE.INFRASTRUCTURE_AUTHORITY,
                transactionOutcome: CORE_OUTCOME.NOT_COMMITTED,
                transactionSettlement: CORE_SETTLEMENT.ROLLED_BACK,
                storageRetrySafe: true,
                rollbackError: null,
              });
              throw autocommitError;
            }
            return await database.query(sql, params);
          },
          transaction: (work) => database.transaction(work),
        });
      },
    };
    const autocommitBackend = new LagrangeBackend({
      runtime: autocommitRuntime,
      ApplicationDatabaseError: sharedContract.ApplicationDatabaseError,
      recoverApplicationCallbackError: sharedContract.recoverApplicationCallbackError,
    });
    await autocommitBackend.start();
    try {
      failGet = true;
      const caughtQueryErr = await autocommitBackend.get('assoc', 'k1').then(() => null, (error) => error);
      assert.equal(caughtQueryErr, autocommitError);
      assert.equal(autocommitBackend.nonCommitSettlement(caughtQueryErr), null);
      assert.equal(autocommitBackend.confirmsNoCommit(caughtQueryErr), false);
    } finally {
      await autocommitBackend.stop();
    }

    // (d) Callback throwing a previously captured authentic Core error on a non-wrapping runtime:
    // the runtime rethrows the callback's own error verbatim (`error === callbackThrown`), so this
    // backend must NOT record or trust it as an authoritative transaction abort outcome.
    const nonWrappingBackend = new LagrangeBackend({
      runtime: createSqliteApplicationRuntime(),
      ApplicationDatabaseError: sharedContract.ApplicationDatabaseError,
      recoverApplicationCallbackError: sharedContract.recoverApplicationCallbackError,
    });
    await nonWrappingBackend.start();
    try {
      const rethrown = await nonWrappingBackend.transaction(async (tx) => {
        await tx.put('assoc', 'k3', {value: 3}, {expectedVersion: 0});
        throw rolledBackFromA;
      }).then(() => null, (error) => error);
      assert.equal(rethrown, rolledBackFromA);
      assert.equal(nonWrappingBackend.nonCommitSettlement(rethrown), null);
      assert.equal(nonWrappingBackend.confirmsNoCommit(rethrown), false);
    } finally {
      await nonWrappingBackend.stop();
    }
  } finally {
    await backendA.stop();
    await backendB.stop();
  }
});

// Bead lagrange-images-101a. The adapter's own statements: once the head row of a stream was
// changed, the transaction can commit only with the event of that revision stored. Tells apart:
// the ordinary append, which changed the head and then failed without the transaction knowing.
test('the SQL adapter commits no head whose event statement failed, whatever the work makes of the failure', async () => {
  const appends = {
    append: (transaction) => transaction.append('events', {type: 'lost'}),
    appendAtRevision: (transaction) => transaction.appendAtRevision('events', 1, {type: 'lost'}),
    appendAfter: (transaction) => transaction.appendAfter('events', async () => ({type: 'lost'})),
  };
  for (const [name, append] of Object.entries(appends)) {
    const sqlite = createSqliteApplicationRuntime();
    let failEvent = false;
    const runtime = {
      ...sqlite,
      openApplicationDatabase(...args) {
        const database = sqlite.openApplicationDatabase(...args);
        return Object.freeze({
          ...database,
          transaction: (work) => database.transaction((session) => work(Object.freeze({
            query: async (sql, params) => {
              if (failEvent && /^INSERT INTO lagrange_images_events /.test(sql)) {
                failEvent = false;
                throw new Error('the event statement failed');
              }
              return await session.query(sql, params);
            },
          }))),
        });
      },
    };
    const backend = new LagrangeBackend({runtime});
    await backend.start();
    try {
      await backend.append('events', {type: 'first'});
      failEvent = true;
      const outcome = await backend.transaction(async (transaction) => {
        await append(transaction).catch(() => {});
        // The work goes on and stores a valid event.
        await transaction.append('events', {type: 'after'});
        return 'returned';
      }).then(() => null, (error) => error);
      assert.ok(outcome instanceof BackendContractError, `${name}: got ${outcome?.name}: ${outcome?.message}`);
      assert.match(outcome.message, /revision was taken and its event was not stored/, name);
      assert.deepEqual(await backend.readStream('events'), [{type: 'first', revision: 1}], name);
      assert.equal(await backend.streamHead('events'), 1, name);
    } finally {
      await backend.stop();
    }
  }
});

// The work of a transaction awaits what it issued. Here the append has issued only its read of
// the head when the work returns, so no revision is taken yet: what refuses the commit is that an
// append is unfinished. Tells apart: a commit that goes through and drops the append silently.
test('the SQL adapter commits nothing when its work returns while an append is unfinished', async () => {
  for (const issue of [
    (transaction) => transaction.append('events', {type: 'late'}),
    (transaction) => transaction.appendAtRevision('events', 1, {type: 'late'}),
  ]) {
    const sqlite = createSqliteApplicationRuntime();
    let held = null;
    const runtime = {
      ...sqlite,
      openApplicationDatabase(...args) {
        const database = sqlite.openApplicationDatabase(...args);
        return Object.freeze({
          ...database,
          transaction: (work) => database.transaction((session) => work(Object.freeze({
            query: async (sql, params) => {
              if (held && /^SELECT revision FROM lagrange_images_stream_heads/.test(sql)) {
                // Answered only after the transaction has ended, and then without the session.
                await held;
                return {rows: [{revision: 1}]};
              }
              return await session.query(sql, params);
            },
          }))),
        });
      },
    };
    const backend = new LagrangeBackend({runtime});
    await backend.start();
    try {
      await backend.append('events', {type: 'first'});
      let release;
      held = new Promise((resolve) => { release = resolve; });
      let pending = null;
      const outcome = await backend.transaction(async (transaction) => {
        await transaction.put('things', 'one', {value: 1}, {expectedVersion: 0});
        pending = issue(transaction);
        pending.catch(() => {});
        return 'returned';
      }).then((value) => value, (error) => error);
      assert.ok(outcome instanceof BackendContractError, `got ${outcome?.name ?? outcome}: ${outcome?.message}`);
      assert.match(outcome.message, /returned while an append was unfinished/);
      release();
      held = null;
      await pending.then(() => assert.fail('the late event was stored'), () => {});
      assert.deepEqual(await backend.readStream('events'), [{type: 'first', revision: 1}]);
      assert.equal(await backend.streamHead('events'), 1);
      assert.equal(await backend.get('things', 'one'), undefined);
    } finally {
      await backend.stop();
    }
  }
});

// A head read that carries no rows is not "this stream has no head": read as one, the append
// would start the stream again at revision 1.
test('the SQL adapter refuses an append whose head read answered without rows', async () => {
  const sqlite = createSqliteApplicationRuntime();
  let answerNothing = false;
  const runtime = {
    ...sqlite,
    openApplicationDatabase(...args) {
      const database = sqlite.openApplicationDatabase(...args);
      return Object.freeze({
        ...database,
        transaction: (work) => database.transaction((session) => work(Object.freeze({
          query: async (sql, params) => (answerNothing && /^SELECT revision FROM lagrange_images_stream_heads/.test(sql)
            ? {success: true} : await session.query(sql, params)),
        }))),
      });
    },
  };
  const backend = new LagrangeBackend({runtime});
  await backend.start();
  try {
    await backend.append('events', {type: 'first'});
    for (const append of [
      (transaction) => transaction.append('events', {type: 'second'}),
      (transaction) => transaction.appendAtRevision('events', 1, {type: 'second'}),
      (transaction) => transaction.appendAfter('events', async () => ({type: 'second'})),
    ]) {
      answerNothing = true;
      const outcome = await backend.transaction(append).then(() => null, (error) => error);
      answerNothing = false;
      assert.ok(outcome instanceof BackendContractError, `got ${outcome?.name}: ${outcome?.message}`);
      assert.match(outcome.message, /answered without rows/);
      assert.deepEqual(await backend.readStream('events'), [{type: 'first', revision: 1}]);
      assert.equal(await backend.streamHead('events'), 1);
    }
  } finally {
    await backend.stop();
  }
});

// Bead lagrange-images-octh. The answer to a head statement that was already executed arrives
// only after the transaction has ended. Tells apart: an append that then starts its work, in
// code of the caller's, after the rollback. Both paths: a new stream (the head INSERT) and an
// existing one (the SELECT after the UPDATE).
test('the SQL adapter does not start the work of an append once its transaction has ended', async () => {
  for (const seeded of [false, true]) {
    const sqlite = createSqliteApplicationRuntime();
    let armed = false;
    let entered;
    let release;
    const reached = new Promise((resolve) => { entered = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    const delayed = seeded ? /^SELECT revision FROM lagrange_images_stream_heads/ : /^INSERT INTO lagrange_images_stream_heads/;
    const runtime = {
      ...sqlite,
      openApplicationDatabase(...args) {
        const database = sqlite.openApplicationDatabase(...args);
        return Object.freeze({
          ...database,
          transaction: (work) => database.transaction((session) => work(Object.freeze({
            query: async (sql, params) => {
              const result = await session.query(sql, params);
              if (armed && delayed.test(sql)) {
                entered();
                await held;
              }
              return result;
            },
          }))),
        });
      },
    };
    const backend = new LagrangeBackend({runtime});
    await backend.start();
    try {
      if (seeded) await backend.append('late', {type: 'seed'});
      const before = [await backend.streamHead('late'), await backend.readStream('late')];
      let produced = 0;
      let pending = null;
      armed = true;
      const outcome = await backend.transaction(async (transaction) => {
        pending = transaction.appendAfter('late', async () => { produced += 1; return {type: 'late'}; });
        pending.catch(() => {});
        await reached;
        return 'returned';
      }).then((value) => value, (error) => error);
      armed = false;
      assert.ok(outcome instanceof BackendContractError, `seeded ${seeded}: got ${outcome?.name ?? outcome}: ${outcome?.message}`);
      release();
      const late = await pending.then(() => null, (error) => error);
      assert.match(String(late?.message), /no longer active/, `seeded ${seeded}`);
      assert.equal(produced, 0, `seeded ${seeded}: the work ran after the transaction had ended`);
      assert.deepEqual([await backend.streamHead('late'), await backend.readStream('late')], before, `seeded ${seeded}`);
    } finally {
      await backend.stop();
    }
  }
});
