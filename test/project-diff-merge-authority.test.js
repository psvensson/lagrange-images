import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OBJECT_READ_OPERATION,
  addProjectMember,
  authorizedDiffProjects,
  authorizedMergeProjects,
  createProject,
  createRuntime,
  objectRef,
  objectResource,
  projectObjectId,
} from '../src/runtime.js';

// The authorized Project diff and merge seams (bead lagrange-images-8cc6). Each demands
// `object/read` on every input Project object before it reads anything. Two inputs that name the
// same (imageId, objectId) are demanded once. Two inputs that differ in either part are two
// demands. Demands go in canonical (imageId, objectId) order over the raw ids. Every witness goes
// through the public seam with a recording `require` and a recording `images`.

// The third Image id is not ASCII on purpose. Its base64url resource sorts FIRST among the encoded
// strings ('0...' before 'aW1n...') but LAST in raw (imageId, objectId) order. So ordering the
// encoded resources instead of the raw ids shows up as a wrong demand order.
const IMG_A = 'img-a';
const IMG_B = 'img-b';
const IMG_C = 'Ж-img';

const A = Object.freeze({imageId: IMG_A, projectId: 'alpha'});
const B = Object.freeze({imageId: IMG_A, projectId: 'beta'});
const G = Object.freeze({imageId: IMG_A, projectId: 'gamma'});
const AB = Object.freeze({imageId: IMG_B, projectId: 'alpha'});
const AC = Object.freeze({imageId: IMG_C, projectId: 'alpha'});

// Project data a refused caller must never see.
const SECRETS = Object.freeze([
  'alpha-name-secret',
  'beta-name-secret',
  'late-name-secret',
  'core-key-secret',
  'left-key-secret',
  'right-key-secret',
  'beta-key-secret',
  'late-key-secret',
]);

const resourceOf = ({imageId, projectId}) => objectResource(imageId, projectObjectId(projectId));
const grantOf = (project) => ({operation: OBJECT_READ_OPERATION, resource: resourceOf(project)});
const label = ({imageId, projectId}) => `${JSON.stringify(imageId)}/${JSON.stringify(projectId)}`;

async function seedProject(images, {imageId, projectId}, name, keys) {
  await createProject({images, imageId, projectId, name});
  for (const key of keys) {
    await addProjectMember({images, imageId, projectId, key, role: 'source', target: objectRef(imageId, 'doc')});
  }
}

