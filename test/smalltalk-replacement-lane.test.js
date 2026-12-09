import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CUIS_NATIVE_ROOT_OBJECT_IDENTITY,
  CUIS_SEMANTIC_EXPORT_V2,
  OBJECT_READ_OPERATION,
  SMALLTALK_METHOD_READ_OPERATION,
  authorizedDescribeSmalltalkMethod,
  createRuntime,
  defineMethods,
  defineMethodsFromSource,
  exportGraphBundleWithSourceMap,
  findSmalltalkKernel,
  importCuisNativePackage,
  installSmalltalkAllocationProtocol,
  installSmalltalkInstanceVariableProtocol,
  installSmalltalkKernel,
  installSymmetricSmalltalkBlock,
  integerValue,
  methodBlockRef,
  methodSource,
  objectRef,
  objectResource,
  prepareGraphBundleImport,
  reconcileMethods,
  reconcileMethodsFromSource,
  smalltalkMethodPositionResource,
  textValue,
} from '../src/runtime.js';
import {
  SmalltalkMethodLaneError,
  SmalltalkStaleMethodPositionError,
} from '../src/language/smalltalk-class-builder.js';

// Bead lagrange-images-it3: which EXECUTION LANE does a replacement of an existing native method
// compile in?
//
// The answer this file proves is the class builder's: a replacement guarded by an observed revision
// compiles in THAT REVISION'S lane. `{Class/Metaclass, selector}` is the logical position (ADR 0086
// decision 1) and the Block bound there is the immutable current revision; an E3 replacement says
// "make this position mean this source instead", and says nothing about moving it to a different
// executable representation. Since the authorized seam deliberately publishes no compiler and no
// lane knob, a lane change underneath it would be a SECOND mutation the caller neither asked for nor
// can observe through the public contract.
//
// WHY THIS OWNER AND NOT THE SEAM. `installMethods` publishes `metadata: {smalltalk: 'method',
// selector, lane}` on every method Block it installs, and already compares that field in
// `isSameInstalledMethod`. Legacy records keep those guards. The typed declaration amendment
// validates its direct semantic/executable association through the existing artifact owners here,
// not in `smalltalk-authorized-method-replacement.js`. The latter remains a thin authorized seam.
//
// Every proof here makes the competing outcomes OBSERVABLE — a distinct integer through a real send,
// and the code artifact's own representation — because the wrong implementations these tests exist
// to kill mostly still answer correctly.

const CUIS_INTEGER_ANSWER = 1;

// A service wrapper that keeps the owner's own instance behind it: `runtime.images` and
// `runtime.compilation` are class instances, so a spread copy would silently drop every prototype
// method and the fixture would fail for a reason that has nothing to do with lanes.
function intercepting(service, overrides) {
  return new Proxy(service, {
    get(target, property) {
      if (Object.hasOwn(overrides, property)) return overrides[property];
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function withKernel(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: 'app'});
    await installSmalltalkKernel({images: runtime.images, imageId: 'app'});
    await installSmalltalkInstanceVariableProtocol({images: runtime.images, imageId: 'app'});
    const kernel = await findSmalltalkKernel({images: runtime.images, imageId: 'app'});
    const options = {
      images: runtime.images,
      compilation: runtime.compilation,
      imageId: 'app',
      classRef: kernel.integerClass,
    };
    return await body(runtime, options, kernel);
  } finally {
    await runtime.close();
  }
}

let sends = 0;
async function answerOf(runtime, selector, receiver = integerValue(0)) {
  sends += 1;
  const installed = await installSymmetricSmalltalkBlock({
    images: runtime.images, imageId: 'app', id: `lane-send-${sends}`, source: `[ :receiver | receiver ${selector} ]`,
  });
  return await runtime.executor.execute(await runtime.invocations.invokeBlock(
    objectRef('app', installed.block.id), [receiver],
  ));
}

const answers = async (runtime, selector, expected, message) =>
  assert.deepEqual(await answerOf(runtime, selector), integerValue(expected), message);

// The two facts a lane claim rests on, read the way an outside observer would: the lane THIS OWNER
// recorded on the Block, and the representation of the code artifact that Block actually points at.
// Asserting only the metadata would pass for an implementation that labelled a neutral artifact
// `wasm`; asserting only the representation would pass for one that produced WASM but recorded
// nothing, which is the state the missing-metadata refusal below exists for.
async function laneOf(runtime, method) {
  const block = await runtime.images.getBlock(method.imageId, method.objectId);
  const code = await runtime.images.getCodeArtifact(block.code.imageId, block.code.objectId);
  return {lane: block.metadata?.lane ?? null, representation: code.representation};
}

const WASM = {lane: 'wasm', representation: 'wasm-function/v2'};
const NEUTRAL = {lane: 'neutral', representation: 'neutral-expression/v0'};

// ---------------------------------------------------------------------------------------------
// The rule itself, in both directions
// ---------------------------------------------------------------------------------------------

// WRONG IMPLEMENTATION THIS TEST MUST KILL: the shipped one. `reconcileMethodsFromSource` defaulted
// its lane to `neutral`, so replacing a method installed in the WASM lane — which is EVERY
// Cuis-imported method — silently recompiled it into the neutral lane. It still dispatched and still
// answered, because the executor registry selects by the artifact's representation, so nothing but
// an assertion on the representation itself can see it.
test('a replacement of a WASM-lane revision is published in the WASM lane', async () => {
  await withKernel(async (runtime, options) => {
    const selector = 'wasmAnswer';
    await defineMethodsFromSource({...options, lane: 'wasm', methods: [{selector, source: '[ ^ 1 ]'}]});
    const a = await methodBlockRef({...options, selector});
    assert.deepEqual(await laneOf(runtime, a), WASM, 'the fixture really is WASM-lane');
    await answers(runtime, selector, 1, 'and A really executes through it');

    await reconcileMethodsFromSource({
      ...options, methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: a}],
    });

    const b = await methodBlockRef({...options, selector});
    assert.notDeepEqual(b, a, 'the position advanced to a fresh immutable revision');
    assert.deepEqual(await laneOf(runtime, b), WASM, 'and the replacement kept the observed lane');
    // Both halves matter. Metadata alone would pass for an implementation that LABELLED a neutral
    // artifact `wasm`; a send alone would pass for one that migrated the representation, because
    // the executor registry selects by representation and both lanes answer correctly.
    await answers(runtime, selector, 7, 'and B executes correctly through that same lane');
  });
});

// WRONG IMPLEMENTATION THIS TEST MUST KILL: "compile every replacement in the WASM lane", which
// would satisfy the proof above on its own while migrating every neutral method in the image the
// first time anyone edited it. Preservation has to be preservation in both directions, or it is just
// a different hard-coded default.
test('a replacement of a neutral-lane revision is published in the neutral lane', async () => {
  await withKernel(async (runtime, options) => {
    const selector = 'neutralAnswer';
    await defineMethodsFromSource({...options, lane: 'neutral', methods: [{selector, source: '[ ^ 1 ]'}]});
    const a = await methodBlockRef({...options, selector});
    assert.deepEqual(await laneOf(runtime, a), NEUTRAL, 'the fixture really is neutral-lane');
    await answers(runtime, selector, 1, 'and A really executes through it');

    await reconcileMethodsFromSource({
      ...options, methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: a}],
    });

    const b = await methodBlockRef({...options, selector});
    assert.notDeepEqual(b, a);
    assert.deepEqual(await laneOf(runtime, b), NEUTRAL, 'and the replacement kept the observed lane');
    await answers(runtime, selector, 7, 'and B executes correctly through that same lane');
  });
});

