import {MockBackend} from '../../src/backend/index.js';

// Test-only backends whose transactions really are open at the same time, for exercising the
// overlap scenario (fixtures/record-publication-overlap-scenario.js) without real Core. The mock
// runs one transaction at a time, so on it the scenario's overlapping paths would first execute
// in the real Lagrange lane. These emulate two ways a backend may treat overlapping writers and
// one way it may fail to. They are harness controls: they establish nothing about Core.

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return {promise, resolve};
};

const READS = ['get', 'scan', 'readStream', 'streamHead'];

function facade(current, transaction) {
  const backend = {
    kind: 'test-overlapping',
    durable: false,
    async start() { await current().start(); return backend; },
    async stop() { await current().stop(); },
    put: (collection, key, value, options) => backend.transaction((tx) => tx.put(collection, key, value, options)),
    append: (stream, event) => backend.transaction((tx) => tx.append(stream, event)),
    transaction,
  };
  for (const name of READS) backend[name] = (...args) => current()[name](...args);
  return backend;
}

// Snapshot isolation with first-committer-wins: each transaction works on its own copy of the
// state committed when it began, and its commit fails, with an error that is not a backend
// contract conflict, when another transaction committed meanwhile. `detectConflicts: false`
// removes that check: the broken backend, on which the last committer silently wins.
// `confirms: true` adds the optional `confirmsNoCommit` capability (ADR 0109): this backend
// knows that its serialization failure committed nothing, and says so.
function optimisticBackend({detectConflicts = true, confirms = false} = {}) {
  let committed = new MockBackend();
  let generation = 0;
  const serializationFailures = new WeakSet();
  const backend = facade(() => committed, async (work) => {
    const began = generation;
    const draft = committed.fork();
    await draft.start();
    let result;
    await draft.transaction(async (transaction) => { result = await work(transaction); });
    if (detectConflicts && generation !== began) {
      const failure = new Error('serialization failure: another transaction committed first');
      serializationFailures.add(failure);
      throw failure;
    }
    committed = draft;
    generation += 1;
    return result;
  });
  if (confirms) backend.confirmsNoCommit = (error) => serializationFailures.has(error);
  return backend;
}

// Pessimistic: a transaction begins at once, and its first operation waits until every earlier
// transaction has committed or rolled back; it then works on the state committed by then.
function blockingBackend() {
  const committed = new MockBackend();
  return facade(() => committed, async (work) => {
    const finish = deferred();
    let inner = null;
    let settled = null;
    const open = () => {
      if (!settled) {
        const opened = deferred();
        settled = committed.transaction(async (transaction) => {
          opened.resolve(transaction);
          const outcome = await finish.promise;
          if (outcome.failed) throw outcome.error;
          return outcome.value;
        });
        settled.catch(() => {});
        inner = opened.promise;
      }
      return inner;
    };
    const view = {};
    for (const name of [...READS, 'put', 'append', 'appendAtRevision', 'appendAfter', 'scanPage']) {
      view[name] = async (...args) => (await open())[name](...args);
    }
    let value;
    try {
      value = await work(view);
    } catch (error) {
      if (settled) {
        finish.resolve({failed: true, error});
        await settled.catch(() => {});
      }
      throw error;
    }
    if (!settled) return value;
    finish.resolve({value});
    return await settled;
  });
}

export {blockingBackend, optimisticBackend};