async function withFixture(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    for (const id of [IMG_A, IMG_B, IMG_C]) await images.createImage({id});
    await seedProject(images, A, 'alpha-name-secret', ['core-key-secret']);
    await seedProject(images, B, 'beta-name-secret', ['beta-key-secret']);
    await seedProject(images, AB, 'alpha-name-secret', ['core-key-secret', 'left-key-secret']);
    await seedProject(images, AC, 'alpha-name-secret', ['core-key-secret', 'right-key-secret']);
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

// One ordered event log for demands and image access, so a test can tell which came first.
// Every `images` method call counts as an access, not only getObject.
function observe(runtime, grants) {
  const events = [];
  const context = runtime.authority.issue({principal: 'caller', grants});
  const require = (demand) => {
    events.push({kind: 'demand', operation: demand.operation, resource: demand.resource});
    runtime.authority.require(context, demand);
  };
  const images = new Proxy(runtime.images, {
    get(target, property) {
      const value = target[property];
      if (typeof value !== 'function') return value;
      return (...args) => {
        events.push({kind: 'read', method: String(property)});
        return value.apply(target, args);
      };
    },
  });
  return {
    require,
    images,
    demands: () => events.filter((event) => event.kind === 'demand'),
    reads: () => events.filter((event) => event.kind === 'read'),
    assertDemandsPrecedeReads() {
      const firstRead = events.findIndex((event) => event.kind === 'read');
      const lastDemand = events.findLastIndex((event) => event.kind === 'demand');
      assert.ok(firstRead > lastDemand, 'every demand precedes the first image access');
    },
  };
}

const diff = (seen, from, to) => authorizedDiffProjects({
  images: seen.images,
  fromImageId: from.imageId,
  fromProjectId: from.projectId,
  toImageId: to.imageId,
  toProjectId: to.projectId,
  require: seen.require,
});

const merge = (seen, base, left, right) => authorizedMergeProjects({
  images: seen.images,
  baseImageId: base.imageId,
  baseProjectId: base.projectId,
  leftImageId: left.imageId,
  leftProjectId: left.projectId,
  rightImageId: right.imageId,
  rightProjectId: right.projectId,
  require: seen.require,
});

// A refusal is an AuthorityError naming the ungranted Project, raised before any image access.
async function assertRefused(seen, attempt, missing, message) {
  let refusal;
  await assert.rejects(attempt, (error) => {
    refusal = error;
    return true;
  }, `${message}: must refuse`);
  assert.equal(refusal?.name, 'AuthorityError', `${message}: ${refusal?.name}: ${refusal?.message}`);
  assert.equal(refusal.operation, OBJECT_READ_OPERATION, message);
  assert.equal(refusal.resource, resourceOf(missing), `${message}: names the ungranted Project`);
  assert.deepEqual(seen.reads(), [], `${message}: no image access before the refusal`);
  return refusal;
}

const DIFF_PAIRS = Object.freeze([
  [A, B, 'same Image, distinct Projects'],
  [B, A, 'same Image, distinct Projects, reversed'],
  [A, AB, 'same object id in two Images'],
  [AB, A, 'same object id in two Images, reversed'],
  [A, AC, 'same object id, non-ASCII Image'],
]);

const MERGE_TRIPLES = Object.freeze([
  [A, AB, AC, 'three Images, same object id'],
  [AC, A, AB, 'three Images, rotated'],
  [A, B, G, 'one Image, three Projects'],
  [G, B, A, 'one Image, three Projects, reversed'],
]);

test('diff with only the first Project grant refuses', async () => {
  await withFixture(async (runtime) => {
    for (const [from, to, why] of DIFF_PAIRS) {
      const seen = observe(runtime, [grantOf(from)]);
      await assertRefused(seen, () => diff(seen, from, to), to, `diff ${label(from)} -> ${label(to)} (${why})`);
    }
  });
});

test('diff with only the second Project grant refuses', async () => {
  await withFixture(async (runtime) => {
    for (const [from, to, why] of DIFF_PAIRS) {
      const seen = observe(runtime, [grantOf(to)]);
      await assertRefused(seen, () => diff(seen, from, to), from, `diff ${label(from)} -> ${label(to)} (${why})`);
    }
  });
});

test('merge with any one of the base, left and right grants missing refuses', async () => {
  await withFixture(async (runtime) => {
    for (const [base, left, right, why] of MERGE_TRIPLES) {
      const inputs = {base, left, right};
      for (const role of ['base', 'left', 'right']) {
        const granted = Object.entries(inputs).filter(([name]) => name !== role).map(([, project]) => grantOf(project));
        const seen = observe(runtime, granted);
        await assertRefused(seen, () => merge(seen, base, left, right), inputs[role], `merge (${why}) without the ${role} grant`);
      }
    }
  });
});

test('denial precedes existence reads: an ungranted missing Project is refused, not reported missing', async () => {
  await withFixture(async (runtime) => {
    const ghost = {imageId: IMG_A, projectId: 'ghost'};
    const ghostInB = {imageId: IMG_B, projectId: 'ghost'};
    for (const [from, to] of [[A, ghost], [ghost, A], [A, ghostInB]]) {
      const ungranted = from === A ? to : from;
      const seen = observe(runtime, [grantOf(A)]);
      await assertRefused(seen, () => diff(seen, from, to), ungranted, `diff ${label(from)} -> ${label(to)}`);
    }
    for (const role of ['base', 'left', 'right']) {
      const inputs = {base: A, left: AB, right: AC, [role]: ghost};
      const granted = [A, AB, AC].map(grantOf);
      const seen = observe(runtime, granted);
      await assertRefused(seen, () => merge(seen, inputs.base, inputs.left, inputs.right), ghost, `merge with a missing ${role} Project`);
    }
  });
});

test('denial does not disclose Project data: an existing and a missing ungranted Project get the same refusal', async () => {
  await withFixture(async (runtime) => {
    const late = {imageId: IMG_A, projectId: 'late'};
    const refusals = async () => {
      const diffSeen = observe(runtime, [grantOf(A)]);
      const diffRefusal = await assertRefused(diffSeen, () => diff(diffSeen, A, late), late, 'diff to the late Project');
      const mergeSeen = observe(runtime, [grantOf(A), grantOf(AB)]);
      const mergeRefusal = await assertRefused(mergeSeen, () => merge(mergeSeen, A, AB, late), late, 'merge with the late Project');
      return [diffRefusal, mergeRefusal].map((error) => ({
        name: error.name,
        message: error.message,
        operation: error.operation,
        resource: error.resource,
        own: JSON.stringify(Object.fromEntries(Object.entries(error))),
      }));
    };

    const whileMissing = await refusals();
    await seedProject(runtime.images, late, 'late-name-secret', ['late-key-secret']);
    const whileExisting = await refusals();

    assert.deepEqual(whileExisting, whileMissing, 'existence of the ungranted Project changes nothing in the refusal');
    for (const refusal of whileExisting) {
      for (const secret of SECRETS) {
        assert.ok(!refusal.message.includes(secret), `refusal message discloses ${secret}`);
        assert.ok(!refusal.own.includes(secret), `refusal fields disclose ${secret}`);
      }
    }
  });
});

test('identical demands deduplicate: the same (imageId, objectId) is demanded once', async () => {
  await withFixture(async (runtime) => {
    const full = [A, AB, AC].map(grantOf);
    const cases = [
      ['diff of a Project with itself', (seen) => diff(seen, A, A), [A]],
      ['diff with defaulted to-arguments', (seen) => authorizedDiffProjects({
        images: seen.images, fromImageId: A.imageId, fromProjectId: A.projectId, require: seen.require,
      }), [A]],
      ['merge of a Project with itself', (seen) => merge(seen, A, A, A), [A]],
      ['merge with base equal to left', (seen) => merge(seen, A, A, AB), [A, AB]],
      ['merge with base equal to right', (seen) => merge(seen, AB, A, AB), [A, AB]],
      ['merge with left equal to right', (seen) => merge(seen, AC, A, A), [A, AC]],
      ['merge with defaulted left and right', (seen) => authorizedMergeProjects({
        images: seen.images, baseImageId: A.imageId, baseProjectId: A.projectId, require: seen.require,
      }), [A]],
    ];
    for (const [why, run, expected] of cases) {
      const seen = observe(runtime, full);
      await run(seen);
      assert.deepEqual(
        seen.demands(),
        expected.map((project) => ({kind: 'demand', operation: OBJECT_READ_OPERATION, resource: resourceOf(project)})),
        why,
      );
      seen.assertDemandsPrecedeReads();
    }
  });
});

test('all necessary grants permit diff and merge, demanded in canonical (imageId, objectId) order', async () => {
  await withFixture(async (runtime) => {
    const expectDemands = (seen, projects, why) => assert.deepEqual(
      seen.demands(),
      projects.map((project) => ({kind: 'demand', operation: OBJECT_READ_OPERATION, resource: resourceOf(project)})),
      why,
    );

    for (const [from, to] of [[A, AB], [AB, A]]) {
      const seen = observe(runtime, [grantOf(A), grantOf(AB)]);
      const result = await diff(seen, from, to);
      expectDemands(seen, [A, AB], `diff ${label(from)} -> ${label(to)}`);
      seen.assertDemandsPrecedeReads();
      assert.equal(result.identical, false);
      const added = from === A ? result.addedMembers : result.removedMembers;
      assert.deepEqual(added.map((member) => member.key), ['left-key-secret']);
      assert.deepEqual(result.modifiedMembers.map((member) => member.key), ['core-key-secret']);
    }

    const sameImage = observe(runtime, [grantOf(B), grantOf(A)]);
    const sameImageDiff = await diff(sameImage, B, A);
    expectDemands(sameImage, [A, B], 'same-Image diff');
    assert.equal(sameImageDiff.fromName, 'beta-name-secret');
    assert.equal(sameImageDiff.toName, 'alpha-name-secret');

    for (const [base, left, right] of [[A, AB, AC], [AC, A, AB], [AB, AC, A]]) {
      const seen = observe(runtime, [grantOf(AC), grantOf(AB), grantOf(A)]);
      const result = await merge(seen, base, left, right);
      expectDemands(seen, [A, AB, AC], `merge ${label(base)}, ${label(left)}, ${label(right)}`);
      seen.assertDemandsPrecedeReads();
      assert.equal(result.projectId, 'alpha');
    }

    const seen = observe(runtime, [grantOf(A), grantOf(AB), grantOf(AC)]);
    const merged = await merge(seen, A, AB, AC);
    assert.equal(merged.clean, true);
    assert.deepEqual(
      merged.mergedDescriptor.members.map((member) => member.key),
      ['core-key-secret', 'left-key-secret', 'right-key-secret'],
    );
  });
});

test('cross-Image identities remain distinct, including ids that contain separator characters', async () => {
  await withFixture(async (runtime) => {
    // The same object id `project/alpha` in two Images is two objects and two demands.
    const diffSeen = observe(runtime, [grantOf(A)]);
    await assertRefused(diffSeen, () => diff(diffSeen, A, AB), AB, 'diff across Images with one grant');
    const mergeSeen = observe(runtime, [grantOf(A)]);
    await assertRefused(mergeSeen, () => merge(mergeSeen, A, AB, A), AB, 'merge across Images with one grant');

    // Two distinct identities whose parts collide when joined with a separator. A key built by
    // joining imageId and objectId would collapse them into one demand.
    for (const separator of ['\u0000', ':', '/', '.']) {
      const first = {imageId: `x${separator}project/y`, projectId: 'z'};
      const second = {imageId: 'x', projectId: `y${separator}project/z`};
      assert.equal(
        `${first.imageId}${separator}${projectObjectId(first.projectId)}`,
        `${second.imageId}${separator}${projectObjectId(second.projectId)}`,
        'the fixture really collides under a joined key',
      );
      const why = `separator ${JSON.stringify(separator)}`;
      const diffOne = observe(runtime, [grantOf(first)]);
      await assertRefused(diffOne, () => diff(diffOne, first, second), second, `diff, ${why}`);
      const diffOther = observe(runtime, [grantOf(second)]);
      await assertRefused(diffOther, () => diff(diffOther, second, first), first, `diff reversed, ${why}`);
      const mergeOne = observe(runtime, [grantOf(first)]);
      await assertRefused(mergeOne, () => merge(mergeOne, first, second, first), second, `merge, ${why}`);
    }
  });
});
