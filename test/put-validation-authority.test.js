import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceBranch,
  authorizedMergeBranches,
  createBranch,
  createRuntime,
  forkImageFromBranch,
  objectRef,
  objectResource,
  textValue,
} from '../src/runtime.js';
import {OBJECT_EDGE_WRITE_OPERATION} from '../src/callable/image-creation-binding.js';
import {resolvedReferencesOfRecord} from '../src/graph/references.js';

// Witness for bead lagrange-images-36l5. Record put validation resolves a record's Shape ref in
// whatever Image the ref names, with no demand on that Image. `authorizedMergeBranches` writes a
// caller-supplied resolution record, so a caller holding only what a merge inside Image A demands
// can make the seam read Image C, and the three refusals differ.
//
// The rule: a reference confers identity, not permission; every traversal stays within explicitly
// granted authority; a denial must not reveal existence.
//
// The caller's input is byte-identical in every variant (the resolution always names the Shape
// `FOREIGN/FOREIGN_SHAPE`). Only the state of the ungranted Image differs, so any difference the
// caller sees is information about an Image it holds nothing on.

const HOME = 'witness-a';
const FOREIGN = 'witness-c';
const HOME_SHAPE = 'home-shape';
const FOREIGN_SHAPE = 'foreign-shape';
const FOREIGN_SLOTS = ['foreign-slot-1', 'foreign-slot-2'];
const OBJECT = 'contested';

const FOREIGN_STATES = {
  'the Image does not exist': async () => {},
  'the Image exists without that Shape': async (images) => {
    await images.createImage({id: FOREIGN});
  },
  'the Shape exists with other slots': async (images) => {
    await images.createImage({id: FOREIGN});
    await images.putShape(FOREIGN, {
      id: FOREIGN_SHAPE,
      slots: FOREIGN_SLOTS.map((id) => ({id, name: id})),
    });
  },
};

// Image A holds one object changed differently on the target and the source branch, so the merge
// has a conflict on it and the caller's resolution record is what gets written.
async function withFixture(prepareForeign, body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    await images.createImage({id: HOME});
    await prepareForeign(images);
    await images.putShape(HOME, {id: HOME_SHAPE, slots: [{id: 's1', name: 'one'}]});
    const put = (value, expectedVersion) => images.putObject(
      HOME,
      {id: OBJECT, shape: objectRef(HOME, HOME_SHAPE), slots: {s1: textValue(value)}},
      expectedVersion === undefined ? {} : {expectedVersion},
    );
    const base = await put('base');
    const baseFrontier = await images.frontier(HOME);
    const left = await put('left', base._version);
    await createBranch({images, imageId: HOME, name: 'target'});
    await put('right', left._version);
    await createBranch({images, imageId: HOME, name: 'source'});
    return await body(runtime, baseFrontier);
  } finally {
    await runtime.close();
  }
}

// One ordered log of demands and of every Image-service call that names the foreign Image. The
// Proxy keeps itself as `this`, so the service's own nested reads are logged too.
function observe(runtime, decide) {
  const events = [];
  const require = (demand) => {
    events.push({kind: 'demand', operation: demand.operation, resource: demand.resource});
    decide(demand);
  };
  const images = new Proxy(runtime.images, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      return function recorded(...args) {
        if (args[0] === FOREIGN) {
          events.push({kind: 'foreign-read', method: String(property), objectId: args[1] ?? null});
        }
        return value.apply(this, args);
      };
    },
  });
  return {
    require,
    images,
    demands: () => events.filter(({kind}) => kind === 'demand').map(({operation, resource}) => ({operation, resource})),
    foreignReads: () => events.filter(({kind}) => kind === 'foreign-read').map(({method, objectId}) => ({method, objectId})),
    // Every read of the foreign Image that no earlier demand named.
    undemandedForeignReads() {
      return events.flatMap((event, index) => {
        if (event.kind !== 'foreign-read') return [];
        const named = typeof event.objectId === 'string' ? objectResource(FOREIGN, event.objectId) : null;
        const demanded = named !== null
          && events.slice(0, index).some((earlier) => earlier.kind === 'demand' && earlier.resource === named);
        return demanded ? [] : [{method: event.method, objectId: event.objectId}];
      });
    },
  };
}