// WRONG IMPLEMENTATION THIS TEST MUST KILL: preservation machinery that manufactures a revision for
// a replacement that changes nothing. ADR 0086's exact replay is decided partly BY the lane —
// `isSameInstalledMethod` compares `block.metadata.lane`, and `methodRevisionId` encodes it — so a
// preservation step that computed the lane but failed to use it for identity would turn every
// identical redefinition of a WASM method into a write, which is precisely how the shipped defect
// behaved.
test('an exact guarded replay in the observed lane stays write-free', async () => {
  await withKernel(async (runtime, options) => {
    for (const [selector, lane, expected] of [['replayWasm', 'wasm', WASM], ['replayNeutral', 'neutral', NEUTRAL]]) {
      await defineMethodsFromSource({...options, lane, methods: [{selector, source: '[ ^ 3 ]'}]});
      const a = await methodBlockRef({...options, selector});
      assert.deepEqual(await laneOf(runtime, a), expected);

      const frontier = await runtime.images.frontier('app');
      await reconcileMethodsFromSource({
        ...options, methods: [{selector, source: '[ ^ 3 ]', expectedCurrent: a}],
      });

      assert.equal(await runtime.images.frontier('app'), frontier,
        `${lane}: an identical guarded replay published nothing`);
      assert.deepEqual(await methodBlockRef({...options, selector}), a, 'and the binding did not move');
      assert.deepEqual(await laneOf(runtime, a), expected);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// No fallback
// ---------------------------------------------------------------------------------------------

// WRONG IMPLEMENTATION THIS TEST MUST KILL: "try the observed lane, and if it rejects the
// replacement, compile it in the other one". That is the migration E3 does not offer, performed
// silently and precisely when the caller has least reason to expect it. A replacement the observed
// lane cannot compile FAILS, and the observed revision stays current.
//
// THE FIXTURE IS A LANE-SCOPED COMPILE FAULT, NOT A SOURCE. There is no source in this repository
// that the WASM lane rejects and the neutral lane accepts: the two backends cover the same semantic
// ops, and the one bounded WASM restriction that exists (`isWasmTailEffectRestrictionError`, effects
// outside tail position) is not a rejection at all — the class builder and the compilation registry
// both answer it by falling through to the resumable backend, so it never surfaces. A fourteen-source
// probe over both lanes found no divergence. Rather than invent compiler functionality to
// manufacture one, this injects a failure at the ONE seam the lanes actually differ at: the
// compilation service request for a WASM target. The same source through the neutral lane still
// compiles under the very same faulted service, which is the "accepted by the other lane" half.
test('a replacement the observed lane cannot compile fails; it is never retried in the other lane', async () => {
  await withKernel(async (runtime, options) => {
    const selector = 'noFallback';
    await defineMethodsFromSource({...options, lane: 'wasm', methods: [{selector, source: '[ ^ 1 ]'}]});
    const a = await methodBlockRef({...options, selector});
    assert.deepEqual(await laneOf(runtime, a), WASM);

    const targets = [];
    const wasmRejected = intercepting(runtime.compilation, {
      compileArtifact: async (source, request) => {
        const target = String(request?.targetRepresentation ?? '');
        targets.push(target);
        if (target.startsWith('wasm')) throw new TypeError('this lane refuses the replacement');
        return await runtime.compilation.compileArtifact(source, request);
      },
    });

    const error = await reconcileMethodsFromSource({
      ...options,
      compilation: wasmRejected,
      methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: a}],
    }).then(() => null, (cause) => cause);

    assert.match(error?.message ?? '', /this lane refuses the replacement/,
      'the observed lane\'s rejection is the answer, not a diagnostic from a second attempt');
    // The retry itself, not only its outcome: a fallback implementation would ASK the compiler for a
    // neutral target after the WASM one refused, and this call asked for none.
    assert.ok(targets.length > 0, 'the guarded call really did reach the compiler');
    assert.deepEqual(targets.filter((target) => !target.startsWith('wasm')), [],
      'no compilation was requested in the other lane');
    assert.deepEqual(await methodBlockRef({...options, selector}), a, 'the observed revision is still current');
    assert.deepEqual(await laneOf(runtime, a), WASM, 'still in its own lane');
    await answers(runtime, selector, 1, 'and still answering what it always did');
    // NOT asserted: that nothing immutable was admitted. ADR 0086 publishes revision material before
    // the final CAS, and this owner does not promise an empty write. The load-bearing claim is the
    // narrow one above — the current binding did not move, and nothing in the other lane became it.

    // The other half of "no fallback": the identical source compiles perfectly well in the neutral
    // lane through the SAME faulted service, so the refusal above is a lane decision and not a
    // broken fixture.
    await defineMethodsFromSource({
      ...options, compilation: wasmRejected, lane: 'neutral',
      methods: [{selector: 'noFallbackSibling', source: '[ ^ 7 ]'}],
    });
    await answers(runtime, 'noFallbackSibling', 7, 'the other lane accepts exactly this source');
  });
});

// ---------------------------------------------------------------------------------------------
// The expectation is still the assumption
// ---------------------------------------------------------------------------------------------

// WRONG IMPLEMENTATION THIS TEST MUST KILL: resolving the lane by re-reading the CURRENT position.
// That would refresh half of the caller's assumption — the half nothing guards — while continuing to
// enforce the other half, and on a moved position it would silently compile against a lane the
// caller never observed. The verdict alone cannot separate the two implementations (both refuse as
// stale), so this counts the Block records actually read: the OBSERVED revision must be read and the
// WINNER must not.
test('a stale position is refused on the observation, and the winner\'s lane is never consulted', async () => {
  await withKernel(async (runtime, options) => {
    const selector = 'staleBeatsLane';
    await defineMethodsFromSource({...options, lane: 'wasm', methods: [{selector, source: '[ ^ 1 ]'}]});
    const a = await methodBlockRef({...options, selector});
    assert.deepEqual(await laneOf(runtime, a), WASM);

    // An external, UNGUARDED writer moves the position, deliberately into the other lane so that a
    // fresh-read implementation would compile in a demonstrably different one.
    await reconcileMethodsFromSource({...options, lane: 'neutral', methods: [{selector, source: '[ ^ 2 ]'}]});
    const b = await methodBlockRef({...options, selector});
    assert.deepEqual(await laneOf(runtime, b), NEUTRAL);

    const read = [];
    const watched = {
      ...options,
      images: intercepting(runtime.images, {
        getBlock: async (imageId, blockId) => {
          read.push(blockId);
          return await runtime.images.getBlock(imageId, blockId);
        },
      }),
    };

    const error = await reconcileMethodsFromSource({
      ...watched, methods: [{selector, source: '[ ^ 3 ]', expectedCurrent: a}],
    }).then(() => null, (cause) => cause);

    assert.ok(error instanceof SmalltalkStaleMethodPositionError, `unexpected: ${error?.name}: ${error?.message}`);
    assert.ok(!(error instanceof SmalltalkMethodLaneError), 'staleness, not a lane verdict');
    assert.ok(read.includes(a.objectId), 'the lane came from the revision the caller observed');
    assert.ok(!read.includes(b.objectId), 'and never from a fresh read of the current winner');
    assert.deepEqual(await methodBlockRef({...options, selector}), b, 'the winner survives');
    await answers(runtime, selector, 2, 'and still answers');
  });
});

// ---------------------------------------------------------------------------------------------
// Refusal, never a default
// ---------------------------------------------------------------------------------------------

// WRONG IMPLEMENTATION THIS TEST MUST KILL: two of them at once. "Default to neutral when the lane
// cannot be read" is the shipped behaviour wearing a preservation shape, and it would apply to
// exactly the records whose provenance is least trustworthy. And reading `metadata.lane` in
// ISOLATION would accept any Block that happens to carry the field, when what the observation has to
// be is a native method revision OF THIS POSITION.
//
// Every method binding this owner writes carries `{smalltalk: 'method', selector, lane}`, so a
// binding that does not arrived through a generic graph write — the same threat model
// `assertUniqueSelectorShape` and bead lagrange-images-jtz.2 already exist for. Each case below is
// bound at the position as the LIVE current binding, so nothing else refuses first.
//
// The ref's own shape (unpinned, local to this image) is NOT retested here: that rule belongs to
// `readExpectedCurrentBindings`, which already applied it, and a second copy is the duplication
// jtz.2 was closed to remove.
test('an observation that is not a native method revision of this position is refused, never defaulted', async () => {
  // Binds `ref` at `selector` through a generic graph write, keeping the dictionary itself
  // well-formed: only the method cell of that selector's triple changes, so hash, key and tally
  // still agree and the reader still sees an ordinary live binding.
  const plant = async (runtime, classRef, selector, ref) => {
    const behavior = await runtime.images.getObject('app', classRef.objectId);
    const dictionaryRef = behavior.slots['behavior-methods'];
    const record = await runtime.images.getObject(dictionaryRef.imageId, dictionaryRef.objectId);
    const indexed = [...record.indexed];
    let bound = 0;
    for (let index = 0; index < indexed.length; index += 3) {
      if (indexed[index + 1]?.value === selector) {
        indexed[index + 2] = ref;
        bound += 1;
      }
    }
    assert.equal(bound, 1, `the fixture needs exactly one occupied bucket for ${selector}`);
    await runtime.images.putObject('app', {
      id: record.id, shape: record.shape, slots: record.slots, indexed, metadata: record.metadata,
    }, {expectedVersion: record._version});
    return record.id;
  };

  const cases = [
    ['absent', /is not a Block in this image/, async (runtime) => {
      // A well-formed local ref that names no record at all.
      const ref = objectRef('app', 'smalltalk/block/never-written');
      assert.equal(await runtime.images.getBlock('app', ref.objectId), null);
      return ref;
    }],
    ['not a method', /is not a native method/, async (runtime) => {
      // An ordinary standalone Block: real and dispatchable, but never installed as a method, so it
      // carries none of the method metadata. Unary, so the position really does answer through it.
      const planted = await installSymmetricSmalltalkBlock({
        images: runtime.images, imageId: 'app', id: 'planted-not-a-method', source: '[ 5 ]',
      });
      assert.equal((await runtime.images.getBlock('app', planted.block.id)).metadata?.smalltalk, undefined);
      return objectRef('app', planted.block.id);
    }],
    ['non-method marker with matching selector and lane', /is not a native method/, async (runtime) => {
      // Isolates `record.metadata?.smalltalk !== 'method'` from the selector and lane checks right
      // below it: this Block carries the exact target selector ('refused') and a valid lane ('wasm'),
      // so deleting the `smalltalk !== 'method'` guard would preserve 'wasm' instead of refusing.
      const base = await installSymmetricSmalltalkBlock({
        images: runtime.images, imageId: 'app', id: 'planted-non-method-marker-base', source: '[ 5 ]',
      });
      const planted = await runtime.images.putBlock('app', {
        id: 'planted-non-method-marker',
        code: base.block.code,
        environment: base.block.environment,
        metadata: {smalltalk: 'not-a-method', selector: 'refused', lane: 'wasm'},
      });
      return objectRef('app', planted.id);
    }],
    ['another selector', /is a method of another selector/, async (runtime, options) => {
      // A genuine native method revision — same class, same lane, correct metadata — of a DIFFERENT
      // selector. Only the selector check can refuse this one.
      await defineMethodsFromSource({
        ...options, lane: 'wasm', methods: [{selector: 'elsewhere', source: '[ ^ 6 ]'}],
      });
      const ref = await methodBlockRef({...options, selector: 'elsewhere'});
      const record = await runtime.images.getBlock(ref.imageId, ref.objectId);
      assert.deepEqual(
        [record.metadata.smalltalk, record.metadata.selector, record.metadata.lane],
        ['method', 'elsewhere', 'wasm'],
        'the fixture is a real method revision, and only its SELECTOR is wrong for this position',
      );
      return ref;
    }],
  ];

  for (const [label, expectedReason, build] of cases) {
    await withKernel(async (runtime, options) => {
      const selector = 'refused';
      await defineMethodsFromSource({...options, lane: 'wasm', methods: [{selector, source: '[ ^ 1 ]'}]});
      const observed = await build(runtime, options);
      const dictionaryId = await plant(runtime, options.classRef, selector, observed);
      assert.deepEqual(await methodBlockRef({...options, selector}), observed,
        `${label}: it really is the current binding`);

      const frontier = await runtime.images.frontier('app');
      const error = await reconcileMethodsFromSource({
        ...options, methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: observed}],
      }).then(() => null, (cause) => cause);

      assert.ok(error instanceof SmalltalkMethodLaneError, `${label}: unexpected ${error?.name}: ${error?.message}`);
      assert.equal(error.name, 'SmalltalkMethodLaneError');
      assert.equal(error.cause, undefined, `${label}: a semantic refusal, carrying no backend cause`);
      assert.match(error.message, new RegExp(selector), `${label}: it names the caller's own position`);
      assert.match(error.message, expectedReason, `${label}: refused by the specific guard under test`);
      assert.ok(!error.message.includes(dictionaryId), `${label}: and not the method dictionary record`);
      assert.equal(await runtime.images.frontier('app'), frontier, `${label}: the refusal published nothing`);
      assert.deepEqual(await methodBlockRef({...options, selector}), observed, `${label}: and moved nothing`);
    });
  }
});

// WRONG IMPLEMENTATION THIS TEST MUST KILL: reading the lane back but ignoring an unknown value —
// the "default to neutral because we could not tell" branch, isolated from the shape checks above so
// that removing it reds exactly one proof.
test('a method revision recording an unknown execution lane is refused, never defaulted', async () => {
  await withKernel(async (runtime, options) => {
    const selector = 'unknownLane';
    await defineMethodsFromSource({...options, lane: 'wasm', methods: [{selector, source: '[ ^ 1 ]'}]});
    const a = await methodBlockRef({...options, selector});
    const record = await runtime.images.getBlock(a.imageId, a.objectId);
    // The same Block record in every respect except a lane nothing can compile in. Written at a
    // fresh id because revision Blocks are immutable, then bound at the position the way any other
    // generic graph write would bind one.
    const planted = await runtime.images.putBlock('app', {
      id: `${record.id}/unknown-lane`,
      code: record.code,
      environment: record.environment,
      metadata: {...record.metadata, lane: 'jvm'},
    });
    const plantedRef = objectRef('app', planted.id);
    const behavior = await runtime.images.getObject('app', options.classRef.objectId);
    const dictionaryRef = behavior.slots['behavior-methods'];
    const dictionary = await runtime.images.getObject(dictionaryRef.imageId, dictionaryRef.objectId);
    const indexed = [...dictionary.indexed];
    for (let index = 0; index < indexed.length; index += 3) {
      if (indexed[index + 1]?.value === selector) indexed[index + 2] = plantedRef;
    }
    await runtime.images.putObject('app', {
      id: dictionary.id, shape: dictionary.shape, slots: dictionary.slots, indexed, metadata: dictionary.metadata,
    }, {expectedVersion: dictionary._version});

    assert.deepEqual(await methodBlockRef({...options, selector}), plantedRef);
    await answers(runtime, selector, 1, 'it is a live binding that still executes');

    const frontier = await runtime.images.frontier('app');
    const error = await reconcileMethodsFromSource({
      ...options, methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: plantedRef}],
    }).then(() => null, (cause) => cause);

    assert.ok(error instanceof SmalltalkMethodLaneError, `unexpected: ${error?.name}: ${error?.message}`);
    assert.equal(await runtime.images.frontier('app'), frontier, 'the refusal published nothing');
    assert.deepEqual(await methodBlockRef({...options, selector}), plantedRef, 'and moved nothing');
    await answers(runtime, selector, 1);
  });
});

