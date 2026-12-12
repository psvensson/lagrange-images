import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AUTHORIZED_ACTIVATION_STACK_REPORT_V1,
  AUTHORIZED_CONDITION_INSPECTION_REPORT_V1,
  ActivationCancelledError,
  AuthorityError,
  BLOCK_EXECUTE_OPERATION,
  ConditionRuntime,
  ExecutedInspectionRefusedError,
  OBJECT_READ_OPERATION,
  authorizedInspectExecutionCondition,
  captureActivationStackReport,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  evaluateSymmetricSmalltalkBlock,
  installSymmetricSmalltalkBlock,
  installSymmetricSmalltalkStandardImage,
  integerValue,
  objectRef,
  objectResource,
  parseObjectResource,
  publishSmalltalkClassGlobals,
  textValue,
} from '../src/runtime.js';

// Witnesses for bead lagrange-images-mkea and ADR 0112. Before the repair,
// `authorizedInspectExecutionCondition` demanded `object/read` on the activation's Block (and on
// `restartBindingRef`), then:
//
//   (a) RAN the activation and returned its value;
//   (b) returned every stack frame's Block, code, receiver, selector and defining Behavior;
//   (c) after a condition, walked the restart binding's value through a pair chain and returned
//       names and Block refs from it, with no demand on any record of the chain.
//
// The rule: read authority never implicitly becomes execution or mutation authority; a ref confers
// identity, not permission; every record that is read needs its own demand first. Compare ADR 0104,
// where running a test needs an explicit execute grant on the exact entry.
//
// WHAT "CORRECT" MEANS FOR (a). The seam exists to run and inspect, so the correct behaviour is not
// "never runs". It is: a caller whose ONLY grant is `object/read` on the Block is refused with an
// `AuthorityError` before the executor is entered. The permission to start the code is its own
// demand, `block/execute` on the entry Block (ADR 0112). The weaker statement, asserted separately,
// is that the Image was not written.
//
// WHAT "CORRECT" MEANS FOR (b) (ADR 0112 decision 5, owner decision 2026-12-11). The authorized
// report holds only allowlisted fields: structure, values from closed vocabularies, and
// identities. An identity the caller was asked `object/read` for in this call is returned as
// itself; any other ref is an opaque token local to the result. Selectors, languages,
// representations, metadata, receiver Values and condition text are not returned, on the clean,
// the handled, the unhandled and the cancelled path alike.
//
// The (b) and first (c) tests use a caller that is allowed every demand EXCEPT an `object/read` it
// holds no grant for. That keeps them red or green on their own claim, whatever (a) demands.

const IMAGE = 'debug-inspect-authority';
// A second Image. Its chain records reuse the object ids of the first Image's on purpose: the same
// object id in two Images is two objects, and a demand must name the right one.
const FAR = 'debug-inspect-authority-far';
const FAR_RESTART_NAME = 'FAR-RESTART';
const RECORD_CONTENT = 'RECORD-CONTENT';
const LANG = 'symmetric-smalltalk';
const SECRET_RESTART_NAME = 'SECRET-RESTART';

const PROBE_METHODS = [
  {selector: 'hits', source: '[ ^hits ]'},
  // Writes the receiver's own instance variable: a durable Image write.
  {selector: 'poke', source: '[ hits := 99. ^self ]'},
  {selector: 'fail', source: '[ ^Error new signal ]'},
  // Signals ZeroDivide inside `Integer >> //`, whose receiver is the immediate content of `hits`.
  {selector: 'leak', source: '[ ^hits // 0 ]'},
];

function readDemand(ref) {
  return {operation: OBJECT_READ_OPERATION, resource: objectResource(ref.imageId, ref.objectId)};
}

function executeDemand(ref) {
  return {operation: BLOCK_EXECUTE_OPERATION, resource: objectResource(ref.imageId, ref.objectId)};
}

function isRef(value) {
  return value !== null && typeof value === 'object' && value.kind === 'ref';
}

async function withWorld(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    await images.createImage({id: IMAGE, name: 'Debug inspect authority'});
    await installSymmetricSmalltalkStandardImage({images, compilation, imageId: IMAGE, lane: 'neutral'});
    const {classRef} = await ensureClassFromDeclaration({
      images,
      imageId: IMAGE,
      name: 'Probe',
      instanceVariables: ['hits'],
    });
    await publishSmalltalkClassGlobals({images, imageId: IMAGE, names: ['Probe']});
    await defineMethodsFromSource({
      images,
      compilation,
      imageId: IMAGE,
      lane: 'neutral',
      classRef,
      methods: PROBE_METHODS,
    });
    // A durable object the caller is never granted anything on.
    const victim = await evaluateSymmetricSmalltalkBlock({runtime, imageId: IMAGE, source: '[ Probe new ]'});
    // `id` makes the Block's object id the given name, so demand orders are deterministic.
    const installBlock = async (id, source, metadata = {}) => {
      const installed = await installSymmetricSmalltalkBlock({
        images,
        compilation,
        imageId: IMAGE,
        id,
        source,
        metadata,
        lane: 'neutral',
      });
      return objectRef(IMAGE, installed.block.id);
    };
    // Trusted read of the victim's slot, outside the seam under test.
    const hitsOf = async (receiver) => {
      const activation = await runtime.invocations.sendMessage(
        {languageId: LANG, receiver, message: textValue('hits'), arguments: []},
        {dispatchImage: IMAGE},
      );
      return runtime.executor.execute(activation);
    };

    // One timeline for the seam's demands, its own Image reads and its entries into the executor.
    // Reads made INSIDE an execution use the runtime's own services and are not logged.
    const timeline = [];
    // The options of each entry into the executor, so a test can see the authority a run carried.
    const executeOptions = [];
    const spyImages = new Proxy(images, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'getObject' || prop === 'getBlock' || prop === 'getRecord') {
          return (imageId, objectId, ...rest) => {
            timeline.push({event: 'read', imageId, objectId});
            return value.call(target, imageId, objectId, ...rest);
          };
        }
        return value.bind(target);
      },
    });
    const spyExecutor = new Proxy(runtime.executor, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'execute') {
          return (...args) => {
            timeline.push({event: 'execute'});
            executeOptions.push(args[1]);
            return value.apply(target, args);
          };
        }
        return value.bind(target);
      },
    });
    // `mode` says what the caller's `require` does with a demand that is not `object/read`:
    //   'exact'      checked against the issued grants like any other (the real caller);
    //   'reads-only' allowed, so only read authority is under test ((b) and (c));
    //   'allow-all'  every demand allowed: the trusted-host shape, for the positive control.
    const inspect = async (options) => {
      const {block, grants = [], mode = 'exact', restartBindingRef = null} = options;
      const caller = runtime.authority.issue({principal: 'principal:inspector', grants});
      // Explicit, issued, and holding no host capability: the run is image-native only. A test
      // that passes `executionAuthority`, even as undefined, gets exactly what it passed.
      const executionAuthority = Object.hasOwn(options, 'executionAuthority')
        ? options.executionAuthority
        : runtime.authority.issue({principal: 'principal:execution', grants: []});
      // `arguments` is what the entry Block is invoked with; `activation` replaces the prepared
      // activation altogether; `afterDemand` runs once a demand has been allowed.
      const activation = options.activation
        ?? await runtime.invocations.prepareActivation({block, arguments: options.arguments ?? [victim]});
      return authorizedInspectExecutionCondition({
        images: spyImages,
        executor: options.executor ?? spyExecutor,
        invocations: runtime.invocations,
        activation,
        authority: executionAuthority,
        restartBindingRef,
        signal: options.signal ?? null,
        require: (demand) => {
          timeline.push({event: 'demand', operation: demand.operation, resource: demand.resource});
          if (mode === 'exact') runtime.authority.require(caller, demand);
          if (mode === 'reads-only' && demand.operation === OBJECT_READ_OPERATION) {
            runtime.authority.require(caller, demand);
          }
          options.afterDemand?.(demand);
        },
      });
    };
    return await body({runtime, victim, installBlock, hitsOf, timeline, executeOptions, inspect});
  } finally {
    await runtime.close();
  }
}

