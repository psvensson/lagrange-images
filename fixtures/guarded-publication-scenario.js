import assert from 'node:assert/strict';
import {ImageService} from '../src/image/graph-image-service.js';
import {integerValue, objectRef} from '../src/value/index.js';

// One witness shared by MockBackend, the SQLite-backed SQL adapter and the
// existing real Lagrange transaction scenario. The mutation is deliberately
// injected at transaction entry, AFTER the batch's structural/edge preparation.
// An outside-transaction frontier check cannot pass this witness.
export async function proveGuardedPublication(backend) {
  const images = new ImageService({backend});
  const imageId = 'guarded-publication';
  const shape = objectRef(imageId, 'shared-shape');
  await images.createImage({id: imageId});
  await images.putShape(imageId, {id: shape.objectId, slots: [{id: 'n', name: 'n'}]});
  await images.putObject(imageId, {id: 'dependency', shape, slots: {n: integerValue(7)}});
  const observed = await images.frontier(imageId);
  const dependency = await images.getObject(imageId, 'dependency');
  assert.deepEqual(dependency.slots.n, integerValue(7));
  const inputs = ['candidate-a', 'candidate-b'].map((id) => ({
    kind: 'object', id, shape, slots: {n: objectRef(imageId, 'dependency')},
  }));

  const original = backend.transaction;
  let intervened = false;
  backend.transaction = async function (work) {
    if (!intervened) {
      intervened = true;
      await images.putObject(imageId, {
        id: dependency.id, shape, slots: {n: integerValue(8)},
      }, {expectedVersion: dependency._version});
    }
    return await original.call(backend, work);
  };
  try {
    await assert.rejects(
      async () => images.createRecordsAtFrontier(imageId, inputs, observed),
      (error) => error.name === 'StreamRevisionConflictError',
      'a stale approved frontier must refuse publication, not refresh the approval',
    );
  } finally {
    backend.transaction = original;
  }
  assert.equal(intervened, true, 'the competing ordinary write really occurred');
  assert.equal(await images.frontier(imageId), observed + 1);
  assert.deepEqual((await images.getObject(imageId, 'dependency')).slots.n, integerValue(8));
  for (const {id} of inputs) assert.equal(await images.getObject(imageId, id), null);
  const historyAfterRefusal = await images.history(imageId);
  assert.equal(historyAfterRefusal.length, observed + 1, 'no partial publication event');
  assert.equal(historyAfterRefusal.at(-1).objectId, 'dependency');

  // A new explicit observation is a new decision, never an automatic retry.
  const current = await images.frontier(imageId);
  const stored = await images.createRecordsAtFrontier(imageId, inputs, current);
  assert.equal(stored.length, 2);
  assert.equal(await images.frontier(imageId), current + 2);
  for (const [index, {id}] of inputs.entries()) {
    assert.equal(stored[index]._version, 1);
    assert.deepEqual(await images.getObject(imageId, id), stored[index]);
  }
  const events = await images.history(imageId);
  assert.deepEqual(events.slice(0, historyAfterRefusal.length), historyAfterRefusal);
  assert.deepEqual(events.slice(-2).map(({type, objectId, revision}) => ({type, objectId, revision})),
    inputs.map(({id}, i) => ({type: 'object.put', objectId: id, revision: current + i + 1})));
  return {staleRefused: true, exactHistoryAdvance: 2};
}
