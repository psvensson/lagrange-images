import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AuthorityError,
  BLOCK_EXECUTE_OPERATION,
  ConditionRuntime,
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
// WHAT "CORRECT" MEANS FOR (b) (ADR 0112 decision 5). A frame names its Block, code, defining
// Behavior and a ref receiver by ref: an identity, for which the seam reads no record. A receiver
// that is an immediate Value is object state and is not returned.
//
// The (b) and first (c) tests use a caller that is allowed every demand EXCEPT an `object/read` it
// holds no grant for. That keeps them red or green on their own claim, whatever (a) demands.

const IMAGE = 'debug-inspect-authority';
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
    const installBlock = async (id, source) => {
      const installed = await installSymmetricSmalltalkBlock({
        images,
        compilation,
        imageId: IMAGE,
        id,
        source,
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
      const activation = await runtime.invocations.prepareActivation({block, arguments: [victim]});
      return authorizedInspectExecutionCondition({
        images: spyImages,
        executor: spyExecutor,
        invocations: runtime.invocations,
        activation,
        authority: executionAuthority,
        restartBindingRef,
        require: (demand) => {
          timeline.push({event: 'demand', operation: demand.operation, resource: demand.resource});
          if (mode === 'allow-all') return;
          if (mode === 'reads-only' && demand.operation !== OBJECT_READ_OPERATION) return;
          runtime.authority.require(caller, demand);
        },
      });
    };
    return await body({runtime, victim, installBlock, hitsOf, timeline, inspect});
  } finally {
    await runtime.close();
  }
}

const executions = (timeline) => timeline.filter((entry) => entry.event === 'execute').length;

