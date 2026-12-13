import assert from 'node:assert/strict';
import test from 'node:test';
import './ensure-node-crypto.test-helper.js';

import {
  AuthorityError,
  OBJECT_READ_OPERATION,
  PROJECT_MEMBER_ROLES,
  PROJECT_TEST_EXECUTE_OPERATION,
  addProjectMember,
  addSubprojectMember,
  authorizedRunProjectTests,
  createProject,
  createProjectTestCase,
  createRuntime,
  defineMethodsFromSource,
  ensureClassFromDeclaration,
  evaluateSymmetricSmalltalkBlock,
  installCallableInterfaceV2,
  installImageObjectReadBinding,
  installSymmetricSmalltalkBlock,
  installSymmetricSmalltalkStandardImage,
  integerValue,
  normalizeTypeDeclarations,
  objectRef,
  objectResource,
  projectObjectId,
  projectTestCaseObjectId,
  projectTestEntryResource,
  publishSmalltalkClassGlobals,
  readProjectDescriptor,
  reconcileMethodsFromSource,
  textValue,
} from '../src/runtime.js';

// ADR 0104. The authorized Project test runner distinguishes three permissions:
//
//   discover   object/read on each Project object, before its descriptor is read
//   inspect    object/read on every record the runner reads to decide what a test runs
//   execute    project-test/execute on the exact entry that runs (receiver + language + selector,
//              or a Block), demanded for EVERY planned entry before ANY entry runs
//
// None of these is inferred from Project membership or from object read access. Executed code runs
// under an explicit execution authority, which is required (an issued context, possibly with no
// grants), never the caller's own context. This is admission control, not a sandbox.

const IMAGE = 'project-test-authority';
const PROJECT = 'suite';
const LANG = 'symmetric-smalltalk';

const PROBE_METHODS = [
  {selector: 'hits', source: '[ ^hits ]'},
  {selector: 'other', source: '[ ^other ]'},
  {selector: 'made', source: '[ ^made ]'},
  {selector: 'other:', source: '[ :o | other := o. ^self ]'},
  {selector: 'poke', source: '[ hits := 99. ^self ]'},
  // Writes the receiver's own instance variable.
  {selector: 'touchSelf', source: '[ hits := 1. ^true ]'},
  // Writes ANOTHER object, through that object's own method.
  {selector: 'touchOther', source: '[ other poke. ^true ]'},
  // Creates an object and makes it durable by storing it in the receiver.
  {selector: 'allocate', source: '[ made := self class new. ^true ]'},
  // Plain answers, so a report shows which code ran.
  {selector: 'one', source: '[ ^1 ]'},
  {selector: 'two', source: '[ ^2 ]'},
  {selector: 'answer', source: '[ ^1 ]'},
];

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

function readDemand(ref) {
  return {operation: OBJECT_READ_OPERATION, resource: objectResource(ref.imageId, ref.objectId)};
}

function projectRef(projectId) {
  return objectRef(IMAGE, projectObjectId(projectId));
}

function testCaseRef(projectId, testId) {
  return objectRef(IMAGE, projectTestCaseObjectId(projectId, testId));
}

function executeDemand(entry) {
  return {operation: PROJECT_TEST_EXECUTE_OPERATION, resource: projectTestEntryResource(entry)};
}

function sendEntry(receiver, selector) {
  return {kind: 'send', receiver, languageId: LANG, selector};
}

// One timeline for the runner's own reads, its root sends/invocations and its demands, so ordering
// is asserted between them rather than inferred. Reads and invocations made INSIDE an execution go
// through the runtime's own services and are not logged: only what the runner itself does is.
function instrument(runtime, log, hooks) {
  const images = new Proxy(runtime.images, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop === 'getObject' || prop === 'getRecord') {
        return (imageId, objectId, ...rest) => {
          log.push({event: 'read', imageId, objectId});
          return value.call(target, imageId, objectId, ...rest);
        };
      }
      return value.bind(target);
    },
  });
  const invocations = new Proxy(runtime.invocations, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop === 'sendMessage' || prop === 'invokeBlock') {
        return (...args) => {
          log.push({event: 'execute', via: prop});
          return value.apply(target, args);
        };
      }
      return value.bind(target);
    },
  });
  // After each execution has finished, a test may change the world (see the planning-versus-
  // execution tests): that is after test 1 has run and before test 2 is read again or run.
  let finished = 0;
  const executor = new Proxy(runtime.executor, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (prop === 'execute') {
        return async (...args) => {
          const answer = await value.apply(target, args);
          const index = finished;
          finished += 1;
          if (hooks.afterExecution) await hooks.afterExecution(index);
          return answer;
        };
      }
      return value.bind(target);
    },
  });
  return {images, invocations, executor};
}

function isProjectStorage(objectId, projectIds) {
  return projectIds.some((projectId) => {
    const id = projectObjectId(projectId);
    return objectId === id || objectId.startsWith(`${id}/member/`);
  });
}

async function send(runtime, receiver, selector) {
  const activation = await runtime.invocations.sendMessage(
    {languageId: LANG, receiver, message: textValue(selector), arguments: []},
    {dispatchImage: receiver.imageId},
  );
  return runtime.executor.execute(activation);
}

