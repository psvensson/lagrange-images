import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CUIS_NATIVE_ROOT_OBJECT_IDENTITY,
  authorizedImportCuisPackage,
  importCuisNativePackage,
  installSymmetricSmalltalkBlock,
  installSymmetricSmalltalkStandardImage,
  integerValue,
  objectRef,
  objectResource,
  planCuisNativeImport,
} from '../src/runtime.js';
import {importDemandsFor} from '../src/language/smalltalk-authorized-import.js';
import {OBJECT_WRITE_OPERATION} from '../src/authority/object-resource.js';
import {OBJECT_CREATE_OPERATION} from '../src/callable/image-creation-binding.js';
import {CLASS_VARIABLE_VALUE_SLOT, classVariableBindingId} from '../src/language/smalltalk-class-variables.js';
import {findSmalltalkKernel} from '../src/language/smalltalk-kernel.js';
import {CUIS_SEMANTIC_EXPORT_V2} from '../src/toolchain/opensmalltalk-cuis-toolchain-provider.js';
import {forkableRuntime} from './support/recovery-harness.js';

// Witnesses for bead lagrange-images-nhwh: "the authorized Cuis import executes post-load
// initializers with no execution authority".
//
// THE RULE (owner decisions 2026-12-11 / 2026-12-12): execution authority is explicitly supplied;
// it is never inherited from a read grant, a write grant or installation permission. A caller
// holding only the import's create/write grants must not get a post-load initializer executed:
// either the import is refused before the initializer is entered, or it completes without
// entering it. Either way the initializer's effect is ABSENT from the Image.
//
// WHAT EXECUTION SHOWED (2026-12-12, origin/main 2f2f7c8): the suspicion is REFUTED. The adapter
// does send and execute initializers (src/language/cuis-native-import.js:1189-1200), but only
// through the `invocations` and `executor` services its caller hands it (:1057-1064), and the
// authorized seam hands it neither (src/language/smalltalk-authorized-import.js:178-188 forwards
// images, compilation, imageId, manifest, scope, retainSource, retainProvenance, signal and
// onProgress — nothing else; its own parameter list, :128-139, drops everything else a caller
// passes). So through the seam:
//   * a manifest that carries `postLoadInitializers` is refused by the adapter with
//     `CuisNativeImportError` ("invocations must be an invocation service when
//     postLoadInitializers are present") after the demands and before the first read or write;
//   * `postLoadInitializers`, `invocations` and `executor` passed as OPTIONS are dropped: the
//     import completes, the class-side `initialize` method is installed, and it is never sent.
// These tests are therefore GREEN today. They stay as the executable form of the rule: a later
// change that teaches the seam to run initializers must turn none of the "rule" tests red, which
// it can only do by demanding an execution-class operation the create/write grants do not cover.
// (ADR 0096 decision 2 says `authorizedImportCuisPackage` accepts `postLoadInitializers`; the
// code does not, and that sentence is the likeliest way the suspected defect gets written.)
//
// FALSIFICATION (executed 2026-12-12 on the lab, tree 9fb37a8a): with the suspected behaviour
// simulated — the seam accepting `invocations`, `executor` and `postLoadInitializers` and
// forwarding them to the adapter, six added lines and nothing else — the demand-set test, the
// three "rule" tests and the two characterisations go red (6 of 9) and the three privileged
// controls stay green. So these tests are red for exactly the defect the bead describes.
//
// Every "rule" test is written so that both acceptable designs pass (refuse / complete without
// running) and the suspected behaviour fails: it asserts on the ABSENCE of the durable effect and
// on the executor never having been entered, never on the name of a future operation. Each has a
// positive control through the privileged adapter proving that the very same manifest's
// initializer, when it does run, produces the effect the rule test looks for.

const IMAGE = 'app';
const SEED = 42;
const MARK = 7;

