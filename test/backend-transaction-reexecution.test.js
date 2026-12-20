import './ensure-node-crypto.test-helper.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {MockBackend} from '../src/backend/index.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {history} from '../src/image/storage-layout.js';
import {getDefaultCryptoProvider, setDefaultCryptoProvider} from '../src/support/default-crypto.js';
import {integerValue, objectRef, textValue} from '../src/value/index.js';

// ADR 0105. A backend may run a transaction again when its caller declares `preconditionsStated`.
// Such a callback writes only through its scoped transaction, takes every outside input from
// before the call, and builds its result afresh. Here each one runs twice, the first time into a
// discarded transaction, with the clock moved on in between, and the stored state, history and
// answers must equal those of running it once.

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const DISCARDED = Symbol('discarded attempt');
const IMAGE = 'app';

let seconds = 0;
const clock = () => new Date(Date.UTC(2026, 11, 20) + seconds * 1_000);

class DeclaredBackend extends MockBackend {
  declared = 0;
  rerun = false;
  // What another writer commits between the two runs, once.
  between = null;

  async transaction(work, options = {}) {
    if (options.preconditionsStated !== true) return await super.transaction(work);
    this.declared += 1;
    if (this.rerun) {
      const aborted = await super.transaction(async (transaction) => {
        await work(transaction);
        throw DISCARDED;
      }).then(() => null, (error) => error);
      if (aborted !== DISCARDED) throw aborted;
    }
    seconds += 1;
    const {between} = this;
    this.between = null;
    await between?.((other) => super.transaction(other));
    return await super.transaction(work);
  }
}

const object = (id, value) => ({kind: 'object', id, shape: objectRef(IMAGE, 'shape'), slots: {n: value}});

async function withImage(rerun, body) {
  seconds = 0;
  const backend = new DeclaredBackend();
  await backend.start();
  try {
    const images = new ImageService({backend, clock});
    await images.createImage({id: IMAGE});
    await images.putShape(IMAGE, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
    backend.rerun = rerun;
    return await body({backend, images, frontier: await images.frontier(IMAGE)});
  } finally {
    await backend.stop();
  }
}

const create = (images, frontier) => images.createRecordsAtFrontier(IMAGE, [
  object('one', integerValue(1)),
  object('two', objectRef(IMAGE, 'one')),
  {kind: 'code-artifact', languageId: 'text', representation: 'source', content: textValue('x')},
], frontier);

test('the only declaration in src/ is that of the guarded creation batch', async () => {
  // A new one fails here until it is reviewed against ADR 0105 and run twice below.
  const found = [];
  for (const entry of await readdir(SRC, {recursive: true, withFileTypes: true})) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
    const path = `${entry.parentPath}${sep}${entry.name}`;
    const name = relative(SRC, path).split(sep).join('/');
    if (name.startsWith('backend/')) continue;
    for (const line of (await readFile(path, 'utf8')).split('\n')) {
      if (/^\s*(\/\/|\*)/.test(line)) continue;
      if (/preconditionsStated|closedAtFrontier:/.test(line)) found.push(`${name}: ${line.trim()}`);
    }
  }
  assert.deepEqual(found, [
    'image/graph-image-service.js: }, {preconditionsStated: expectedFrontier !== undefined && closedAtFrontier !== null});',
    'image/graph-image-service.js: closedAtFrontier: guarded ? () => requireLocalGuardedCreation(service) : null,',
  ]);
});

test('a guarded creation that runs twice leaves exactly what running it once leaves', async () => {
  const results = [];
  for (const rerun of [false, true]) {
    results.push(await withImage(rerun, async ({backend, images, frontier}) => {
      let minted = 0;
      const provider = getDefaultCryptoProvider();
      setDefaultCryptoProvider({...provider, uuid: () => `minted-${minted += 1}`});
      try {
        const answer = structuredClone(await create(images, frontier));
        assert.equal(backend.declared, 1);
        return {answer, collections: backend.collections, streams: backend.streams};
      } finally {
        setDefaultCryptoProvider(provider);
      }
    }));
  }
  assert.deepEqual(results[1], results[0]);
});

test('a guarded creation is refused when another writer commits between its two runs', async () => {
  await withImage(true, async ({backend, images, frontier}) => {
    backend.between = (commit) => commit((tx) => tx.append(history(IMAGE), {type: 'another.writer'}));
    // A run that looked the frontier up again would have published over a history its caller never saw.
    await assert.rejects(create(images, frontier), {name: 'StreamRevisionConflictError'});
    assert.equal(backend.between, null, 'the other writer committed');
    assert.equal(await images.getObject(IMAGE, 'one'), null);
    assert.equal(await images.frontier(IMAGE), frontier + 1);
  });
});

test('a creation batch without a frontier, and a guarded one into another Image, declare nothing', async () => {
  await withImage(false, async ({backend, images, frontier}) => {
    await images.createRecords(IMAGE, [object('free', integerValue(1))]);
    await assert.rejects(
      images.createRecordsAtFrontier(IMAGE, [object('foreign', objectRef('elsewhere', 'one'))], frontier + 1),
      /refuses direct cross-Image graph edges/,
    );
    assert.equal(backend.declared, 0);
  });
});

test('a guarded creation that finds peers before its transaction opens none', async () => {
  await withImage(false, async ({backend, images, frontier}) => {
    // The Image is local when the batch is admitted and no longer when it is about to commit.
    const {hasPeers} = images.locator;
    let asked = 0;
    images.locator.hasPeers = () => (asked += 1) > 1;
    const opened = [];
    const transaction = backend.transaction.bind(backend);
    backend.transaction = (...args) => { opened.push(args); return transaction(...args); };
    await assert.rejects(
      images.createRecordsAtFrontier(IMAGE, [object('one', integerValue(1))], frontier),
      {name: 'TypeError', message: /requires a local Image with no peer topology/},
    );
    images.locator.hasPeers = hasPeers;
    assert.deepEqual(opened, []);
  });
});