async function withWorld(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, compilation} = runtime;
    await images.createImage({id: IMAGE, name: 'Project test authority'});
    await installSymmetricSmalltalkStandardImage({images, compilation, imageId: IMAGE, lane: 'neutral'});
    const {classRef} = await ensureClassFromDeclaration({
      images,
      imageId: IMAGE,
      name: 'Probe',
      instanceVariables: ['hits', 'other', 'made'],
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
    const newProbe = () => evaluateSymmetricSmalltalkBlock({
      runtime,
      imageId: IMAGE,
      source: '[ | p | p := Probe new. p other: Probe new. p ]',
    });
    await createProject({images, imageId: IMAGE, projectId: PROJECT, name: 'Suite'});
    const addTest = (testId, target, selector, {projectId = PROJECT, memberKey = null, expected = null} = {}) =>
      createProjectTestCase({
        images,
        imageId: IMAGE,
        projectId,
        testId,
        name: testId,
        target,
        languageId: LANG,
        selector,
        expected,
        memberKey,
      });
    const issue = (grants) => runtime.authority.issue({principal: 'principal:tool', grants});
    const log = [];
    const hooks = {afterExecution: null};
    const spies = instrument(runtime, log, hooks);
    // The tests run image-native code only, so their execution authority is an explicit, issued
    // context with no grants. A test overrides it to examine the requirement itself.
    const noHostCapabilities = runtime.authority.issue({principal: 'principal:tests', grants: []});
    const run = (options) => authorizedRunProjectTests({
      authority: runtime.authority,
      images: spies.images,
      invocations: spies.invocations,
      executor: spies.executor,
      imageId: IMAGE,
      projectId: PROJECT,
      executionAuthority: noHostCapabilities,
      ...options,
    });
    return await body({runtime, classRef, newProbe, addTest, issue, log, hooks, run});
  } finally {
    await runtime.close();
  }
}

const executions = (log) => log.filter((entry) => entry.event === 'execute').length;
const readsOf = (log, objectId) =>
  log.filter((entry) => entry.event === 'read' && entry.objectId === objectId).length;

// A plain object `secret`, an object-read image binding over it, and a Smalltalk Block that calls
// the binding. Running the Block is a host capability use: it needs object/read on the secret in
// the execution authority.
async function installSecretReader(runtime) {
  const {images, compilation} = runtime;
  // A plain object an image binding can read, and an object-read binding over it.
  const shape = await images.putShape(IMAGE, {id: 'secret-shape', slots: [{id: 'slot-note', name: 'note'}]});
  await images.putObject(IMAGE, {
    id: 'secret',
    shape: objectRef(IMAGE, shape.id),
    behavior: null,
    slots: {'slot-note': textValue('hidden')},
  });
  const secretRef = objectRef(IMAGE, 'secret');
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
  const readerBlock = await installSymmetricSmalltalkBlock({
    images,
    compilation,
    imageId: IMAGE,
    id: 'suite/reads-secret',
    source: '[ reader value: oid ]',
    captures: {reader: 'probe:reader', oid: 'probe:oid'},
    environment: objectRef(IMAGE, environment.id),
  });
  const readerRef = objectRef(IMAGE, readerBlock.block.id);
  return {secretRef, readerRef};
}

// --- Negative witnesses: the hole the finding names ---

test('a Project read grant alone does not execute an ungranted, effectful test target', async () => {
  await withWorld(async ({runtime, newProbe, addTest, issue, log, run}) => {
    const probe = await newProbe();
    await addTest('touch', probe, 'touchSelf');
    const before = await send(runtime, probe, 'hits');

    const projectOnly = issue([readDemand(projectRef(PROJECT))]);
    await assert.rejects(
      () => run({authorityContext: projectOnly}),
      (error) => error instanceof AuthorityError,
    );
    assert.equal(executions(log), 0, 'no test entry may start');
    assert.deepEqual(await send(runtime, probe, 'hits'), before, 'the target must not have been written');
  });
});

test('object read on every inspected record and on the receiver is not execution authority', async () => {
  await withWorld(async ({runtime, newProbe, addTest, issue, log, run}) => {
    const probe = await newProbe();
    await addTest('touch', probe, 'touchSelf');
    const before = await send(runtime, probe, 'hits');

    const readEverything = issue([
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'touch')),
      readDemand(probe),
    ]);
    await assert.rejects(
      () => run({authorityContext: readEverything}),
      (error) => error instanceof AuthorityError && error.operation === PROJECT_TEST_EXECUTE_OPERATION,
    );
    assert.equal(executions(log), 0);
    assert.deepEqual(await send(runtime, probe, 'hits'), before);
  });
});

test('inspection of a test record is demanded before the record is read', async () => {
  await withWorld(async ({newProbe, addTest, issue, log, run}) => {
    const probe = await newProbe();
    await addTest('touch', probe, 'touchSelf');
    const recordRef = testCaseRef(PROJECT, 'touch');

    const noInspect = issue([readDemand(projectRef(PROJECT)), readDemand(probe)]);
    await assert.rejects(
      () => run({authorityContext: noInspect}),
      (error) => error instanceof AuthorityError
        && error.operation === OBJECT_READ_OPERATION
        && error.resource === objectResource(recordRef.imageId, recordRef.objectId),
    );
    assert.equal(readsOf(log, recordRef.objectId), 0, 'a denied caller must not probe the test record');
    assert.equal(executions(log), 0);
  });
});