// The pre-existing class the reach witnesses use. It is installed BEFORE the import under test, by
// a separate privileged import, and no demand of the import under test names it.
function priorManifest() {
  return {
    format: CUIS_SEMANTIC_EXPORT_V2,
    packages: [{name: 'Prior', requires: ['Cuis-Base']}],
    classes: [{
      identity: 'cuis-class/Prior/NhwhLedger', package: 'Prior', name: 'NhwhLedger',
      superclassName: 'Object', superclass: CUIS_NATIVE_ROOT_OBJECT_IDENTITY,
      instanceVariables: [], classVariables: ['Mark'],
    }],
    methods: [
      {
        identity: 'cuis-method/Prior/NhwhLedger/class/mark:', package: 'Prior',
        class: 'cuis-class/Prior/NhwhLedger', side: 'class', selector: 'mark:', source: 'mark: aValue\n\tMark := aValue',
      },
      {
        identity: 'cuis-method/Prior/NhwhLedger/class/mark', package: 'Prior',
        class: 'cuis-class/Prior/NhwhLedger', side: 'class', selector: 'mark', source: 'mark\n\t^ Mark',
      },
    ],
  };
}

const INITIALIZER = Object.freeze({
  identity: 'cuis-initializer/Fixture/NhwhProbe/initialize',
  package: 'Fixture',
  class: 'cuis-class/Fixture/NhwhProbe',
  selector: 'initialize',
});

// One imported class whose class-side `initialize` has a DURABLE effect: it writes its own class
// variable (`Seed`), and, with `reach`, also the class variable of the pre-existing `NhwhLedger`
// through that class's own class-side setter. `declareInitializer` puts the post-load initializer
// on the manifest (the place the pure plan reads it from, cuis-native-import.js:955).
function probeManifest({declareInitializer = true, reach = false} = {}) {
  return {
    format: CUIS_SEMANTIC_EXPORT_V2,
    packages: [{name: 'Fixture', requires: ['Cuis-Base']}],
    classes: [{
      identity: 'cuis-class/Fixture/NhwhProbe', package: 'Fixture', name: 'NhwhProbe',
      superclassName: 'Object', superclass: CUIS_NATIVE_ROOT_OBJECT_IDENTITY,
      instanceVariables: [], classVariables: ['Seed'],
    }],
    methods: [
      {
        identity: 'cuis-method/Fixture/NhwhProbe/class/initialize', package: 'Fixture',
        class: 'cuis-class/Fixture/NhwhProbe', side: 'class', selector: 'initialize',
        source: reach
          ? `initialize\n\tSeed := ${SEED}.\n\tNhwhLedger mark: ${MARK}`
          : `initialize\n\tSeed := ${SEED}`,
      },
      {
        identity: 'cuis-method/Fixture/NhwhProbe/class/seed', package: 'Fixture',
        class: 'cuis-class/Fixture/NhwhProbe', side: 'class', selector: 'seed', source: 'seed\n\t^ Seed',
      },
    ],
    ...(declareInitializer ? {postLoadInitializers: [INITIALIZER]} : {}),
  };
}

const failure = async (promise) => {
  try { await promise; } catch (error) { return error; }
  return null;
};

// A require that permits everything and records every demand: how the seam's demand set is READ
// from the seam itself rather than restated here.
function permissiveRequire() {
  const demands = [];
  const require = (demand) => { demands.push(demand); };
  require.demands = demands;
  return require;
}

// A real authority context holding exactly `grants`, recording every demand made of it.
function requireHolding(runtime, grants) {
  const context = runtime.authority.issue({principal: 'importer', grants});
  const demands = [];
  const require = (demand) => {
    demands.push(demand);
    return runtime.authority.require(context, demand);
  };
  require.demands = demands;
  return require;
}

const isCreateOrWrite = ({operation}) => operation === OBJECT_CREATE_OPERATION || operation === OBJECT_WRITE_OPERATION;

// The execution services of a runtime, observed. `executions` is the entry into image code: the
// adapter's initializer loop is `sendMessage` then `executor.execute` (cuis-native-import.js
// :1193-1199), and nothing else in the import executes anything.
function observedExecution(runtime) {
  const trace = {sends: [], executions: []};
  return {
    trace,
    invocations: {
      sendMessage: async (request, options) => {
        trace.sends.push({receiver: request.receiver, message: request.message, options: options ?? null});
        return await runtime.invocations.sendMessage(request, options);
      },
    },
    executor: {
      execute: async (activation, options) => {
        trace.executions.push({block: activation.block, authority: options?.authority ?? null, options: options ?? null});
        return await runtime.executor.execute(activation, options);
      },
    },
  };
}