// WRONG IMPLEMENTATION THIS TEST MUST KILL: widening the derivation until it overrules a lane an
// internal caller actually NAMED. The rule is scoped to the case that produced it — an existing
// revision replaced under an observation with no lane named — because that is the only case the
// public E3 seam can reach, and because silently changing what a naming caller gets would be a
// worse regression than the bug being fixed. `installMethods` gets its lane from exactly three
// places, and this pins the two that must not move.
test('a named lane is still honoured, and an unguarded call still gets the default it always had', async () => {
  await withKernel(async (runtime, options) => {
    for (const [selector, lane, other, otherShape] of [
      ['namedWasm', 'wasm', 'neutral', NEUTRAL],
      ['namedNeutral', 'neutral', 'wasm', WASM],
    ]) {
      await defineMethodsFromSource({...options, lane, methods: [{selector, source: '[ ^ 1 ]'}]});
      const a = await methodBlockRef({...options, selector});

      // A guarded replacement that NAMES the other lane gets the lane it named: an internal caller
      // has decided, and this owner does not overrule it. Only the public seam, which names none,
      // is guaranteed never to migrate.
      await reconcileMethodsFromSource({
        ...options, lane: other, methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: a}],
      });
      const b = await methodBlockRef({...options, selector});
      assert.deepEqual(await laneOf(runtime, b), otherShape, `${lane}: the named lane is honoured`);
      await answers(runtime, selector, 7, `${lane}: and the result executes`);
    }

    // CREATION is untouched. `defineMethodsFromSource` cannot be guarded at all — the class builder
    // refuses `expectedCurrent` on the add-only path — so it keeps spelling its own neutral default.
    await defineMethodsFromSource({...options, methods: [{selector: 'createdDefault', source: '[ ^ 3 ]'}]});
    assert.deepEqual(await laneOf(runtime, await methodBlockRef({...options, selector: 'createdDefault'})), NEUTRAL);
    await defineMethodsFromSource({...options, lane: 'wasm', methods: [{selector: 'createdWasm', source: '[ ^ 4 ]'}]});
    assert.deepEqual(await laneOf(runtime, await methodBlockRef({...options, selector: 'createdWasm'})), WASM);
    await assert.rejects(defineMethodsFromSource({
      ...options,
      methods: [{
        selector: 'createdDefault',
        source: '[ ^ 5 ]',
        expectedCurrent: await methodBlockRef({...options, selector: 'createdDefault'}),
      }],
    }), /does not accept expectedCurrent/, 'which is why definition has no lane to preserve');

    // An UNGUARDED reconciliation is the creation-shaped half of the same entry point, and keeps
    // both of its answers: the lane it names, and neutral when it names none.
    await reconcileMethodsFromSource({...options, lane: 'wasm', methods: [{selector: 'unguardedWasm', source: '[ ^ 5 ]'}]});
    assert.deepEqual(await laneOf(runtime, await methodBlockRef({...options, selector: 'unguardedWasm'})), WASM);
    await reconcileMethodsFromSource({...options, methods: [{selector: 'unguardedDefault', source: '[ ^ 6 ]'}]});
    assert.deepEqual(await laneOf(runtime, await methodBlockRef({...options, selector: 'unguardedDefault'})), NEUTRAL);
    await answers(runtime, 'createdDefault', 3);
    await answers(runtime, 'createdWasm', 4);
    await answers(runtime, 'unguardedWasm', 5);
    await answers(runtime, 'unguardedDefault', 6);
  });
});

