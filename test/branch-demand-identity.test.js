import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IMAGE_HISTORY_READ_OPERATION,
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  authorizedDiffBranches,
  authorizedDiffProjectBranches,
  authorizedMergeBranches,
  branchObjectId,
  createBranch,
  createProject,
  createRuntime,
  imageResource,
  objectResource,
  projectObjectId,
} from '../src/runtime.js';

// The authorized branch seams demand each distinct (imageId, objectId) exactly once before they
// read anything (bead lagrange-images-jx0h). Two demands are the same only when BOTH parts are
// equal. No separator is safe to join the two ids with: an id may contain it, and then two
// different objects share one joined key and the second demand is skipped.

// Chosen so that (LEFT_IMAGE, the Project object) and (RIGHT_IMAGE, the right branch head) join
// to the same text with a NUL between image id and object id.
const LEFT_IMAGE = 'i';
const RIGHT_IMAGE = 'i\0project/q';
const PROJECT = `q\0${branchObjectId('right')}`;

const read = (imageId, objectId) => ({operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, objectId)});
const write = (imageId, objectId) => ({operation: OBJECT_WRITE_OPERATION, resource: objectResource(imageId, objectId)});
// The seams also demand the history of each Image they reconstruct, after the object demands
// (ADR 0107; test/branch-history-authority.test.js).
const history = (imageId) => ({operation: IMAGE_HISTORY_READ_OPERATION, resource: imageResource(imageId)});

async function withFixture(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    for (const id of [LEFT_IMAGE, RIGHT_IMAGE]) await images.createImage({id});
    for (const imageId of [LEFT_IMAGE, RIGHT_IMAGE]) await createProject({images, imageId, projectId: PROJECT, name: 'project'});
    await createBranch({images, imageId: LEFT_IMAGE, name: 'left'});
    await createBranch({images, imageId: LEFT_IMAGE, name: 'base'});
    await createBranch({images, imageId: RIGHT_IMAGE, name: 'right'});
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

// One ordered event log for demands and image access, so a test can tell which came first.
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
    demands: () => events.filter((event) => event.kind === 'demand').map(({operation, resource}) => ({operation, resource})),
    reads: () => events.filter((event) => event.kind === 'read'),
    assertDemandsPrecedeReads() {
      const firstRead = events.findIndex((event) => event.kind === 'read');
      const lastDemand = events.findLastIndex((event) => event.kind === 'demand');
      assert.ok(firstRead > lastDemand, 'every demand precedes the first image access');
    },
  };
}

const projectBranchDemands = [
  read(LEFT_IMAGE, branchObjectId('left')),
  read(LEFT_IMAGE, projectObjectId(PROJECT)),
  read(RIGHT_IMAGE, branchObjectId('right')),
  read(RIGHT_IMAGE, projectObjectId(PROJECT)),
  history(LEFT_IMAGE),
  history(RIGHT_IMAGE),
];

const diffProjectBranches = (seen) => authorizedDiffProjectBranches({
  images: seen.images,
  imageId: LEFT_IMAGE,
  projectId: PROJECT,
  leftBranch: 'left',
  rightBranch: 'right',
  rightImageId: RIGHT_IMAGE,
  require: seen.require,
});

test('the fixture ids are admitted and collide when joined with a NUL', async () => {
  const joined = ({imageId, objectId}) => `${imageId}\0${objectId}`;
  assert.equal(
    joined({imageId: LEFT_IMAGE, objectId: projectObjectId(PROJECT)}),
    joined({imageId: RIGHT_IMAGE, objectId: branchObjectId('right')}),
  );
  await withFixture(async (runtime) => {
    assert.equal((await runtime.images.getImage(RIGHT_IMAGE)).id, RIGHT_IMAGE);
  });
});

