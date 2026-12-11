import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {ImageService} from '../src/image/graph-image-service.js';
import {proveGuardedPublication} from './guarded-publication-scenario.js';
import {findSmalltalkKernel, installSmalltalkKernel} from '../src/language/smalltalk-kernel.js';
import {defineClass, ensureNamedClass} from '../src/language/smalltalk-class-builder.js';

export async function proveKernel(backend, mark = () => {}) {
  const images = new ImageService({backend});
  const createRecords = images.createRecords.bind(images);
  const batches = [];
  images.createRecords = async (imageId, inputs) => {
    const phase = batches.length + 1;
    mark('object-batch-starting', {phase, count: inputs.length});
    const stored = await createRecords(imageId, inputs);
    batches.push(stored.length);
    mark('object-batch-committed', {phase, count: stored.length});
    return stored;
  };
  await images.createImage({id: 'real-kernel'});
  mark('kernel-installing');
  await installSmalltalkKernel({images, imageId: 'real-kernel'});
  mark('kernel-installed');
  assert.deepEqual(batches, [22, 22]);
  const records = await images.listRecords('real-kernel');
  const events = await images.history('real-kernel');
  assert.equal(records.length, 52);
  assert.equal(events.length, 53, 'image.created plus 52 kernel record events');
  assert.ok(await findSmalltalkKernel({images, imageId: 'real-kernel'}));
  await installSmalltalkKernel({images, imageId: 'real-kernel'});
  assert.deepEqual(batches, [22, 22], 'reinstall publishes no batch');
  assert.deepEqual(await images.listRecords('real-kernel'), records);
  assert.deepEqual(await images.history('real-kernel'), events);
  mark('kernel-reused');
  mark('class-installing');
  const namedClass = await defineClass({images, imageId: 'real-kernel', name: 'RealPair'});
  assert.deepEqual(batches, [22, 22, 2, 2]);
  const classIds = [
    'smalltalk/metaclass/RealPair/methods', 'smalltalk/metaclass/RealPair',
    'smalltalk/class/RealPair/methods', 'smalltalk/class/RealPair',
  ];
  const classRecords = await images.listRecords('real-kernel');
  const classEvents = await images.history('real-kernel');
  assert.deepEqual(
    classEvents.filter((event) => classIds.includes(event.object?.id)).map((event) => event.object.id),
    classIds,
  );
  for (const id of classIds) assert.equal((await images.getObject('real-kernel', id))._version, 1);
  mark('class-installed');
  assert.deepEqual(
    await ensureNamedClass({images, imageId: 'real-kernel', name: 'RealPair'}), namedClass,
  );
  assert.deepEqual(batches, [22, 22, 2, 2], 'class rediscovery publishes no pair');
  assert.deepEqual(await images.listRecords('real-kernel'), classRecords);
  assert.deepEqual(await images.history('real-kernel'), classEvents);
  mark('class-reused');
  return {records: classRecords, events: classEvents};
}

export async function assertKernelResult(backend, expected) {
  const images = new ImageService({backend});
  assert.deepEqual(await images.listRecords('real-kernel'), expected.records);
  assert.deepEqual(await images.history('real-kernel'), expected.events);
}

export async function proveTransaction(backend) {
  await backend.transaction(async (transaction) => {
    const stored = await transaction.put(
      'things',
      'one',
      {value: 'committed'},
      {expectedVersion: 0},
    );
    await transaction.append('events', {
      type: 'thing.created',
      version: stored._version,
    });
  });
  await assertTransactionResult(backend);
  await proveGuardedPublication(backend);
  return {versionConflicts: await observeVersionConflicts(backend)};
}

// Bead lagrange-images-btel, step 1: OBSERVE, as data, what a caller receives when the adapter's
// own VersionConflictError is thrown inside its transaction. This records; it asserts nothing.
const OBSERVED = 'version-conflict-observation';

function ownField(error, field) {
  return error !== null && typeof error === 'object' && Object.hasOwn(error, field) ? error[field] : '(absent)';
}

function summarizeError(value) {
  if (value === null || value === '(absent)') return value;
  return {name: value?.name ?? null, code: value?.code ?? null, message: String(value?.message).slice(0, 200)};
}

async function observeRejection(backend, operation, keys) {
  const read = async () => {
    const values = [];
    for (const key of keys) values.push(await backend.get(OBSERVED, key));
    return values;
  };
  const before = await read();
  // Capture the exact instance the transaction callback rejects with, for every path that
  // reaches the adapter's transaction (backend.put delegates to this.transaction).
  const original = backend.transaction;
  let thrown;
  backend.transaction = (work) => original.call(backend, async (transaction) => {
    try {
      return await work(transaction);
    } catch (error) {
      thrown = error;
      throw error;
    }
  });
  let rejected = false;
  let rejection;
  try {
    await operation();
  } catch (error) {
    rejected = true;
    rejection = error;
  } finally {
    backend.transaction = original;
  }
  return {
    rejected,
    name: rejected ? rejection?.name ?? null : null,
    code: ownField(rejection, 'code'),
    operation: ownField(rejection, 'operation'),
    deferred: ownField(rejection, 'deferred'),
    rollbackError: summarizeError(ownField(rejection, 'rollbackError')),
    thrownName: thrown?.name ?? null,
    rejectionIsThrown: rejected && thrown !== undefined && rejection === thrown,
    causeIsThrown: rejected && thrown !== undefined && rejection?.cause === thrown,
    recordUnchanged: isDeepStrictEqual(await read(), before),
  };
}

export async function observeVersionConflicts(backend) {
  const original = await backend.put(OBSERVED, 'existing', {value: 'original'}, {expectedVersion: 0});
  return {
    existingRecord: await observeRejection(backend,
      () => backend.put(OBSERVED, 'existing', {value: 'stale'}, {expectedVersion: 0}), ['existing']),
    absentRecord: await observeRejection(backend,
      () => backend.put(OBSERVED, 'absent', {value: 'stale'}, {expectedVersion: 1}), ['absent']),
    callerTransaction: await observeRejection(backend, () => backend.transaction(async (transaction) => {
      await transaction.put(OBSERVED, 'staged', {value: 'staged'}, {expectedVersion: 0});
      await transaction.put(OBSERVED, 'existing', {value: 'stale'}, {expectedVersion: original._version + 1});
    }), ['existing', 'staged']),
    arbitraryCallbackError: await observeRejection(backend, () => backend.transaction(async (transaction) => {
      await transaction.put(OBSERVED, 'arbitrary', {value: 'staged'}, {expectedVersion: 0});
      throw new Error('observed arbitrary callback failure');
    }), ['arbitrary']),
  };
}

export async function assertTransactionResult(backend) {
  assert.deepEqual(
    await backend.get('things', 'one'),
    {value: 'committed', _version: 1},
  );
  assert.deepEqual(
    await backend.readStream('events'),
    [{type: 'thing.created', version: 1, revision: 1}],
  );
}