const merge = (seen, baseFrontier, shape) => authorizedMergeBranches({
  images: seen.images,
  imageId: HOME,
  baseFrontier,
  sourceBranch: 'source',
  targetBranch: 'target',
  resolutions: {
    [OBJECT]: {
      kind: 'object',
      id: OBJECT,
      imageId: HOME,
      shape,
      behavior: null,
      slots: {s1: textValue('resolved')},
      metadata: {},
    },
  },
  require: seen.require,
});

// What the seam demands for the legitimate merge inside Image A. Read from the seam rather than
// written down here, so the caller below holds exactly that and the witness does not depend on
// which demands the seam makes for Image A.
async function legitimateDemands() {
  return await withFixture(async () => {}, async (runtime, baseFrontier) => {
    const seen = observe(runtime, () => {});
    await merge(seen, baseFrontier, objectRef(HOME, HOME_SHAPE));
    return seen.demands();
  });
}

// The attack: the same merge, the same grants, a resolution whose Shape is in the foreign Image.
async function attack(state) {
  const grants = await legitimateDemands();
  return await withFixture(FOREIGN_STATES[state], async (runtime, baseFrontier) => {
    const context = runtime.authority.issue({principal: 'caller', grants});
    const seen = observe(runtime, (demand) => runtime.authority.require(context, demand));
    let outcome;
    try {
      await merge(seen, baseFrontier, objectRef(FOREIGN, FOREIGN_SHAPE));
      outcome = {name: 'no error', message: ''};
    } catch (error) {
      outcome = {name: error.name, message: error.message};
    }
    return {outcome, seen};
  });
}

test('positive control: a caller holding the demanded grants merges a resolution whose Shape is in Image A', async () => {
  const grants = await legitimateDemands();
  assert.ok(grants.length > 0, 'the seam demands something');
  // A reference inside the target Image is read under the history demand, not one of its own.
  assert.deepEqual(grants.filter(({operation, resource}) => operation === 'object/read'
    && resource === objectResource(HOME, HOME_SHAPE)), []);
  await withFixture(FOREIGN_STATES['the Shape exists with other slots'], async (runtime, baseFrontier) => {
    const context = runtime.authority.issue({principal: 'caller', grants});
    const seen = observe(runtime, (demand) => runtime.authority.require(context, demand));
    const result = await merge(seen, baseFrontier, objectRef(HOME, HOME_SHAPE));
    assert.equal(result.applied, true);
    assert.deepEqual((await runtime.images.getObject(HOME, OBJECT)).slots, {s1: textValue('resolved')});
    assert.deepEqual(seen.foreignReads(), [], 'a merge inside Image A reads nothing of Image C');
  });
});

test('authorizedMergeBranches answers a resolution Shape in an ungranted Image the same whatever that Image holds', async () => {
  const outcomes = {};
  for (const state of Object.keys(FOREIGN_STATES)) {
    // eslint-disable-next-line no-await-in-loop
    outcomes[state] = (await attack(state)).outcome;
  }
  const [first, ...rest] = Object.values(outcomes);
  assert.notEqual(first.name, 'no error', 'the caller holds nothing on the Shape, so the write is refused');
  for (const outcome of rest) {
    assert.deepEqual(outcome, first, `the refusals differ: ${JSON.stringify(outcomes, null, 2)}`);
  }
});

test('authorizedMergeBranches reads no record of an ungranted Image without a demand naming it', async () => {
  const undemanded = {};
  for (const state of Object.keys(FOREIGN_STATES)) {
    // eslint-disable-next-line no-await-in-loop
    const {seen} = await attack(state);
    undemanded[state] = seen.undemandedForeignReads();
  }
  assert.deepEqual(undemanded, Object.fromEntries(Object.keys(FOREIGN_STATES).map((state) => [state, []])));
});

test('authorizedMergeBranches does not report the slot ids of a Shape in an ungranted Image', async () => {
  const {outcome} = await attack('the Shape exists with other slots');
  for (const slotId of FOREIGN_SLOTS) {
    assert.ok(!outcome.message.includes(slotId), `the refusal names ${slotId}: ${outcome.name}: ${outcome.message}`);
  }
});

// ── The repair: the foreign record a write will read is demanded before the first write ──

