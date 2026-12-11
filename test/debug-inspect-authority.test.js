import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AuthorityError,
  OBJECT_READ_OPERATION,
  authorizedInspectExecutionCondition,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  evaluateSymmetricSmalltalkBlock,
  installSymmetricSmalltalkBlock,
  installSymmetricSmalltalkStandardImage,
  integerValue,
  objectRef,
  objectResource,
  publishSmalltalkClassGlobals,
  textValue,
} from '../src/runtime.js';

// Witnesses for bead lagrange-images-mkea. `authorizedInspectExecutionCondition` demands
// `object/read` on the activation's Block (and on `restartBindingRef`), then:
//
//   (a) RUNS the activation and returns its value;
//   (b) returns every stack frame's Block, code, receiver, selector and defining Behavior;
//   (c) after a condition, walks the restart binding's value through a pair chain and returns
//       names and Block refs from it.
//
// The rule: read authority never implicitly becomes execution or mutation authority; a ref confers
// identity, not permission; every record that is read needs its own demand first. Compare ADR 0104,
// where running a test needs an explicit execute grant on the exact entry.
//
// WHAT "CORRECT" MEANS FOR (a). The seam exists to run and inspect, so the correct behaviour is not
// "never runs". It is: a caller whose ONLY grant is `object/read` on the Block is refused with an
// `AuthorityError` before the executor is entered. The permission to start the code has to be its
// own demand; these tests do not name it, they only say `object/read` is not it. The weaker
// statement, asserted separately, is that the Image was not written.
//
// The (b) and (c) tests use a caller that is allowed every demand EXCEPT an `object/read` it holds
// no grant for. That keeps them red or green on their own claim, whatever demand a fix for (a) adds.

const IMAGE = 'debug-inspect-authority';
const LANG = 'symmetric-smalltalk';
const SECRET_RESTART_NAME = 'SECRET-RESTART';

const PROBE_METHODS = [
  {selector: 'hits', source: '[ ^hits ]'},
  // Writes the receiver's own instance variable: a durable Image write.
  {selector: 'poke', source: '[ hits := 99. ^self ]'},
  {selector: 'fail', source: '[ ^Error new signal ]'},
];

function readDemand(ref) {
  return {operation: OBJECT_READ_OPERATION, resource: objectResource(ref.imageId, ref.objectId)};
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
    const installBlock = async (blockId, source) => {
      const installed = await installSymmetricSmalltalkBlock({
        images,
        compilation,
        imageId: IMAGE,
        blockId,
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
    const inspect = async ({block, grants = [], mode = 'exact', restartBindingRef = null}) => {
      const caller = runtime.authority.issue({principal: 'principal:inspector', grants});
      // Explicit, issued, and holding no host capability: the run is image-native only.
      const executionAuthority = runtime.authority.issue({principal: 'principal:execution', grants: []});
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

// --- (a) execution under a read grant ---

test('(a) object/read on a Block is not authority to run it: the seam refuses before the executor is entered', async () => {
  await withWorld(async ({victim, installBlock, hitsOf, timeline, inspect}) => {
    const mutator = await installBlock('mutator', '[ :p | p poke. p hits ]');
    const before = await hitsOf(victim);

    await assert.rejects(
      () => inspect({block: mutator, grants: [readDemand(mutator)]}),
      (error) => error instanceof AuthorityError,
    );
    assert.equal(executions(timeline), 0, 'the executor must not be entered');
    assert.deepEqual(await hitsOf(victim), before, 'the ungranted object must not have been written');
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

// --- (b) stack-frame data ---

test('(b) the stack report names no Block, code, receiver or Behavior the caller was not asked object/read for', async () => {
  await withWorld(async ({victim, installBlock, timeline, inspect}) => {
    const failer = await installBlock('failer', '[ :p | p fail ]');

    const {result, error} = await settle(inspect({
      block: failer,
      grants: [readDemand(failer)],
      mode: 'reads-only',
    }));

    if (error) assert.ok(error instanceof AuthorityError, `expected AuthorityError, got ${error}`);
    // What the caller supplied itself (the Block, its code, the argument) is not a disclosure.
    const supplied = new Set([failer.objectId, `${failer.objectId}:code`, victim.objectId]);
    const undemanded = [];
    for (const frame of result?.stackReport?.frames ?? []) {
      for (const field of ['block', 'code', 'receiver', 'definingBehavior']) {
        const ref = frame[field];
        if (!isRef(ref) || supplied.has(ref.objectId)) continue;
        // Transient ids are minted per run; report them by field only.
        const label = ref.objectId.startsWith('~runtime/') ? `${field}: <transient>` : `${field}: ${ref.objectId}`;
        if (!demandedBefore(timeline, timeline.length, ref) && !undemanded.includes(label)) undemanded.push(label);
      }
    }
    assert.deepEqual(undemanded, [], 'frame refs returned with no object/read demand on them');
  });
});

// --- controls: pass today ---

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
