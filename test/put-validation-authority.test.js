import test from 'node:test';
import assert from 'node:assert/strict';
import {
  authorizedMergeBranches,
  createBranch,
  createRuntime,
  objectRef,
  objectResource,
  textValue,
} from '../src/runtime.js';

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