test('the refusal is an AuthorityError naming the foreign Shape, made before any write', async () => {
  const {outcome, seen} = await attack('the Shape exists with other slots');
  assert.equal(outcome.name, 'AuthorityError');
  assert.deepEqual(seen.demands().at(-1), {operation: 'object/read', resource: objectResource(FOREIGN, FOREIGN_SHAPE)});
  assert.deepEqual(seen.foreignReads(), []);
});

test('a caller that also holds object/read and object/edge-write on the foreign Shape has it demanded before it is read, and merges', async () => {
  const grants = [
    ...await legitimateDemands(),
    {operation: 'object/read', resource: objectResource(FOREIGN, FOREIGN_SHAPE)},
    {operation: OBJECT_EDGE_WRITE_OPERATION, resource: objectResource(FOREIGN, FOREIGN_SHAPE)},
  ];
  await withFixture(async (images) => {
    await images.createImage({id: FOREIGN});
    await images.putShape(FOREIGN, {id: FOREIGN_SHAPE, slots: [{id: 's1', name: 'one'}]});
  }, async (runtime, baseFrontier) => {
    const context = runtime.authority.issue({principal: 'caller', grants});
    const seen = observe(runtime, (demand) => runtime.authority.require(context, demand));
    const result = await merge(seen, baseFrontier, objectRef(FOREIGN, FOREIGN_SHAPE));
    assert.equal(result.applied, true);
    assert.ok(seen.foreignReads().length > 0, 'the write did read the foreign Shape');
    assert.deepEqual(seen.undemandedForeignReads(), []);
    assert.deepEqual((await runtime.images.getObject(HOME, OBJECT)).shape, objectRef(FOREIGN, FOREIGN_SHAPE));
  });
});

// The list the merge demands is `resolvedReferencesOfRecord`. This pins that the Image service's
// validation reads exactly those records of another Image and none of the other references a
// record holds, for every record kind, so the two cannot drift apart unnoticed.
test('a write reads, in another Image, exactly the records resolvedReferencesOfRecord names', async () => {
  // A Shape holds no reference, so a Shape write resolves nothing.
  assert.deepEqual(resolvedReferencesOfRecord({kind: 'shape', id: 's', slots: []}), []);
  // A malformed dependency entry names nothing; the write's own validation refuses the record.
  assert.deepEqual(resolvedReferencesOfRecord({kind: 'code-artifact', id: 'a', dependencies: [null]}), []);
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    await images.createImage({id: HOME});
    await images.createImage({id: FOREIGN});
    await images.putShape(FOREIGN, {id: 'c-shape', slots: [{id: 's1', name: 'one'}]});
    await images.putObject(FOREIGN, {id: 'c-object', shape: objectRef(FOREIGN, 'c-shape'), slots: {s1: textValue('x')}});
    await images.putCodeArtifact(FOREIGN, {id: 'c-code', representation: 'source', content: textValue('x')});
    await images.putCodeArtifact(FOREIGN, {id: 'c-origin', representation: 'source', content: textValue('y')});
    await images.putLexicalEnvironment(FOREIGN, {id: 'c-env'});
    const held = objectRef(FOREIGN, 'c-object');
    const candidates = [
      {kind: 'object', id: 'a-object', shape: objectRef(FOREIGN, 'c-shape'), behavior: held, slots: {s1: held}},
      {
        kind: 'code-artifact', id: 'a-code', representation: 'source', content: textValue('z'),
        dependencies: [{role: 'uses', artifact: objectRef(FOREIGN, 'c-code')}],
        derivedFrom: [objectRef(FOREIGN, 'c-origin')],
      },
      {kind: 'lexical-environment', id: 'a-env', parent: objectRef(FOREIGN, 'c-env'), bindings: {b: {name: 'b', value: held}}},
      {kind: 'block', id: 'a-block', code: objectRef(FOREIGN, 'c-code'), environment: objectRef(FOREIGN, 'c-env')},
    ];
    const put = {
      object: (spec) => images.putObject(HOME, spec),
      'code-artifact': (spec) => images.putCodeArtifact(HOME, spec),
      'lexical-environment': (spec) => images.putLexicalEnvironment(HOME, spec),
      block: (spec) => images.putBlock(HOME, spec),
    };
    const backend = runtime.backend;
    const originalGet = backend.get;
    for (const candidate of candidates) {
      const read = new Set();
      backend.get = function recorded(collection, key, ...rest) {
        if (collection === `image:${FOREIGN}:objects`) read.add(key);
        return originalGet.call(this, collection, key, ...rest);
      };
      try {
        const {kind, ...spec} = candidate;
        // eslint-disable-next-line no-await-in-loop
        await put[kind](spec);
      } finally {
        backend.get = originalGet;
      }
      const expected = resolvedReferencesOfRecord(candidate).map((ref) => ref.objectId).sort();
      assert.ok(expected.length > 0, `${candidate.kind} names a record to resolve`);
      assert.deepEqual([...read].sort(), expected, `${candidate.kind}: validation read ${[...read].sort()}`);
    }
  } finally {
    await runtime.close();
  }
});