test('a target the runner follows is inspected before it is read', async () => {
  await withWorld(async ({runtime, addTest, issue, log, run}) => {
    const installed = await installSymmetricSmalltalkBlock({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId: IMAGE,
      id: 'suite/followed-block',
      source: '[ true ]',
    });
    const blockRef = objectRef(IMAGE, installed.block.id);
    // An empty selector makes the runner read the inner target to decide how to run it.
    await addTest('followed', blockRef, '');

    const noFollowRead = issue([
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'followed')),
    ]);
    await assert.rejects(
      () => run({authorityContext: noFollowRead}),
      (error) => error instanceof AuthorityError
        && error.operation === OBJECT_READ_OPERATION
        && error.resource === objectResource(blockRef.imageId, blockRef.objectId),
    );
    assert.equal(readsOf(log, blockRef.objectId), 0, 'the followed Block must not be read before its demand');
    assert.equal(executions(log), 0);
  });
});

test('a denied subproject stops the run before any test executes and before the subproject is read', async () => {
  await withWorld(async ({runtime, newProbe, addTest, issue, log, run}) => {
    const probe = await newProbe();
    await addTest('touch', probe, 'touchSelf');
    await createProject({images: runtime.images, imageId: IMAGE, projectId: 'child', name: 'Child'});
    await addSubprojectMember({images: runtime.images, imageId: IMAGE, projectId: PROJECT, subprojectId: 'child'});
    const before = await send(runtime, probe, 'hits');

    // Everything the root's own test needs, and nothing for the subproject.
    const rootOnly = issue([
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'touch')),
      executeDemand(sendEntry(probe, 'touchSelf')),
    ]);
    await assert.rejects(
      () => run({authorityContext: rootOnly, includeSubprojects: true}),
      (error) => error instanceof AuthorityError
        && error.resource === objectResource(IMAGE, projectObjectId('child')),
    );
    assert.equal(readsOf(log, projectObjectId('child')), 0);
    assert.equal(executions(log), 0);
    assert.deepEqual(await send(runtime, probe, 'hits'), before);
  });
});

test('every runner read follows its own demand, and every execute demand precedes the first execution', async () => {
  await withWorld(async ({newProbe, addTest, log, run}) => {
    const first = await newProbe();
    const second = await newProbe();
    // Member keys sort opposite to the test-record ids, so key order is not canonical order.
    await addTest('zeta', first, 'touchSelf', {memberKey: 'test/1-zeta'});
    await addTest('alpha', second, 'touchSelf', {memberKey: 'test/2-alpha'});

    const demands = [];
    const report = await run({
      require: (demand) => {
        demands.push(demand);
        log.push({event: 'demand', ...demand});
      },
    });
    assert.equal(report.passed, true);
    assert.equal(report.totalCount, 2);

    const demandIndex = (operation, ref) => log.findIndex(
      (entry) => entry.event === 'demand'
        && entry.operation === operation
        && entry.resource === objectResource(ref.imageId, ref.objectId),
    );
    log.forEach((entry, index) => {
      if (entry.event !== 'read') return;
      const guard = isProjectStorage(entry.objectId, [PROJECT])
        ? projectRef(PROJECT)
        : objectRef(entry.imageId, entry.objectId);
      const at = demandIndex(OBJECT_READ_OPERATION, guard);
      assert.ok(at >= 0 && at < index, `read of ${entry.objectId} must follow object/read on ${guard.objectId}`);
    });

    const firstExecution = log.findIndex((entry) => entry.event === 'execute');
    const lastDemand = log.findLastIndex((entry) => entry.event === 'demand');
    assert.ok(firstExecution > lastDemand, 'no demand may be issued after the first execution');

    // Inspection of the member targets is demanded in canonical (imageId, objectId) order.
    const inspected = demands
      .filter((demand) => demand.operation === OBJECT_READ_OPERATION)
      .map((demand) => demand.resource)
      .slice(1);
    const canonical = [testCaseRef(PROJECT, 'alpha'), testCaseRef(PROJECT, 'zeta')]
      .map((ref) => objectResource(ref.imageId, ref.objectId));
    assert.deepEqual(inspected, canonical);
    assert.equal(
      demands.filter((demand) => demand.operation !== OBJECT_READ_OPERATION).length,
      2,
      'one execute demand per distinct entry',
    );
    assert.equal(executions(log), 2);
  });
});

// --- The contract, exactly ---

