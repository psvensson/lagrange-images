import assert from 'node:assert/strict';
import test from 'node:test';
import './ensure-node-crypto.test-helper.js';

import {
  AuthorityError,
  OBJECT_READ_OPERATION,
  PROJECT_TEST_EXECUTE_OPERATION,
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
// under an explicit execution authority (none by default), never the caller's own context.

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
function instrument(runtime, log) {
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
  return {images, invocations};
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
    const addTest = (testId, target, selector, {projectId = PROJECT, memberKey = null} = {}) =>
      createProjectTestCase({
        images,
        imageId: IMAGE,
        projectId,
        testId,
        name: testId,
        target,
        languageId: LANG,
        selector,
        memberKey,
      });
    const issue = (grants) => runtime.authority.issue({principal: 'principal:tool', grants});
    const log = [];
    const spies = instrument(runtime, log);
    const run = (options) => authorizedRunProjectTests({
      authority: runtime.authority,
      images: spies.images,
      invocations: spies.invocations,
      executor: runtime.executor,
      imageId: IMAGE,
      projectId: PROJECT,
      ...options,
    });
    return await body({runtime, newProbe, addTest, issue, log, run});
  } finally {
    await runtime.close();
  }
}

const executions = (log) => log.filter((entry) => entry.event === 'execute').length;
const readsOf = (log, objectId) =>
  log.filter((entry) => entry.event === 'read' && entry.objectId === objectId).length;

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
    const report = await run({includeSubprojects: true, require: (demand) => demands.push(demand)});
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
    const {images, compilation} = runtime;
    const probe = await newProbe();
    const other = await send(runtime, probe, 'other');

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

    // Host capabilities: none by default, and never the caller's own context.
    assert.equal(byKey['test/binding'].status, 'failed');
    assert.match(byKey['test/binding'].error, /no authority context was supplied/);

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

test('the execution authority must be an issued authority context or null', async () => {
  await withWorld(async ({issue, log, run}) => {
    const caller = issue([readDemand(projectRef(PROJECT))]);
    await assert.rejects(
      () => run({authorityContext: caller, executionAuthority: {grants: ['everything']}}),
      (error) => error instanceof TypeError && /executionAuthority/.test(error.message),
    );
    assert.equal(log.length, 0, 'refused before any demand or read');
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
