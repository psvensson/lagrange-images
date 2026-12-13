import test from 'node:test';
import assert from 'node:assert/strict';
import {BackendContractError, createBackend, LagrangeIntegrationError} from '../src/backend/index.js';

test('auto mode falls back to the mock when Lagrange is unavailable', async () => {
  const backend = await createBackend({
    mode: 'auto',
    lagrangeSpecifier: 'definitely-not-a-real-lagrange-package',
  });

  assert.equal(backend.kind, 'mock');
  assert.equal(backend.integration.lagrangeLoaded, false);
});

test('lagrange mode fails clearly when the package is unavailable', async () => {
  await assert.rejects(
    createBackend({
      mode: 'lagrange',
      lagrangeSpecifier: 'definitely-not-a-real-lagrange-package',
    }),
    LagrangeIntegrationError,
  );
});

test('a loaded Lagrange module can provide the backend through a factory', async () => {
  const backend = await createBackend({
    mode: 'lagrange',
    lagrangeSpecifier: new URL('../fixtures/fake-lagrange.js', import.meta.url).href,
    lagrangeFactory: async () => ({
      kind: 'lagrange-test',
      async start() {},
      async stop() {},
      async get() { return null; },
      async put(_collection, _key, value) { return value; },
      async scan() { return []; },
      async append(_stream, event) { return event; },
      async readStream() { return []; },
      async streamHead() { return 0; },
      async transaction(work) { return await work(this); },
    }),
  });

  assert.equal(backend.kind, 'lagrange-test');
});

test('the public embedded Lagrange factory selects the durable SQL adapter and wires Core v0.4.4 error exports', async () => {
  const fakeModule = await import(new URL('../fixtures/fake-embedded-lagrange.js', import.meta.url).href);
  const backend = await createBackend({
    mode: 'lagrange',
    lagrangeSpecifier: new URL('../fixtures/fake-embedded-lagrange.js', import.meta.url).href,
    namespace: 'image-tests',
  });

  assert.equal(backend.kind, 'lagrange');
  assert.equal(backend.durable, true);
  assert.equal(backend.integration.namespace, 'image-tests');
  assert.equal(backend.ApplicationDatabaseError, fakeModule.ApplicationDatabaseError);
  assert.equal(backend.recoverApplicationCallbackError, fakeModule.recoverApplicationCallbackError);
  await backend.start();
  await backend.stop();
});

test('lagrange mode refuses an older lagrange-server module missing Core v0.4.4 public callback recovery exports', async () => {
  const pre044 = `data:text/javascript,${encodeURIComponent(
    'export const VERSION = "0.4.3"; export function createEmbeddedLagrange() { return { async start() {}, openApplicationDatabase() {}, async stop() {} }; }',
  )}`;
  await assert.rejects(
    createBackend({
      mode: 'lagrange',
      lagrangeSpecifier: pre044,
    }),
    (error) => error instanceof LagrangeIntegrationError && /0\.4\.4/.test(error.message),
  );
});


test('injected backends must implement the atomic transaction contract', async () => {
  await assert.rejects(
    createBackend({
      mode: 'lagrange',
      lagrangeSpecifier: new URL('../fixtures/fake-lagrange.js', import.meta.url).href,
      lagrangeFactory: async () => ({
        async start() {},
        async stop() {},
        async get() { return null; },
        async put(_collection, _key, value) { return value; },
        async scan() { return []; },
        async append(_stream, event) { return event; },
        async readStream() { return []; },
      }),
    }),
    BackendContractError,
  );
});

test('a pre-built backend instance passes through createBackend untouched', async () => {
  const {MockBackend} = await import('../src/backend/index.js');
  const instance = new MockBackend();
  await instance.start();
  await instance.put('things', 'k', {value: 1}, {expectedVersion: 0});

  const backend = await createBackend({instance});
  assert.equal(backend, instance, 'the very same object, not a copy');
  assert.equal((await backend.get('things', 'k')).value, 1);
  await backend.stop();
});

test('an instance that is not a backend is refused by the contract check', async () => {
  await assert.rejects(createBackend({instance: {kind: 'nope'}}), BackendContractError);
});