test('the authorized runner demands discover, inspect and execute in canonical order, then runs', async () => {
  await withWorld(async ({runtime, newProbe, addTest, run}) => {
    const probe = await newProbe();
    await createProject({images: runtime.images, imageId: IMAGE, projectId: 'child', name: 'Child'});
    await addSubprojectMember({images: runtime.images, imageId: IMAGE, projectId: PROJECT, subprojectId: 'child'});
    // The subproject's test runs first (post-order), and its selector sorts AFTER the root's, so
    // run order and canonical demand order differ for both inspection and execution.
    await addTest('zeta', probe, 'allocate');
    await addTest('alpha', probe, 'touchSelf', {projectId: 'child'});

    const demands = [];
    const report = await run({
      includeSubprojects: true,
      require: (demand) => {
        demands.push(demand);
      },
    });
    assert.equal(report.passed, true);
    assert.deepEqual(report.results.map((result) => result.key), ['test/alpha', 'test/zeta']);

    assert.deepEqual(demands, [
      // discover: each Project before its descriptor, root first
      readDemand(projectRef(PROJECT)),
      readDemand(projectRef('child')),
      // inspect: every member target, canonical order, before any of them is read
      readDemand(testCaseRef('child', 'alpha')),
      readDemand(testCaseRef(PROJECT, 'zeta')),
      // execute: every planned entry, canonical order, before any of them runs
      executeDemand(sendEntry(probe, 'allocate')),
      executeDemand(sendEntry(probe, 'touchSelf')),
    ]);
  });
});

test('one missing execute grant runs nothing at all', async () => {
  await withWorld(async ({runtime, newProbe, addTest, issue, log, run}) => {
    const first = await newProbe();
    const second = await newProbe();
    await addTest('a-first', first, 'touchSelf');
    await addTest('b-second', second, 'touchSelf');
    const beforeFirst = await send(runtime, first, 'hits');
    const beforeSecond = await send(runtime, second, 'hits');

    const partial = issue([
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'a-first')),
      readDemand(testCaseRef(PROJECT, 'b-second')),
      executeDemand(sendEntry(first, 'touchSelf')),
    ]);
    await assert.rejects(
      () => run({authorityContext: partial}),
      (error) => error instanceof AuthorityError
        && error.operation === PROJECT_TEST_EXECUTE_OPERATION
        && error.resource === projectTestEntryResource(sendEntry(second, 'touchSelf')),
    );
    assert.equal(executions(log), 0);
    assert.deepEqual(await send(runtime, first, 'hits'), beforeFirst, 'the granted test must not run either');
    assert.deepEqual(await send(runtime, second, 'hits'), beforeSecond);
  });
});

test('an execute grant names one entry: another selector on the same receiver is refused', async () => {
  await withWorld(async ({newProbe, addTest, issue, log, run}) => {
    const probe = await newProbe();
    await addTest('touch', probe, 'touchSelf');
    const wrongSelector = issue([
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'touch')),
      executeDemand(sendEntry(probe, 'hits')),
    ]);
    await assert.rejects(
      () => run({authorityContext: wrongSelector}),
      (error) => error instanceof AuthorityError && error.operation === PROJECT_TEST_EXECUTE_OPERATION,
    );
    assert.equal(executions(log), 0);
  });
});

// --- What executed code can and cannot do, and under whose authority ---

test('executed test code has image-native effects but only the explicit execution authority', async () => {
  await withWorld(async ({runtime, newProbe, addTest, issue, run}) => {
    const {images} = runtime;
    const probe = await newProbe();
    const other = await send(runtime, probe, 'other');

    const {secretRef, readerRef} = await installSecretReader(runtime);

    await addTest('touch-self', probe, 'touchSelf');
    await addTest('touch-other', probe, 'touchOther');
    await addTest('allocate', probe, 'allocate');
    await addTest('binding', readerRef, '');

    const grants = [
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'touch-self')),
      readDemand(testCaseRef(PROJECT, 'touch-other')),
      readDemand(testCaseRef(PROJECT, 'allocate')),
      readDemand(testCaseRef(PROJECT, 'binding')),
      readDemand(readerRef),
      executeDemand(sendEntry(probe, 'touchSelf')),
      executeDemand(sendEntry(probe, 'touchOther')),
      executeDemand(sendEntry(probe, 'allocate')),
      executeDemand({kind: 'block', block: readerRef}),
      // The CALLER may read the secret. That must not reach the executed code.
      readDemand(secretRef),
    ];
    const caller = issue(grants);
    const report = await run({authorityContext: caller});
    const byKey = Object.fromEntries(report.results.map((result) => [result.key, result]));

    // Image-native effects need no grant (ADR 0046 decision 10, ADR 0048 decision 10).
    assert.equal(byKey['test/touch-self'].status, 'passed');
    assert.deepEqual(await send(runtime, probe, 'hits'), integerValue(1), 'writes its own instance variable');
    assert.equal(byKey['test/touch-other'].status, 'passed');
    assert.deepEqual(
      await send(runtime, other, 'hits'),
      integerValue(99),
      'writes another object it can reach, for which the caller holds no grant at all',
    );
    assert.equal(byKey['test/allocate'].status, 'passed');
    const made = await send(runtime, probe, 'made');
    assert.ok(await images.getObject(made.imageId, made.objectId), 'creates a durable object');

    // Host capabilities: only what the explicit execution authority holds. Here it is an issued
    // context with no grants, so the binding is refused, although the CALLER may read the secret.
    assert.equal(byKey['test/binding'].status, 'failed');
    assert.match(byKey['test/binding'].error, /not authorized: object\/read/);

    // An explicit execution authority is what the executed code runs under.
    const forTests = issue([readDemand(secretRef)]);
    const granted = await run({authorityContext: caller, executionAuthority: forTests, filterKeys: ['test/binding']});
    assert.equal(granted.results[0].status, 'passed', granted.results[0].error ?? '');

    // A context that does not hold the binding's grant still fails closed.
    const unrelated = issue([readDemand(projectRef(PROJECT))]);
    const denied = await run({authorityContext: caller, executionAuthority: unrelated, filterKeys: ['test/binding']});
    assert.equal(denied.results[0].status, 'failed');
    assert.match(denied.results[0].error, /not authorized: object\/read/);
  });
});