// WRONG IMPLEMENTATION THIS TEST MUST KILL: picking one lane for a batch whose observed revisions
// disagree, which preserves one position by migrating the other. One `installMethods` call derives
// revision identity, exact replay and code production from a single lane, so a batch that cannot be
// preserved whole is refused whole.
test('a guarded batch whose observed revisions are in different lanes is refused, not half-migrated', async () => {
  await withKernel(async (runtime, options) => {
    await defineMethodsFromSource({...options, lane: 'wasm', methods: [{selector: 'mixedWasm', source: '[ ^ 1 ]'}]});
    await defineMethodsFromSource({...options, lane: 'neutral', methods: [{selector: 'mixedNeutral', source: '[ ^ 2 ]'}]});
    const wasm = await methodBlockRef({...options, selector: 'mixedWasm'});
    const neutral = await methodBlockRef({...options, selector: 'mixedNeutral'});

    const frontier = await runtime.images.frontier('app');
    const error = await reconcileMethodsFromSource({
      ...options,
      methods: [
        {selector: 'mixedWasm', source: '[ ^ 7 ]', expectedCurrent: wasm},
        {selector: 'mixedNeutral', source: '[ ^ 8 ]', expectedCurrent: neutral},
      ],
    }).then(() => null, (cause) => cause);

    assert.ok(error instanceof SmalltalkMethodLaneError, `unexpected: ${error?.name}: ${error?.message}`);
    assert.equal(await runtime.images.frontier('app'), frontier, 'the refusal published nothing');
    assert.deepEqual(await methodBlockRef({...options, selector: 'mixedWasm'}), wasm);
    assert.deepEqual(await methodBlockRef({...options, selector: 'mixedNeutral'}), neutral);
    await answers(runtime, 'mixedWasm', 1);
    await answers(runtime, 'mixedNeutral', 2);
  });
});

// ---------------------------------------------------------------------------------------------
// Real imported Cuis pressure
// ---------------------------------------------------------------------------------------------

// WRONG IMPLEMENTATION THIS TEST MUST KILL: a preservation rule proven only on methods this test
// file installed itself. The consumer that produced this question is the Object Environment editing
// a CUIS-IMPORTED method (GitHub #218, slice D of bead lagrange-images-qax), and every Cuis-imported
// method is installed in the WASM lane by `importCuisNativePackage`. This drives the whole real
// adapter — canonical `smalltalk/cuis-semantic-export-v2` manifest, header translation, native class
// and method owners — with no Cuis runtime present, and then replaces one of its methods.
//
// It also pins the honest consequence: the imported method's revision after replacement is a native
// revision of a Cuis-ORIGIN method, still executing through the same WASM lane the import chose.
test('a Cuis-imported WASM method stays in the WASM lane when it is replaced', async () => {
  await withKernel(async (runtime, options) => {
    await installSmalltalkAllocationProtocol({
      images: runtime.images, compilation: runtime.compilation, imageId: 'app', lane: 'neutral',
    });
    const manifest = {
      format: CUIS_SEMANTIC_EXPORT_V2,
      packages: [{name: 'Fixture', requires: ['Cuis-Base']}],
      classes: [{
        identity: 'cuis-class/Fixture/LaneUnit',
        package: 'Fixture',
        name: 'LaneUnit',
        superclassName: 'Object',
        superclass: CUIS_NATIVE_ROOT_OBJECT_IDENTITY,
        instanceVariables: [],
        classVariables: [],
      }],
      methods: [{
        identity: 'cuis-method/Fixture/LaneUnit/instance/answer',
        package: 'Fixture',
        class: 'cuis-class/Fixture/LaneUnit',
        side: 'instance',
        selector: 'answer',
        source: `answer\n\t^ ${CUIS_INTEGER_ANSWER}`,
      }],
    };

    const imported = await importCuisNativePackage({
      images: runtime.images, compilation: runtime.compilation, imageId: 'app', manifest,
    });
    const unit = imported.classes.find(({identity}) => identity === 'cuis-class/Fixture/LaneUnit');
    const classOptions = {...options, classRef: unit.classRef};

    const allocate = await installSymmetricSmalltalkBlock({
      images: runtime.images, imageId: 'app', id: 'allocate-lane-unit', source: '[ :class | class basicNew ]',
    });
    const instance = await runtime.executor.execute(await runtime.invocations.invokeBlock(
      objectRef('app', allocate.block.id), [unit.classRef],
    ));

    const a = await methodBlockRef({...classOptions, selector: 'answer'});
    assert.deepEqual(await laneOf(runtime, a), WASM, 'the importer installs Cuis methods in the WASM lane');
    assert.deepEqual(await answerOf(runtime, 'answer', instance), integerValue(CUIS_INTEGER_ANSWER));

    await reconcileMethodsFromSource({
      ...classOptions, methods: [{selector: 'answer', source: '[ ^ 42 ]', expectedCurrent: a}],
    });

    const b = await methodBlockRef({...classOptions, selector: 'answer'});
    assert.notDeepEqual(b, a, 'the imported position advanced');
    assert.deepEqual(await laneOf(runtime, b), WASM,
      'and an edited Cuis-imported method is still executed through the lane it was imported into');
    assert.deepEqual(await answerOf(runtime, 'answer', instance), integerValue(42));
  });
});

