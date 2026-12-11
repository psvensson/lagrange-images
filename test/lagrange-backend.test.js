import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LAGRANGE_IMAGE_TABLES,
  LagrangeBackend,
  StreamRevisionConflictError,
  VersionConflictError,
} from '../src/backend/index.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {registerBackendConformanceTests} from './support/backend-conformance.js';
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

// The public application-database error real Core returns for a transaction callback that
// rejected before commit, once its one ROLLBACK has completed (ADR 0032 amendments). This is
// the only envelope the adapter may take a contract conflict out of.
function completedRollbackEnvelope(cause) {
  return {name: 'ApplicationDatabaseError', code: 'QUERY_FAILED', operation: 'query', deferred: false, rollbackError: null, cause};
}

function envelopeError(message, {cause, ...fields}) {
  return Object.assign(new Error(message, {cause}), fields);
}

// A SQLite runtime whose transaction rejects the way `reject(original)` says instead of
// rethrowing the callback's error. This emulates Core's envelopes at the adapter's translation
// boundary only; it is NOT physical Core rollback, and the stand-in itself stays unwrapped.
function envelopingRuntime(reject) {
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
            seen.envelope = envelopeError(original.message, reject(original));
            throw seen.envelope;
          }
        },
      };
    },
  };
  return {runtime, seen};
}

test('SQL adapter preserves only its exact contract conflict after a completed rollback', async () => {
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
  const rejectAfterStagedWrite = (error) => (backend) => backend.transaction(async (tx) => {
    await tx.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 0});
    throw error();
  });
  const cases = [
    {thrown: 'StreamRevisionConflictError', contractConflict: true, run: staleAppend},
    {thrown: 'VersionConflictError', contractConflict: true, run: stalePutAfterStagedWrite},
    {thrown: 'VersionConflictError', contractConflict: true, run: staleDirectPut},
    {thrown: 'VersionConflictError', contractConflict: true, run: directPutExpectingAbsentRecord},
    // Neither an unrelated callback error nor a lookalike that merely carries the name leaves
    // the envelope, even after a completed rollback.
    {thrown: 'Error', contractConflict: false, run: rejectAfterStagedWrite(() => new Error('unrelated callback failure'))},
    {
      thrown: 'VersionConflictError',
      contractConflict: false,
      run: rejectAfterStagedWrite(() => Object.assign(new Error('lookalike'), {name: 'VersionConflictError'})),
    },
  ];
  // Negative controls (Bead lagrange-images-zl7n). The first seven differ from the
  // completed-rollback envelope in exactly one field, so each condition the adapter checks is
  // refuted on its own. The last two are the whole shapes Core `fdfeb23` builds for a failed
  // ROLLBACK and for a COMMIT that may have passed its commit point.
  const envelopes = {
    'completed rollback': {recoverable: true, reject: (original) => completedRollbackEnvelope(original)},
    'another error name': {reject: (original) => ({...completedRollbackEnvelope(original), name: 'Error'})},
    'outcome-unknown code': {reject: (original) => ({...completedRollbackEnvelope(original), code: 'TRANSACTION_OUTCOME_UNKNOWN'})},
    'commit operation': {reject: (original) => ({...completedRollbackEnvelope(original), operation: 'commit'})},
    'deferred': {reject: (original) => ({...completedRollbackEnvelope(original), deferred: true})},
    'rollback failure reported': {
      reject: (original) => ({...completedRollbackEnvelope(original), rollbackError: new Error('injected rollback failure')}),
    },
    'a different cause': {reject: (original) => completedRollbackEnvelope(new Error(original.message))},
    // The same class and the same fields, but not the instance the callback rejected with.
    'an equal copy as cause': {
      reject: (original) => completedRollbackEnvelope(Object.defineProperties(
        Object.create(Object.getPrototypeOf(original)), Object.getOwnPropertyDescriptors(original),
      )),
    },
    'Core failed rollback': {
      reject: (original) => ({
        ...completedRollbackEnvelope(envelopeError(original.message, completedRollbackEnvelope(original))),
        rollbackError: envelopeError('rollback broke', {...completedRollbackEnvelope(null), operation: 'rollback'}),
      }),
    },
    'Core uncertain commit': {
      reject: () => ({
        ...completedRollbackEnvelope(Object.freeze({code: null, message: 'transport lost', stage: null})),
        code: 'TRANSACTION_OUTCOME_UNKNOWN',
        operation: 'commit',
      }),
    },
  };
  for (const {thrown, contractConflict, run} of cases) {
    for (const [envelopeName, {recoverable = false, reject}] of Object.entries(envelopes)) {
      const {runtime, seen} = envelopingRuntime(reject);
      const backend = new LagrangeBackend({runtime});
      await backend.start();
      try {
        await backend.append('guarded-stream', {type: 'original'});
        const existing = await backend.put('guarded-records', 'existing', {value: 'original'}, {expectedVersion: 0});
        await assert.rejects(run(backend), (error) => {
          assert.equal(seen.original.name, thrown);
          assert.equal(error, contractConflict && recoverable ? seen.original : seen.envelope, `${thrown}, ${envelopeName}`);
          return true;
        });
        // SQLite actually rolled back in all cases. The synthetic envelopes only
        // verify that uncertain/failed rollback reports are NOT reclassified.
        assert.equal(await backend.get('guarded-records', 'uncommitted'), undefined);
        assert.deepEqual(await backend.get('guarded-records', 'existing'), existing);
        assert.equal(await backend.streamHead('guarded-stream'), 1);
      } finally {
        await backend.stop();
      }
    }
  }
});