test('an absent or forged execution authority refuses the run before any demand, read or execution', async () => {
  await withWorld(async ({newProbe, addTest, issue, log, run}) => {
    const probe = await newProbe();
    await addTest('touch', probe, 'touchSelf');
    // A permissive check that records every demand: nothing may be demanded at all.
    const demands = [];
    const require = (demand) => {
      demands.push(demand);
    };
    // Absent, null, a look-alike object and an empty frozen object: none is an issued context.
    for (const executionAuthority of [undefined, null, {grants: ['everything']}, Object.freeze({})]) {
      await assert.rejects(
        () => run({require, executionAuthority}),
        (error) => error instanceof AuthorityError
          && error.operation === null
          && /requires an explicit executionAuthority/.test(error.message),
      );
    }
    assert.deepEqual(demands, [], 'refused before any demand');
    assert.equal(log.length, 0, 'refused before any read or execution');
  });
});

// --- Planning versus execution: what an admitted run binds ---
//
// Admission is the whole run: every entry is admitted before the first one runs, and after that
// the runner reads nothing and decides nothing again. Native code has no surface to rewrite a
// Project member, a test declaration, a method or a binding, so each witness below makes the
// change from the host in the window that test 1's own execution would have: after test 1 has
// finished, before test 2 is read again or run. A runner that re-planned after admission would
// see the change there.

// A check that grants exactly `grants`, recording each demand in `demands` and in the timeline.
function grantedCheck(runtime, log, grants) {
  const context = runtime.authority.issue({principal: 'principal:tool', grants});
  const demands = [];
  return {context, demands, require: (demand) => {
    demands.push(demand);
    log.push({event: 'demand', ...demand});
    runtime.authority.require(context, demand);
  }};
}

const grantKey = ({operation, resource}) => JSON.stringify([operation, resource]);
const byKeyOf = (report) => Object.fromEntries(report.results.map((result) => [result.key, result]));

// After the first execution the runner neither reads nor demands anything.
function assertNothingAfterAdmission(log) {
  const first = log.findIndex((entry) => entry.event === 'execute');
  assert.ok(first >= 0);
  assert.deepEqual(log.slice(first).filter((entry) => entry.event !== 'execute'), [],
    'no runner read and no demand after the first execution');
}

function assertDemandedExactly(demands, grants) {
  assert.equal(demands.length, grants.length);
  assert.deepEqual(new Set(demands.map(grantKey)), new Set(grants.map(grantKey)));
}

test('a Project member retargeted after admission does not change the entry that runs', async () => {
  await withWorld(async ({runtime, newProbe, addTest, hooks, log, run}) => {
    const {images} = runtime;
    const first = await newProbe();
    const probe = await newProbe();
    await addTest('first', first, 'touchSelf', {memberKey: 'test/1-first'});
    await addTest('second', probe, 'one', {memberKey: 'test/2-second', expected: integerValue(1)});
    // A declaration elsewhere, which sends `two`. The member will be retargeted to it.
    await createProject({images, imageId: IMAGE, projectId: 'elsewhere', name: 'Elsewhere'});
    await addTest('other', probe, 'two', {projectId: 'elsewhere', expected: integerValue(2)});
    const otherRef = testCaseRef('elsewhere', 'other');
    const grants = [
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'first')),
      readDemand(testCaseRef(PROJECT, 'second')),
      executeDemand(sendEntry(first, 'touchSelf')),
      executeDemand(sendEntry(probe, 'one')),
    ];
    const check = grantedCheck(runtime, log, grants);
    hooks.afterExecution = async (index) => {
      if (index !== 0) return;
      await addProjectMember({images, imageId: IMAGE, projectId: PROJECT, key: 'test/2-second',
        role: PROJECT_MEMBER_ROLES.TEST, target: otherRef});
    };
    const report = await run({require: check.require});

    const retargeted = (await readProjectDescriptor({images, imageId: IMAGE, projectId: PROJECT}))
      .members.find((member) => member.key === 'test/2-second');
    assert.equal(retargeted.target.objectId, otherRef.objectId, 'the member was retargeted');
    const second = byKeyOf(report)['test/2-second'];
    assert.deepEqual(
      {status: second.status, actual: second.actual, expected: second.expected},
      {status: 'passed', actual: integerValue(1), expected: integerValue(1)},
      'the admitted entry ran (`one`), judged against the admitted expectation',
    );
    assert.equal(readsOf(log, otherRef.objectId), 0, 'the new target is never read');
    assert.equal(executions(log), 2);
    assertNothingAfterAdmission(log);
    assertDemandedExactly(check.demands, grants);
  });
});