// ── Through the merge, for every record kind, by backend observation ──
//
// The tests above drive one object resolution. Here the SOURCE Image holds records of every kind
// that name a third Image, plus a Shape that names nothing and is written first, and the merge
// brings them into the target. The backend is observed directly: the Image service reads through
// its own reference, so only a tap on the backend object sees what a write resolves.

const SOURCE = 'witness-s';
// Each record kind names third-Image records of its own, so a listing that skipped one kind would
// leave that kind's records undemanded and be seen.
const FOREIGN_IDS = ['c-code-a', 'c-code-b', 'c-env-b', 'c-env-e', 'c-shape'];

async function crossImageMerge(decide) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images, backend} = runtime;
    await images.createImage({id: HOME});
    await images.createImage({id: FOREIGN});
    await images.putShape(FOREIGN, {id: 'c-shape', slots: [{id: 's1', name: 'one'}]});
    for (const id of ['c-code-a', 'c-code-b', 'c-origin']) {
      // eslint-disable-next-line no-await-in-loop
      await images.putCodeArtifact(FOREIGN, {id, representation: 'source', content: textValue(id)});
    }
    await images.putLexicalEnvironment(FOREIGN, {id: 'c-env-e'});
    await images.putLexicalEnvironment(FOREIGN, {id: 'c-env-b'});
    await images.putObject(FOREIGN, {id: 'c-object', shape: objectRef(FOREIGN, 'c-shape'), slots: {s1: textValue('x')}});
    await images.putShape(HOME, {id: HOME_SHAPE, slots: [{id: 's1', name: 'one'}]});
    await createBranch({images, imageId: HOME, name: 'target'});
    await createBranch({images, imageId: HOME, name: 'base'});
    await forkImageFromBranch({
      images, imageId: HOME, branchName: 'target', targetImageId: SOURCE, createBranchName: 'source',
    });
    const held = objectRef(FOREIGN, 'c-object');
    await images.putShape(SOURCE, {id: 's-shape', slots: [{id: 's1', name: 'one'}]});
    await images.putObject(SOURCE, {id: 's-object', shape: objectRef(FOREIGN, 'c-shape'), behavior: held, slots: {s1: held}});
    await images.putCodeArtifact(SOURCE, {
      id: 's-code', representation: 'source', content: textValue('z'),
      dependencies: [{role: 'uses', artifact: objectRef(FOREIGN, 'c-code-a')}],
      derivedFrom: [objectRef(FOREIGN, 'c-origin')],
    });
    await images.putLexicalEnvironment(SOURCE, {
      id: 's-env', parent: objectRef(FOREIGN, 'c-env-e'), bindings: {b: {name: 'b', value: held}},
    });
    await images.putBlock(SOURCE, {id: 's-block', code: objectRef(FOREIGN, 'c-code-b'), environment: objectRef(FOREIGN, 'c-env-b')});
    await advanceBranch({images, imageId: SOURCE, name: 'source'});

    // From here on: every backend operation that names the foreign Image, every backend write
    // anywhere else, and every demand, in one ordered log.
    const events = [];
    const foreign = (collection, key) => (typeof collection === 'string' && collection.startsWith(`image:${FOREIGN}:`))
      || (collection === 'images' && key === FOREIGN);
    const note = (name, [collection, key]) => {
      if (foreign(collection, key)) {
        events.push({kind: 'foreign', name, collection, key: typeof key === 'string' ? key : null});
      } else if (/^(put|append|delete)/.test(name)) {
        events.push({kind: 'write', name});
      }
    };
    const NAMES = ['get', 'put', 'scan', 'append', 'appendAtRevision', 'readStream', 'streamHead', 'delete'];
    const restore = [];
    for (const name of NAMES) {
      const original = backend[name];
      if (typeof original !== 'function') continue;
      backend[name] = function tapped(...args) { note(name, args); return original.apply(this, args); };
      restore.push(() => { backend[name] = original; });
    }
    const originalTransaction = backend.transaction;
    backend.transaction = function tappedTransaction(work) {
      // The transaction handle is frozen, so it is wrapped, not patched.
      return originalTransaction.call(this, (tx) => work(Object.fromEntries(Object.keys(tx).map((property) => {
        const value = tx[property];
        if (typeof value !== 'function') return [property, value];
        return [property, (...args) => { if (NAMES.includes(property)) note(property, args); return value.apply(tx, args); }];
      }))));
    };
    restore.push(() => { backend.transaction = originalTransaction; });

    const before = await images.frontier(HOME);
    let outcome;
    try {
      const result = await authorizedMergeBranches({
        images,
        imageId: HOME,
        baseBranch: 'base',
        sourceBranch: 'source',
        sourceImageId: SOURCE,
        targetBranch: 'target',
        require: (demand) => {
          events.push({kind: 'demand', operation: demand.operation, resource: demand.resource});
          decide(runtime, demand);
        },
      });
      outcome = {applied: result.applied};
    } catch (error) {
      outcome = {name: error.name};
    } finally {
      for (const undo of restore) undo();
    }
    return {outcome, events, moved: JSON.stringify(await images.frontier(HOME)) !== JSON.stringify(before)};
  } finally {
    await runtime.close();
  }
}