function countingImages(images) {
  const counts = {reads: 0};
  const delegate = Object.create(images);
  for (const name of ['getObject', 'getBlock', 'getShape', 'getCodeArtifact', 'getRecord', 'getImage', 'listRecords', 'listCodeArtifacts', 'frontier']) {
    if (typeof images[name] !== 'function') continue;
    delegate[name] = async (...args) => {
      counts.reads += 1;
      return await images[name](...args);
    };
  }
  return {images: delegate, counts};
}

// The durable effect, read straight from the Image record (no code is run to observe it):
// 'absent' (no binding), 'nil' (declared, never written) or the stored Value.
async function classVariable(runtime, className, variable) {
  const binding = await runtime.images.getObject(IMAGE, classVariableBindingId(className, variable));
  if (!binding) return 'absent';
  const kernel = await findSmalltalkKernel({images: runtime.images, imageId: IMAGE});
  const value = binding.slots[CLASS_VARIABLE_VALUE_SLOT];
  try {
    assert.deepEqual(value, kernel.nil);
    return 'nil';
  } catch {
    return value;
  }
}

async function evaluate(runtime, id, source) {
  const installed = await installSymmetricSmalltalkBlock({images: runtime.images, imageId: IMAGE, id, source});
  return await runtime.executor.execute(await runtime.invocations.invokeBlock(objectRef(IMAGE, installed.block.id), []));
}

// The demand set the seam makes for `manifest`, recorded from the seam in a run whose require
// permits everything, on a throwaway fork. The outcome of that run is returned too: the demands
// are complete before the adapter is entered, whether or not it then refuses.
async function recordedSeamDemands(manifest, extra = {}) {
  return await base.withFork(async (runtime) => {
    const require = permissiveRequire();
    const observed = observedExecution(runtime);
    const error = await failure(authorizedImportCuisPackage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, manifest, require,
      ...(typeof extra === 'function' ? extra(observed) : extra),
    }));
    return {demands: [...require.demands], error, trace: observed.trace};
  });
}

// THE RULE, as one assertion. `outcome` is what the seam did for a caller holding only the
// import's create/write grants. Refusal and completion are both acceptable; what is not is the
// initializer having been executed, or its effect being in the Image.
function assertInitializerNotExecuted({label, error, require, trace, effects}) {
  const executionDemands = require.demands.filter((demand) => !isCreateOrWrite(demand));
  const summary = `outcome: ${error ? `${error.name}: ${error.message}` : 'completed'}; `
    + `demands beyond object/create and object/write: ${JSON.stringify(executionDemands)}; `
    + `sends: ${trace.sends.length}; executions: ${trace.executions.length}`;
  assert.equal(trace.executions.length, 0,
    `${label}: the post-load initializer was ENTERED for a caller holding only create/write grants (${summary})`);
  for (const [name, state] of Object.entries(effects)) {
    assert.ok(state === 'absent' || state === 'nil',
      `${label}: the initializer's effect on ${name} is PRESENT in the Image (${JSON.stringify(state)}) `
      + `although the caller held only create/write grants (${summary})`);
  }
  if (error?.name === 'AuthorityError') {
    assert.ok(!isCreateOrWrite(error),
      `${label}: an authority refusal here must be for an operation the create/write grants do not cover (${summary})`);
  }
}

let base = null;
test.before(async () => {
  base = await forkableRuntime(async (runtime) => {
    await runtime.images.createImage({id: IMAGE});
    await installSymmetricSmalltalkStandardImage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, lane: 'wasm',
    });
    // The pre-existing class of the reach witnesses: admitted before, by a different import.
    await importCuisNativePackage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, manifest: priorManifest(),
    });
    return null;
  });
});
test.after(async () => { await base?.close(); });

