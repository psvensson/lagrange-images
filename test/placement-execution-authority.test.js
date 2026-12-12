import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {dirname, join, relative, resolve} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import './ensure-node-crypto.test-helper.js';

import {
  OBJECT_READ_OPERATION,
  PlacementPolicy,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  evaluateSymmetricSmalltalkBlock,
  installCallableInterfaceV2,
  installImageObjectReadBinding,
  installSymmetricSmalltalkBlock,
  installSymmetricSmalltalkStandardImage,
  normalizeTypeDeclarations,
  objectRef,
  objectResource,
  publishSmalltalkClassGlobals,
  textValue,
} from '../src/runtime.js';
import {records} from '../src/image/storage-layout.js';

// Bead lagrange-images-yoao. `PlacementPolicy.dispatchSend` and `dispatchApply`
// (src/graph/placement.js) prepare an activation on the resident node's runtime and execute it, with
// no authority demand. These tests establish by execution:
//
//   what runs      the method the caller's (receiver, selector) resolves to, or the Block the caller
//                  named. Placement holds and consults no image code of its own: no policy Block and
//                  no partition function is read or run.
//   who chooses    the caller of `dispatchSend` / `dispatchApply`, by its arguments.
//   under what     no authority context at all. The executor's default applies: no host
//                  capabilities (ADR 0037). Image-native effects need none.
//   who can reach  whoever holds the `PlacementPolicy` instance, which is built from whole node
//                  runtimes. No parameter of either operation carries a `require` or an authority
//                  context, and no authorized seam in `src/` calls them.
//
// So every test here is a characterisation and is green on main. There is no red witness: a caller
// restricted by a `require` has no operation that leads here. The positive control for the
// observation is in each test: the backend tap sees the reads and the durable effect appears.

// --- observation (the same backend tap as test/activation-preparation-authority.test.js) -----------

function tapBackend(backend) {
  const log = [];
  const names = ['get', 'scan', 'put', 'transaction'];
  const originals = Object.fromEntries(names.map((name) => [name, backend[name].bind(backend)]));
  const owned = Object.fromEntries(names.map((name) => [name, Object.hasOwn(backend, name)]));
  const observed = (target) => ({
    get: async (collection, key) => {
      log.push({op: 'get', collection, key});
      return await target.get(collection, key);
    },
    scan: async (collection, options = {}) => {
      log.push({op: 'scan', collection, prefix: options?.prefix ?? ''});
      return await target.scan(collection, options);
    },
    put: async (collection, key, value, options = {}) => {
      log.push({op: 'put', collection, key});
      return await target.put(collection, key, value, options);
    },
  });
  Object.assign(backend, observed(originals));
  backend.transaction = async (work) => await originals.transaction(
    async (view) => await work({...view, ...observed(view)}),
  );
  return {
    log,
    restore() {
      for (const name of names) {
        if (owned[name]) backend[name] = originals[name];
        else delete backend[name];
      }
    },
  };
}

async function tapped(runtime, operation) {
  const tap = tapBackend(runtime.backend);
  try {
    const outcome = await operation().then(
      (value) => ({value, error: null}),
      (error) => ({value: null, error}),
    );
    return {...outcome, log: tap.log};
  } finally {
    tap.restore();
  }
}

const pointRead = (log, ref) => log.some((entry) =>
  entry.op === 'get' && entry.collection === records(ref.imageId) && entry.key === ref.objectId);

const wasWritten = (log, ref) => log.some((entry) =>
  entry.op === 'put' && entry.collection === records(ref.imageId) && entry.key === ref.objectId);

// Every distinct thing a log read: 'get <collection> <key>' or 'scan <collection> <prefix>'.
const readSet = (log) => new Set(log
  .filter((entry) => entry.op !== 'put')
  .map((entry) => `${entry.op} ${entry.collection} ${entry.op === 'get' ? entry.key : entry.prefix}`));

const stored = (runtime, ref) => runtime.backend.get(records(ref.imageId), ref.objectId);

// --- world ------------------------------------------------------------------------------------------

const IMAGE = 'placement-authority';
const NODE = 'node-a';
const LANG = 'symmetric-smalltalk';

const READ_TYPES = normalizeTypeDeclarations({
  'slot-value': {kind: 'record', fields: [{name: 'value', type: 'string'}]},
  'slot-entry': {
    kind: 'record',
    fields: [{name: 'name', type: 'string'}, {name: 'value', type: 'slot-value'}],
  },
  'object-record': {
    kind: 'record',
    fields: [
      {name: 'slots', type: {kind: 'list', element: 'slot-entry'}},
      {name: 'indexed', type: {kind: 'list', element: 'slot-value'}},
    ],
  },
  'object-read-result': {
    kind: 'record',
    fields: [{name: 'version-token', type: 'string'}, {name: 'value', type: 'object-record'}],
  },
});