test('a test declaration rewritten after admission does not change the entry, the expectation or the name', async () => {
  await withWorld(async ({runtime, newProbe, addTest, hooks, log, run}) => {
    const {images} = runtime;
    const first = await newProbe();
    const probe = await newProbe();
    await addTest('first', first, 'touchSelf', {memberKey: 'test/1-first'});
    await addTest('second', probe, 'one', {memberKey: 'test/2-second', expected: integerValue(1)});
    const secondRef = testCaseRef(PROJECT, 'second');
    const grants = [
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'first')),
      readDemand(secondRef),
      executeDemand(sendEntry(first, 'touchSelf')),
      executeDemand(sendEntry(probe, 'one')),
    ];
    const check = grantedCheck(runtime, log, grants);
    hooks.afterExecution = async (index) => {
      if (index !== 0) return;
      await createProjectTestCase({images, imageId: IMAGE, projectId: PROJECT, testId: 'second', name: 'rewritten',
        target: probe, languageId: LANG, selector: 'two', expected: integerValue(2), memberKey: 'test/2-second'});
    };
    const report = await run({require: check.require});

    const rewritten = await images.getObject(IMAGE, secondRef.objectId);
    assert.deepEqual(rewritten.slots['project-test-v2-selector'], textValue('two'), 'the declaration was rewritten');
    const second = byKeyOf(report)['test/2-second'];
    assert.deepEqual(
      {name: second.name, status: second.status, actual: second.actual, expected: second.expected},
      {name: 'second', status: 'passed', actual: integerValue(1), expected: integerValue(1)},
    );
    assert.equal(executions(log), 2);
    assertNothingAfterAdmission(log);
    assertDemandedExactly(check.demands, grants);
  });
});

test('a send entry names a logical method position: a method replaced after admission runs as replaced', async () => {
  await withWorld(async ({runtime, classRef, newProbe, addTest, hooks, log, run}) => {
    const {images, compilation} = runtime;
    const first = await newProbe();
    const probe = await newProbe();
    await addTest('first', first, 'touchSelf', {memberKey: 'test/1-first'});
    await addTest('second', probe, 'answer', {memberKey: 'test/2-second', expected: integerValue(1)});
    const grants = [
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'first')),
      readDemand(testCaseRef(PROJECT, 'second')),
      executeDemand(sendEntry(first, 'touchSelf')),
      executeDemand(sendEntry(probe, 'answer')),
    ];
    const check = grantedCheck(runtime, log, grants);
    hooks.afterExecution = async (index) => {
      if (index !== 0) return;
      await reconcileMethodsFromSource({images, compilation, imageId: IMAGE, lane: 'neutral', classRef,
        methods: [{selector: 'answer', source: '[ ^2 ]'}]});
    };
    const report = await run({require: check.require});

    // The admitted entry ran: `answer` sent to the admitted receiver. The code behind that position
    // is whatever the method dictionary holds when the send is dispatched. That is NOT pinned.
    const second = byKeyOf(report)['test/2-second'];
    assert.deepEqual(
      {status: second.status, actual: second.actual, expected: second.expected},
      {status: 'failed', actual: integerValue(2), expected: integerValue(1)},
    );
    assert.equal(executions(log), 2);
    assertNothingAfterAdmission(log);
    assertDemandedExactly(check.demands, grants);
  });
});

test('a binding rebound after admission does not change the Block that runs', async () => {
  await withWorld(async ({runtime, newProbe, addTest, hooks, log, run}) => {
    const {images, compilation} = runtime;
    const first = await newProbe();
    await addTest('first', first, 'touchSelf', {memberKey: 'test/1-first'});
    const blockFor = async (id, source) => objectRef(IMAGE,
      (await installSymmetricSmalltalkBlock({images, compilation, imageId: IMAGE, id, source})).block.id);
    const answersOne = await blockFor('suite/answers-one', '[ 1 ]');
    const answersTwo = await blockFor('suite/answers-two', '[ 2 ]');
    // A binding-like record: the runner follows its `value` slot to the Block it holds.
    await images.putShape(IMAGE, {id: 'witness-binding-shape', slots: [{id: 'value', name: 'value'}]});
    const putBinding = (value) => images.putObject(IMAGE, {id: 'witness-binding',
      shape: objectRef(IMAGE, 'witness-binding-shape'), behavior: null, slots: {value}, metadata: {}});
    await putBinding(answersOne);
    const bindingRef = objectRef(IMAGE, 'witness-binding');
    await addProjectMember({images, imageId: IMAGE, projectId: PROJECT, key: 'test/2-second',
      role: PROJECT_MEMBER_ROLES.TEST, target: bindingRef});
    const grants = [
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'first')),
      readDemand(bindingRef),
      readDemand(answersOne),
      executeDemand(sendEntry(first, 'touchSelf')),
      executeDemand({kind: 'block', block: answersOne}),
    ];
    const check = grantedCheck(runtime, log, grants);
    hooks.afterExecution = async (index) => {
      if (index === 0) await putBinding(answersTwo);
    };
    const report = await run({require: check.require});

    assert.equal((await images.getObject(IMAGE, 'witness-binding')).slots.value.objectId, answersTwo.objectId,
      'the binding was rebound');
    const second = byKeyOf(report)['test/2-second'];
    assert.deepEqual({status: second.status, actual: second.actual}, {status: 'passed', actual: integerValue(1)},
      'the admitted Block ran');
    assert.equal(readsOf(log, answersTwo.objectId), 0, 'the newly bound Block is never read');
    assert.equal(executions(log), 2);
    assertNothingAfterAdmission(log);
    assertDemandedExactly(check.demands, grants);
  });
});