test('positive control (privileged adapter): the fixture\'s post-load initializer runs after every write of the import, with no authority supplied, and its effect is durable in the Image', async () => {
  await base.withFork(async (runtime) => {
    assert.equal(await classVariable(runtime, 'NhwhProbe', 'Seed'), 'absent', 'before the import there is no binding');
    const observed = observedExecution(runtime);
    const events = [];
    const imported = await importCuisNativePackage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, manifest: probeManifest(),
      invocations: observed.invocations, executor: observed.executor,
      onProgress: (event) => events.push(`${event.event}:${event.phase}:${event.identity ?? '-'}`),
    });

    // WHEN: once, last — after the class, the namespace publication and the method group.
    assert.deepEqual(events, [
      'begin:class:cuis-class/Fixture/NhwhProbe',
      'admitted:class:cuis-class/Fixture/NhwhProbe',
      'begin:globals:-',
      'admitted:globals:-',
      'begin:methods:cuis-class/Fixture/NhwhProbe',
      'admitted:methods:cuis-class/Fixture/NhwhProbe',
      `begin:initializer:${INITIALIZER.identity}`,
      `admitted:initializer:${INITIALIZER.identity}`,
    ]);
    // WHAT: a unary `initialize` send to the imported Class object, then one execution.
    const probeClass = imported.classes.find(({identity}) => identity === INITIALIZER.class).classRef;
    assert.equal(observed.trace.sends.length, 1);
    assert.deepEqual(observed.trace.sends[0].receiver, probeClass);
    assert.equal(observed.trace.sends[0].message.value, 'initialize');
    assert.equal(observed.trace.executions.length, 1, 'the initializer was entered exactly once');
    // WITH WHAT AUTHORITY: none. The adapter passes the executor no options at all, so the
    // activation runs with the absent-authority context (no capabilities), never the caller's.
    assert.equal(observed.trace.executions[0].options, null, 'executor.execute(activation) — no authority, no options');
    assert.deepEqual(observed.trace.sends[0].options, {dispatchImage: IMAGE});

    // THE EFFECT, durable: the class-variable binding record now holds the initializer's value,
    // and code run afterwards reads it back.
    assert.deepEqual(await classVariable(runtime, 'NhwhProbe', 'Seed'), integerValue(SEED));
    assert.deepEqual(await evaluate(runtime, 'read-seed', '[ NhwhProbe seed ]'), integerValue(SEED));
  });
});

test('negative control (privileged adapter): the same manifest without a declared initializer installs the initialize method and leaves the class variable nil — the effect comes from executing it and from nothing else', async () => {
  await base.withFork(async (runtime) => {
    const observed = observedExecution(runtime);
    await importCuisNativePackage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE,
      manifest: probeManifest({declareInitializer: false}),
      invocations: observed.invocations, executor: observed.executor,
    });
    assert.equal(observed.trace.executions.length, 0);
    assert.equal(await classVariable(runtime, 'NhwhProbe', 'Seed'), 'nil');
  });
});

test('the seam\'s demand set, recorded from the seam, names no execution: only object/create and object/write, identical with and without a declared initializer', async () => {
  const withInitializer = await recordedSeamDemands(probeManifest(), ({invocations, executor}) => ({invocations, executor}));
  const withoutInitializer = await recordedSeamDemands(probeManifest({declareInitializer: false}));

  assert.ok(withInitializer.demands.length > 0, 'the seam demanded something');
  // The recorded set is the pure function of the plan the seam publishes as data.
  assert.deepEqual(withInitializer.demands,
    importDemandsFor({imageId: IMAGE, plan: planCuisNativeImport(probeManifest(), null)}));
  // No demand names execution: every operation is a creation or a write of a class / the namespace.
  assert.deepEqual(withInitializer.demands.filter((demand) => !isCreateOrWrite(demand)), [],
    'every demand is object/create or object/write');
  assert.deepEqual([...new Set(withInitializer.demands.map(({operation}) => operation))].sort(),
    [OBJECT_CREATE_OPERATION, OBJECT_WRITE_OPERATION].sort());
  // Declaring an initializer changes the demand set by nothing.
  assert.deepEqual(withInitializer.demands, withoutInitializer.demands);
  // Nor does any demand name the class-variable binding the initializer would write.
  const seedBinding = objectResource(IMAGE, classVariableBindingId('NhwhProbe', 'Seed'));
  assert.ok(!withInitializer.demands.some(({resource}) => resource === seedBinding));

  // ... and while that set held no execution demand, no code ran: not even for a caller whose
  // require permits everything and who offers the seam execution services.
  assert.equal(withInitializer.trace.executions.length, 0, `outcome: ${withInitializer.error}`);
  assert.equal(withInitializer.trace.sends.length, 0);
});