// A Block whose only act is a HOST capability use: it calls an object-read image binding on a
// plain object. It needs object/read on that object in the execution authority.
async function installSecretReader(runtime) {
  const {images, compilation} = runtime;
  const shape = await images.putShape(IMAGE, {id: 'secret-shape', slots: [{id: 'slot-note', name: 'note'}]});
  await images.putObject(IMAGE, {
    id: 'secret',
    shape: objectRef(IMAGE, shape.id),
    behavior: null,
    slots: {'slot-note': textValue('hidden')},
  });
  const callableInterface = await installCallableInterfaceV2({
    images,
    imageId: IMAGE,
    interfaceId: 'read-object',
    functionName: 'read-object',
    parameters: ['string'],
    result: 'object-read-result',
    types: READ_TYPES,
  });
  await installImageObjectReadBinding({
    images,
    callableInterface: objectRef(IMAGE, callableInterface.id),
    bindingId: 'object-read',
    blockId: 'object-read-block',
  });
  const environment = await images.putLexicalEnvironment(IMAGE, {
    id: 'reader-environment',
    bindings: {
      'probe:reader': {name: 'reader', value: objectRef(IMAGE, 'object-read-block')},
      'probe:oid': {name: 'oid', value: textValue('secret')},
    },
  });
  const reader = await installSymmetricSmalltalkBlock({
    images,
    compilation,
    imageId: IMAGE,
    id: 'witness/reads-secret',
    source: '[ reader value: oid ]',
    captures: {reader: 'probe:reader', oid: 'probe:oid'},
    environment: objectRef(IMAGE, environment.id),
  });
  return {secret: objectRef(IMAGE, 'secret'), reader: objectRef(IMAGE, reader.block.id)};
}

async function withPlacementWorld(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    await images.createImage({id: IMAGE, name: 'Placement authority'});
    await installSymmetricSmalltalkStandardImage({images, compilation, imageId: IMAGE, lane: 'neutral'});
    const {classRef} = await ensureClassFromDeclaration({
      images, imageId: IMAGE, name: 'Probe', instanceVariables: ['hits'],
    });
    await publishSmalltalkClassGlobals({images, imageId: IMAGE, names: ['Probe']});
    await defineMethodsFromSource({
      images,
      compilation,
      imageId: IMAGE,
      lane: 'neutral',
      classRef,
      // The effect: a durable write of the receiver's own instance variable.
      methods: [{selector: 'poke', source: '[ hits := 99. ^true ]'}],
    });
    const probe = await evaluateSymmetricSmalltalkBlock({runtime, imageId: IMAGE, source: '[ Probe new ]'});
    const environment = await images.putLexicalEnvironment(IMAGE, {
      id: 'witness/environment',
      bindings: {'witness:target': {name: 'target', value: probe}},
    });
    const installed = await installSymmetricSmalltalkBlock({
      images,
      compilation,
      imageId: IMAGE,
      id: 'witness/poke-target',
      source: '[ target poke ]',
      captures: {target: 'witness:target'},
      environment: objectRef(IMAGE, environment.id),
    });
    const block = objectRef(IMAGE, installed.block.id);
    const blockRecord = await images.getBlock(IMAGE, block.objectId);
    const dispatched = await runtime.invocations.sendMessage(
      {languageId: LANG, receiver: probe, message: textValue('poke'), arguments: []},
      {dispatchImage: IMAGE},
    );
    // The policy is built from the whole node runtime: backend, images, invocations, executor.
    const placement = new PlacementPolicy({nodes: {[NODE]: runtime}});
    return await body({
      runtime,
      placement,
      probe,
      block,
      code: blockRecord.code,
      environment: blockRecord.environment,
      method: dispatched.block,
      methodCode: dispatched.code,
    });
  } finally {
    await runtime.close();
  }
}

// --- characterisation -----------------------------------------------------------------------------

test('characterisation: dispatchApply reads the caller-named Block, its code artifact and its environment on the resident node and runs it, with no authority argument', async () => {
  await withPlacementWorld(async ({runtime, placement, probe, block, code, environment}) => {
    const before = await stored(runtime, probe);

    // The whole input: {fromNode, block, arguments, targetObject, idempotencyKey, retry}.
    const applied = await tapped(runtime, () => placement.dispatchApply({block}));

    assert.equal(applied.error, null);
    assert.equal(applied.value.node, NODE);
    assert.deepEqual(
      {
        block: pointRead(applied.log, block),
        code: pointRead(applied.log, code),
        environment: pointRead(applied.log, environment),
        effect: wasWritten(applied.log, probe),
      },
      {block: true, code: true, environment: true, effect: true},
    );
    assert.notDeepEqual(await stored(runtime, probe), before, 'the Block ran: the probe was durably written');
  });
});

test('characterisation: dispatchSend resolves the caller-named selector on the resident node, reads the method Block and its code and runs it, with no authority argument', async () => {
  await withPlacementWorld(async ({runtime, placement, probe, method, methodCode}) => {
    const before = await stored(runtime, probe);

    // The whole input: {fromNode, receiver, message, arguments, languageId, dispatchImage,
    // idempotencyKey, retry}.
    const sent = await tapped(runtime, () => placement.dispatchSend({receiver: probe, message: 'poke'}));

    assert.equal(sent.error, null);
    assert.equal(sent.value.node, NODE);
    assert.deepEqual(
      {
        receiver: pointRead(sent.log, probe),
        method: pointRead(sent.log, method),
        methodCode: pointRead(sent.log, methodCode),
        effect: wasWritten(sent.log, probe),
      },
      {receiver: true, method: true, methodCode: true, effect: true},
    );
    assert.notDeepEqual(await stored(runtime, probe), before, 'the method ran: the probe was durably written');
  });
});