test('revocation after admission: the execution authority is checked at each use; the admission is not re-checked', async () => {
  await withWorld(async ({runtime, newProbe, addTest, issue, hooks, log, run}) => {
    const probe = await newProbe();
    const {secretRef, readerRef} = await installSecretReader(runtime);
    await addTest('read-before', readerRef, '', {memberKey: 'test/1-read'});
    await addTest('read-after', readerRef, '', {memberKey: 'test/2-read'});
    await addTest('touch', probe, 'touchSelf', {memberKey: 'test/3-touch'});
    const grants = [
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'read-before')),
      readDemand(testCaseRef(PROJECT, 'read-after')),
      readDemand(testCaseRef(PROJECT, 'touch')),
      readDemand(readerRef),
      executeDemand({kind: 'block', block: readerRef}),
      executeDemand(sendEntry(probe, 'touchSelf')),
    ];
    const check = grantedCheck(runtime, log, grants);
    const forTests = issue([readDemand(secretRef)]);
    hooks.afterExecution = async (index) => {
      if (index !== 0) return;
      // Both revoked after admission and after the first test has run, before the second.
      runtime.authority.revoke(forTests);
      runtime.authority.revoke(check.context);
    };
    const report = await run({require: check.require, executionAuthority: forTests});

    const results = byKeyOf(report);
    assert.equal(results['test/1-read'].status, 'passed', results['test/1-read'].error ?? '');
    // The execution authority is checked by the authority owner at each host capability use.
    assert.equal(results['test/2-read'].status, 'failed');
    assert.match(results['test/2-read'].error, /authority revoked: object\/read/);
    // The caller's revoked context does not stop an entry that was already admitted: admission is
    // one decision, made before the first entry ran, and the runner has no cancellation.
    assert.equal(results['test/3-touch'].status, 'passed');
    assert.deepEqual(await send(runtime, probe, 'hits'), integerValue(1));
    assert.equal(executions(log), 3);
    assertNothingAfterAdmission(log);
    assertDemandedExactly(check.demands, grants);
  });
});

// --- Both test-case declaration versions (ADR 0103), through the one classification ---

// The durable slot ids, spelled out as fixed vectors: stored records depend on them.
const V2_HAS_EXPECTED_SLOT = 'project-test-v2-has-expected';
const V1 = Object.freeze({
  shapeId: 'lagrange-project/test-case/v1',
  noneId: 'lagrange-project/test-none/v1',
  slot: Object.freeze({
    testId: 'project-test-id',
    name: 'project-test-name',
    target: 'project-test-target',
    languageId: 'project-test-language-id',
    selector: 'project-test-selector',
    expected: 'project-test-expected',
  }),
});

test('a malformed v2 test case is inspected first, then reported failed; its target never runs', async () => {
  await withWorld(async ({runtime, newProbe, addTest, issue, log, run}) => {
    const {images} = runtime;
    const good = await newProbe();
    const broken = await newProbe();
    await addTest('good', good, 'touchSelf');
    await addTest('broken', broken, 'touchSelf');
    // `hasExpected` must be a canonical Boolean. The Text 'true' makes the declaration malformed.
    const brokenRef = testCaseRef(PROJECT, 'broken');
    const record = await images.getObject(IMAGE, brokenRef.objectId);
    await images.putObject(IMAGE, {
      id: brokenRef.objectId,
      shape: record.shape,
      behavior: null,
      slots: {...record.slots, [V2_HAS_EXPECTED_SLOT]: textValue('true')},
      metadata: record.metadata,
    });
    const brokenBefore = await send(runtime, broken, 'hits');

    // Without inspect on the malformed record, the caller learns nothing about it.
    const noInspect = issue([
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'good')),
      executeDemand(sendEntry(good, 'touchSelf')),
    ]);
    await assert.rejects(
      () => run({authorityContext: noInspect}),
      (error) => error instanceof AuthorityError
        && error.resource === objectResource(brokenRef.imageId, brokenRef.objectId),
    );
    assert.equal(readsOf(log, brokenRef.objectId), 0);
    assert.equal(executions(log), 0);

    // Inspected, it is refused and reported failed. No execute grant is demanded for it and its
    // target does not run. The good test runs.
    const granted = issue([
      readDemand(projectRef(PROJECT)),
      readDemand(brokenRef),
      readDemand(testCaseRef(PROJECT, 'good')),
      executeDemand(sendEntry(good, 'touchSelf')),
    ]);
    const demands = [];
    const report = await run({
      require: (demand) => {
        demands.push(demand);
        runtime.authority.require(granted, demand);
      },
    });
    assert.deepEqual(demands, [
      readDemand(projectRef(PROJECT)),
      readDemand(brokenRef),
      readDemand(testCaseRef(PROJECT, 'good')),
      executeDemand(sendEntry(good, 'touchSelf')),
    ]);
    const byKey = Object.fromEntries(report.results.map((result) => [result.key, result]));
    assert.equal(byKey['test/broken'].status, 'failed');
    assert.match(byKey['test/broken'].error, /^malformed Project test case v2 at .*hasExpected/);
    assert.equal(byKey['test/good'].status, 'passed');
    assert.equal(executions(log), 1);
    assert.deepEqual(await send(runtime, broken, 'hits'), brokenBefore, 'the malformed test target never ran');
    assert.deepEqual(await send(runtime, good, 'hits'), integerValue(1));
  });
});