// The timeline as short text, so an exact order reads as one list.
function describeTimeline(timeline) {
  return timeline.map((entry) => {
    if (entry.event === 'execute') return 'execute';
    if (entry.event === 'read') return `read ${entry.objectId}`;
    const {objectId} = parseObjectResource(entry.resource);
    return `demand ${entry.operation} ${objectId}`;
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
    if (entry.event !== 'read') return;
    if (!demandedBefore(timeline, index, entry) && !found.includes(entry.objectId)) found.push(entry.objectId);
  });
  return found;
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
async function installRestartChain(runtime, restartBlock) {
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
    indexed: [objectRef(IMAGE, 'chain/pair'), textValue('end')],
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

// --- (a) execution under a read grant ---

test('(a) object/read on a Block is not authority to run it: the seam refuses before the executor is entered', async () => {
  await withWorld(async ({victim, installBlock, hitsOf, timeline, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');
    const before = await hitsOf(victim);

    await assert.rejects(
      () => inspect({block: mutator, grants: [readDemand(mutator)]}),
      (error) => error instanceof AuthorityError
        && error.operation === BLOCK_EXECUTE_OPERATION
        && error.resource === objectResource(mutator.imageId, mutator.objectId),
    );
    assert.equal(executions(timeline), 0, 'the executor must not be entered');
    assert.deepEqual(await hitsOf(victim), before, 'the ungranted object must not have been written');
  });
});

test('(a) block/execute on the entry Block admits the run: object/read, then block/execute, then the executor', async () => {
  await withWorld(async ({victim, installBlock, hitsOf, timeline, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');

    const result = await inspect({block: mutator, grants: [readDemand(mutator), executeDemand(mutator)]});

    assert.equal(result.status, 'completed');
    assert.deepEqual(result.value, integerValue(99n));
    assert.deepEqual(await hitsOf(victim), integerValue(99n));
    assert.deepEqual(describeTimeline(timeline), [
      'demand object/read mutator',
      'demand block/execute mutator',
      'execute',
    ]);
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

test('(a) an absent, null or forged execution authority refuses the run before any demand', async () => {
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
      'demand object/read chain/binding',
      'demand object/read handled',
      'demand block/execute handled',
      'execute',
      // After the run: the chain as the run left it, round by round.
      'demand object/read chain/binding',
      'read chain/binding',
      'demand object/read chain/cell',
      'read chain/cell',
      'demand object/read chain/pair',
      'read chain/pair',
      'demand object/read chain/name',
      'demand object/read restart-target',
      'read chain/name',
      'read restart-target',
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

      assert.ok(error instanceof AuthorityError, `expected AuthorityError, got ${error}`);
      assert.equal(error.operation, OBJECT_READ_OPERATION);
      assert.equal(error.resource, objectResource(IMAGE, denied));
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
        && error.operation === OBJECT_READ_OPERATION
        && error.resource === objectResource(binding.imageId, binding.objectId),
    );
    assert.equal(executions(timeline), 0);
    assert.ok(!timeline.some((entry) => entry.event === 'read'));
  });
});

// --- (b) stack-frame data ---

test('(b) the stack report names Blocks, code and Behaviors by ref, and the seam reads no record for it', async () => {
  await withWorld(async ({victim, installBlock, timeline, inspect}) => {
    const failer = await installBlock('failer', '[ :p | p fail ]');

    const result = await inspect({block: failer, grants: [readDemand(failer)], mode: 'reads-only'});

    assert.equal(result.status, 'unhandled-condition');
    const frames = result.stackReport.frames;
    // Identities of what the run reached, none of which the caller holds a grant on.
    assert.ok(frames.some((frame) => frame.block?.objectId === failer.objectId));
    assert.ok(frames.some((frame) => frame.selector === 'fail' && isRef(frame.block) && isRef(frame.code)
      && isRef(frame.definingBehavior) && frame.receiver?.objectId === victim.objectId));
    // A ref is all the seam gives: it read no record, so it demanded none.
    assert.deepEqual(describeTimeline(timeline), [
      'demand object/read failer',
      'demand block/execute failer',
      'execute',
    ]);
  });
});

test('(b) a frame receiver that is an immediate Value is not returned', async () => {
  await withWorld(async ({runtime, victim, installBlock, inspect}) => {
    const leaker = await installBlock('leaker', '[ :p | p poke. p leak ]');

    const result = await inspect({block: leaker, grants: [readDemand(leaker)], mode: 'reads-only'});

    assert.equal(result.status, 'unhandled-condition');
    for (const report of [result.stackReport, result.conditionReport.stackReport]) {
      const divide = report.frames.filter((frame) => frame.selector === '//');
      assert.equal(divide.length, 1, 'the Integer >> // frame is reported');
      assert.equal(divide[0].receiver, null, 'its receiver is the content of the ungranted slot');
      for (const frame of report.frames) {
        assert.ok(frame.receiver === null || isRef(frame.receiver), `frame ${frame.frameId} returned a receiver Value`);
      }
    }

    // The fixture is real: the trusted report of the same run holds the slot content as a receiver.
    const activation = await runtime.invocations.prepareActivation({block: leaker, arguments: [victim]});
    const conditionRuntime = new ConditionRuntime();
    const {error} = await settle(runtime.executor.execute(activation, {conditionRuntime}));
    const trusted = captureActivationStackReport(error.conditionSnapshot.frames);
    assert.deepEqual(
      trusted.frames.filter((frame) => frame.selector === '//').map((frame) => frame.receiver),
      [integerValue(99n)],
    );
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

test('control: a caller allowed every demand gets the value, the signal-time stack and the restart from the chain', async () => {
  await withWorld(async ({runtime, installBlock, timeline, inspect}) => {
    const restartBlock = await installBlock('restart-target', '[ :p | 7 ]');
    const handled = await installBlock('handled', '[ :p | [ p fail ] on: Error do: [ :ex | ex return: 5 ] ]');
    const binding = await installRestartChain(runtime, restartBlock);

    const result = await inspect({block: handled, mode: 'allow-all', restartBindingRef: binding});

    assert.equal(result.status, 'completed');
    assert.deepEqual(result.value, integerValue(5n));
    assert.equal(result.conditionReport.handled, true);
    assert.ok(result.conditionReport.stackReport.frames.some((frame) => frame.selector === 'fail'));
    assert.deepEqual(
      result.conditionReport.restarts.map((entry) => [entry.name, entry.block.objectId, entry.source]),
      [[SECRET_RESTART_NAME, restartBlock.objectId, 'image-alist']],
    );
    assert.equal(executions(timeline), 1);
  });
});