const executions = (timeline) => timeline.filter((entry) => entry.event === 'execute').length;

// The timeline as tuples, so an exact order reads as one list. A demand and a read name the Image
// and the object: ['demand', operation, imageId, objectId], ['read', imageId, objectId], ['execute'].
function describeTimeline(timeline) {
  return timeline.map((entry) => {
    if (entry.event === 'execute') return ['execute'];
    if (entry.event === 'read') return ['read', entry.imageId, entry.objectId];
    const {imageId, objectId} = parseObjectResource(entry.resource);
    return ['demand', entry.operation, imageId, objectId];
  });
}

function demandedBefore(timeline, index, ref) {
  const resource = objectResource(ref.imageId, ref.objectId);
  return timeline.slice(0, index).some((entry) =>
    entry.event === 'demand' && entry.operation === OBJECT_READ_OPERATION && entry.resource === resource);
}

// Every Image read the seam itself made that no `object/read` demand on that object preceded.
function undemandedReads(timeline) {
  const found = [];
  timeline.forEach((entry, index) => {
    if (entry.event !== 'read' || demandedBefore(timeline, index, entry)) return;
    if (!found.some(([imageId, objectId]) => imageId === entry.imageId && objectId === entry.objectId)) {
      found.push([entry.imageId, entry.objectId]);
    }
  });
  return found;
}

function wasRead(timeline, ref) {
  return timeline.some((entry) =>
    entry.event === 'read' && entry.imageId === ref.imageId && entry.objectId === ref.objectId);
}

// A refusal to report, after the run (ADR 0112 decision 8): still an AuthorityError, but one that
// says the activation was executed, and that carries the denied demand and nothing of the chain.
function assertRefusedAfterExecution(error, denied) {
  assert.ok(error instanceof ExecutedInspectionRefusedError, `expected ExecutedInspectionRefusedError, got ${error}`);
  assert.ok(error instanceof AuthorityError);
  assert.equal(error.name, 'ExecutedInspectionRefusedError');
  assert.equal(error.executed, true);
  assert.equal(error.operation, OBJECT_READ_OPERATION);
  assert.equal(error.resource, objectResource(denied.imageId, denied.objectId));
  for (const text of [SECRET_RESTART_NAME, FAR_RESTART_NAME, 'chain/', 'restart-target']) {
    assert.ok(!error.message.includes(text), `the refusal message names ${text}`);
  }
}

async function settle(promise) {
  try {
    return {result: await promise, error: null};
  } catch (error) {
    return {result: null, error};
  }
}

// A restart alist as `extractRestartsFromImagePairChain` reads it: binding.value -> cell,
// cell.indexed = [pair, next], pair.indexed = [name object, Block]. Built by hand so the test needs
// no Common Lisp runtime. The caller is granted the binding only.
async function installRestartChain(runtime, restartBlock, {next = textValue('end')} = {}) {
  const {images} = runtime;
  const valueShape = await images.putShape(IMAGE, {id: 'chain/value-shape', slots: [{id: 'value', name: 'value'}]});
  const nameShape = await images.putShape(IMAGE, {id: 'chain/name-shape', slots: [{id: 'slot-name', name: 'name'}]});
  const listShape = await images.putShape(IMAGE, {id: 'chain/list-shape', slots: [], indexed: 'values'});
  const list = objectRef(IMAGE, listShape.id);
  await images.putObject(IMAGE, {
    id: 'chain/name',
    shape: objectRef(IMAGE, nameShape.id),
    behavior: null,
    slots: {'slot-name': textValue(SECRET_RESTART_NAME)},
  });
  await images.putObject(IMAGE, {
    id: 'chain/pair',
    shape: list,
    behavior: null,
    slots: {},
    indexed: [objectRef(IMAGE, 'chain/name'), restartBlock],
  });
  await images.putObject(IMAGE, {
    id: 'chain/cell',
    shape: list,
    behavior: null,
    slots: {},
    indexed: [objectRef(IMAGE, 'chain/pair'), next],
  });
  await images.putObject(IMAGE, {
    id: 'chain/binding',
    shape: objectRef(IMAGE, valueShape.id),
    behavior: null,
    slots: {value: objectRef(IMAGE, 'chain/cell')},
  });
  return objectRef(IMAGE, 'chain/binding');
}

// Every record of that chain the seam reads after the binding, in the order it reads them.
const CHAIN_RECORD_IDS = Object.freeze(['chain/cell', 'chain/pair', 'chain/name', 'restart-target']);

// The second cell of a two-cell chain, in another Image. Its handler target is a wrapper object,
// not a Block: the seam reads it as a Block, finds none, reads it as an object and returns the
// Block ref its slot holds without reading that Block.
const FAR_CELL = objectRef(FAR, 'chain/cell');
const FAR_PAIR = objectRef(FAR, 'chain/pair');
const FAR_NAME = objectRef(FAR, 'chain/name');
const FAR_WRAPPER = objectRef(FAR, 'chain/wrapper');
const FAR_RECORDS = Object.freeze([FAR_CELL, FAR_PAIR, FAR_NAME, FAR_WRAPPER]);

async function installFarCell(runtime, innerBlock) {
  const {images} = runtime;
  await images.createImage({id: FAR, name: 'Debug inspect authority, far'});
  const nameShape = await images.putShape(FAR, {id: 'chain/name-shape', slots: [{id: 'slot-name', name: 'name'}]});
  const wrapperShape = await images.putShape(FAR, {id: 'chain/wrapper-shape', slots: [{id: 'slot-block', name: 'block'}]});
  const listShape = await images.putShape(FAR, {id: 'chain/list-shape', slots: [], indexed: 'values'});
  const list = objectRef(FAR, listShape.id);
  await images.putObject(FAR, {
    id: FAR_NAME.objectId,
    shape: objectRef(FAR, nameShape.id),
    behavior: null,
    slots: {'slot-name': textValue(FAR_RESTART_NAME)},
  });
  await images.putObject(FAR, {
    id: FAR_WRAPPER.objectId,
    shape: objectRef(FAR, wrapperShape.id),
    behavior: null,
    slots: {'slot-block': innerBlock},
  });
  await images.putObject(FAR, {id: FAR_PAIR.objectId, shape: list, behavior: null, slots: {}, indexed: [FAR_NAME, FAR_WRAPPER]});
  await images.putObject(FAR, {id: FAR_CELL.objectId, shape: list, behavior: null, slots: {}, indexed: [FAR_PAIR, textValue('end')]});
  return FAR_CELL;
}