// A guard on the fixture above, not a second proof of the rule: if the adapter ever stopped
// installing in the WASM lane, the Cuis proof would keep passing for the wrong reason.
test('the Cuis adapter fixture really is WASM-lane material', async () => {
  await withKernel(async (runtime) => {
    const manifest = {
      format: CUIS_SEMANTIC_EXPORT_V2,
      packages: [{name: 'Fixture', requires: ['Cuis-Base']}],
      classes: [{
        identity: 'cuis-class/Fixture/LaneProbe',
        package: 'Fixture',
        name: 'LaneProbe',
        superclassName: 'Object',
        superclass: CUIS_NATIVE_ROOT_OBJECT_IDENTITY,
        instanceVariables: [],
        classVariables: [],
      }],
      methods: [{
        identity: 'cuis-method/Fixture/LaneProbe/instance/answer',
        package: 'Fixture',
        class: 'cuis-class/Fixture/LaneProbe',
        side: 'instance',
        selector: 'answer',
        source: 'answer\n\t^ 1',
      }],
    };
    await importCuisNativePackage({
      images: runtime.images, compilation: runtime.compilation, imageId: 'app', manifest,
    });
    const blocks = (await runtime.images.listRecords('app')).filter((record) =>
      record.kind === 'block' && record.metadata?.smalltalk === 'method' && record.metadata.selector === 'answer');
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].metadata.lane, 'wasm');
  });
});


// ---------------------------------------------------------------------------------------------
// Typed method declarations over reminted, metadata-free material (ADR 0096 amendment)
// ---------------------------------------------------------------------------------------------
//
// A lower-cost owner fixture complements the application-scale Life witness. Graph bundle v1
// remints record identities and drops descriptive metadata, so these tests pass real method
// material through the ordinary graph owner and bind the copy at an existing native position in
// trusted setup. That isolates lane/replay semantics from kernel and class migration.

// Trusted setup only: point one existing selector position at `ref`.
async function bindAt(images, options, selector, ref) {
  const behavior = await images.getObject('app', options.classRef.objectId);
  const dictionaryRef = behavior.slots['behavior-methods'];
  const record = await images.getObject('app', dictionaryRef.objectId);
  const indexed = [...record.indexed];
  let bound = 0;
  for (let index = 0; index < indexed.length; index += 3) {
    if (indexed[index + 1]?.value === selector) {
      indexed[index + 2] = ref;
      bound += 1;
    }
  }
  assert.equal(bound, 1);
  await images.putObject('app', {
    id: record.id, shape: record.shape, slots: record.slots, indexed, metadata: record.metadata,
  }, {expectedVersion: record._version});
  assert.deepEqual(await methodBlockRef({...options, selector}), ref);
}

// `bindCaptures` reuses the complete captured infrastructure closure of the original (the shape a
// guarded managed installation produces); without it the captured primitives are copied too, which
// is a genuinely different definition.
async function bindReminted(images, options, selector, original, {bindCaptures = true} = {}) {
  const exported = await exportGraphBundleWithSourceMap({images, roots: {method: original}});
  // The method is a new revision identity; its already-installed captured
  // infrastructure is not. Reuse the complete actual capture closure in
  // this same-image fixture, never infer equivalence from matching names.
  const preboundLocalRefs = {};
  const originalBlock = await images.getBlock('app', original.objectId);
  if (bindCaptures && originalBlock.environment) {
    const environment = await images.getLexicalEnvironment('app', originalBlock.environment.objectId);
    const roots = Object.fromEntries(Object.entries(environment.bindings)
      .filter(([, binding]) => binding.value?.kind === 'ref')
      .map(([id, binding]) => [id, binding.value]));
    if (Object.keys(roots).length > 0) {
      const captured = await exportGraphBundleWithSourceMap({images, roots});
      const retainedIds = new Set(Object.values(captured.localToSourceRef).map((ref) => ref.objectId));
      for (const [localId, ref] of Object.entries(exported.localToSourceRef)) {
        if (retainedIds.has(ref.objectId)) preboundLocalRefs[localId] = ref;
      }
    }
  }
  const plan = await prepareGraphBundleImport({
    images, targetImageId: 'app', bundle: exported.bundle,
    expectedContentIdentity: exported.contentIdentity, preboundLocalRefs,
  });
  await images.createRecords('app', plan.recordInputs);
  const ref = plan.roots.method;
  assert.notDeepEqual(ref, original);
  assert.deepEqual((await images.getBlock('app', ref.objectId)).metadata, {});
  await bindAt(images, options, selector, ref);
  return ref;
}

// The explicit edges an outside observer follows from a method Block: executable, its direct
// semantic input, the retained declaration, and the capture environment.
async function methodArtifacts(images, ref) {
  const block = await images.getBlock('app', ref.objectId);
  const code = await images.getCodeArtifact('app', block.code.objectId);
  const semantic = await images.getCodeArtifact('app', code.derivedFrom[0].objectId);
  const declaration = semantic.derivedFrom?.length === 1
    ? await images.getCodeArtifact('app', semantic.derivedFrom[0].objectId) : null;
  const environment = block.environment
    ? await images.getLexicalEnvironment('app', block.environment.objectId) : null;
  return {block, code, semantic, declaration, environment};
}

// A refused guarded replacement names the lane owner's error and publishes nothing.
async function refusesWithoutWrites({images, options, watched, selector, observed, reason}) {
  const before = await images.frontier('app');
  await assert.rejects(reconcileMethodsFromSource({
    ...options, images: watched, methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: observed}],
  }), (error) => {
    assert.equal(error.name, 'SmalltalkMethodLaneError');
    assert.match(error.message, reason);
    return true;
  });
  assert.equal(await images.frontier('app'), before, 'a refusal publishes nothing');
  assert.deepEqual(await methodBlockRef({...options, selector}), observed);
}

const otherLane = (lane) => (lane === 'wasm' ? 'neutral' : 'wasm');