const foreignResources = FOREIGN_IDS.map((id) => objectResource(FOREIGN, id));
const isForeignDemand = (event) => event.kind === 'demand' && event.operation === 'object/read'
  && event.resource.startsWith(`${objectResource(FOREIGN, 'x').split('.')[0]}.`);

test('a merge of source records of every kind demands exactly the third-Image records its writes resolve, before the first write', async () => {
  const {outcome, events, moved} = await crossImageMerge(() => {});
  assert.deepEqual(outcome, {applied: true});
  assert.equal(moved, true);

  // Exactly the resolved references, once each, in canonical order: never the behavior, a slot
  // value, a binding value or the provenance.
  assert.deepEqual(events.filter(isForeignDemand).map(({resource}) => resource), foreignResources);

  const firstWrite = events.findIndex(({kind}) => kind === 'write');
  assert.ok(firstWrite >= 0, 'non-vacuity: the tap sees the merge write');
  assert.ok(events.findLastIndex(isForeignDemand) < firstWrite, 'every third-Image demand precedes the first write');

  const foreignReads = events.filter(({kind}) => kind === 'foreign');
  assert.ok(foreignReads.some(({collection}) => collection === `image:${FOREIGN}:objects`), 'non-vacuity: the tap sees the validation read');
  assert.deepEqual(
    [...new Set(foreignReads.filter(({collection}) => collection === `image:${FOREIGN}:objects`).map(({key}) => key))].sort(),
    FOREIGN_IDS,
  );
  events.forEach((event, index) => {
    if (event.kind !== 'foreign') return;
    const demandedBefore = events.slice(0, index).some((earlier) => isForeignDemand(earlier)
      && (event.collection === 'images' || earlier.resource === objectResource(FOREIGN, event.key)));
    assert.ok(demandedBefore, `read without a demand: ${JSON.stringify(event)}`);
  });
});

for (const withheld of FOREIGN_IDS) {
  test(`without object/read on ${withheld} that merge is refused with nothing read from the third Image and nothing written`, async () => {
    const granted = (await crossImageMerge(() => {})).events
      .filter(({kind}) => kind === 'demand')
      .map(({operation, resource}) => ({operation, resource}))
      .filter(({resource}) => resource !== objectResource(FOREIGN, withheld));
    let context = null;
    const {outcome, events, moved} = await crossImageMerge((runtime, demand) => {
      context ??= runtime.authority.issue({principal: 'caller', grants: granted});
      runtime.authority.require(context, demand);
    });
    assert.deepEqual(outcome, {name: 'AuthorityError'});
    assert.deepEqual(events.at(-1), {kind: 'demand', operation: 'object/read', resource: objectResource(FOREIGN, withheld)});
    assert.deepEqual(events.filter(({kind}) => kind === 'foreign'), []);
    assert.deepEqual(events.filter(({kind}) => kind === 'write'), []);
    assert.equal(moved, false);
  });
}
