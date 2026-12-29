import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {collectUnreachableImageRecords} from '../src/graph/reachability.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {records} from '../src/image/storage-layout.js';
import {migrateImageObjectsToShape} from '../src/object/migration.js';
import {addProjectMember, createProject} from '../src/project/working-state.js';
import {integerValue, objectRef} from '../src/value/index.js';
import {danglingReferences, heldTransactionBackend, historyDifferences, interleave, rawState} from './support/held-transaction-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Bead lagrange-images-inkr. A caller reads a record, builds a whole new record from what it read
// and writes it without stating the version it read, so a change another writer committed in
// between is replaced and both are told ok. Each case is a deterministic interleaving, run in both
// commit orders; whichever commits second must be refused, having written nothing, and the first
// writer's change must survive. Nothing may be run again.
//
// Not run here, by reading only: the class redefinition in src/language/smalltalk-class-builder.js
// (:1711 the class Behavior, :1731 its metaclass), which needs the Smalltalk standard image.

// This file holds the cases that hold on main. Not here: the stale migration and the two addProjectMember cases.
// Those cases are red until their own steps of ADR 0116. They are kept with the full set at
// commit 49225b8, and each lands with the step that makes it green.

const IMAGE = 'lost';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const CONFLICTS = new Set(['StreamRevisionConflictError', 'VersionConflictError']);
const shapeRef = (id) => objectRef(IMAGE, id);

async function withImage(create, body) {
  const inner = create();
  await inner.start();
  try {
    const backend = heldTransactionBackend(inner);
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'from', slots: [{id: 'n', name: 'n'}]});
    await images.putShape(IMAGE, {id: 'to', slots: [{id: 'n', name: 'n'}]});
    await images.putObject(IMAGE, {id: 'o', shape: shapeRef('from'), slots: {n: integerValue(1)}});
    await images.putObject(IMAGE, {id: 'root', shape: shapeRef('to'), slots: {n: integerValue(0)}});
    await images.setRoot(IMAGE, 'root');
    return await body({backend, images});
  } finally {
    await inner.stop();
  }
}

async function assertSecondRefused(outcome, {heldName, otherName, backend}) {
  assert.equal(outcome.heldReachedTransaction, true, `${heldName} settled before its transaction: ${outcome.held.error?.message}`);
  assert.equal(outcome.other.ok, true, `${otherName}, which committed first, was refused: ${outcome.other.error?.message}`);
  assert.equal(outcome.held.ok, false, `${heldName} committed second over a change it did not read, and was told ok`);
  assert.ok(CONFLICTS.has(outcome.held.error?.name), `${heldName} was refused with ${outcome.held.error?.name}: ${outcome.held.error?.message}`);
  assert.deepEqual(await rawState(backend, IMAGE), outcome.afterOther, `the refused ${heldName} changed stored state`);
}

// A raw stored integer is text, so it is compared as text.
const slotN = async (images, id) => String((await images.getRecord(IMAGE, id))?.slots?.n?.value);

for (const [backendName, create] of BACKENDS) {
  // src/object/migration.js:312. The migration rebuilds `o` on Shape `to` from what its plan read.
  const migrate = (images) => () => migrateImageObjectsToShape({images, imageId: IMAGE, fromShapeId: 'from', toShapeId: 'to'});
  const setN = async (images, n) => {
    const expectedVersion = (await images.getRecord(IMAGE, 'o'))._version;
    return () => images.putObject(IMAGE, {id: 'o', shape: shapeRef('from'), slots: {n: integerValue(n)}}, {expectedVersion});
  };

  test(`inkr ${backendName}: a versioned write of o, with migrateImageObjectsToShape committed between its read and its write`, async () => {
    await withImage(create, async ({backend, images}) => {
      const write = await setN(images, 42);
      const outcome = await interleave(backend, {imageId: IMAGE, held: write, other: migrate(images)});
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      assert.equal((await images.getRecord(IMAGE, 'o')).shape.objectId, 'to', 'the migration committed first was replaced');
      await assertSecondRefused(outcome, {heldName: 'the versioned write of o', otherName: 'migrateImageObjectsToShape', backend});
    });
  });

  // Before step S1 of proposed ADR 0116 the collector swept what its plan chose at the version it
  // read inside its transaction, so it swept a change it never saw; now it publishes at its plan's
  // frontier and versions. A change to o alone can make o reachable: metadata
  // {project: 'working-state'} makes an Object a root (src/graph/reachability.js:127-136).
  const collect = (images) => () => collectUnreachableImageRecords({images, imageId: IMAGE});
  const makeRoot = async (images) => {
    const expectedVersion = (await images.getRecord(IMAGE, 'o'))._version;
    return () => images.putObject(IMAGE, {id: 'o', shape: shapeRef('from'), slots: {n: integerValue(42)},
      metadata: {project: 'working-state'}}, {expectedVersion});
  };

  test(`inkr ${backendName}: collectUnreachableImageRecords, with a versioned write that makes o a root committed between its plan and its sweep`, async () => {
    await withImage(create, async ({backend, images}) => {
      const write = await makeRoot(images);
      const outcome = await interleave(backend, {imageId: IMAGE, held: collect(images), other: write, skip: 1});
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      assert.equal(await slotN(images, 'o'), '42', 'a record that became a root after the plan was swept');
      await assertSecondRefused(outcome, {heldName: 'collectUnreachableImageRecords', otherName: 'the versioned write that makes o a root', backend});
      assert.deepEqual(await danglingReferences(backend, IMAGE), []);
    });
  });

  test(`inkr ${backendName}: a versioned write that makes o a root, with collectUnreachableImageRecords committed between its read and its write`, async () => {
    await withImage(create, async ({backend, images}) => {
      const write = await makeRoot(images);
      const outcome = await interleave(backend, {imageId: IMAGE, held: write, other: collect(images)});
      assert.deepEqual(await historyDifferences(backend, IMAGE), []);
      assert.equal(await images.getRecord(IMAGE, 'o'), null, 'the sweep committed first was replaced');
      await assertSecondRefused(outcome, {heldName: 'the versioned write that makes o a root', otherName: 'collectUnreachableImageRecords', backend});
    });
  });

  // updateProjectWorkItem (step I4) is not here. The review of 856da75 found this file's version of
  // that case paused at the second read, which a repair can remove or turn into the read after the
  // write. The corrected case pauses after the first read, on branch
  // fix/project-work-item-update-one-read-20261221 (test/project-work-item-update-interleavings.test.js).

}
