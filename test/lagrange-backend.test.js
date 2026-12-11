import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LAGRANGE_IMAGE_TABLES,
  LagrangeBackend,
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

test('SQL adapter preserves only its exact contract conflict after a completed rollback', async () => {
  // Emulate the public application-database error envelope real Core returns for a rejected
  // transaction callback (ADR 0032 amendments) on the SQLite adapter. This tests the adapter's
  // error translation, NOT physical Core rollback.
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
    {thrown: 'StreamRevisionConflictError', recovered: true, run: staleAppend},
    {thrown: 'VersionConflictError', recovered: true, run: stalePutAfterStagedWrite},
    {thrown: 'VersionConflictError', recovered: true, run: staleDirectPut},
    {thrown: 'VersionConflictError', recovered: true, run: directPutExpectingAbsentRecord},
    // Neither an unrelated callback error nor a lookalike that merely carries the name leaves
    // the envelope, even after a completed rollback.
    {thrown: 'Error', recovered: false, run: rejectAfterStagedWrite(() => new Error('unrelated callback failure'))},
    {
      thrown: 'VersionConflictError',
      recovered: false,
      run: rejectAfterStagedWrite(() => Object.assign(new Error('lookalike'), {name: 'VersionConflictError'})),
    },
  ];
  for (const {thrown, recovered, run} of cases) {
    for (const disposition of ['rolled-back', 'rollback-failed', 'different-cause', 'unknown-outcome']) {
      const sqlite = createSqliteApplicationRuntime();
      let envelope;
      let original;
      const runtime = {
        ...sqlite,
        openApplicationDatabase(...args) {
          const database = sqlite.openApplicationDatabase(...args);
          return {
            ...database,
            async transaction(work) {
              try {
                return await database.transaction(work);
              } catch (cause) {
                original = cause;
                envelope = Object.assign(new Error(cause.message, {
                  cause: disposition === 'different-cause' ? new Error(cause.message) : cause,
                }), {
                  name: 'ApplicationDatabaseError',
                  code: disposition === 'unknown-outcome' ? 'COMMIT_OUTCOME_UNKNOWN' : 'QUERY_FAILED',
                  operation: 'query',
                  deferred: false,
                  rollbackError: disposition === 'rollback-failed' ? new Error('injected rollback failure envelope') : null,
                });
                throw envelope;
              }
            },
          };
        },
      };
      const backend = new LagrangeBackend({runtime});
      await backend.start();
      try {
        await backend.append('guarded-stream', {type: 'original'});
        const existing = await backend.put('guarded-records', 'existing', {value: 'original'}, {expectedVersion: 0});
        await assert.rejects(run(backend), (error) => {
          assert.equal(original.name, thrown);
          assert.equal(error, recovered && disposition === 'rolled-back' ? original : envelope, `${thrown} ${disposition}`);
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
