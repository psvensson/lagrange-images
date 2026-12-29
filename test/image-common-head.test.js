import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir, readFile} from 'node:fs/promises';
import {relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {collectUnreachableImageRecords} from '../src/graph/reachability.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {IMAGE_COLLECTION, history, records} from '../src/image/storage-layout.js';
import {integerValue, objectRef, textValue} from '../src/value/index.js';
import {historyDifferences} from './support/held-transaction-backend.js';
import {recordingBackend} from './support/recording-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Proposed ADR 0119, bead lagrange-images-78l3: the common-head condition. A decision made under
// an Image's history head covers a concurrent change only if THAT change advances the same head in
// the transaction that makes it. So every mutation of one local Image, whichever operation makes
// it, must advance `history(image)` in its own transaction, once for each record it stores.
// Advancing the head in a later transaction repairs nothing: a decision made in between was made
// without it.

const IMAGE = 'common';
const H = history(IMAGE);
const R = records(IMAGE);
const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const ref = (id) => objectRef(IMAGE, id);
const object = (id, n = 1) => ({kind: 'object', id, shape: ref('shape'), slots: {n: integerValue(n)}});

// Every operation that changes the Image, as the kinds the guidance names: creation, root changes,
// ordinary writes, batches, mixed publication, direct sweep and the collector.
const MUTATIONS = {
  'createImage (creation)': {imageId: 'created', run: (images) => images.createImage({id: 'created'})},
  'setRoot (root change)': {run: (images) => images.setRoot(IMAGE, 'a')},
  'putShape': {run: (images) => images.putShape(IMAGE, {id: 's3', slots: []})},
  'putObject, a new record': {run: (images) => images.putObject(IMAGE, object('x'))},
  'putObject, an update at a stated version': {run: (images) => images.putObject(IMAGE, object('a', 2), {expectedVersion: 1})},
  'putCodeArtifact': {run: (images) => images.putCodeArtifact(IMAGE, {id: 'c', languageId: 'test-language', representation: 'source', content: textValue('x')})},
  'putLexicalEnvironment': {run: (images) => images.putLexicalEnvironment(IMAGE, {id: 'e', bindings: {}})},
  'putObjects (batch)': {run: (images) => images.putObjects(IMAGE, [object('p1'), object('p2')])},
  'createRecords (batch)': {run: (images) => images.createRecords(IMAGE, [object('q1'), object('q2'), {kind: 'shape', id: 's4', slots: []}])},
  'createRecordsAtFrontier (guarded batch)': {run: async (images) => images.createRecordsAtFrontier(IMAGE, [object('g1'), object('g2')], await images.frontier(IMAGE))},
  'publishRecordChangesAtFrontier (mixed publication)': {run: async (images) => images.publishRecordChangesAtFrontier(IMAGE, [
    {insert: object('m1')},
    {update: object('a', 3), expectedVersion: 1},
    {remove: 'b', expectedVersion: 1, reason: 'test'},
  ], await images.frontier(IMAGE))},
  'sweepRecords (direct sweep)': {run: (images) => images.sweepRecords(IMAGE, ['a', 'b'])},
  'collectUnreachableImageRecords (collector)': {run: (images) => collectUnreachableImageRecords({images, imageId: IMAGE})},
};

for (const [backendName, create] of BACKENDS) {
  for (const [name, {run, imageId = IMAGE}] of Object.entries(MUTATIONS)) {
    // Tells apart: a mutation that stores a record and appends its event in another transaction,
    // or outside one, or not at all (the forwarding-marker repair pinned below).
    test(`${backendName}: ${name} advances the Image's history head in the transaction that stores each record`, async () => {
      const inner = create();
      await inner.start();
      try {
        const backend = recordingBackend(inner);
        const images = new ImageService({backend});
        await images.createImage({id: IMAGE});
        await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
        for (const id of ['r0', 'a', 'b']) await images.putObject(IMAGE, object(id));
        await images.setRoot(IMAGE, 'r0');

        const stream = history(imageId);
        const headBefore = await inner.streamHead(stream);
        const from = backend.log.length;
        await run(images);
        const entries = backend.log.slice(from);
        const mutates = ({op, target, key}) => op === 'put'
          && (target === records(imageId) || (target === IMAGE_COLLECTION && key === imageId));
        const advances = ({op, target}) => target === stream && ['append', 'appendAtRevision', 'appendAfter:stored'].includes(op);
        assert.deepEqual(entries.filter((entry) => entry.scope === 'backend' && (mutates(entry) || /^append/.test(entry.op))), [],
          'a record or an event was written outside a transaction');
        let stored = 0;
        for (const tx of new Set(entries.filter(({scope}) => scope === 'tx').map((entry) => entry.tx))) {
          const mine = entries.filter((entry) => entry.scope === 'tx' && entry.tx === tx);
          const puts = mine.filter(mutates).length;
          assert.equal(mine.filter(advances).length, puts,
            `transaction ${tx} stored ${puts} records and advanced the head ${mine.filter(advances).length} times`);
          if (puts > 0) {
            assert.equal(mine.at(-1).committed, true);
            const firstAdvance = mine.findIndex(({op, target}) => target === stream && ['append', 'appendAtRevision', 'appendAfter'].includes(op));
            assert.ok(firstAdvance > -1, 'the transaction that stores a record is the one that advances the head');
          }
          stored += puts;
        }
        assert.ok(stored > 0, 'the operation stored something');
        assert.equal(await inner.streamHead(stream), headBefore + stored, 'the head moved once for each record stored');
        if (imageId === IMAGE) assert.deepEqual(await historyDifferences(inner, IMAGE), []);
      } finally {
        await inner.stop();
      }
    });
  }
}

// Every place in src/ that issues a backend write, outside the backends themselves. A new one
// fails here until it is shown to advance the Image's head in the same transaction, or is named
// below as outside what the head covers.
test('src/ writes records and events in these places only, and one of them stores a record with no event', async () => {
  const found = [];
  for (const entry of await readdir(SRC, {recursive: true, withFileTypes: true})) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    const path = `${entry.parentPath}${sep}${entry.name}`;
    const name = relative(SRC, path).split(sep).join('/');
    if (name.startsWith('backend/') || name.startsWith('wasm/')) continue;
    for (const line of (await readFile(path, 'utf8')).split('\n')) {
      if (/^\s*(\/\/|\*)/.test(line)) continue;
      if (/\b(transaction|backend|candidate|txCandidate)\.(put|append|appendAtRevision|appendAfter)\(/.test(line)) found.push(`${name}: ${line.trim()}`);
    }
  }
  assert.deepEqual(found.sort(), [
    // GraphImageService. Under the head: the first operation of the transaction takes it.
    'image/graph-image-service.js: await transaction.appendAfter(stream, async () => {',
    'image/graph-image-service.js: for (const event of staged.events.slice(1)) await transaction.appendAfter(stream, () => event);',
    'image/graph-image-service.js: const stored = await transaction.put(collection, key, value, {expectedVersion});',
    'image/graph-image-service.js: results.push(await transaction.put(records(imageId), value.id, value, {expectedVersion}));',
    'image/graph-image-service.js: const saved = await transaction.put(records(imageId), id, sweepTombstone(imageId, id, current, {reason, at}), {',
    // GraphImageService. At a stated frontier: its own conditional protocol (ADR 0109, ADR 0105).
    'image/graph-image-service.js: const stored = await transaction.put(records(imageId), value.id, value, {expectedVersion});',
    'image/graph-image-service.js: await transaction.appendAtRevision(history(imageId), expectedFrontier + results.length, event(stored));',
    // A snapshot is not a record of the Image: no write decides from it and no collector reads it.
    'image/graph-image-service.js: return await this.backend.put(snapshots(imageId), id, data, {expectedVersion: 0});',
    // PEER TOPOLOGY, outside what the head covers (one Image on one backend): a write to a record
    // on another backend, and relocation. Each pairs its put with an append in one transaction of
    // the backend it writes, in today's order (the append reads the head).
    'graph/remote-resolution.js: const stored = await transaction.put(records(ref.imageId), ref.objectId, value, {expectedVersion});',
    'graph/remote-resolution.js: await transaction.append(stream, event(stored));',
    'graph/placement.js: const savedTombstone = await transaction.put(records(imgId), objId, tombstone, {',
    'graph/placement.js: await transaction.append(history(imgId), {',
    'graph/placement.js: const saved = await transaction.put(records(ref.imageId), ref.objectId, candidate, {',
    'graph/placement.js: await transaction.append(',
    'graph/placement.js: const savedTombstone = await transaction.put(records(ref.imageId), ref.objectId, tombstone, {',
    'graph/placement.js: await transaction.append(history(ref.imageId), {',
    // The repair of a forwarding marker on a third node (placement.js, the loop after a
    // relocation): a put with NO append. It changes a stored record without moving any head, so
    // nothing decided under a head sees it. Not covered; peer topology is refused by the capture
    // and by every operation at a frontier.
    'graph/placement.js: await transaction.put(',
  ].sort());
});