test('characterisation: placement dispatch reads nothing that a plain trusted invocation of the same code does not read: no policy Block, no partition function', async () => {
  await withPlacementWorld(async ({runtime, placement, probe, block}) => {
    // Plain trusted execution first, so anything it reads is known before placement runs.
    const directApply = await tapped(runtime, async () =>
      runtime.executor.execute(await runtime.invocations.invokeBlock(block, [])));
    const directSend = await tapped(runtime, async () => runtime.executor.execute(
      await runtime.invocations.sendMessage(
        {languageId: LANG, receiver: probe, message: textValue('poke'), arguments: []},
        {dispatchImage: IMAGE},
      ),
    ));
    assert.equal(directApply.error, null);
    assert.equal(directSend.error, null);

    const placedApply = await tapped(runtime, () => placement.dispatchApply({block}));
    const placedSend = await tapped(runtime, () => placement.dispatchSend({receiver: probe, message: 'poke'}));
    assert.equal(placedApply.error, null);
    assert.equal(placedSend.error, null);
    // Not vacuous: placement did read at the backend, the caller-named code included.
    assert.ok(pointRead(placedApply.log, block) && pointRead(placedSend.log, probe));

    const extra = (placed, direct) => {
      const known = readSet(direct.log);
      return [...readSet(placed.log)].filter((entry) => !known.has(entry)).sort();
    };
    assert.deepEqual(
      {apply: extra(placedApply, directApply), send: extra(placedSend, directSend)},
      {apply: [], send: []},
      'what placement adds is choosing the node; the code that runs is the caller-named code only',
    );
  });
});

test('characterisation: placement dispatch runs under no authority context: a host capability use fails closed there and succeeds under an explicit execution authority', async () => {
  await withPlacementWorld(async ({runtime, placement}) => {
    const {secret, reader} = await installSecretReader(runtime);

    const placed = await tapped(runtime, () => placement.dispatchApply({block: reader}));
    assert.match(String(placed.error?.message), /no authority context was supplied; this execution has no capabilities/);

    // Positive control: the same Block, the same runtime, an execution authority holding the grant.
    const granted = runtime.authority.issue({
      principal: 'principal:execution',
      grants: [{operation: OBJECT_READ_OPERATION, resource: objectResource(secret.imageId, secret.objectId)}],
    });
    const direct = await tapped(runtime, async () => runtime.executor.execute(
      await runtime.invocations.invokeBlock(reader, []),
      {authority: granted},
    ));
    assert.equal(direct.error, null, 'the Block is able to run; placement could not give it the capability');
    assert.ok(pointRead(direct.log, secret));
  });
});

// --- who can reach it: a structural reading of src/, kept executable ------------------------------

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

async function sourceFiles(directory) {
  const found = [];
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await sourceFiles(path));
    else if (entry.name.endsWith('.js')) found.push(path);
  }
  return found;
}

test('characterisation: no operation of PlacementPolicy takes an authority, and no authorized seam in src/ reaches placement dispatch', async () => {
  const sources = new Map();
  for (const path of await sourceFiles(SRC)) {
    sources.set(relative(SRC, path).split('\\').join('/'), await readFile(path, 'utf8'));
  }

  // 1. The placement owner names no authority at all: no context, no demand, no `require(`.
  const placement = sources.get('graph/placement.js');
  assert.equal(/authority/i.test(placement), false, 'src/graph/placement.js does not mention authority');
  assert.equal(/\brequire\s*\(/.test(placement), false, 'src/graph/placement.js makes no demand');

  // 2. Who calls the two dispatch operations: the trusted workload benchmark, and nothing else.
  const callers = [...sources.entries()]
    .filter(([path, text]) => path !== 'graph/placement.js' && /\.dispatch(Send|Apply)\s*\(/.test(text))
    .map(([path]) => path)
    .sort();
  assert.deepEqual(callers, ['graph/workload-benchmark.js']);
  assert.equal(
    /authority|\brequire\s*\(/i.test(sources.get('graph/workload-benchmark.js')),
    false,
    'the benchmark is a trusted caller: it takes a PlacementPolicy and no authority',
  );

  // 3. No module that defines an authorized seam imports the placement owner or its one caller.
  const authorizedSeamModules = [...sources.entries()]
    .filter(([, text]) => /^(export\s+)?async function authorized[A-Z]/m.test(text))
    .map(([path]) => path)
    .sort();
  assert.ok(authorizedSeamModules.length >= 10, 'the scan finds the authorized seams');
  const reaching = authorizedSeamModules.filter((path) =>
    /from\s+'[^']*(graph\/placement|workload-benchmark|graph\/index)\.js'/.test(sources.get(path))
    || /PlacementPolicy|dispatchSend|dispatchApply/.test(sources.get(path)));
  assert.deepEqual(reaching, []);
});
