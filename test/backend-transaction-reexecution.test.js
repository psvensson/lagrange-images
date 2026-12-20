import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MockBackend} from '../src/backend/index.js';
import {PlacementPolicy} from '../src/graph/index.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {history, records} from '../src/image/storage-layout.js';
import {integerValue, objectRef} from '../src/value/index.js';

// ADR 0105. A backend may run a transaction callback again after an attempt that left nothing
// behind, so every callback in src/ must be safe to run again: it writes only through its scoped
// transaction, takes every outside input from before the call, and builds its result afresh.
// Here every callback of one scenario runs twice, the first time into a discarded transaction,
// and the stored state, history and answers must equal those of running each once. The clock moves
// on between the two runs, so a callback that reads it is seen.

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const DISCARDED = Symbol('discarded attempt');

// The src/ line a `transaction()` call was made from, as `graph/placement.js:1095`.
function callSite() {
  const frame = new Error().stack.split('\n')
    .find((line) => line.includes('/src/') && !line.includes('/src/backend/'));
  const match = /\/src\/([^:)]+):(\d+):\d+/.exec(frame ?? '');
  return match ? `${match[1]}:${match[2]}` : 'outside src/';
}

let seconds = 0;
const clock = () => new Date(Date.UTC(2026, 11, 20) + seconds * 1_000);

class CountingBackend extends MockBackend {
  sites = new Set();

  async transaction(work) {
    this.sites.add(callSite());
    try {
      return await super.transaction(work);
    } finally {
      seconds += 1;
    }
  }
}

class RerunningBackend extends MockBackend {
  sites = new Set();
  // What another writer commits between the two runs, once.
  between = null;

  async transaction(work) {
    this.sites.add(callSite());
    const aborted = await super.transaction(async (transaction) => {
      await work(transaction);
      throw DISCARDED;
    }).then(() => null, (error) => error);
    seconds += 1;
    if (aborted !== DISCARDED) throw aborted;
    const {between} = this;
    this.between = null;
    await between?.((other) => super.transaction(other));
    return await super.transaction(work);
  }
}

const IMAGE = 'app';
const ref = (id) => objectRef(IMAGE, id);
const counter = (id, n) => ({kind: 'object', id, shape: ref('shape'), slots: {n: integerValue(n)}});

async function scenario(Backend) {
  seconds = 0;
  const backends = {a: new Backend(), b: new Backend(), c: new Backend()};
  for (const backend of Object.values(backends)) await backend.start();
  const answers = [];
  const step = async (work) => { answers.push(structuredClone(await work())); };
  try {
    const images = new ImageService({backend: backends.b, clock});
    await step(() => images.createImage({id: IMAGE}));
    await step(() => images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}]}));
    await step(() => images.putObject(IMAGE, counter('one', 1)));
    await step(() => images.putObjects(IMAGE, [counter('two', 2), counter('three', 3)]));
    await step(() => images.createRecords(IMAGE, [counter('four', 4), counter('five', 5)]));
    await step(async () => images.createRecordsAtFrontier(IMAGE, [counter('six', 6)], await images.frontier(IMAGE)));
    await step(async () => images.publishRecordChangesAtFrontier(IMAGE, [
      {update: counter('one', 10), expectedVersion: 1},
      {insert: counter('seven', 7)},
      {remove: 'two', expectedVersion: 1},
    ], await images.frontier(IMAGE)));
    await step(() => images.sweepRecords(IMAGE, ['three']));

    // Two further nodes: relocation, a marker on a third node, a write to a remote record, and
    // the repair of a relocation that was interrupted after its first transaction.
    const nodes = {
      b: images,
      a: new ImageService({backend: backends.a, clock}),
      c: new ImageService({backend: backends.c, clock}),
    };
    const placement = new PlacementPolicy({nodes, clock});
    await step(() => placement.relocateObject({ref: ref('four'), fromNode: 'b', toNode: 'a'}));
    await step(() => images.putObject(IMAGE, counter('four', 40)));
    await step(() => placement.relocateObject({ref: ref('four'), fromNode: 'a', toNode: 'c'}));
    const {_version, ...duplicate} = await backends.b.get(records(IMAGE), 'five');
    assert.equal(_version, 1);
    await backends.a.put(records(IMAGE), 'five', duplicate, {expectedVersion: 0});
    await step(() => placement.reconcileInterruptedRelocations({refs: [ref('five')]}));
    return {
      answers,
      state: Object.fromEntries(Object.entries(backends).map(([name, {collections, streams}]) => [name, {collections, streams}])),
      sites: new Set(Object.values(backends).flatMap(({sites}) => [...sites])),
    };
  } finally {
    for (const backend of Object.values(backends)) await backend.stop();
  }
}

// Every `.transaction(` call in src/ outside the backends themselves, comments left out.
async function transactionCallSites() {
  const sites = new Set();
  for (const entry of await readdir(SRC, {recursive: true, withFileTypes: true})) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    const path = `${entry.parentPath}${sep}${entry.name}`;
    const name = relative(SRC, path).split(sep).join('/');
    if (name.startsWith('backend/')) continue;
    for (const [index, line] of (await readFile(path, 'utf8')).split('\n').entries()) {
      if (/\.transaction\s*\(/.test(line) && !/^\s*(\/\/|\*)/.test(line)) sites.add(`${name}:${index + 1}`);
    }
  }
  return sites;
}

test('running every transaction callback of src/ twice leaves exactly what running it once leaves', async () => {
  const once = await scenario(CountingBackend);
  const twice = await scenario(RerunningBackend);
  assert.deepEqual(twice.answers, once.answers);
  assert.deepEqual(twice.state, once.state);

  // No call site is left out: a new one fails here until the scenario runs it twice too.
  const declared = await transactionCallSites();
  assert.ok(declared.size >= 8, `the scan of src/ found only ${[...declared]}`);
  assert.deepEqual([...twice.sites].sort(), [...declared].sort());
});

test('a publication at a frontier is refused when another writer commits between its two runs', async () => {
  const backend = new RerunningBackend();
  await backend.start();
  try {
    const images = new ImageService({backend, clock});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
    for (const publish of [
      (frontier) => images.createRecordsAtFrontier(IMAGE, [counter('one', 1)], frontier),
      (frontier) => images.publishRecordChangesAtFrontier(IMAGE, [{insert: counter('one', 1)}], frontier),
    ]) {
      const frontier = await images.frontier(IMAGE);
      backend.between = (commit) => commit((tx) => tx.append(history(IMAGE), {type: 'another.writer'}));
      const error = await publish(frontier).then(() => null, (thrown) => thrown);
      assert.equal(backend.between, null, 'the other writer committed');
      // A run that looked the frontier up again would have published over a history its caller
      // never saw.
      assert.equal(error?.name, 'StreamRevisionConflictError', error?.message);
      assert.equal(await images.getObject(IMAGE, 'one'), null);
      assert.equal(await images.frontier(IMAGE), frontier + 1);
    }
  } finally {
    await backend.stop();
  }
});