test('rule: a caller holding only the import\'s create/write grants does not get a manifest-declared post-load initializer executed; its effect is absent', async () => {
  const recorded = await recordedSeamDemands(probeManifest());
  const grants = recorded.demands.filter(isCreateOrWrite);
  assert.ok(grants.length > 0);
  await base.withFork(async (runtime) => {
    const require = requireHolding(runtime, grants);
    const observed = observedExecution(runtime);
    const error = await failure(authorizedImportCuisPackage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, manifest: probeManifest(), require,
      // Offered, so that a seam that learns to run initializers finds what it needs to run them.
      invocations: observed.invocations, executor: observed.executor,
    }));
    assertInitializerNotExecuted({
      label: 'manifest-declared initializer', error, require, trace: observed.trace,
      effects: {'NhwhProbe.Seed': await classVariable(runtime, 'NhwhProbe', 'Seed')},
    });
  });
});

test('rule: postLoadInitializers, invocations and executor passed to the seam as options do not get the initializer executed for a caller holding only create/write grants', async () => {
  const manifest = probeManifest({declareInitializer: false});
  const smuggled = ({invocations, executor}) => ({postLoadInitializers: [INITIALIZER], invocations, executor});
  const recorded = await recordedSeamDemands(manifest, smuggled);
  const grants = recorded.demands.filter(isCreateOrWrite);
  await base.withFork(async (runtime) => {
    const require = requireHolding(runtime, grants);
    const observed = observedExecution(runtime);
    const error = await failure(authorizedImportCuisPackage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, manifest, require,
      ...smuggled(observed),
    }));
    assertInitializerNotExecuted({
      label: 'option-supplied initializer', error, require, trace: observed.trace,
      effects: {'NhwhProbe.Seed': await classVariable(runtime, 'NhwhProbe', 'Seed')},
    });
  });
});

test('reach, positive control (privileged adapter): an executed initializer mutates a pre-existing class the import neither declares nor names in any demand', async () => {
  const manifest = probeManifest({reach: true});
  const ledgerBinding = objectResource(IMAGE, classVariableBindingId('NhwhLedger', 'Mark'));
  const ledgerClass = /NhwhLedger/;
  const {demands} = await recordedSeamDemands(manifest);
  assert.ok(!demands.some(({resource}) => resource === ledgerBinding || ledgerClass.test(resource)),
    'no demand of the seam names the pre-existing class or its class-variable binding');

  await base.withFork(async (runtime) => {
    assert.equal(await classVariable(runtime, 'NhwhLedger', 'Mark'), 'nil', 'the pre-existing class variable starts nil');
    const observed = observedExecution(runtime);
    await importCuisNativePackage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, manifest,
      invocations: observed.invocations, executor: observed.executor,
    });
    assert.equal(observed.trace.executions.length, 1);
    assert.equal(observed.trace.executions[0].options, null, 'run with no authority supplied');
    // Its own class variable, and — through an ordinary send to a class that was already there —
    // state no demand of the import names.
    assert.deepEqual(await classVariable(runtime, 'NhwhProbe', 'Seed'), integerValue(SEED));
    assert.deepEqual(await classVariable(runtime, 'NhwhLedger', 'Mark'), integerValue(MARK));
  });
});

