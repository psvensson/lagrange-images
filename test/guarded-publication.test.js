import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {MockBackend, LagrangeBackend} from '../src/backend/index.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {objectRef, integerValue} from '../src/value/index.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';
import {proveGuardedPublication} from '../fixtures/guarded-publication-scenario.js';

async function withBackend(create, body) {
  const backend = create();
  await backend.start();
  try {
    await body(backend);
  } finally {
    await backend.stop();
  }
}

for (const [name, create] of [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
]) {
  test(`${name}: conditional append owns the expected stream revision and aborts earlier writes`, async () => {
    await withBackend(create, async (backend) => {
      const first = await backend.transaction((tx) => tx.appendAtRevision('guarded-stream', 0, {type: 'first'}));
      assert.equal(first.revision, 1);
      const before = await backend.readStream('guarded-stream');
      await assert.rejects(backend.transaction(async (tx) => {
        await tx.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 0});
        await tx.appendAtRevision('guarded-stream', 1, {type: 'staged'});
        await tx.appendAtRevision('guarded-stream', 1, {type: 'stale'});
      }), (error) => error.name === 'StreamRevisionConflictError');
      assert.equal(await backend.get('guarded-records', 'uncommitted'), undefined);
      assert.deepEqual(await backend.readStream('guarded-stream'), before);
      assert.equal(await backend.streamHead('guarded-stream'), 1);
      for (const bad of [undefined, null, -1, 1.5, '1', Infinity, Number.MAX_SAFE_INTEGER]) {
        await assert.rejects(backend.transaction((tx) => tx.appendAtRevision('guarded-stream', bad, {type: 'invalid'})), /revision/i);
      }
      assert.deepEqual(await backend.readStream('guarded-stream'), before);
      const second = await backend.transaction((tx) => tx.appendAtRevision('guarded-stream', 1, {type: 'second'}));
      assert.equal(second.revision, 2);
      assert.equal((await backend.append('guarded-stream', {type: 'ordinary'})).revision, 3);
    });
  });
  test(`${name}: a stale target frontier refuses an atomic graph batch at publication`, async () => {
    await withBackend(create, async (backend) => {
      assert.deepEqual(await proveGuardedPublication(backend), {staleRefused: true, exactHistoryAdvance: 2});
    });
  });
}

test('guarded creation refuses an adapter without conditional append before writing', async () => {
  await withBackend(() => new MockBackend(), async (backend) => {
    const images = new ImageService({backend});
    await images.createImage({id: 'local'});
    const before = await images.frontier('local');
    const original = backend.transaction;
    backend.transaction = (work) => original.call(backend, (tx) => {
      const {appendAtRevision: omitted, ...ordinary} = tx;
      return work(ordinary);
    });
    try {
      await assert.rejects(
        images.createRecordsAtFrontier('local', [{kind: 'shape', id: 'refused', slots: []}], before),
        /conditional append/i,
      );
    } finally {
      backend.transaction = original;
    }
    assert.equal(await images.getShape('local', 'refused'), null);
    assert.equal(await images.frontier('local'), before);
  });
});

test('guarded creation is explicitly image-local, requires a valid observation and never falls back', async () => {
  await withBackend(() => new MockBackend(), async (backend) => {
    const images = new ImageService({backend});
    await images.createImage({id: 'local'});
    await images.createImage({id: 'other'});
    await images.putShape('other', {id: 'foreign-shape', slots: [{id: 'n', name: 'n'}]});
    const before = await images.frontier('local');
    const batch = [{kind: 'shape', id: 'refused', slots: []}];
    for (const bad of [undefined, null, -1, 1.5, '1', Infinity, Number.MAX_SAFE_INTEGER]) {
      await assert.rejects(images.createRecordsAtFrontier('local', batch, bad), /revision|frontier/i);
    }
    await assert.rejects(images.createRecordsAtFrontier('local', [{
      kind: 'object', id: 'foreign-edge', shape: objectRef('other', 'foreign-shape'), slots: {n: integerValue(1)},
    }], before), /cross-Image/);
    const peer = new MockBackend();
    await peer.start();
    try {
      images.locator.registerPeer('peer', peer);
      await assert.rejects(images.createRecordsAtFrontier('local', batch, before), /local Image/);
    } finally {
      images.locator.unregisterPeer('peer');
      await peer.stop();
    }
    assert.equal(await images.frontier('local'), before);
    assert.equal(await images.getShape('local', 'refused'), null);
    assert.equal(await images.getObject('local', 'foreign-edge'), null);
    // The existing ordinary batch remains available with its original contract.
    assert.equal((await images.createRecords('local', batch)).length, 1);
    assert.equal(await images.frontier('local'), before + 1);
  });
});

test('SQL adapter preserves only its exact conditional-append conflict after successful rollback', async () => {
  // Emulate the documented public application-database error envelope on the
  // SQLite adapter. This tests error translation, NOT physical Core rollback.
  for (const disposition of ['rolled-back', 'rollback-failed', 'different-cause', 'unknown-outcome']) {
    const sqlite = createSqliteApplicationRuntime();
    let envelope;
    let originalConflict;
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
              originalConflict = cause;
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
    await withBackend(() => new LagrangeBackend({runtime}), async (backend) => {
      await backend.append('guarded-stream', {type: 'original'});
      await assert.rejects(backend.transaction(async (tx) => {
        await tx.put('guarded-records', 'uncommitted', {value: 7}, {expectedVersion: 0});
        await tx.appendAtRevision('guarded-stream', 0, {type: 'stale'});
      }), (error) => {
        assert.equal(originalConflict.name, 'StreamRevisionConflictError');
        assert.equal(error, disposition === 'rolled-back' ? originalConflict : envelope);
        return true;
      });
      // SQLite actually rolled back in all cases. The synthetic envelopes only
      // verify that uncertain/failed rollback reports are NOT reclassified.
      assert.equal(await backend.get('guarded-records', 'uncommitted'), undefined);
      assert.equal(await backend.streamHead('guarded-stream'), 1);
    });
  }
});