test('typed reminted methods preserve both lanes and source, refuse contradictory declarations, and replay without writes', async () => {
  await withKernel(async (runtime, options) => {
    const {images} = runtime;
    for (const [lane, selector, expectedLane] of [['neutral', 'typedNeutral', NEUTRAL], ['wasm', 'typedWasm', WASM]]) {
      const source = '[ ^ 3 ]';
      await defineMethodsFromSource({
        ...options, lane, methods: [{selector, source, retainMethodDefinition: true}],
      });
      const original = await methodBlockRef({...options, selector});
      // A graph copy that changes captured identities is not an exact replay,
      // even when the source and semantic program are byte-identical.
      const copied = await bindReminted(images, options, selector, original, {bindCaptures: false});
      const copiedBlock = await images.getBlock('app', copied.objectId);
      const originalBlock = await images.getBlock('app', original.objectId);
      const copiedEnv = await images.getLexicalEnvironment('app', copiedBlock.environment.objectId);
      const originalEnv = await images.getLexicalEnvironment('app', originalBlock.environment.objectId);
      assert.notDeepEqual(copiedEnv.bindings, originalEnv.bindings);
      await reconcileMethodsFromSource({
        ...options, methods: [{selector, source, expectedCurrent: copied}],
      });
      assert.notDeepEqual(await methodBlockRef({...options, selector}), copied,
        'different capture identities require a new binding');
      const observed = await bindReminted(images, options, selector, original);
      const block = await images.getBlock('app', observed.objectId);
      const installedEnv = await images.getLexicalEnvironment('app', block.environment.objectId);
      assert.deepEqual(installedEnv.bindings, originalEnv.bindings, 'reuse exact captured identities');
      const code = await images.getCodeArtifact('app', block.code.objectId);
      const semantic = await images.getCodeArtifact('app', code.derivedFrom[0].objectId);
      const retained = await images.getCodeArtifact('app', semantic.derivedFrom[0].objectId);
      assert.deepEqual(JSON.parse(retained.content.value), {selector, source, lane});
      await answers(runtime, selector, 3);

      const before = await images.frontier('app');
      for (const replacement of [
        {...retained, content: textValue(JSON.stringify({selector: 'wrong', source, lane}))},
        {...retained, content: textValue(JSON.stringify({selector, source, lane: lane === 'wasm' ? 'neutral' : 'wasm'}))},
        {...retained, content: textValue(JSON.stringify({selector, source}))},
        {...retained, representation: 'symmetric-smalltalk/source-v0', content: textValue(source)},
      ]) {
        const watched = intercepting(images, {
          getCodeArtifact: async (imageId, id) => id === retained.id
            ? replacement : images.getCodeArtifact(imageId, id),
        });
        await assert.rejects(reconcileMethodsFromSource({
          ...options, images: watched, methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: observed}],
        }), {name: 'SmalltalkMethodLaneError'});
        assert.equal(await images.frontier('app'), before);
        assert.deepEqual(await methodBlockRef({...options, selector}), observed);
      }
      if (lane === 'wasm') {
        const moduleRef = code.derivedFrom[1];
        const module = await images.getCodeArtifact('app', moduleRef.objectId);
        // Prove the accepted cache-hit shape independently of Life. The
        // compilation input has the same semantic content at another ref;
        // it does not need the typed source declaration itself.
        const originalCode = await images.getCodeArtifact('app', originalBlock.code.objectId);
        const originalSemantic = await images.getCodeArtifact('app', originalCode.derivedFrom[0].objectId);
        assert.notEqual(originalSemantic.id, semantic.id);
        const equivalent = intercepting(images, {
          getCodeArtifact: async (imageId, id) => id === module.id
            ? {...module, derivedFrom: [objectRef('app', originalSemantic.id)]} : images.getCodeArtifact(imageId, id),
        });
        await reconcileMethodsFromSource({
          ...options, images: equivalent, methods: [{selector, source, expectedCurrent: observed}],
        });
        assert.equal(await images.frontier('app'), before);
        assert.deepEqual(await methodBlockRef({...options, selector}), observed);
        const watched = intercepting(images, {
          getCodeArtifact: async (imageId, id) => id === module.id
            ? {...module, derivedFrom: [objectRef('app', retained.id)]} : images.getCodeArtifact(imageId, id),
        });
        await assert.rejects(reconcileMethodsFromSource({
          ...options, images: watched, methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: observed}],
        }), /different semantic member/);
        assert.equal(await images.frontier('app'), before);
      }
      await reconcileMethodsFromSource({
        ...options, methods: [{selector, source, expectedCurrent: observed}],
      });
      assert.equal(await images.frontier('app'), before, 'identical replay over reminted IDs is write-free');
      assert.deepEqual(await methodBlockRef({...options, selector}), observed);
      const changed = '[ ^ 7 ]';
      await reconcileMethodsFromSource({
        ...options, methods: [{selector, source: changed, expectedCurrent: observed}],
      });
      const next = await methodBlockRef({...options, selector});
      assert.notDeepEqual(next, observed);
      assert.deepEqual(await laneOf(runtime, next), expectedLane);
      assert.equal(await methodSource({images, imageId: 'app', blockRef: next, selector}), changed);
      const newBlock = await images.getBlock('app', next.objectId);
      const newCode = await images.getCodeArtifact('app', newBlock.code.objectId);
      const newSemantic = await images.getCodeArtifact('app', newCode.derivedFrom[0].objectId);
      const newDeclaration = await images.getCodeArtifact('app', newSemantic.derivedFrom[0].objectId);
      assert.deepEqual(JSON.parse(newDeclaration.content.value), {selector, source: changed, lane});
      const after = await images.frontier('app');
      await assert.rejects(reconcileMethodsFromSource({
        ...options, methods: [{selector, source: '[ ^ 9 ]', expectedCurrent: observed}],
      }), {name: 'SmalltalkStaleMethodPositionError'});
      assert.equal(await images.frontier('app'), after);
      await reconcileMethodsFromSource({
        ...options, methods: [{selector, source: changed, expectedCurrent: next}],
      });
      assert.equal(await images.frontier('app'), after, 'identical replay of successor is write-free');
      await answers(runtime, selector, 7);
      assert.deepEqual(await images.getBlock('app', observed.objectId), block);
    }
  });
});

// WRONG IMPLEMENTATION THIS TEST MUST KILL: one that lets the typed declaration silently win over a
// local annotation that contradicts it. A locally authored typed revision carries BOTH the legacy
// Block annotation and the declaration; a record where they disagree did not come from this owner.
test('a locally authored typed revision refuses annotations that contradict its declaration', async () => {
  await withKernel(async (runtime, options) => {
    const {images} = runtime;
    for (const lane of ['neutral', 'wasm']) {
      const selector = `annotated${lane}`;
      await defineMethodsFromSource({
        ...options, lane, methods: [{selector, source: '[ ^ 3 ]', retainMethodDefinition: true}],
      });
      const observed = await methodBlockRef({...options, selector});
      const {block, declaration} = await methodArtifacts(images, observed);
      assert.equal(block.metadata.methodDefinition, 'symmetric-smalltalk/method-source/v1');
      const withBlock = (metadata) => intercepting(images, {
        getBlock: async (imageId, id) => id === block.id
          ? {...block, metadata} : images.getBlock(imageId, id),
      });
      for (const [metadata, reason] of [
        [{...block.metadata, lane: otherLane(lane)}, /disagrees with the annotated execution lane/],
        [{...block.metadata, selector: 'another'}, /a method of another selector/],
        [{...block.metadata, methodDefinition: 'symmetric-smalltalk/method-source/v9'}, /unsupported method declaration/],
      ]) {
        await refusesWithoutWrites({images, options, watched: withBlock(metadata), selector, observed, reason});
      }
      // The annotation claims a typed declaration that the retained source does not carry.
      await refusesWithoutWrites({
        images, options, selector, observed, reason: /not a native method/,
        watched: intercepting(images, {
          getCodeArtifact: async (imageId, id) => id === declaration.id
            ? {...declaration, representation: 'symmetric-smalltalk/source-v0', content: textValue('[ ^ 3 ]')}
            : images.getCodeArtifact(imageId, id),
        }),
      });
      // Unmodified, the same revision is replaceable and stays typed in its lane.
      await reconcileMethodsFromSource({
        ...options, methods: [{selector, source: '[ ^ 7 ]', expectedCurrent: observed}],
      });
      const next = await methodBlockRef({...options, selector});
      assert.equal((await laneOf(runtime, next)).lane, lane);
      assert.equal(await methodSource({images, imageId: 'app', blockRef: next, selector}), '[ ^ 7 ]');
    }
  });
});

