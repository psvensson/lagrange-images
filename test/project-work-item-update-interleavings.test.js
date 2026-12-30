import test from 'node:test';
import assert from 'node:assert/strict';
import './ensure-node-crypto.test-helper.js';
import {LagrangeBackend, MockBackend} from '../src/backend/index.js';
import {ImageService} from '../src/image/graph-image-service.js';
import {IMAGE_COLLECTION, history, records} from '../src/image/storage-layout.js';
import {
  createProjectWorkItem,
  projectWorkItemObjectId,
  readProjectWorkItem,
  updateProjectWorkItem,
} from '../src/project/conventions.js';
import {createProject} from '../src/project/working-state.js';
import {createSqliteApplicationRuntime} from './support/sqlite-application-runtime.js';

// Bead lagrange-images-inkr, step I4 of proposed ADR 0116. updateProjectWorkItem must build the
// record it writes, and state the version it writes at, from ONE observation of the work item.
//
// Each case pauses the update right after its first read of the work item, before that read is
// handed back to it. The competing update then commits through the original service. Then the
// paused update goes on with what it read. It must be refused with the exact version conflict,
// having changed nothing, and the competing update must survive. Both orders (which of the two
// fields the paused update changes), on the mock and on the Lagrange adapter over SQLite. Neither
// backend overlaps two transactions; the pause is at the read, before any transaction.

const IMAGE = 'work-items';
const PROJECT = 'p';
const ITEM = 'w';
const ITEM_ID = projectWorkItemObjectId(PROJECT, ITEM);
const BACKENDS = [
  ['mock', () => new MockBackend()],
  ['SQLite-backed SQL adapter', () => new LagrangeBackend({runtime: createSqliteApplicationRuntime()})],
];
const CHANGES = {
  status: {change: {status: 'completed'}, field: 'status', before: 'open', after: 'completed'},
  priority: {change: {priority: 7}, field: 'priority', before: 2, after: 7},
};

// Counts every transaction() call and every run of the work given to it, so that a run of the
// same transaction again would show even where the call count would not.
function countingBackend(inner) {
  const counts = {calls: 0, attempts: 0};
  const transaction = (work, options) => {
    counts.calls += 1;
    return inner.transaction((candidate) => {
      counts.attempts += 1;
      return work(candidate);
    }, options);
  };
  const backend = new Proxy(inner, {
    get(target, property) {
      if (property === 'transaction') return transaction;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {backend, counts};
}

// Everything stored for the Image, from the backend itself: every record with its version, the
// Image record, every history event and the stream head.
async function rawState(backend) {
  return {
    records: (await backend.scan(records(IMAGE))).map(({key, value}) => [key, value]),
    image: await backend.get(IMAGE_COLLECTION, IMAGE),
    events: await backend.readStream(history(IMAGE)),
    head: await backend.streamHead(history(IMAGE)),
  };
}

async function withWorkItem(create, body) {
  const inner = create();
  await inner.start();
  try {
    const {backend, counts} = countingBackend(inner);
    const images = new ImageService({backend});
    await images.createImage({id: IMAGE});
    await createProject({images, imageId: IMAGE, projectId: PROJECT, name: PROJECT});
    await createProjectWorkItem({images, imageId: IMAGE, projectId: PROJECT, workItemId: ITEM, title: ITEM});
    return await body({backend, images, counts});
  } finally {
    await inner.stop();
  }
}

// A view of the service that is the service itself, except that the first read of the work item
// (getObject or getRecord) is paused after it has read: `meanwhile` runs to completion, and only
// then is the read handed back.
function pausedAfterFirstRead(images, meanwhile) {
  const pause = {observed: null, meanwhile: null};
  const view = new Proxy(images, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property !== 'getObject' && property !== 'getRecord') return value.bind(target);
      return async (imageId, objectId, ...rest) => {
        const read = await value.call(target, imageId, objectId, ...rest);
        if (pause.observed === null && imageId === IMAGE && objectId === ITEM_ID) {
          pause.observed = read;
          pause.meanwhile = await meanwhile();
        }
        return read;
      };
    },
  });
  return {view, pause};
}

