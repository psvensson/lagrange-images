import assert from 'node:assert/strict';
import test from 'node:test';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {
  createRuntime,
  ensureClassFromDeclaration,
  evolveSmalltalkClassShape,
  installSymmetricSmalltalkStandardImage,
} from '../src/runtime.js';
import {declareClassVariables} from '../src/language/smalltalk-class-variables.js';
import {historyDifferences} from './support/held-transaction-backend.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Bead lagrange-images-inkr. evolveSmalltalkClassShape reads the class Behavior, builds the whole
// new record from that read and writes it without stating the version it read
// (src/language/smalltalk-class-builder.js:1711). A class-variable declaration committed in
// between, at its own stated version, is replaced. Both commit orders, on the mock and on the
// Lagrange adapter over SQLite; the second must be refused and the first must survive. The other
// writer runs when the held writer issues its write of the class record, through a view of the
// service that is otherwise the service itself. The metaclass write (:1731) is exercised by
// test/image-partial-publication-counterexamples.test.js (M4).

const IMAGE = 'class-race';
const CLASS = 'smalltalk/class/Vec2';
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];

async function withClass(create, body) {
  const backend = create();
  const runtime = await createRuntime({backend: {instance: backend}});
  try {
    await runtime.images.createImage({id: IMAGE, name: 'class race'});
    await installSymmetricSmalltalkStandardImage({images: runtime.images, compilation: runtime.compilation, imageId: IMAGE});
    const vec = await ensureClassFromDeclaration({images: runtime.images, imageId: IMAGE, name: 'Vec2', instanceVariables: ['x', 'y']});
    await body({images: runtime.images, classRef: vec.classRef});
    assert.deepEqual(await historyDifferences(backend, IMAGE), [], 'the stored records and the Image history disagree');
  } finally {
    await backend.stop();
  }
}

function heldAtClassWrite(images, other) {
  let otherOutcome = null;
  const view = new Proxy(images, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== 'putObject') return typeof value === 'function' ? value.bind(target) : value;
      return async (imageId, record, options) => {
        if (record?.id === CLASS && otherOutcome === null) {
          otherOutcome = await other().then(() => ({ok: true}), (error) => ({ok: false, error}));
        }
        return await target.putObject(imageId, record, options);
      };
    },
  });
  return {view, otherOutcome: () => otherOutcome};
}

const settle = (promise) => promise.then(() => ({ok: true}), (error) => ({ok: false, error}));
const CONFLICTS = new Set(['StreamRevisionConflictError', 'VersionConflictError']);

for (const [backendName, create] of BACKENDS) {
test(`inkr ${backendName}: evolveSmalltalkClassShape, with a class-variable declaration committed between its read and its write of the class`, async () => {
  await withClass(create, async ({images, classRef}) => {
    const declare = () => declareClassVariables({images, imageId: IMAGE, className: 'Vec2', variables: ['Count']});
    const {view, otherOutcome} = heldAtClassWrite(images, declare);
    const held = await settle(evolveSmalltalkClassShape({images: view, imageId: IMAGE, classRef, instanceVariables: ['x', 'y', 'z']}));
    assert.equal(otherOutcome()?.ok, true, `the declaration did not commit first: ${otherOutcome()?.error?.message}`);
    const record = await images.getObject(IMAGE, CLASS);
    assert.deepEqual(record.metadata.classVariables ?? [], ['Count'],
      `the declaration committed first was replaced (evolveSmalltalkClassShape: ${held.ok ? 'ok' : held.error?.name})`);
    assert.equal(held.ok, false);
    assert.ok(CONFLICTS.has(held.error?.name), `${held.error?.name}: ${held.error?.message}`);
  });
});

test(`inkr ${backendName}: a class-variable declaration, with evolveSmalltalkClassShape committed between its read and its write of the class`, async () => {
  await withClass(create, async ({images, classRef}) => {
    const evolve = () => evolveSmalltalkClassShape({images, imageId: IMAGE, classRef, instanceVariables: ['x', 'y', 'z']});
    const {view, otherOutcome} = heldAtClassWrite(images, evolve);
    const held = await settle(declareClassVariables({images: view, imageId: IMAGE, className: 'Vec2', variables: ['Count']}));
    assert.equal(otherOutcome()?.ok, true, `the evolution did not commit first: ${otherOutcome()?.error?.message}`);
    const record = await images.getObject(IMAGE, CLASS);
    const shapeSlots = (await images.getShape(IMAGE, record.slots['behavior-instance-shape'].objectId)).slots.length;
    assert.equal(shapeSlots, 3, 'the evolution committed first was replaced');
    assert.equal(held.ok, false, 'the declaration committed over an evolution it did not read, and was told ok');
    assert.ok(CONFLICTS.has(held.error?.name), `${held.error?.name}: ${held.error?.message}`);
  });
});
}