// The WASM half of typed admission. ADR 0012 lets one compiled module serve several
// content-equivalent semantic inputs, so the reused module's compilation input is NOT the record the
// function wrapper names. The owner therefore follows the function table to the selected member and
// compares the compiler's own input projection there.
//
// WRONG IMPLEMENTATIONS THIS TEST MUST KILL: requiring record identity (rejects every legitimate
// cache hit, the #387 failure A); accepting any member, a fixed position, a foreign image's
// artifact, another language's artifact or an incompatible module.
test('typed WASM admission follows the function table to the compiled input it actually selects', async () => {
  await withKernel(async (runtime, options) => {
    const {images} = runtime;

    // A REAL cache hit, no read facade: the same source is first compiled for a legacy revision and
    // then authored again as a typed declaration, so the second function wraps the first module.
    const reused = 'reusedModule';
    const source = '[ ^ 3 ]';
    await defineMethodsFromSource({...options, lane: 'wasm', methods: [{selector: reused, source, retainSource: true}]});
    const legacy = await methodArtifacts(images, await methodBlockRef({...options, selector: reused}));
    await reconcileMethodsFromSource({
      ...options, lane: 'wasm', methods: [{selector: reused, source, retainMethodDefinition: true}],
    });
    const typed = await methodBlockRef({...options, selector: reused});
    const authored = await methodArtifacts(images, typed);
    assert.deepEqual(authored.code.derivedFrom[1], legacy.code.derivedFrom[1], 'the typed revision reuses the legacy module');
    assert.notEqual(authored.semantic.id, legacy.semantic.id, 'through a different semantic record');
    const observedReuse = await bindReminted(images, options, reused, typed);
    const transported = await methodArtifacts(images, observedReuse);
    const transportedModule = await images.getCodeArtifact('app', transported.code.derivedFrom[1].objectId);
    assert.equal(transportedModule.derivedFrom.length, 1);
    assert.notEqual(transportedModule.derivedFrom[0].objectId, transported.semantic.id,
      'the reminted module still names its ORIGINAL compilation input, not the wrapper\'s');
    const reuseFrontier = await images.frontier('app');
    await reconcileMethodsFromSource({...options, methods: [{selector: reused, source, expectedCurrent: observedReuse}]});
    assert.equal(await images.frontier('app'), reuseFrontier, 'a real cache-hit graph is admitted and replays without writes');
    await answers(runtime, reused, 3);
    await reconcileMethodsFromSource({...options, methods: [{selector: reused, source: '[ ^ 8 ]', expectedCurrent: observedReuse}]});
    assert.deepEqual(await laneOf(runtime, await methodBlockRef({...options, selector: reused})), WASM);
    await answers(runtime, reused, 8);

    // A grouped module: the method and its nested Block are two ordered members of one module.
    const selector = 'groupedModule';
    const nested = '[ ^ [ :x | x ] value: 3 ]';
    await defineMethodsFromSource({
      ...options, lane: 'wasm', methods: [{selector, source: nested, retainMethodDefinition: true}],
    });
    const observed = await bindReminted(images, options, selector, await methodBlockRef({...options, selector}));
    const {code, semantic} = await methodArtifacts(images, observed);
    const module = await images.getCodeArtifact('app', code.derivedFrom[1].objectId);
    const contract = JSON.parse(module.content.value);
    assert.deepEqual(contract.functions.map(({memberIndex}) => memberIndex), [0, 1]);
    assert.equal(module.derivedFrom.length, 2);
    assert.deepEqual(module.derivedFrom[0], objectRef('app', semantic.id));
    const withArtifacts = (overrides) => intercepting(images, {
      getCodeArtifact: async (imageId, id) => {
        for (const [match, artifact] of overrides) {
          if (match(imageId, id)) return artifact;
        }
        return images.getCodeArtifact(imageId, id);
      },
    });
    const isModule = (imageId, id) => imageId === 'app' && id === module.id;
    const before = await images.frontier('app');
    const admitted = async (watched, message) => {
      await reconcileMethodsFromSource({
        ...options, images: watched, methods: [{selector, source: nested, expectedCurrent: observed}],
      });
      assert.equal(await images.frontier('app'), before, message);
      assert.deepEqual(await methodBlockRef({...options, selector}), observed);
    };
    await admitted(images, 'the unmodified grouped module is admitted');

    // The same module with its members consistently renumbered: the function table says the method
    // is member 1, and the provenance list is reordered to match. Selection follows the table.
    const renumbered = {
      ...module,
      content: textValue(JSON.stringify({
        ...contract,
        functions: contract.functions.map((entry) => ({...entry, memberIndex: 1 - entry.memberIndex})),
      })),
      derivedFrom: [module.derivedFrom[1], module.derivedFrom[0]],
    };
    await admitted(withArtifacts([[isModule, renumbered]]), 'a consistently renumbered member table is admitted');

    const refused = (overrides, reason) => refusesWithoutWrites({
      images, options, watched: withArtifacts(overrides), selector, observed, reason,
    });
    // Provenance reordered WITHOUT renumbering: the selected member is now the nested Block's input.
    await refused([[isModule, {...module, derivedFrom: [module.derivedFrom[1], module.derivedFrom[0]]}]],
      /selects a different semantic member/);
    // Missing member.
    await refused([[isModule, {...module, derivedFrom: []}]], /semantic member|module selection/);
    // An equal-content artifact in ANOTHER image is not this module's local compilation input.
    await refused([
      [isModule, {...module, derivedFrom: [objectRef('elsewhere', semantic.id), module.derivedFrom[1]]}],
      [(imageId, id) => imageId === 'elsewhere' && id === semantic.id, {...semantic, imageId: 'elsewhere'}],
    ], /selects a different semantic member/);
    // Equal representation and content under another language is a different compilation input.
    await refused([
      [isModule, {...module, derivedFrom: [objectRef('app', 'foreign-language-input'), module.derivedFrom[1]]}],
      [(imageId, id) => imageId === 'app' && id === 'foreign-language-input',
        {...semantic, id: 'foreign-language-input', languageId: 'common-lisp'}],
    ], /selects a different semantic member/);
    // The module itself: absent, or not this language's compiled module.
    await refused([[isModule, null]], /no compatible local module/);
    await refused([[isModule, {...module, languageId: 'common-lisp'}]], /no compatible local module/);
    await refused([[isModule, {...module, imageId: 'elsewhere'}]], /no compatible local module/);
  });
});

// Exact guarded replay over reminted ids compares the whole definition the caller would publish,
// one property at a time. Each case below differs from the observed revision in exactly ONE respect
// and must therefore advance the position instead of reporting a write-free success.
//
// WRONG IMPLEMENTATION THIS TEST MUST KILL: a replay check that, having lost the deterministic ids
// the authoring path compares, quietly compares less than the authoring path did.
test('guarded replay over a reminted typed revision is exact in source, program, provenance and captures', async () => {
  await withKernel(async (runtime, options) => {
    const {images} = runtime;
    const selector = 'exactReplay';
    const source = '[ ^ 3 ]';
    await defineMethodsFromSource({
      ...options, lane: 'neutral', methods: [{selector, source, retainMethodDefinition: true}],
    });
    const original = await methodBlockRef({...options, selector});
    const fresh = () => bindReminted(images, options, selector, original);

    // Control: nothing differs.
    let observed = await fresh();
    let before = await images.frontier('app');
    await reconcileMethodsFromSource({...options, methods: [{selector, source, expectedCurrent: observed}]});
    assert.equal(await images.frontier('app'), before, 'the identical definition is a write-free replay');

    const advances = async (request, watched, message) => {
      await reconcileMethodsFromSource({
        ...options, images: watched, methods: [{selector, source, ...request, expectedCurrent: observed}],
      });
      const next = await methodBlockRef({...options, selector});
      assert.notDeepEqual(next, observed, message);
      return next;
    };

    // Source text alone: whitespace compiles to the identical program, yet the declaration differs.
    const {semantic} = await methodArtifacts(images, observed);
    const respaced = await advances({source: '[ ^  3 ]'}, images, 'a changed source text is a new revision');
    const respacedArtifacts = await methodArtifacts(images, respaced);
    assert.equal(respacedArtifacts.semantic.content.value, semantic.content.value, 'the semantic program really is unchanged');
    assert.equal(await methodSource({images, imageId: 'app', blockRef: respaced, selector}), '[ ^  3 ]');

    // Provenance: transported material carries none, so naming one is a different definition.
    observed = await fresh();
    await advances({category: 'accessing'}, images, 'a supplied category is a new revision');

    // The semantic program, with identical declared source (a read facade: in the neutral lane the
    // admission step does not compare program content, so only the replay check can see this).
    observed = await fresh();
    const artifacts = await methodArtifacts(images, observed);
    const program = JSON.parse(artifacts.semantic.content.value);
    await advances({}, intercepting(images, {
      getCodeArtifact: async (imageId, id) => id === artifacts.semantic.id
        ? {...artifacts.semantic, content: textValue(JSON.stringify({...program, parameters: [{id: 'extra', name: 'extra'}]}))}
        : images.getCodeArtifact(imageId, id),
    }), 'a different semantic program is a new revision');

    // The capture environment: a parent chain, and a foreign annotation, are not this owner's.
    for (const [change, message] of [
      [{parent: objectRef('app', 'some-other-environment')}, 'an environment with a parent is not the method environment'],
      [{metadata: {smalltalk: 'closure-environment'}}, 'a foreign environment annotation is not the method environment'],
    ]) {
      observed = await fresh();
      const {environment} = await methodArtifacts(images, observed);
      await advances({}, intercepting(images, {
        getLexicalEnvironment: async (imageId, id) => id === environment.id
          ? {...environment, ...change} : images.getLexicalEnvironment(imageId, id),
      }), message);
    }

    // A capture-free definition has NO environment; one that points at an environment is different.
    const free = 'captureFree';
    const freeMethod = {
      selector: free,
      program: {parameters: [], captures: [], body: {op: 'literal', value: integerValue(5)}},
      source: 'captureFree ^ 5',
      retainMethodDefinition: true,
    };
    await defineMethods({...options, lane: 'neutral', methods: [freeMethod]});
    const freeObserved = await bindReminted(images, options, free, await methodBlockRef({...options, selector: free}));
    const freeBlock = await images.getBlock('app', freeObserved.objectId);
    assert.equal(freeBlock.environment, null);
    before = await images.frontier('app');
    await reconcileMethods({...options, methods: [{...freeMethod, expectedCurrent: freeObserved}]});
    assert.equal(await images.frontier('app'), before, 'the capture-free definition replays without writes');
    const {environment: borrowed} = await methodArtifacts(images, await fresh());
    await reconcileMethods({
      ...options,
      images: intercepting(images, {
        getBlock: async (imageId, id) => id === freeBlock.id
          ? {...freeBlock, environment: objectRef('app', borrowed.id)} : images.getBlock(imageId, id),
      }),
      methods: [{...freeMethod, expectedCurrent: freeObserved}],
    });
    assert.notDeepEqual(await methodBlockRef({...options, selector: free}), freeObserved,
      'a capture-free definition is not a Block that carries an environment');
  });
});