test('SQL adapter reports an earlier failed statement, not a conflict the callback rejects with later', async () => {
  // Core dooms a transaction at its FIRST failure even when the callback catches it, and
  // rejects with that statement's error after the rollback; an exception the callback throws
  // afterwards appears nowhere in the rejection (Core architecture/application-database-sessions.md,
  // "Transaction state machine"). The statement failure below has every field of the
  // completed-rollback envelope, so only the identity of `cause` separates the two.
  for (const conflict of [
    () => new VersionConflictError({collection: 'guarded-records', key: 'existing', expectedVersion: 0, actualVersion: 1}),
    () => new StreamRevisionConflictError({stream: 'guarded-stream', expectedRevision: 0, actualRevision: 1}),
  ]) {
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
            let failInsert = true;
            let first = null;
            try {
              return await database.transaction((transaction) => work({
                async query(sql, params) {
                  if (first) throw first;
                  if (failInsert && sql.startsWith('INSERT')) {
                    first = envelopeError('Application database query failed', completedRollbackEnvelope(
                      Object.freeze({code: 'INJECTED_STORAGE_FAILURE', message: 'injected storage failure'}),
                    ));
                    statementFailure = first;
                    throw first;
                  }
                  return await transaction.query(sql, params);
                },
              }));
            } catch (error) {
              if (first) throw first;
              throw error;
            } finally {
              failInsert = false;
            }
          },
        };
      },
    };
    const backend = new LagrangeBackend({runtime});
    await backend.start();
    try {
      await assert.rejects(backend.transaction(async (tx) => {
        await assert.rejects(tx.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 0}));
        thrown = conflict();
        throw thrown;
      }), (error) => {
        assert.ok(statementFailure, 'the injected statement failure was reached');
        assert.equal(error, statementFailure, `${thrown.name}: the storage failure is what the caller receives`);
        assert.notEqual(error.cause, thrown);
        return true;
      });
    } finally {
      await backend.stop();
    }
  }
});

test('contract conflicts carry none of the fields Core reads from a callback error', () => {
  // By code reading of Core `fdfeb23` (Bead lagrange-images-zl7n), the envelope's code, operation
  // and deferred are taken from the callback error's own errorCode|code, operation and
  // deferRetry|deferred. A conflict class that gained one of them would stop arriving in the
  // completed-rollback envelope on real Core, and only the real lane would show it.
  for (const conflict of [
    new VersionConflictError({collection: 'c', key: 'k', expectedVersion: 0, actualVersion: 1}),
    new StreamRevisionConflictError({stream: 's', expectedRevision: 0, actualRevision: 1}),
  ]) {
    for (const field of ['errorCode', 'code', 'operation', 'deferRetry', 'deferred']) {
      assert.equal(field in conflict, false, `${conflict.name} carries ${field}`);
    }
  }
});

test('non-owning Lagrange attachment requires a caller-supplied runtime', () => {
  assert.throws(
    () => new LagrangeBackend({createEmbeddedLagrange() {}, ownsRuntime: false}),
    /ownsRuntime false requires an existing runtime/,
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