test('authorizedDiffProjectBranches demands the right branch head even when a joined key would collide', async () => {
  await withFixture(async (runtime) => {
    const seen = observe(runtime, projectBranchDemands);
    await diffProjectBranches(seen);
    assert.deepEqual(seen.demands(), projectBranchDemands);
    // A seam that read the branch heads before its last demand would tell a caller missing only
    // that grant whether they exist.
    seen.assertDemandsPrecedeReads();
  });
});

test('authorizedDiffProjectBranches refuses a caller without the right branch head before any read', async () => {
  await withFixture(async (runtime) => {
    const refused = read(RIGHT_IMAGE, branchObjectId('right'));
    const seen = observe(runtime, projectBranchDemands.filter((grant) => grant.resource !== refused.resource));
    await assert.rejects(diffProjectBranches(seen), (error) => {
      assert.equal(error.name, 'AuthorityError', `${error.name}: ${error.message}`);
      assert.deepEqual({operation: error.operation, resource: error.resource}, refused);
      return true;
    });
    assert.deepEqual(seen.reads(), []);
  });
});

test('authorizedDiffBranches and authorizedMergeBranches demand each distinct pair once, sorted, before any read', async () => {
  await withFixture(async (runtime) => {
    const diffDemands = [
      read(LEFT_IMAGE, branchObjectId('left')),
      read(RIGHT_IMAGE, branchObjectId('right')),
      history(LEFT_IMAGE),
      history(RIGHT_IMAGE),
    ];
    const diffSeen = observe(runtime, diffDemands);
    await authorizedDiffBranches({
      images: diffSeen.images,
      imageId: LEFT_IMAGE,
      baseBranch: 'left',
      targetBranch: 'right',
      targetImageId: RIGHT_IMAGE,
      require: diffSeen.require,
    });
    assert.deepEqual(diffSeen.demands(), diffDemands);
    diffSeen.assertDemandsPrecedeReads();

    // The same branch named twice in one Image is one demand.
    const sameSeen = observe(runtime, [read(LEFT_IMAGE, branchObjectId('left')), history(LEFT_IMAGE)]);
    await authorizedDiffBranches({
      images: sameSeen.images,
      imageId: LEFT_IMAGE,
      baseBranch: 'left',
      targetBranch: 'left',
      require: sameSeen.require,
    });
    assert.deepEqual(sameSeen.demands(), [read(LEFT_IMAGE, branchObjectId('left')), history(LEFT_IMAGE)]);

    // The same branch name in two Images is two demands; the base repeats the target and is one.
    const mergeDemands = [
      read(LEFT_IMAGE, branchObjectId('left')),
      read(RIGHT_IMAGE, branchObjectId('left')),
      history(LEFT_IMAGE),
      history(RIGHT_IMAGE),
    ];
    await createBranch({images: runtime.images, imageId: RIGHT_IMAGE, name: 'left'});
    const mergeSeen = observe(runtime, mergeDemands);
    await authorizedMergeBranches({
      images: mergeSeen.images,
      imageId: LEFT_IMAGE,
      baseBranch: 'left',
      sourceBranch: 'left',
      sourceImageId: RIGHT_IMAGE,
      targetBranch: 'left',
      apply: false,
      require: mergeSeen.require,
    });
    assert.deepEqual(mergeSeen.demands(), mergeDemands);
    mergeSeen.assertDemandsPrecedeReads();

    // Applying demands the write on the target branch head before any read, and refuses there.
    // The record writes an apply also demands are proven in test/branch-history-authority.test.js.
    const applySeen = observe(runtime, mergeDemands);
    await assert.rejects(authorizedMergeBranches({
      images: applySeen.images,
      imageId: LEFT_IMAGE,
      sourceBranch: 'left',
      sourceImageId: RIGHT_IMAGE,
      targetBranch: 'left',
      require: applySeen.require,
    }), {name: 'AuthorityError'});
    assert.deepEqual(applySeen.demands(), [...mergeDemands, write(LEFT_IMAGE, branchObjectId('left'))]);
    assert.deepEqual(applySeen.reads(), []);
  });
});