test('an expected ref is compared with the answer, never inspected or read by the runner', async () => {
  await withWorld(async ({runtime, newProbe, addTest, issue, log, run}) => {
    const probe = await newProbe();
    const other = await send(runtime, probe, 'other');
    // The test answers `other`, and expects exactly that ref.
    await addTest('answers-other', probe, 'other', {expected: other});
    const grants = [
      readDemand(projectRef(PROJECT)),
      readDemand(testCaseRef(PROJECT, 'answers-other')),
      executeDemand(sendEntry(probe, 'other')),
    ];
    const context = issue(grants);
    const demands = [];
    const report = await run({
      require: (demand) => {
        demands.push(demand);
        runtime.authority.require(context, demand);
      },
    });
    assert.deepEqual(demands, grants, 'no grant on the expected object is demanded');
    assert.equal(readsOf(log, other.objectId), 0, 'the runner never reads the expected object');
    assert.equal(report.results[0].status, 'passed');
    assert.deepEqual(report.results[0].expected, other);
  });
});

test('a legacy v1 test case keeps its original reading under the authorized runner', async () => {
  await withWorld(async ({runtime, newProbe, issue, log, run}) => {
    const {images} = runtime;
    const probe = await newProbe();
    // Written as the v1 writer did. Its "no expectation" is a ref to the fixed marker id, which
    // the runner recognizes by id and never reads, so the marker object need not exist here.
    await images.putShape(IMAGE, {
      id: V1.shapeId,
      slots: Object.entries(V1.slot).map(([name, id]) => ({id, name})),
    });
    const v1Ref = testCaseRef(PROJECT, 'legacy');
    await images.putObject(IMAGE, {
      id: v1Ref.objectId,
      shape: objectRef(IMAGE, V1.shapeId),
      behavior: null,
      slots: {
        [V1.slot.testId]: textValue('legacy'),
        [V1.slot.name]: textValue('legacy'),
        [V1.slot.target]: probe,
        [V1.slot.languageId]: textValue(LANG),
        [V1.slot.selector]: textValue('touchSelf'),
        [V1.slot.expected]: objectRef(IMAGE, V1.noneId),
      },
      metadata: {project: 'test-case'},
    });
    await addProjectMember({
      images,
      imageId: IMAGE,
      projectId: PROJECT,
      key: 'test/legacy',
      role: PROJECT_MEMBER_ROLES.TEST,
      target: v1Ref,
    });

    const grants = [
      readDemand(projectRef(PROJECT)),
      readDemand(v1Ref),
      executeDemand(sendEntry(probe, 'touchSelf')),
    ];
    const context = issue(grants);
    const demands = [];
    const report = await run({
      require: (demand) => {
        demands.push(demand);
        runtime.authority.require(context, demand);
      },
    });
    assert.deepEqual(demands, grants);
    assert.equal(readsOf(log, V1.noneId), 0);
    const [legacy] = report.results;
    assert.deepEqual(
      {key: legacy.key, name: legacy.name, status: legacy.status, expected: legacy.expected, error: legacy.error},
      {key: 'test/legacy', name: 'legacy', status: 'passed', expected: null, error: null},
    );
    assert.deepEqual(await send(runtime, probe, 'hits'), integerValue(1));

    // Project read alone still runs nothing for a v1 test case.
    const projectOnly = issue([readDemand(projectRef(PROJECT))]);
    await assert.rejects(() => run({authorityContext: projectOnly}), (error) => error instanceof AuthorityError);
  });
});

test('the entry resource is injective and names the language and the selector', () => {
  const receiver = objectRef('img', 'obj');
  const resources = [
    projectTestEntryResource(sendEntry(receiver, 'run')),
    projectTestEntryResource({kind: 'send', receiver, languageId: 'common-lisp', selector: 'run'}),
    projectTestEntryResource(sendEntry(receiver, 'runAll')),
    projectTestEntryResource(sendEntry(objectRef('img.obj', 'x'), 'run')),
    projectTestEntryResource({kind: 'block', block: receiver}),
  ];
  assert.equal(new Set(resources).size, resources.length);
  assert.throws(() => projectTestEntryResource({kind: 'send', receiver, languageId: LANG, selector: ''}), TypeError);
  assert.throws(() => projectTestEntryResource({kind: 'send', receiver: textValue('x'), languageId: LANG, selector: 'run'}), TypeError);
  assert.throws(() => projectTestEntryResource({kind: 'block', block: receiver, extra: true}), TypeError);
});