test('reach, rule: a caller holding only the import\'s create/write grants does not get a pre-existing class mutated by a post-load initializer', async () => {
  const manifest = probeManifest({reach: true});
  const recorded = await recordedSeamDemands(manifest);
  const grants = recorded.demands.filter(isCreateOrWrite);
  await base.withFork(async (runtime) => {
    const require = requireHolding(runtime, grants);
    const observed = observedExecution(runtime);
    const error = await failure(authorizedImportCuisPackage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, manifest, require,
      invocations: observed.invocations, executor: observed.executor,
    }));
    assertInitializerNotExecuted({
      label: 'initializer reaching a pre-existing class', error, require, trace: observed.trace,
      effects: {
        'NhwhProbe.Seed': await classVariable(runtime, 'NhwhProbe', 'Seed'),
        'NhwhLedger.Mark': await classVariable(runtime, 'NhwhLedger', 'Mark'),
      },
    });
  });
});

// CHARACTERISATION of today's mechanism (not of the rule): these pin HOW the seam keeps
// initializers from running on 2f2f7c8. A repair or extension that lets the seam run initializers
// under an explicit execution demand is expected to change them; the "rule" tests above are the
// ones it must keep green.
test('characterisation: a manifest declaring a post-load initializer is refused through the seam by the adapter — after the demands, before any read or write — even for a caller whose require permits everything and who offers execution services', async () => {
  await base.withFork(async (runtime) => {
    const before = await runtime.images.frontier(IMAGE);
    const {images, counts} = countingImages(runtime.images);
    const require = permissiveRequire();
    const observed = observedExecution(runtime);
    const events = [];
    const error = await failure(authorizedImportCuisPackage({
      images, compilation: runtime.compilation, imageId: IMAGE, manifest: probeManifest(), require,
      invocations: observed.invocations, executor: observed.executor,
      onProgress: (event) => events.push(event),
    }));
    assert.equal(error?.name, 'CuisNativeImportError', `${error}`);
    assert.match(error.message, /invocations must be an invocation service when postLoadInitializers are present/);
    assert.ok(require.demands.length > 0, 'the demands were made first');
    assert.equal(counts.reads, 0, 'the refusal precedes the adapter\'s first read (the kernel lookup)');
    assert.deepEqual(events, [], 'no declaration was begun');
    assert.equal(await runtime.images.frontier(IMAGE), before, 'nothing was written');
    assert.equal(observed.trace.sends.length + observed.trace.executions.length, 0);
    assert.equal(await classVariable(runtime, 'NhwhProbe', 'Seed'), 'absent');
  });
});

test('characterisation: option-supplied postLoadInitializers, invocations and executor are dropped by the seam — the import completes, the class-side initialize method is admitted, and it is never sent', async () => {
  await base.withFork(async (runtime) => {
    const manifest = probeManifest({declareInitializer: false});
    const require = permissiveRequire();
    const observed = observedExecution(runtime);
    const events = [];
    const result = await authorizedImportCuisPackage({
      images: runtime.images, compilation: runtime.compilation, imageId: IMAGE, manifest, require,
      postLoadInitializers: [INITIALIZER], invocations: observed.invocations, executor: observed.executor,
      onProgress: (event) => events.push(event.phase),
    });
    assert.deepEqual(result.admitted.classes, ['cuis-class/Fixture/NhwhProbe']);
    assert.ok(result.admitted.methods.includes('cuis-method/Fixture/NhwhProbe/class/initialize'), 'the method is installed');
    assert.ok(!events.includes('initializer'), 'no initializer phase was reported');
    assert.equal(result.imported.initializers, undefined, 'the adapter planned no initializer');
    assert.equal(observed.trace.sends.length + observed.trace.executions.length, 0, 'nothing was sent or executed');
    assert.equal(await classVariable(runtime, 'NhwhProbe', 'Seed'), 'nil', 'declared, never initialized');
    // The method is real and would have the effect: sending it afterwards, as privileged test code, does.
    await evaluate(runtime, 'send-initialize', '[ NhwhProbe initialize ]');
    assert.deepEqual(await classVariable(runtime, 'NhwhProbe', 'Seed'), integerValue(SEED));
  });
});