// The two-cell world: the first cell in IMAGE, the second in FAR.
async function installTwoCellChain(runtime, installBlock) {
  const restartBlock = await installBlock('restart-target', '[ :p | 7 ]');
  const innerBlock = await installBlock('far-restart-target', '[ :p | 8 ]');
  const handled = await installBlock('handled', '[ :p | [ p fail ] on: Error do: [ :ex | ex return: 5 ] ]');
  const binding = await installRestartChain(runtime, restartBlock, {next: await installFarCell(runtime, innerBlock)});
  const nearRecords = CHAIN_RECORD_IDS.map((objectId) => objectRef(IMAGE, objectId));
  return {restartBlock, innerBlock, handled, binding, nearRecords};
}

// --- (a) execution under a read grant ---

test('(a) object/read on a Block is not authority to run it: the seam refuses before the executor is entered', async () => {
  await withWorld(async ({victim, installBlock, hitsOf, timeline, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');
    const before = await hitsOf(victim);

    await assert.rejects(
      () => inspect({block: mutator, grants: [readDemand(mutator)]}),
      (error) => error instanceof AuthorityError
        && !(error instanceof ExecutedInspectionRefusedError)
        && error.executed === undefined
        && error.operation === BLOCK_EXECUTE_OPERATION
        && error.resource === objectResource(mutator.imageId, mutator.objectId),
    );
    assert.equal(executions(timeline), 0, 'the executor must not be entered');
    assert.deepEqual(await hitsOf(victim), before, 'the ungranted object must not have been written');
  });
});

test('(a) block/execute on the entry Block admits the run: object/read, then block/execute, then the executor', async () => {
  await withWorld(async ({runtime, victim, installBlock, hitsOf, timeline, executeOptions, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');
    const executionAuthority = runtime.authority.issue({principal: 'principal:execution', grants: []});

    const result = await inspect({
      block: mutator,
      grants: [readDemand(mutator), executeDemand(mutator)],
      executionAuthority,
    });

    assert.equal(result.status, 'completed');
    assert.deepEqual(result.value, integerValue(99n));
    assert.deepEqual(await hitsOf(victim), integerValue(99n));
    assert.deepEqual(describeTimeline(timeline), [
      ['demand', 'object/read', IMAGE, 'mutator'],
      ['demand', 'block/execute', IMAGE, 'mutator'],
      ['execute'],
    ]);
    assert.equal(executeOptions.length, 1);
    assert.equal(executeOptions[0].authority, executionAuthority, 'the run carries the supplied execution authority');
  });
});

test('(a) block/execute names one Block: a grant on another Block, or without object/read, admits nothing', async () => {
  await withWorld(async ({victim, installBlock, hitsOf, timeline, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');
    const other = await installBlock('other', '[ :p | 1 ]');
    const before = await hitsOf(victim);

    await assert.rejects(
      () => inspect({block: mutator, grants: [readDemand(mutator), readDemand(other), executeDemand(other)]}),
      (error) => error instanceof AuthorityError && error.operation === BLOCK_EXECUTE_OPERATION,
    );
    await assert.rejects(
      () => inspect({block: mutator, grants: [executeDemand(mutator)]}),
      (error) => error instanceof AuthorityError && error.operation === OBJECT_READ_OPERATION,
    );
    assert.equal(executions(timeline), 0, 'the executor must not be entered');
    assert.deepEqual(await hitsOf(victim), before);
  });
});

test('(a) an execution authority that is absent, null or not an AuthorityContext refuses the run before any demand', async () => {
  await withWorld(async ({victim, installBlock, hitsOf, timeline, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');
    const before = await hitsOf(victim);

    for (const executionAuthority of [undefined, null, {}, 'principal:execution']) {
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(
        () => inspect({block: mutator, mode: 'allow-all', executionAuthority}),
        (error) => error instanceof AuthorityError && error.operation === null && error.resource === null,
      );
    }
    assert.deepEqual(timeline, [], 'no demand, no read and no execution');
    assert.deepEqual(await hitsOf(victim), before);
  });
});

test('(a) the Block demanded is the Block that runs: an activation that is not frozen data is refused before any demand', async () => {
  await withWorld(async ({runtime, victim, installBlock, hitsOf, timeline, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');
    const decoy = await installBlock('decoy', '[ :p | 1 ]');
    const before = await hitsOf(victim);
    const real = await runtime.invocations.prepareActivation({block: mutator, arguments: [victim]});
    const shown = await runtime.invocations.prepareActivation({block: decoy, arguments: [victim]});

    // Host-built: answers as the granted decoy until the last admission demand was allowed, then
    // as the mutator. Frozen, but its properties are accessors.
    let admitted = false;
    const shifting = Object.freeze(Object.defineProperties({}, Object.fromEntries(
      Object.keys(real).map((key) => [key, {enumerable: true, get: () => (admitted ? real : shown)[key]}]),
    )));
    const attempts = [
      shifting,
      // Data, but not frozen: it could be changed after admission.
      {...shown},
      Object.freeze({...shown, block: {...shown.block}}),
      // A frozen Block ref with no properties of its own: every read would go to its prototype.
      Object.freeze({...shown, block: Object.freeze(Object.create(shown.block))}),
      Object.freeze({...shown, arguments: [...shown.arguments]}),
      // A frozen dispatch record with no properties of its own: every read goes to a prototype
      // that is not frozen, so what the executor reads could change after admission.
      Object.freeze({...shown, dispatch: Object.freeze(Object.create({message: {value: 'late'}}))}),
      // Not the seven properties the invocation service builds.
      Object.freeze({...shown, extra: true}),
      Object.freeze(Object.create(shown)),
    ];
    for (const activation of attempts) {
      admitted = false;
      // eslint-disable-next-line no-await-in-loop
      await assert.rejects(
        () => inspect({
          block: decoy,
          activation,
          grants: [readDemand(decoy), executeDemand(decoy)],
          afterDemand: (demand) => {
            if (demand.operation === BLOCK_EXECUTE_OPERATION) admitted = true;
          },
        }),
        (error) => error instanceof TypeError && /frozen activation-request/.test(error.message),
      );
    }
    assert.deepEqual(timeline, [], 'no demand, no read and no execution');
    assert.deepEqual(await hitsOf(victim), before, 'the Block that was not demanded must not have run');

    // A Proxy over a real activation reports the target's frozen data, so it is admitted as the
    // decoy. It cannot then answer as the mutator: the language refuses a Proxy that reports another
    // value for a frozen data property. The decoy's grants never run the mutator.
    admitted = false;
    const lying = new Proxy(shown, {get: (target, key) => (admitted ? real : target)[key]});
    await assert.rejects(
      () => inspect({
        block: decoy,
        activation: lying,
        grants: [readDemand(decoy), executeDemand(decoy)],
        afterDemand: (demand) => {
          if (demand.operation === BLOCK_EXECUTE_OPERATION) admitted = true;
        },
      }),
      TypeError,
    );
    assert.deepEqual(await hitsOf(victim), before, 'the Block that was not demanded must not have run');
  });
});

test('(a) minimum: a caller holding only object/read on a Block does not write an object it holds nothing on', async () => {
  await withWorld(async ({victim, installBlock, hitsOf, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');
    const before = await hitsOf(victim);

    const {result} = await settle(inspect({block: mutator, grants: [readDemand(mutator)]}));

    assert.deepEqual(await hitsOf(victim), before, 'the ungranted object must not have been written');
    assert.equal(result, null, 'no value computed from the ungranted object may be returned');
  });
});

// --- (c) the restart chain ---

test('(c) every object the seam reads while listing restarts is preceded by its own object/read demand', async () => {
  await withWorld(async ({runtime, installBlock, timeline, inspect}) => {
    const restartBlock = await installBlock('restart-target', '[ :p | 7 ]');
    const handled = await installBlock('handled', '[ :p | [ p fail ] on: Error do: [ :ex | ex return: 5 ] ]');
    const binding = await installRestartChain(runtime, restartBlock);

    const {result, error} = await settle(inspect({
      block: handled,
      grants: [readDemand(handled), readDemand(binding)],
      mode: 'reads-only',
      restartBindingRef: binding,
    }));

    assert.deepEqual(undemandedReads(timeline), [], 'objects read with no preceding object/read demand');
    if (error) assert.ok(error instanceof AuthorityError, `expected AuthorityError, got ${error}`);
    const names = (result?.conditionReport?.restarts ?? []).map((entry) => entry.name);
    assert.ok(!names.includes(SECRET_RESTART_NAME), 'a name read from an ungranted object was returned');
  });
});

test('(c) with every grant the demands are exact: each round is demanded, in canonical order, before it is read', async () => {
  await withWorld(async ({runtime, installBlock, timeline, inspect}) => {
    const restartBlock = await installBlock('restart-target', '[ :p | 7 ]');
    const handled = await installBlock('handled', '[ :p | [ p fail ] on: Error do: [ :ex | ex return: 5 ] ]');
    const binding = await installRestartChain(runtime, restartBlock);

    const result = await inspect({
      block: handled,
      grants: [
        readDemand(handled),
        executeDemand(handled),
        readDemand(binding),
        ...CHAIN_RECORD_IDS.map((objectId) => readDemand(objectRef(IMAGE, objectId))),
      ],
      restartBindingRef: binding,
    });

    assert.deepEqual(result.conditionReport.restarts.map((entry) => entry.name), [SECRET_RESTART_NAME]);
    assert.deepEqual(describeTimeline(timeline), [
      // Admission, before the run: what the caller named.
      ['demand', 'object/read', IMAGE, 'chain/binding'],
      ['demand', 'object/read', IMAGE, 'handled'],
      ['demand', 'block/execute', IMAGE, 'handled'],
      ['execute'],
      // After the run: the chain as the run left it, round by round.
      ['demand', 'object/read', IMAGE, 'chain/binding'],
      ['read', IMAGE, 'chain/binding'],
      ['demand', 'object/read', IMAGE, 'chain/cell'],
      ['read', IMAGE, 'chain/cell'],
      ['demand', 'object/read', IMAGE, 'chain/pair'],
      ['read', IMAGE, 'chain/pair'],
      ['demand', 'object/read', IMAGE, 'chain/name'],
      ['demand', 'object/read', IMAGE, 'restart-target'],
      ['read', IMAGE, 'chain/name'],
      ['read', IMAGE, 'restart-target'],
    ]);
    assert.deepEqual(undemandedReads(timeline), []);
  });
});

for (const denied of CHAIN_RECORD_IDS) {
  test(`(c) without object/read on ${denied} the call is refused whole, and ${denied} is not read`, async () => {
    await withWorld(async ({runtime, installBlock, timeline, inspect}) => {
      const restartBlock = await installBlock('restart-target', '[ :p | 7 ]');
      const handled = await installBlock('handled', '[ :p | [ p fail ] on: Error do: [ :ex | ex return: 5 ] ]');
      const binding = await installRestartChain(runtime, restartBlock);

      const {result, error} = await settle(inspect({
        block: handled,
        grants: [
          readDemand(handled),
          executeDemand(handled),
          readDemand(binding),
          ...CHAIN_RECORD_IDS
            .filter((objectId) => objectId !== denied)
            .map((objectId) => readDemand(objectRef(IMAGE, objectId))),
        ],
        restartBindingRef: binding,
      }));

      assertRefusedAfterExecution(error, objectRef(IMAGE, denied));
      assert.equal(result, null, 'no value and no report is returned');
      assert.ok(
        !timeline.some((entry) => entry.event === 'read' && entry.objectId === denied),
        `${denied} was read`,
      );
      assert.deepEqual(undemandedReads(timeline), []);
      // The chain is only known after the run, so this refusal comes after the run's effects.
      assert.equal(executions(timeline), 1);
    });
  });
}

test('(c) without object/read on the restart binding the call is refused before the run', async () => {
  await withWorld(async ({runtime, installBlock, timeline, inspect}) => {
    const restartBlock = await installBlock('restart-target', '[ :p | 7 ]');
    const handled = await installBlock('handled', '[ :p | [ p fail ] on: Error do: [ :ex | ex return: 5 ] ]');
    const binding = await installRestartChain(runtime, restartBlock);

    await assert.rejects(
      () => inspect({
        block: handled,
        grants: [readDemand(handled), executeDemand(handled)],
        restartBindingRef: binding,
      }),
      (error) => error instanceof AuthorityError
        && !(error instanceof ExecutedInspectionRefusedError)
        && error.executed === undefined
        && error.operation === OBJECT_READ_OPERATION
        && error.resource === objectResource(binding.imageId, binding.objectId),
    );
    assert.equal(executions(timeline), 0);
    assert.ok(!timeline.some((entry) => entry.event === 'read'));
  });
});

test('(c) a two-cell chain across two Images, with a wrapper target: every round names the right Image and object', async () => {
  await withWorld(async ({runtime, installBlock, timeline, inspect}) => {
    const {restartBlock, innerBlock, handled, binding, nearRecords} = await installTwoCellChain(runtime, installBlock);

    const result = await inspect({
      block: handled,
      grants: [
        readDemand(handled),
        executeDemand(handled),
        readDemand(binding),
        ...nearRecords.map(readDemand),
        ...FAR_RECORDS.map(readDemand),
      ],
      restartBindingRef: binding,
    });

    assert.deepEqual(
      result.conditionReport.restarts.map((entry) => [entry.name, entry.block]),
      [[SECRET_RESTART_NAME, restartBlock], [FAR_RESTART_NAME, innerBlock]],
    );
    assert.deepEqual(describeTimeline(timeline), [
      ['demand', 'object/read', IMAGE, 'chain/binding'],
      ['demand', 'object/read', IMAGE, 'handled'],
      ['demand', 'block/execute', IMAGE, 'handled'],
      ['execute'],
      ['demand', 'object/read', IMAGE, 'chain/binding'],
      ['read', IMAGE, 'chain/binding'],
      // The first cell.
      ['demand', 'object/read', IMAGE, 'chain/cell'],
      ['read', IMAGE, 'chain/cell'],
      ['demand', 'object/read', IMAGE, 'chain/pair'],
      ['read', IMAGE, 'chain/pair'],
      ['demand', 'object/read', IMAGE, 'chain/name'],
      ['demand', 'object/read', IMAGE, 'restart-target'],
      ['read', IMAGE, 'chain/name'],
      ['read', IMAGE, 'restart-target'],
      // The second cell: the same object ids, in the other Image.
      ['demand', 'object/read', FAR, 'chain/cell'],
      ['read', FAR, 'chain/cell'],
      ['demand', 'object/read', FAR, 'chain/pair'],
      ['read', FAR, 'chain/pair'],
      ['demand', 'object/read', FAR, 'chain/name'],
      ['demand', 'object/read', FAR, 'chain/wrapper'],
      ['read', FAR, 'chain/name'],
      // The wrapper is one record: read as a Block, then as an object, under one demand.
      ['read', FAR, 'chain/wrapper'],
      ['read', FAR, 'chain/wrapper'],
      // The Block the wrapper holds is returned as a ref and not read.
    ]);
    assert.deepEqual(undemandedReads(timeline), []);
  });
});

for (const denied of FAR_RECORDS) {
  const label = `${denied.imageId} ${denied.objectId}`;
  test(`(c) two-cell chain: without object/read on ${label} the call is refused whole, and that record is not read`, async () => {
    await withWorld(async ({runtime, installBlock, timeline, inspect}) => {
      const {handled, binding, nearRecords} = await installTwoCellChain(runtime, installBlock);

      const {result, error} = await settle(inspect({
        block: handled,
        // Every other record, including the first Image's record with the same object id.
        grants: [
          readDemand(handled),
          executeDemand(handled),
          readDemand(binding),
          ...nearRecords.map(readDemand),
          ...FAR_RECORDS.filter((record) => record !== denied).map(readDemand),
        ],
        restartBindingRef: binding,
      }));

      assertRefusedAfterExecution(error, denied);
      assert.equal(result, null, 'no value and no report is returned');
      assert.ok(!wasRead(timeline, denied), `${label} was read`);
      assert.deepEqual(undemandedReads(timeline), []);
    });
  });
}

// --- (b) the authorized report: an allowlist, opaque identities, closed vocabularies ---

const RESULT_KEYS = ['conditionReport', 'description', 'errorName', 'invocations', 'stackReport', 'status', 'value'];
const STACK_KEYS = ['depth', 'frames', 'schema', 'suspendedFrameCount', 'totalSuspensions', 'wasmResumptions'];
const FRAME_KEYS = [
  'argumentCount', 'block', 'code', 'definingBehavior', 'depth', 'executionLane', 'frameId', 'ownsFrame',
  'receiver', 'resumedCount', 'suspensionCount', 'wasmState',
];
const RESUMPTION_KEYS = ['block', 'code', 'depth', 'event', 'frameId', 'resumedCount', 'suspensionCount', 'wasmState'];
const CONDITION_KEYS = ['condition', 'handled', 'handlerScopeId', 'occurrences', 'restarts', 'schema', 'scopes', 'stackReport'];
const SCOPE_KEYS = ['active', 'block', 'conditionClass', 'kind', 'scopeId'];
const OCCURRENCE_KEYS = ['active', 'condition', 'handlerScopeId', 'occurrenceId'];
const RESTART_KEYS = ['active', 'block', 'name', 'restartId', 'source'];
const OUTCOMES = [
  ['completed', null, null],
  ['cancelled', 'ActivationCancelledError', 'activation cancelled'],
  ['unhandled-condition', 'UnhandledConditionError', 'unhandled condition'],
];
const WASM_STATES = [null, 'running', 'suspended', 'completed', 'retired'];

const keysOf = (value) => Object.keys(value).sort();
const isOpaque = (value) => value !== null && typeof value === 'object'
  && keysOf(value).length === 1 && Number.isInteger(value.opaqueId) && value.opaqueId >= 1;
const isCount = (value) => Number.isInteger(value) && value >= 0;

// The whole result holds allowlisted fields only (ADR 0112 decision 5). `demanded` are the refs the
// caller was asked `object/read` for: the only refs that may appear outside image-alist restarts.
function assertAllowlistOnly(result, demanded) {
  const assertIdentity = (value, where) => {
    const isDemandedRef = isRef(value)
      && demanded.some((ref) => ref.imageId === value.imageId && ref.objectId === value.objectId);
    assert.ok(value === null || isOpaque(value) || isDemandedRef, `${where} is not an allowed identity: ${JSON.stringify(value)}`);
  };
  const assertStack = (report, where) => {
    assert.deepEqual(keysOf(report), STACK_KEYS, `${where} keys`);
    assert.equal(report.schema, AUTHORIZED_ACTIVATION_STACK_REPORT_V1);
    assert.equal(report.depth, report.frames.length);
    assert.ok(isCount(report.suspendedFrameCount) && isCount(report.totalSuspensions));
    report.frames.forEach((frame, index) => {
      const at = `${where}.frames[${index}]`;
      assert.deepEqual(keysOf(frame), FRAME_KEYS, `${at} keys`);
      for (const field of ['block', 'code', 'receiver', 'definingBehavior']) assertIdentity(frame[field], `${at}.${field}`);
      assert.ok([null, 'neutral', 'wasm'].includes(frame.executionLane), `${at}.executionLane`);
      assert.ok(WASM_STATES.includes(frame.wasmState), `${at}.wasmState`);
      assert.equal(typeof frame.ownsFrame, 'boolean');
      for (const field of ['frameId', 'depth', 'argumentCount', 'suspensionCount', 'resumedCount']) {
        assert.ok(isCount(frame[field]), `${at}.${field}`);
      }
    });
    report.wasmResumptions.forEach((entry, index) => {
      const at = `${where}.wasmResumptions[${index}]`;
      assert.deepEqual(keysOf(entry), RESUMPTION_KEYS, `${at} keys`);
      assertIdentity(entry.block, `${at}.block`);
      assertIdentity(entry.code, `${at}.code`);
      assert.ok([null, 'suspend', 'resume', 'retire'].includes(entry.event), `${at}.event`);
      assert.ok(WASM_STATES.includes(entry.wasmState), `${at}.wasmState`);
      for (const field of ['frameId', 'depth', 'suspensionCount', 'resumedCount']) assert.ok(isCount(entry[field]), `${at}.${field}`);
    });
  };

  assert.deepEqual(keysOf(result), RESULT_KEYS, 'result keys');
  assert.ok(
    OUTCOMES.some(([status, errorName, description]) =>
      result.status === status && result.errorName === errorName && result.description === description),
    `outcome ${result.status} / ${result.errorName} / ${result.description} is not in the closed vocabulary`,
  );
  assertStack(result.stackReport, 'stackReport');
  const condition = result.conditionReport;
  if (condition === null) return;
  assert.deepEqual(keysOf(condition), CONDITION_KEYS, 'conditionReport keys');
  assert.equal(condition.schema, AUTHORIZED_CONDITION_INSPECTION_REPORT_V1);
  assert.equal(typeof condition.handled, 'boolean');
  assertIdentity(condition.condition, 'conditionReport.condition');
  assert.ok(condition.handlerScopeId === null || isCount(condition.handlerScopeId));
  assertStack(condition.stackReport, 'conditionReport.stackReport');
  condition.scopes.forEach((scope, index) => {
    assert.deepEqual(keysOf(scope), SCOPE_KEYS, `scopes[${index}] keys`);
    assert.ok(['handler', 'protection'].includes(scope.kind), `scopes[${index}].kind`);
    assertIdentity(scope.conditionClass, `scopes[${index}].conditionClass`);
    assertIdentity(scope.block, `scopes[${index}].block`);
    assert.ok(isCount(scope.scopeId) && typeof scope.active === 'boolean');
  });
  condition.occurrences.forEach((entry, index) => {
    assert.deepEqual(keysOf(entry), OCCURRENCE_KEYS, `occurrences[${index}] keys`);
    assertIdentity(entry.condition, `occurrences[${index}].condition`);
  });
  condition.restarts.forEach((entry, index) => {
    assert.deepEqual(keysOf(entry), RESTART_KEYS, `restarts[${index}] keys`);
    if (entry.source === 'image-alist') return;
    assert.equal(entry.source, 'condition-runtime');
    assert.equal(entry.name, null, `restarts[${index}].name is text the run chose`);
    assertIdentity(entry.block, `restarts[${index}].block`);
  });
}

// What the caller receives besides the value, as text, to search for content that must not be there.
function reportText(result) {
  return JSON.stringify([result.status, result.errorName, result.description, result.stackReport, result.conditionReport]);
}

// The trusted report of the same activation, run again: what the authorized report is made from.
async function trustedRun(runtime, block, args) {
  const activation = await runtime.invocations.prepareActivation({block, arguments: args});
  const conditionRuntime = new ConditionRuntime();
  const {error} = await settle(runtime.executor.execute(activation, {conditionRuntime}));
  const snapshot = error?.conditionSnapshot ?? conditionRuntime.lastSignalSnapshot();
  return {snapshot, frames: captureActivationStackReport(snapshot.frames).frames};
}

// What the trusted frames hold that the caller has no grant on: ids, selectors, languages,
// representations and immediate receiver content. Transient ids differ per run and are skipped.
// Frame metadata is checked by its own test: its ordinary values are common words.
function ungrantedContentOf(trustedFrames, demanded) {
  const found = new Set();
  const isDemanded = (ref) => demanded.some((d) => d.imageId === ref.imageId && d.objectId === ref.objectId);
  for (const frame of trustedFrames) {
    for (const field of ['block', 'code', 'receiver', 'definingBehavior']) {
      const value = frame[field];
      if (isRef(value) && !isDemanded(value) && !value.objectId.startsWith('~runtime/')) found.add(value.objectId);
      if (value !== null && !isRef(value)) found.add(value.value);
    }
    for (const text of [frame.selector, frame.languageId, frame.representation]) {
      if (typeof text === 'string') found.add(text);
    }
  }
  return [...found];
}

function assertNothingUngranted(result, trustedFrames, demanded) {
  const text = reportText(result);
  const ungranted = ungrantedContentOf(trustedFrames, demanded);
  assert.ok(ungranted.length > 0, 'the fixture reaches ungranted content');
  // As an exact JSON string, so an id that only contains a granted id is still caught.
  for (const content of ungranted) {
    assert.ok(!text.includes(JSON.stringify(content)), `the authorized report returned ${content}`);
  }
}

// The same object has the same token, and different objects have different tokens.
function assertTokensFollowIdentity(authorizedFrames, trustedFrames) {
  assert.equal(authorizedFrames.length, trustedFrames.length);
  const tokenOf = new Map();
  const idOf = new Map();
  authorizedFrames.forEach((frame, index) => {
    for (const field of ['block', 'code', 'definingBehavior']) {
      const trusted = trustedFrames[index][field];
      const token = frame[field];
      if (!isOpaque(token)) continue;
      const id = `${trusted.imageId} ${trusted.objectId}`;
      assert.equal(tokenOf.get(id) ?? token.opaqueId, token.opaqueId, `${id} has two tokens`);
      assert.equal(idOf.get(token.opaqueId) ?? id, id, `token ${token.opaqueId} names two objects`);
      tokenOf.set(id, token.opaqueId);
      idOf.set(token.opaqueId, id);
    }
  });
  assert.ok(tokenOf.size > 1, 'the fixture has several ungranted identities');
}

test('(b) unhandled path: only allowlisted fields, opaque identities, no receiver Value, no condition text', async () => {
  await withWorld(async ({runtime, victim, installBlock, timeline, inspect}) => {
    const leaker = await installBlock('leaker', '[ :p | p poke. p leak ]');

    const result = await inspect({block: leaker, grants: [readDemand(leaker)], mode: 'reads-only'});

    assert.equal(result.status, 'unhandled-condition');
    assertAllowlistOnly(result, [leaker]);
    const frames = result.stackReport.frames;
    assert.deepEqual(result.conditionReport.stackReport, result.stackReport);

    // The fixture is real: the trusted report of the same run holds the slot content as a receiver,
    // selectors, ids and a description naming the condition's class.
    const trusted = await trustedRun(runtime, leaker, [victim]);
    const divide = trusted.frames.findIndex((frame) => frame.selector === '//');
    assert.deepEqual(trusted.frames[divide].receiver, integerValue(99n));
    assert.match(trusted.snapshot.description, /ZeroDivide/);
    assertNothingUngranted(result, trusted.frames, [leaker]);
    assert.ok(!reportText(result).includes('ZeroDivide'));
    assert.ok(!reportText(result).includes('smalltalk'));

    // An immediate receiver is withheld; a demanded identity is returned as itself; every other
    // identity is an opaque token, the same token for the same object.
    assert.equal(frames[divide].receiver, null);
    assert.deepEqual(frames[0].block, leaker);
    assert.ok(frames.slice(1).every((frame) => isOpaque(frame.block) && isOpaque(frame.code)));
    assertTokensFollowIdentity(frames, trusted.frames);
    // The condition is the receiver of the frame that signalled it: one object, one token.
    const signal = trusted.frames.findIndex((frame) => frame.selector === 'signal');
    assert.ok(isOpaque(result.conditionReport.condition));
    assert.deepEqual(frames[signal].receiver, result.conditionReport.condition);

    // The seam read no record for any of it.
    assert.deepEqual(describeTimeline(timeline), [
      ['demand', 'object/read', IMAGE, 'leaker'],
      ['demand', 'block/execute', IMAGE, 'leaker'],
      ['execute'],
    ]);
  });
});

test('(b) completed path after a handled condition: both reports hold only allowlisted fields', async () => {
  await withWorld(async ({runtime, victim, installBlock, inspect}) => {
    const source = '[ :p | p poke. [ p leak ] on: ZeroDivide do: [ :ex | ex return: 5 ] ]';
    const handledLeak = await installBlock('handled-leak', source);

    const result = await inspect({block: handledLeak, grants: [readDemand(handledLeak)], mode: 'reads-only'});

    assert.equal(result.status, 'completed');
    assert.deepEqual(result.value, integerValue(5n));
    assert.equal(result.conditionReport.handled, true);
    assertAllowlistOnly(result, [handledLeak]);

    const trusted = await trustedRun(runtime, handledLeak, [victim]);
    const divide = trusted.frames.findIndex((frame) => frame.selector === '//');
    assert.deepEqual(trusted.frames[divide].receiver, integerValue(99n));
    assertNothingUngranted(result, trusted.frames, [handledLeak]);
    for (const report of [result.stackReport, result.conditionReport.stackReport]) {
      assert.equal(report.frames.length, trusted.frames.length);
      assert.equal(report.frames[divide].receiver, null);
      assert.deepEqual(report.frames[0].block, handledLeak);
    }
    // The handler scope is reported by kind, with its class and Block as opaque tokens.
    const handler = result.conditionReport.scopes.find((scope) => scope.scopeId === result.conditionReport.handlerScopeId);
    assert.equal(handler.kind, 'handler');
    assert.ok(isOpaque(handler.conditionClass) && isOpaque(handler.block));
  });
});

test('(b) cancelled path: only allowlisted fields, and the description is not the cancellation reason', async () => {
  await withWorld(async ({runtime, installBlock, inspect}) => {
    const leaker = await installBlock('leaker', '[ :p | p poke. p leak ]');
    // Cancel at the moment `//` is dispatched to the slot content, so the cancelled stack holds
    // the Integer >> // frame, whose receiver is that content.
    const controller = new AbortController();
    const originalPrepareDispatch = runtime.invocations.prepareDispatch.bind(runtime.invocations);
    let trustedFrames = null;
    runtime.invocations.prepareDispatch = async (request, options) => {
      if (request.message?.value === '//') controller.abort('cancelled-at-divide');
      return await originalPrepareDispatch(request, options);
    };
    // The trusted frames of this very run, taken where the executor raises the cancellation.
    const originalExecute = runtime.executor.execute.bind(runtime.executor);
    runtime.executor.execute = async (activation, options) => {
      try {
        return await originalExecute(activation, options);
      } catch (error) {
        if (trustedFrames === null && error?.frames?.length) trustedFrames = captureActivationStackReport(error.frames).frames;
        throw error;
      }
    };
    try {
      const result = await inspect({
        block: leaker,
        grants: [readDemand(leaker)],
        mode: 'reads-only',
        signal: controller.signal,
      });

      assert.equal(result.status, 'cancelled');
      assert.equal(result.description, 'activation cancelled');
      assert.equal(result.conditionReport, null);
      assertAllowlistOnly(result, [leaker]);

      const divide = trustedFrames.findIndex((frame) => frame.selector === '//');
      assert.deepEqual(trustedFrames[divide].receiver, integerValue(99n));
      assertNothingUngranted(result, trustedFrames, [leaker]);
      assert.equal(result.stackReport.frames.length, trustedFrames.length);
      assert.equal(result.stackReport.frames[divide].receiver, null);
      assert.deepEqual(result.stackReport.frames[0].block, leaker);
    } finally {
      runtime.invocations.prepareDispatch = originalPrepareDispatch;
      delete runtime.executor.execute;
    }
  });
});

test('(b) clean completed path: the value, an empty stack report and no condition report', async () => {
  await withWorld(async ({installBlock, inspect}) => {
    const reader = await installBlock('reader', '[ :p | p poke. p hits ]');

    const result = await inspect({block: reader, grants: [readDemand(reader)], mode: 'reads-only'});

    assertAllowlistOnly(result, [reader]);
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.value, integerValue(99n));
    assert.equal(result.conditionReport, null);
    assert.deepEqual(result.stackReport.frames, []);
  });
});

test('(b) frame metadata is Block record content: neither it nor the id of the Block it belongs to is returned', async () => {
  await withWorld(async ({runtime, installBlock, inspect}) => {
    const secretBlock = await installBlock('secret-block', '[ Error new signal ]', {secret: RECORD_CONTENT});
    const caller = await installBlock('caller', '[ :b | b value ]');

    const result = await inspect({
      block: caller,
      arguments: [secretBlock],
      grants: [readDemand(caller)],
      mode: 'reads-only',
    });

    assert.equal(result.status, 'unhandled-condition');
    assertAllowlistOnly(result, [caller]);
    // The fixture is real: the trusted report of the same run carries that Block's id and metadata.
    const trusted = await trustedRun(runtime, caller, [secretBlock]);
    assert.deepEqual(
      trusted.frames.filter((frame) => frame.block?.objectId === secretBlock.objectId).map((frame) => frame.metadata.secret),
      [RECORD_CONTENT],
    );
    assertNothingUngranted(result, trusted.frames, [caller]);
    assert.ok(!reportText(result).includes(RECORD_CONTENT));
    assert.ok(!reportText(result).includes(secretBlock.objectId));
  });
});

test('(b) whatever a run puts into the condition runtime, only allowlisted fields come back', async () => {
  await withWorld(async ({installBlock, timeline, inspect}) => {
    const entry = await installBlock('entry', '[ :p | 1 ]');
    const secret = objectRef(IMAGE, 'SECRET-OBJECT');
    // A run that fills every field of the condition runtime with content the caller holds nothing
    // on, including values outside each closed vocabulary. `ending` chooses the return path.
    const hostileExecutor = (ending) => ({
      async execute(activation, {conditionRuntime}) {
        timeline.push({event: 'execute'});
        conditionRuntime.enterRestart({name: 'SECRET-RESTART-NAME', block: secret, description: 'SECRET-RESTART-TEXT'});
        const scopeId = conditionRuntime.enterProtection({kind: 'SECRET-KIND', block: secret, authorityToken: null});
        const frameId = conditionRuntime.enterActivationFrame({
          block: secret,
          code: objectRef(IMAGE, 'SECRET-CODE'),
          languageId: 'SECRET-LANGUAGE',
          representation: 'SECRET-REPRESENTATION',
          executionLane: 'SECRET-LANE',
          receiver: textValue('SECRET-RECEIVER'),
          selector: 'SECRET-SELECTOR',
          definingBehavior: objectRef(IMAGE, 'SECRET-BEHAVIOR'),
          metadata: {secret: 'SECRET-METADATA'},
          wasmState: 'SECRET-STATE',
        });
        conditionRuntime.updateActivationFrameWasmState(frameId, {
          wasmState: 'suspended',
          suspensionCount: 1,
          lastSuspension: {entry: 'SECRET-ENTRY'},
          event: 'suspend',
        });
        const frames = conditionRuntime.snapshotActivationFrames();
        const snapshot = conditionRuntime.recordSignalSnapshot({
          condition: textValue('SECRET-CONDITION'),
          description: 'SECRET-DESCRIPTION',
          handled: ending === 'completed',
          handlerScopeId: scopeId,
          frames,
          scopes: conditionRuntime.snapshotScopes(),
          restarts: conditionRuntime.snapshotRestarts(),
        });
        if (ending === 'cancelled') throw new ActivationCancelledError('SECRET-REASON', {frames});
        if (ending === 'unhandled') {
          const error = new Error('SECRET-MESSAGE');
          error.name = 'SECRET-ERROR-NAME';
          error.conditionSnapshot = snapshot;
          throw error;
        }
        return textValue('the answer');
      },
    });

    for (const [ending, status] of [['completed', 'completed'], ['unhandled', 'unhandled-condition'], ['cancelled', 'cancelled']]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await inspect({
        block: entry,
        executor: hostileExecutor(ending),
        grants: [readDemand(entry), executeDemand(entry)],
      });

      assert.equal(result.status, status);
      assertAllowlistOnly(result, [entry]);
      assert.ok(!reportText(result).includes('SECRET'), `${ending}: ${reportText(result)}`);
      const [frame] = result.stackReport.frames;
      assert.deepEqual(
        [frame.block, frame.receiver, frame.executionLane, frame.wasmState],
        [{opaqueId: 1}, null, null, 'suspended'],
      );
      if (ending === 'cancelled') continue;
      // What is returned for the condition: handled or not, its handler scope, and its identity.
      // This condition is an immediate Value, so its identity is null.
      assert.equal(result.conditionReport.condition, null);
      assert.equal(result.conditionReport.handled, ending === 'completed');
      assert.deepEqual(result.conditionReport.scopes.map((scope) => [scope.kind, scope.block]), [['protection', {opaqueId: 1}]]);
      assert.deepEqual(
        result.conditionReport.restarts.map((restart) => [restart.name, restart.block, restart.source, restart.active]),
        [[null, {opaqueId: 1}, 'condition-runtime', true]],
      );
      if (ending === 'completed') {
        assert.deepEqual(result.value, textValue('the answer'));
        assert.deepEqual(
          result.stackReport.wasmResumptions.map((entry) => [entry.block, entry.event, entry.wasmState]),
          [[{opaqueId: 1}, 'suspend', 'suspended']],
        );
      }
    }
  });
});

test('(b) an identity demanded in this call is returned as itself, also when it was demanded after the run', async () => {
  await withWorld(async ({runtime, installBlock, inspect}) => {
    // The Block that signals is also the restart chain's handler target.
    const signaller = await installBlock('restart-target', '[ Error new signal ]');
    const entry = await installBlock('entry', '[ :b | [ b value ] on: Error do: [ :ex | ex return: 5 ] ]');
    const binding = await installRestartChain(runtime, signaller);
    const trusted = await trustedRun(runtime, entry, [signaller]);
    const reached = trusted.frames.findIndex((frame) => frame.block.objectId === signaller.objectId);
    assert.ok(reached > 0, 'the run reaches the signalling Block');

    // Without the chain, nothing asks the caller for the signalling Block: it is a token.
    const unasked = await inspect({block: entry, arguments: [signaller], grants: [readDemand(entry)], mode: 'reads-only'});
    assert.ok(isOpaque(unasked.conditionReport.stackReport.frames[reached].block));

    // With the chain, the caller is asked `object/read` for it after the run, and holds it.
    const chainRecords = CHAIN_RECORD_IDS.map((objectId) => objectRef(IMAGE, objectId));
    const asked = await inspect({
      block: entry,
      arguments: [signaller],
      grants: [readDemand(entry), executeDemand(entry), readDemand(binding), ...chainRecords.map(readDemand)],
      restartBindingRef: binding,
    });
    assertAllowlistOnly(asked, [entry, binding, ...chainRecords]);
    assert.deepEqual(asked.conditionReport.stackReport.frames[reached].block, signaller);
    assert.deepEqual(asked.conditionReport.stackReport.frames[0].block, entry);
    assert.ok(isOpaque(asked.conditionReport.stackReport.frames[reached].code), 'its code was not asked for');
  });
});

// --- controls: these passed before the repair and still pass ---

test('control: with no grant on the Block the seam refuses before running, and the fixture Block really writes', async () => {
  await withWorld(async ({runtime, victim, installBlock, hitsOf, timeline, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');
    const before = await hitsOf(victim);

    await assert.rejects(
      () => inspect({block: mutator, grants: []}),
      (error) => error instanceof AuthorityError && error.operation === OBJECT_READ_OPERATION,
    );
    assert.equal(executions(timeline), 0);
    assert.deepEqual(await hitsOf(victim), before);

    // The trusted path: the same Block, run directly, writes the victim. So the red (a) tests
    // observe a real effect rather than a Block that does nothing.
    const activation = await runtime.invocations.prepareActivation({block: mutator, arguments: [victim]});
    assert.deepEqual(await runtime.executor.execute(activation), integerValue(99n));
    assert.deepEqual(await hitsOf(victim), integerValue(99n));
    assert.notDeepEqual(before, integerValue(99n));
  });
});

test('control: a caller allowed every demand gets the value, a signal-time stack and the restart from the chain', async () => {
  await withWorld(async ({runtime, installBlock, timeline, inspect}) => {
    const restartBlock = await installBlock('restart-target', '[ :p | 7 ]');
    const handled = await installBlock('handled', '[ :p | [ p fail ] on: Error do: [ :ex | ex return: 5 ] ]');
    const binding = await installRestartChain(runtime, restartBlock);

    const result = await inspect({block: handled, mode: 'allow-all', restartBindingRef: binding});

    assert.equal(result.status, 'completed');
    assert.deepEqual(result.value, integerValue(5n));
    assert.equal(result.conditionReport.handled, true);
    assert.ok(result.conditionReport.stackReport.frames.length > 0);
    assert.deepEqual(
      result.conditionReport.restarts.map((entry) => [entry.name, entry.block.objectId, entry.source]),
      [[SECRET_RESTART_NAME, restartBlock.objectId, 'image-alist']],
    );
    assert.equal(executions(timeline), 1);
  });
});