const settle = (promise) => promise.then((value) => ({ok: true, value}), (error) => ({ok: false, error}));

for (const [backendName, create] of BACKENDS) {
  for (const [paused, winner] of [['priority', 'status'], ['status', 'priority']]) {
    test(`I4 ${backendName}: updateProjectWorkItem of ${paused}, paused after its first read while an update of ${winner} commits, is refused and changes nothing`, async () => {
      await withWorkItem(create, async ({backend, images, counts}) => {
        let afterWinner = null;
        let countsAfterWinner = null;
        const {view, pause} = pausedAfterFirstRead(images, async () => {
          const outcome = await settle(updateProjectWorkItem({images, imageId: IMAGE, projectId: PROJECT, workItemId: ITEM,
            ...CHANGES[winner].change}));
          afterWinner = await rawState(backend);
          countsAfterWinner = {...counts};
          return outcome;
        });

        const loser = await settle(updateProjectWorkItem({images: view, imageId: IMAGE, projectId: PROJECT, workItemId: ITEM,
          ...CHANGES[paused].change}));

        assert.ok(pause.observed, 'the update never read the work item');
        assert.equal(pause.meanwhile?.ok, true, `the update of ${winner} did not commit: ${pause.meanwhile?.error?.message}`);

        // The winning update survives, and the paused one is not applied.
        const item = await readProjectWorkItem({images, imageId: IMAGE, projectId: PROJECT, workItemId: ITEM});
        assert.equal(item[CHANGES[winner].field], CHANGES[winner].after, `the update of ${winner}, committed first, was replaced`);
        assert.equal(item[CHANGES[paused].field], CHANGES[paused].before, `the update of ${paused} was applied over a state it did not read`);

        // The paused update is refused with the exact conflict: the version it read, against the
        // version the winner committed.
        assert.equal(loser.ok, false, `the update of ${paused} was told ok`);
        assert.equal(loser.error?.name, 'VersionConflictError', `${loser.error?.name}: ${loser.error?.message}`);
        assert.equal(loser.error.collection, records(IMAGE));
        assert.equal(loser.error.key, ITEM_ID);
        assert.equal(loser.error.expectedVersion, pause.observed._version);
        assert.equal(loser.error.actualVersion, pause.observed._version + 1);

        // It changed nothing: no record, version, Image record, event or head differs from the
        // state the winner left.
        assert.deepEqual(await rawState(backend), afterWinner, `the refused update of ${paused} changed stored state`);

        // And it ran its one transaction once: no retry.
        assert.equal(counts.calls - countsAfterWinner.calls, 1, 'transaction() calls by the refused update');
        assert.equal(counts.attempts - countsAfterWinner.attempts, 1, 'runs of the refused update\'s transaction');
      });
    });
  }

  // Control: the same view, and the two updates in sequence. Both apply.
  test(`I4 control ${backendName}: two updates in sequence through the same view both apply`, async () => {
    await withWorkItem(create, async ({images}) => {
      const {view} = pausedAfterFirstRead(images, async () => ({ok: true}));
      await updateProjectWorkItem({images: view, imageId: IMAGE, projectId: PROJECT, workItemId: ITEM, ...CHANGES.priority.change});
      const result = await updateProjectWorkItem({images: view, imageId: IMAGE, projectId: PROJECT, workItemId: ITEM, ...CHANGES.status.change});
      assert.equal(result.status, 'completed');
      assert.equal(result.priority, 7);
      assert.deepEqual(Object.keys(result).sort(),
        ['assignee', 'description', 'priority', 'projectId', 'relatedTargets', 'status', 'target', 'title', 'workItemId']);
    });
  });
}