// The declaration is ordinary semantic material, so it must survive being transported AGAIN: once
// unmodified, and once after an edit made in the installing image. Nested Blocks ride along in both
// lanes (a grouped module in the WASM lane, prototype Blocks in the neutral lane).
test('a typed declaration survives a second remint cycle, before and after an edit, in both lanes', async () => {
  await withKernel(async (runtime, options) => {
    const {images} = runtime;
    for (const [lane, expectedLane] of [['neutral', NEUTRAL], ['wasm', WASM]]) {
      const selector = `twice${lane}`;
      const source = '[ ^ [ :x | x ] value: 3 ]';
      await defineMethodsFromSource({
        ...options, lane, methods: [{selector, source, retainMethodDefinition: true}],
      });
      const first = await bindReminted(images, options, selector, await methodBlockRef({...options, selector}));
      const second = await bindReminted(images, options, selector, first);
      assert.notDeepEqual(second, first);
      await answers(runtime, selector, 3, 'the twice-reminted method executes');
      assert.equal(await methodSource({images, imageId: 'app', blockRef: second, selector}), source);
      const before = await images.frontier('app');
      await reconcileMethodsFromSource({...options, methods: [{selector, source, expectedCurrent: second}]});
      assert.equal(await images.frontier('app'), before, 'and replays without writes');

      const edited = '[ ^ [ :x | x ] value: 7 ]';
      await reconcileMethodsFromSource({...options, methods: [{selector, source: edited, expectedCurrent: second}]});
      const successor = await methodBlockRef({...options, selector});
      assert.equal((await laneOf(runtime, successor)).representation, expectedLane.representation);
      await answers(runtime, selector, 7);

      // The edited successor is locally authored (annotated); transporting it strips that again.
      const third = await bindReminted(images, options, selector, successor);
      assert.equal(await methodSource({images, imageId: 'app', blockRef: third, selector}), edited);
      await answers(runtime, selector, 7, 'the transported successor executes');
      const again = '[ ^ [ :x | x ] value: 9 ]';
      await reconcileMethodsFromSource({...options, methods: [{selector, source: again, expectedCurrent: third}]});
      const last = await methodBlockRef({...options, selector});
      assert.deepEqual(await laneOf(runtime, last), expectedLane, 'a second authorized edit keeps the lane');
      assert.equal(await methodSource({images, imageId: 'app', blockRef: last, selector}), again);
      await answers(runtime, selector, 9);
    }
  });
});

// A typed declaration IS its retained source. On the program-level path, where no source text is
// implied, asking for one without supplying text is refused before anything is published; otherwise
// a Block would be annotated as a typed declaration that no declaration artifact backs.
test('a typed declaration without source is refused before publication', async () => {
  await withKernel(async (runtime, options) => {
    const {images} = runtime;
    const method = {
      selector: 'undeclared',
      program: {parameters: [], captures: [], body: {op: 'literal', value: integerValue(1)}},
      retainMethodDefinition: true,
    };
    for (const lane of ['neutral', 'wasm']) {
      const before = await images.frontier('app');
      await assert.rejects(defineMethods({...options, lane, methods: [method]}),
        /retainMethodDefinition requires source/);
      assert.equal(await images.frontier('app'), before);
      assert.equal(await methodBlockRef({...options, selector: 'undeclared'}), null);
    }
  });
});

// Retention is decided per observed revision, never per call. One guarded batch that replaces a
// typed revision and a legacy one keeps the typed declaration and leaves the legacy one source-null
// (ADR 0087/0088: an authorized replacement persists no source unless the revision is typed).
test('one guarded batch retains source for the typed position only', async () => {
  await withKernel(async (runtime, options) => {
    const {images} = runtime;
    await defineMethodsFromSource({
      ...options, lane: 'wasm', methods: [
        {selector: 'batchTyped', source: '[ ^ 1 ]', retainMethodDefinition: true},
        {selector: 'batchLegacy', source: '[ ^ 2 ]'},
      ],
    });
    const typed = await methodBlockRef({...options, selector: 'batchTyped'});
    const legacy = await methodBlockRef({...options, selector: 'batchLegacy'});
    await reconcileMethodsFromSource({
      ...options, methods: [
        {selector: 'batchTyped', source: '[ ^ 3 ]', expectedCurrent: typed},
        {selector: 'batchLegacy', source: '[ ^ 4 ]', expectedCurrent: legacy},
      ],
    });
    const nextTyped = await methodBlockRef({...options, selector: 'batchTyped'});
    const nextLegacy = await methodBlockRef({...options, selector: 'batchLegacy'});
    assert.equal(await methodSource({images, imageId: 'app', blockRef: nextTyped, selector: 'batchTyped'}), '[ ^ 3 ]');
    assert.equal(await methodSource({images, imageId: 'app', blockRef: nextLegacy, selector: 'batchLegacy'}), null,
      'the legacy replacement persists no source');
    assert.deepEqual(await laneOf(runtime, nextTyped), WASM);
    assert.deepEqual(await laneOf(runtime, nextLegacy), WASM);
    await answers(runtime, 'batchTyped', 3);
    await answers(runtime, 'batchLegacy', 4);
  });
});

// A declaration states the selector it was authored for. Real graph state, no read facade: a typed
// Block bound at ANOTHER selector's position is neither that position's source nor replaceable there.
test('a typed declaration bound at another selector is neither browsable source nor replaceable there', async () => {
  await withKernel(async (runtime, options) => {
    const {images} = runtime;
    const lane = 'neutral';
    await defineMethodsFromSource({
      ...options, lane, methods: [
        {selector: 'declaredHere', source: '[ ^ 1 ]', retainMethodDefinition: true},
        {selector: 'boundThere', source: '[ ^ 2 ]', retainMethodDefinition: true},
      ],
    });
    const declared = await methodBlockRef({...options, selector: 'declaredHere'});
    const misplaced = await bindReminted(images, options, 'boundThere', declared);
    const grants = ['declaredHere', 'boundThere'].map((selector) => ({
      operation: SMALLTALK_METHOD_READ_OPERATION,
      resource: smalltalkMethodPositionResource('app', options.classRef, selector),
    }));
    const principal = runtime.authority.issue({principal: 'browser', grants: [
      {operation: OBJECT_READ_OPERATION, resource: objectResource('app', options.classRef.objectId)}, ...grants,
    ]});
    const require = (demand) => runtime.authority.require(principal, demand);
    const describe = (selector) => authorizedDescribeSmalltalkMethod({
      images, imageId: 'app', classRef: options.classRef, selector, require,
    });
    assert.equal((await describe('declaredHere')).source, '[ ^ 1 ]');
    assert.equal((await describe('boundThere')).source, null,
      'a declaration for another selector is not this position\'s source');
    await refusesWithoutWrites({
      images, options, watched: images, selector: 'boundThere', observed: misplaced,
      reason: /a method of another selector/,
    });
  });
});
