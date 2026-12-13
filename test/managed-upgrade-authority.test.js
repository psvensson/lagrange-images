import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  PROJECT_INSTALLATION_HEAD_SHAPE_ID,
  PROJECT_INSTALLATION_MEMBER_SHAPE_ID,
  PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID,
  addProjectMember,
  authorizedUpgradeManagedProjectRelease,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createProject,
  createRuntime,
  exportGraphBundleWithSourceMap,
  installManagedProjectRelease,
  installationHeadObjectId,
  objectRef,
  objectResource,
  parseObjectResource,
  readManagedProjectInstallationState,
  readProjectDescriptor,
  textValue,
  upgradeManagedProjectRelease,
} from '../src/runtime.js';
import {OBJECT_EDGE_WRITE_OPERATION} from '../src/callable/image-creation-binding.js';
import {records} from '../src/image/storage-layout.js';
import {
  PROJECT_MATERIALIZE_OPERATION,
  observeRecordsInDemandRounds,
  parseProjectMaterializeResource,
  projectMaterializeResource,
} from '../src/project/object-demands.js';
import {countingCrypto, mintingCrypto} from './support/managed-upgrade-grants.js';

// Witnesses for bead lagrange-images-awai (ADR 0113). Before the repair the authorized
// managed-Project upgrade demanded `object/write` on the installation head and nothing else, and
// eight of the first ten tests were red. The rule it is held to here: a grant
// on one object is authority over that object only; a reference confers identity, not permission;
// every record that is read, returned or written needs its own demand first; all mutation
// authority is established before the first effect; a denial refuses the whole operation.
//
// Each of the first ten tests asserts the CORRECT behaviour for a caller that holds `object/write`
// on its own installation head and nothing else. The two controls passed before the repair too.
// The tests after them, added with the repair, give the caller grants and use a wider fixture.

const DST = 'dst';
const A = 'project-a';
const B = 'project-b';
const INSTALLER_NOTE = 'installer-note-for-a1';

const write = (imageId, objectId) => ({operation: OBJECT_WRITE_OPERATION, resource: objectResource(imageId, objectId)});
const readOf = (imageId, objectId) => ({operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, objectId)});
const edgeWriteOf = (imageId, objectId) => ({operation: OBJECT_EDGE_WRITE_OPERATION, resource: objectResource(imageId, objectId)});
const materializeOf = (imageId, projectId, kind, representation = null) => ({
  operation: PROJECT_MATERIALIZE_OPERATION,
  resource: projectMaterializeResource(
    imageId,
    projectId,
    kind,
    kind === 'code-artifact' ? {representation} : {},
  ),
});
const HEAD_A = installationHeadObjectId(A);
const HEAD_B = installationHeadObjectId(B);

async function captureRelease(images, imageId, projectId, members) {
  await createProject({images, imageId, projectId, name: projectId});
  for (const [key, objectId] of members) {
    await addProjectMember({images, imageId, projectId, key, role: 'source', target: objectRef(imageId, objectId)});
  }
  const project = await readProjectDescriptor({images, imageId, projectId});
  return await captureCurrentGraphProjectRelease({
    images,
    projectImageId: imageId,
    projectId,
    profile: createDeploymentProfile({project, profileId: 'p', members: members.map(([key]) => key)}),
  });
}

const kernel = {
  id: 'kernel',
  languageId: 'common-lisp',
  representation: 'common-lisp-source/v1',
  content: textValue('(defun shared-kernel (n) (+ n 100))'),
};

async function putConfig(images, imageId, label) {
  await images.putShape(imageId, {id: 'cfg-shape', slots: [{id: 'label', name: 'label'}]});
  await images.putObject(imageId, {id: 'cfg', shape: objectRef(imageId, 'cfg-shape'), slots: {label: textValue(label)}});
}

// The records an installation consists of, labelled: its snapshot, its member records, and the
// reference closure of every member target.
async function installationRecords(images, projectId) {
  const state = await readManagedProjectInstallationState({images, targetImageId: DST, projectId});
  const snapshot = await images.getRecord(DST, state.snapshotId);
  const labelled = new Map([[state.snapshotId, `${projectId} snapshot`]]);
  for (const ref of snapshot.indexed) labelled.set(ref.objectId, `${projectId} member record`);
  const closure = new Map();
  for (const member of state.installation.members) {
    const exported = await exportGraphBundleWithSourceMap({
      images, roots: {root: member.target}, referencePolicy: {classify: () => 'internal'},
    });
    for (const ref of Object.values(exported.localToSourceRef)) {
      closure.set(ref.objectId, `${projectId} member ${member.key} target closure`);
    }
  }
  return {state, own: labelled, closure};
}

// Target Image `dst` holds two managed installations: Project A at release a1 (one config member)
// and Project B (one code member). Release a2 of Project A changes the config and adds a code
// member whose closure is byte-identical to Project B's installed member.
async function withFixture(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const images = runtime.images;
    for (const id of ['src-a1', 'src-a2', 'src-b', DST]) await images.createImage({id});
    await putConfig(images, 'src-a1', 'a-v1');
    const a1 = await captureRelease(images, 'src-a1', A, [['app/config', 'cfg']]);
    await putConfig(images, 'src-a2', 'a-v2');
    await images.putCodeArtifact('src-a2', kernel);
    const a2 = await captureRelease(images, 'src-a2', A, [['app/config', 'cfg'], ['lib/kernel', 'kernel']]);
    await images.putCodeArtifact('src-b', kernel);
    const b1 = await captureRelease(images, 'src-b', B, [['b/kernel', 'kernel']]);
    await installManagedProjectRelease({
      images, targetImageId: DST, release: a1.release, material: a1.material, provenance: {note: INSTALLER_NOTE},
    });
    await installManagedProjectRelease({images, targetImageId: DST, release: b1.release, material: b1.material});
    const a = await installationRecords(images, A);
    const cfgTargetId = a.state.installation.members.find((m) => m.key === 'app/config').target.objectId;
    const cfgShapeId = (await images.getRecord(DST, cfgTargetId)).shape.objectId;
    const fixture = {
      runtime, a1, a2, b1,
      a,
      cfgShapeId,
      b: await installationRecords(images, B),
      historyLength: (await images.history(DST)).length,
    };
    return await body(fixture);
  } finally {
    await runtime.close();
  }
}

const idsOf = (arg) => {
  if (typeof arg === 'string') return [arg];
  if (Array.isArray(arg)) {
    return arg.map((entry) => entry?.id ?? entry?.insert?.id ?? entry?.update?.id ?? entry?.remove);
  }
  return arg && typeof arg === 'object' ? [arg.id] : [];
};
const isMutation = (method) => !/^(get|list|history|frontier|requireRecordKind)/.test(method);

// One ordered log of demands and ImageService calls.
function observe(runtime, grants) {
  const events = [];
  const context = runtime.authority.issue({principal: 'deployer', grants});
  const require = (demand) => {
    events.push({kind: 'demand', operation: demand.operation, resource: demand.resource});
    runtime.authority.require(context, demand);
  };
  const images = new Proxy(runtime.images, {
    get(target, property) {
      const value = target[property];
      if (typeof value !== 'function') return value;
      return async (...args) => {
        events.push({kind: 'call', method: String(property), imageId: args[0], ids: idsOf(args[1])});
        return await value.apply(target, args);
      };
    },
  });
  const demandedBefore = (index, operation, imageId, id) => events.slice(0, index).some((event) =>
    event.kind === 'demand' && event.operation === operation && event.resource === objectResource(imageId, id));
  return {
    require,
    images,
    events,
    calls: (method) => events.filter((event) => event.kind === 'call' && event.method === method),
    // Every record id handed to a mutating call that had no `object/write` demand on it before
    // the FIRST mutating call of the operation.
    undemandedWrites() {
      const first = events.findIndex((event) => event.kind === 'call' && isMutation(event.method));
      const found = [];
      for (const event of events) {
        if (event.kind !== 'call' || !isMutation(event.method)) continue;
        for (const id of event.ids) {
          if (!demandedBefore(first, OBJECT_WRITE_OPERATION, event.imageId, id)) found.push({method: event.method, id});
        }
      }
      return found;
    },
    // Reads of the labelled records that had no `object/read` demand on that record before them.
    undemandedReads(labelled) {
      const found = [];
      events.forEach((event, index) => {
        if (event.kind !== 'call' || isMutation(event.method) || event.imageId !== DST) return;
        for (const id of event.ids) {
          if (labelled.has(id) && !demandedBefore(index, OBJECT_READ_OPERATION, DST, id)) {
            found.push(`${event.method} ${labelled.get(id)}`);
          }
        }
      });
      return [...new Set(found)].sort();
    },
  };
}

// Returns {result} or {error}. A refusal is a legitimate outcome of a correct implementation, so
// the witnesses below assert on what was demanded, read, written and returned, not on success.
async function upgrade(seen, fixture, options = {}) {
  try {
    return {
      result: await authorizedUpgradeManagedProjectRelease({
        require: seen.require,
        images: seen.images,
        targetImageId: DST,
        release: fixture.a2.release,
        material: fixture.a2.material,
        ...options,
      }),
    };
  } catch (error) {
    return {error};
  }
}

const assertNothingButRefusal = (outcome) => {
  if (outcome.error) assert.equal(outcome.error.name, 'AuthorityError', `${outcome.error.name}: ${outcome.error.message}`);
};

// What an outcome tells the caller: the returned value, or the error's message and own fields.
const told = ({result, error}) => JSON.stringify(error ? {message: error.message, ...error} : result);

test('control: without object/write on the installation head the upgrade is refused before any Image access', async () => {
  await withFixture(async (fixture) => {
    // Read on the right head and write on another head: grants are exact-match pairs.
    const seen = observe(fixture.runtime, [readOf(DST, HEAD_A), write(DST, HEAD_B)]);
    const outcome = await upgrade(seen, fixture, {reuseAcrossInstallations: true});
    assert.equal(outcome.error?.name, 'AuthorityError');
    assert.deepEqual({operation: outcome.error.operation, resource: outcome.error.resource}, write(DST, HEAD_A));
    assert.deepEqual(seen.events, [{kind: 'demand', ...write(DST, HEAD_A)}]);
    assert.equal((await fixture.runtime.images.history(DST)).length, fixture.historyLength);
  });
});

test('control: by default the upgrade demands the head first, never lists the Image and never reads another installation', async () => {
  await withFixture(async (fixture) => {
    const seen = observe(fixture.runtime, [write(DST, HEAD_A)]);
    assertNothingButRefusal(await upgrade(seen, fixture));
    assert.deepEqual(seen.events[0], {kind: 'demand', ...write(DST, HEAD_A)});
    assert.deepEqual([...seen.calls('listObjects'), ...seen.calls('listRecords')], []);
    const other = new Map([[HEAD_B, `${B} head`], ...fixture.b.own, ...fixture.b.closure]);
    const readOfOther = seen.events.filter((event) => event.kind === 'call' && event.ids.some((id) => other.has(id)));
    assert.deepEqual(readOfOther, []);
  });
});

test('mutation: every record the upgrade writes has object/write demanded on it before the first write', async () => {
  await withFixture(async (fixture) => {
    const seen = observe(fixture.runtime, [write(DST, HEAD_A)]);
    // The seam takes the caller's crypto provider, so the caller also picks the new record ids.
    let minted = 0;
    const crypto = {
      sha256: (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest()),
      uuid: () => `caller-chosen-${++minted}`,
    };
    assertNothingButRefusal(await upgrade(seen, fixture, {crypto}));
    const described = [];
    for (const {method, id} of seen.undemandedWrites()) {
      const record = await fixture.runtime.images.getRecord(DST, id);
      const role = record?.shape?.objectId === PROJECT_INSTALLATION_MEMBER_SHAPE_ID ? 'installation member record'
        : record?.shape?.objectId === PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID ? 'installation snapshot record'
          : `imported graph ${record?.kind ?? 'record'}`;
      described.push(`${method} ${DST}/${id} (${role})`);
    }
    assert.deepEqual(described, [], 'records written without an object/write demand on them');
  });
});

test('(c) reuseAcrossInstallations never scans the whole Image under a grant on one head', async () => {
  await withFixture(async (fixture) => {
    const seen = observe(fixture.runtime, [write(DST, HEAD_A)]);
    assertNothingButRefusal(await upgrade(seen, fixture, {reuseAcrossInstallations: true}));
    const scans = [...seen.calls('listObjects'), ...seen.calls('listRecords')].map(({method, imageId}) => `${method}(${imageId})`);
    assert.deepEqual(scans, []);
  });
});

test('(c) reuseAcrossInstallations reads no record of another Project\'s installation without a demand on it', async () => {
  await withFixture(async (fixture) => {
    const seen = observe(fixture.runtime, [write(DST, HEAD_A)]);
    assertNothingButRefusal(await upgrade(seen, fixture, {reuseAcrossInstallations: true}));
    const other = new Map([[HEAD_B, `${B} head`], ...fixture.b.own, ...fixture.b.closure]);
    assert.deepEqual(seen.undemandedReads(other), []);
  });
});

test('(c) reuseAcrossInstallations tells the caller nothing about another installation and creates no edge into it', async () => {
  await withFixture(async (fixture) => {
    const seen = observe(fixture.runtime, [write(DST, HEAD_A)]);
    const outcome = await upgrade(seen, fixture, {reuseAcrossInstallations: true});
    const text = told(outcome);
    const otherTargets = [...fixture.b.closure.keys()];
    const after = await readManagedProjectInstallationState({images: fixture.runtime.images, targetImageId: DST, projectId: A});
    assert.deepEqual({
      toldOtherProjectId: text.includes(B),
      toldOtherReleaseId: text.includes(fixture.b1.release.releaseId),
      toldOtherRecordIds: otherTargets.filter((id) => text.includes(id)).length,
      durableMembersPointingIntoOtherInstallation: after.installation.members
        .filter((member) => otherTargets.includes(member.target.objectId)).map((member) => member.key),
      durableProvenanceNamesOtherInstallation: JSON.stringify(after.provenance).includes(B),
    }, {
      toldOtherProjectId: false,
      toldOtherReleaseId: false,
      toldOtherRecordIds: 0,
      durableMembersPointingIntoOtherInstallation: [],
      durableProvenanceNamesOtherInstallation: false,
    });
  });
});

test('(a) a stale expectedReleaseId does not tell a write-only caller the installed release', async () => {
  await withFixture(async (fixture) => {
    const seen = observe(fixture.runtime, [write(DST, HEAD_A)]);
    const outcome = await upgrade(seen, fixture, {expectedReleaseId: 'a-guess'});
    assert.ok(outcome.error, 'a stale expectation does not upgrade');
    assert.equal((await fixture.runtime.images.history(DST)).length, fixture.historyLength);
    assert.ok(
      !told(outcome).includes(fixture.a1.release.releaseId),
      `the refusal carries the installed release id: ${outcome.error.name} currentReleaseId=${outcome.error.currentReleaseId === fixture.a1.release.releaseId ? '<installed release id>' : outcome.error.currentReleaseId}`,
    );
  });
});

test('(a) replaying the installed release returns neither the installation nor its stored provenance to a write-only caller', async () => {
  await withFixture(async (fixture) => {
    const seen = observe(fixture.runtime, [write(DST, HEAD_A)]);
    const outcome = await upgrade(seen, fixture, {release: fixture.a1.release, material: fixture.a1.material});
    const text = told(outcome);
    assert.deepEqual({
      returnedMemberTargetIds: fixture.a.state.installation.members.filter((member) => text.includes(member.target.objectId)).length,
      returnedStoredProvenance: text.includes(INSTALLER_NOTE),
    }, {returnedMemberTargetIds: 0, returnedStoredProvenance: false});
  });
});

test('(a) the installation\'s snapshot and member records are not read without a demand on them', async () => {
  await withFixture(async (fixture) => {
    const seen = observe(fixture.runtime, [write(DST, HEAD_A)]);
    assertNothingButRefusal(await upgrade(seen, fixture));
    assert.deepEqual(seen.undemandedReads(fixture.a.own), []);
  });
});

test('(b) the closure of an installed member target is not read without a demand on each record', async () => {
  await withFixture(async (fixture) => {
    const seen = observe(fixture.runtime, [write(DST, HEAD_A)]);
    assertNothingButRefusal(await upgrade(seen, fixture));
    assert.deepEqual(seen.undemandedReads(fixture.a.closure), []);
  });
});

// ---------------------------------------------------------------------------------------------
// Added with the repair (ADR 0113). A caller that holds `object/write` on its head and nothing
// else is now refused at the second demand, so the witnesses above cannot tell the later demands
// apart. The tests below give the caller grants.

// A wider target for these tests. Project A is installed with TWO members, so the member-record
// round and both closure rounds hold more than one record:
//
//   app/config -> cfg (cfg-shape)                                changed by release a2
//   app/pair   -> pair (pair-shape) -> left, right (cfg-shape)   unchanged by a2, so reused
//
// Release a2 also adds the member lib/kernel. Project B is installed beside it, as above.
async function putPair(images, imageId) {
  await images.putShape(imageId, {id: 'pair-shape', slots: [{id: 'left', name: 'left'}, {id: 'right', name: 'right'}]});
  for (const side of ['left', 'right']) {
    await images.putObject(imageId, {id: side, shape: objectRef(imageId, 'cfg-shape'), slots: {label: textValue(side)}});
  }
  await images.putObject(imageId, {
    id: 'pair',
    shape: objectRef(imageId, 'pair-shape'),
    slots: {left: objectRef(imageId, 'left'), right: objectRef(imageId, 'right')},
  });
}

async function withWideFixture(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const images = runtime.images;
    for (const id of ['src-a1', 'src-a2', 'src-b', DST]) await images.createImage({id});
    await putConfig(images, 'src-a1', 'a-v1');
    await putPair(images, 'src-a1');
    const a1 = await captureRelease(images, 'src-a1', A, [['app/config', 'cfg'], ['app/pair', 'pair']]);
    await putConfig(images, 'src-a2', 'a-v2');
    await putPair(images, 'src-a2');
    await images.putCodeArtifact('src-a2', kernel);
    const a2 = await captureRelease(images, 'src-a2', A, [['app/config', 'cfg'], ['app/pair', 'pair'], ['lib/kernel', 'kernel']]);
    await images.putCodeArtifact('src-b', kernel);
    const b1 = await captureRelease(images, 'src-b', B, [['b/kernel', 'kernel']]);
    await installManagedProjectRelease({
      images, targetImageId: DST, release: a1.release, material: a1.material, provenance: {note: INSTALLER_NOTE},
    });
    await installManagedProjectRelease({images, targetImageId: DST, release: b1.release, material: b1.material});
    const a = await installationRecords(images, A);
    const cfgTargetId = a.state.installation.members.find((m) => m.key === 'app/config').target.objectId;
    const cfgShapeId = (await images.getRecord(DST, cfgTargetId)).shape.objectId;
    const fixture = {
      runtime, a1, a2, b1,
      a,
      cfgShapeId,
      b: await installationRecords(images, B),
      historyLength: (await images.history(DST)).length,
    };
    return await body(fixture);
  } finally {
    await runtime.close();
  }
}

// The three installation Shapes, in canonical order.
const SHAPES = [
  PROJECT_INSTALLATION_HEAD_SHAPE_ID,
  PROJECT_INSTALLATION_MEMBER_SHAPE_ID,
  PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID,
];
// The upgrade of the wide Project A to a2 writes six new records: two imported graph records (the
// changed cfg and the kernel), three member records and one snapshot. The caller picks their ids
// through `mintingCrypto(NEW_IDS)`. They are minted in this order, which is not canonical order.
const NEW_IDS = ['new-d', 'new-b', 'new-f', 'new-a', 'new-e', 'new-c'];

// Every demand of the upgrade of the wide Project A from a1 to a2, round by round, in order. Each
// round is in canonical order. The closure of the two installed member targets is two rounds deep.
function roundsOfUpgrade(fixture, newIds = NEW_IDS) {
  const {state, own, closure} = fixture.a;
  const memberRecords = [...own.keys()].filter((id) => id !== state.snapshotId).sort();
  const targets = state.installation.members.map((member) => member.target.objectId).sort();
  const referenced = [...closure.keys()].filter((id) => !targets.includes(id)).sort();
  const batch = [...newIds].sort();
  const reads = (ids) => ids.map((id) => readOf(DST, id));
  return [
    {name: 'the head, for writing', ids: [HEAD_A], demands: [write(DST, HEAD_A)]},
    {name: 'the head, for reading', ids: [HEAD_A], demands: reads([HEAD_A])},
    {name: 'the snapshot', ids: [state.snapshotId], demands: reads([state.snapshotId])},
    {name: 'the member records', ids: memberRecords, demands: reads(memberRecords)},
    {name: 'the installation Shapes', ids: SHAPES, demands: reads(SHAPES)},
    {name: 'the installed member targets', ids: targets, demands: reads(targets)},
    {name: 'the records the targets reference', ids: referenced, demands: reads(referenced)},
    {name: 'the batch, for reading', ids: batch, demands: reads(batch)},
    {name: 'the batch, for writing', ids: batch, demands: batch.map((id) => write(DST, id))},
    {name: 'the new edges onto reused existing records', ids: [fixture.cfgShapeId], demands: [edgeWriteOf(DST, fixture.cfgShapeId)]},
    {
      name: 'the freshly materialized record kinds',
      ids: [],
      demands: [
        materializeOf(DST, A, 'code-artifact', 'common-lisp-source/v1'),
        materializeOf(DST, A, 'object'),
      ],
    },
  ];
}
const demandsOfUpgrade = (fixture, newIds) => roundsOfUpgrade(fixture, newIds).flatMap((round) => round.demands);

const demandsOf = (seen) => seen.events.filter((event) => event.kind === 'demand')
  .map(({operation, resource}) => ({operation, resource}));
const mutationsOf = (seen) => seen.events.filter((event) => event.kind === 'call' && isMutation(event.method))
  .map((event) => event.method);
const readDemandedBefore = (events, index, id) => events.slice(0, index).some((earlier) => earlier.kind === 'demand'
  && earlier.operation === OBJECT_READ_OPERATION && earlier.resource === objectResource(DST, id));

// Every read of a record of `dst` through the ImageService that had no `object/read` demand on
// that record before it.
function readsWithoutDemand(seen) {
  const found = [];
  seen.events.forEach((event, index) => {
    if (event.kind !== 'call' || isMutation(event.method) || event.imageId !== DST) return;
    for (const id of event.ids) {
      if (!readDemandedBefore(seen.events, index, id)) found.push(`${event.method} ${id}`);
    }
  });
  return found;
}

// `observe` wraps the ImageService in a Proxy, so it sees the calls the upgrade makes and not the
// reads the service makes on itself: `createRecords` resolves every existing record a candidate's
// validation references (such as an object's Shape). Those reach the backend. This records, into the same
// ordered log, every `get` and `scan` of the records of `dst` that reaches the backend, whoever
// makes it. The methods are replaced ON the backend object, because the service, its locator and
// its remote resolution each hold their own reference to it. Returns a function that stops it.
function recordBackendReads(runtime, events) {
  const backend = runtime.images.backend;
  const collection = records(DST);
  const note = (method, args) => {
    if (args[0] === collection) events.push({kind: 'backend', method, id: method === 'get' ? args[1] : null});
  };
  const patched = [];
  const patch = (method, replacement) => {
    patched.push({method, original: backend[method], hadOwn: Object.hasOwn(backend, method)});
    backend[method] = replacement(backend[method]);
  };
  for (const method of ['get', 'scan']) {
    patch(method, (original) => function recorded(...args) {
      note(method, args);
      return original.apply(this, args);
    });
  }
  // A scoped transaction is frozen, so its reads are recorded on a view that inherits from it.
  patch('transaction', (original) => function recorded(callback) {
    return original.call(this, (transaction) => {
      const view = Object.create(transaction);
      for (const method of ['get', 'scan']) {
        const scoped = transaction[method];
        if (typeof scoped !== 'function') continue;
        Object.defineProperty(view, method, {
          value: (...args) => {
            note(method, args);
            return scoped.apply(transaction, args);
          },
        });
      }
      return callback(view);
    });
  });
  return () => {
    for (const {method, original, hadOwn} of patched) {
      if (hadOwn) backend[method] = original;
      else delete backend[method];
    }
  };
}

// The upgrade, with every backend read of `dst` during it recorded in `seen.events`.
async function upgradeRecorded(seen, fixture, options = {}) {
  const stop = recordBackendReads(fixture.runtime, seen.events);
  try {
    return await upgrade(seen, fixture, options);
  } finally {
    stop();
  }
}

const backendReadsOf = (seen, id) => seen.events.filter((event) => event.kind === 'backend' && event.id === id);

// Every record of `dst` read at the backend that had no `object/read` demand on it before.
function backendReadsWithoutDemand(seen) {
  const found = new Set();
  seen.events.forEach((event, index) => {
    if (event.kind !== 'backend' || event.method !== 'get') return;
    if (!readDemandedBefore(seen.events, index, event.id)) found.add(event.id);
  });
  return [...found].sort();
}

test('control: the backend recorder sees a read the Image service makes on itself, which the ImageService observer does not', async () => {
  await withWideFixture(async (fixture) => {
    await fixture.runtime.images.putShape(DST, {id: 'probe-shape', slots: [{id: 'x', name: 'x'}]});
    const seen = observe(fixture.runtime, []);
    const stop = recordBackendReads(fixture.runtime, seen.events);
    try {
      await seen.images.createRecords(DST, [{
        kind: 'object',
        id: 'probe-obj',
        shape: objectRef(DST, 'probe-shape'),
        slots: {x: textValue('v')},
      }]);
    } finally {
      stop();
    }
    // The observer saw one call, and no read.
    assert.deepEqual(seen.events.filter((event) => event.kind === 'call').map((event) => event.method), ['createRecords']);
    // The service resolved the existing Shape internally to validate the batch object.
    assert.ok(backendReadsOf(seen, 'probe-shape').length > 0, 'the internal read of the existing Shape was not recorded');
    // After stop() nothing more is recorded.
    const recorded = seen.events.length;
    await fixture.runtime.images.getRecord(DST, 'probe-shape');
    assert.equal(seen.events.length, recorded);
  });
});

test('a caller holding exactly the demanded grants upgrades: every record is demanded before it is read or written', async () => {
  await withWideFixture(async (fixture) => {
    const rounds = roundsOfUpgrade(fixture);
    const expected = rounds.flatMap((round) => round.demands);
    const seen = observe(fixture.runtime, expected);
    const outcome = await upgradeRecorded(seen, fixture, {crypto: mintingCrypto(NEW_IDS)});
    assert.equal(outcome.error, undefined, `${outcome.error?.name}: ${outcome.error?.message}`);
    assert.equal(outcome.result.upgraded, true);
    // The unchanged member is reused, so the import preparation reads existing records too.
    assert.deepEqual(outcome.result.reusedMemberKeys, ['app/pair']);

    assert.deepEqual(demandsOf(seen), expected);
    // No read without a demand: neither one the upgrade makes through the ImageService, nor one
    // the ImageService makes on itself while it validates the batch. The Image is never listed.
    assert.deepEqual(readsWithoutDemand(seen), []);
    assert.deepEqual(backendReadsWithoutDemand(seen), []);
    assert.deepEqual(seen.events.filter((event) => event.kind === 'backend' && event.method === 'scan'), []);
    assert.deepEqual([...seen.calls('listObjects'), ...seen.calls('listRecords')], []);
    // `publishRecordChangesAtFrontier` reads each candidate batch id (and existing referenced
    // Shapes) at the backend during staging, strictly AFTER their `object/read` demands above.
    for (const id of NEW_IDS) {
      assert.ok(backendReadsOf(seen, id).length > 0, `publishRecordChangesAtFrontier checked occupancy of batch id ${id}`);
    }
    for (const shapeId of [PROJECT_INSTALLATION_SNAPSHOT_SHAPE_ID, PROJECT_INSTALLATION_MEMBER_SHAPE_ID]) {
      assert.ok(backendReadsOf(seen, shapeId).length > 0, `the Image service resolved existing Shape ${shapeId}`);
    }

    // A round is demanded whole before any record of it is read, and the rounds that can hold
    // several records do here.
    for (const round of rounds.filter((each) => each.demands[0].operation === OBJECT_READ_OPERATION)) {
      const lastDemand = seen.events.findLastIndex((event) => event.kind === 'demand'
        && round.demands.some((demand) => demand.operation === event.operation && demand.resource === event.resource));
      const firstRead = seen.events.findIndex((event) => (event.kind === 'backend' && round.ids.includes(event.id))
        || (event.kind === 'call' && event.imageId === DST && event.ids.some((id) => round.ids.includes(id))));
      assert.ok(firstRead >= 0, `${round.name}: read`);
      assert.ok(lastDemand < firstRead, `${round.name}: every demand of the round precedes its first read`);
    }
    assert.deepEqual(
      rounds.map((round) => round.demands.length),
      [1, 1, 1, 2, 3, 2, 4, 6, 6, 1, 2],
      'the member-record round, both closure rounds, the batch, edge-write, and materializations hold their exact demands',
    );

    // The reuse discovery and the import preparation read the observed closure, not the Image:
    // every record of it is fetched through the ImageService exactly once.
    for (const id of fixture.a.closure.keys()) {
      const reads = seen.calls('getRecord').filter((call) => call.imageId === DST && call.ids.includes(id));
      assert.equal(reads.length, 1, `closure record ${id} is read from the Image once`);
    }

    // The writes are ONE atomic `publishRecordChangesAtFrontier` publication holding the batch
    // AND the head update. The list demanded is the list written (the batch is in minting order,
    // the demands in canonical order), and no demand comes after the first write.
    assert.deepEqual(mutationsOf(seen), ['publishRecordChangesAtFrontier']);
    assert.deepEqual(seen.calls('publishRecordChangesAtFrontier').map((call) => call.ids), [[...NEW_IDS, HEAD_A]]);
    const firstWrite = seen.events.findIndex((event) => event.kind === 'call' && isMutation(event.method));
    assert.deepEqual(seen.events.slice(firstWrite).filter((event) => event.kind === 'demand'), []);

    const after = await readManagedProjectInstallationState({images: fixture.runtime.images, targetImageId: DST, projectId: A});
    assert.equal(after.installation.releaseId, fixture.a2.release.releaseId);
  });
});

test('one missing grant refuses the whole upgrade: the refused record is not read and nothing is written', async () => {
  const count = await withWideFixture(async (fixture) => demandsOfUpgrade(fixture).length);
  for (let missing = 0; missing < count; missing += 1) {
    await withWideFixture(async (fixture) => {
      const expected = demandsOfUpgrade(fixture);
      const refused = expected[missing];
      const refusedTarget = refused.operation === PROJECT_MATERIALIZE_OPERATION
        ? (() => {
            const parsed = parseProjectMaterializeResource(refused.resource);
            return `${parsed.imageId}/${parsed.projectId}/${parsed.kind}${parsed.representation ? `/${parsed.representation}` : ''}`;
          })()
        : `${DST}/${parseObjectResource(refused.resource).objectId}`;
      const refusedId = refused.operation === PROJECT_MATERIALIZE_OPERATION
        ? null
        : parseObjectResource(refused.resource).objectId;
      const label = `without ${refused.operation} on ${refusedTarget} (demand ${missing + 1} of ${count})`;
      const seen = observe(fixture.runtime, expected.filter((demand, index) => index !== missing));
      const outcome = await upgradeRecorded(seen, fixture, {crypto: mintingCrypto(NEW_IDS)});
      assert.equal(outcome.error?.name, 'AuthorityError', label);
      assert.deepEqual({operation: outcome.error.operation, resource: outcome.error.resource}, refused, label);
      // It is refused at that demand: everything before it was demanded, nothing after it.
      assert.deepEqual(demandsOf(seen), expected.slice(0, missing + 1), label);
      assert.deepEqual(readsWithoutDemand(seen), [], label);
      assert.deepEqual(backendReadsWithoutDemand(seen), [], label);
      if (refused.operation === OBJECT_READ_OPERATION) {
        // The refused record was never read, by the upgrade or by the Image service.
        assert.deepEqual(seen.events.filter((event) => event.kind === 'call' && event.ids.includes(refusedId)), [], label);
        assert.deepEqual(backendReadsOf(seen, refusedId), [], label);
      }
      assert.deepEqual(mutationsOf(seen), [], label);
      assert.equal((await fixture.runtime.images.history(DST)).length, fixture.historyLength, label);
    });
  }
});

test('a caller that may write an occupied id but not read it is refused before the Image service reads the record there', async () => {
  await withWideFixture(async (fixture) => {
    // The caller mints, as the id of its first new record, the id of a record of Project B's
    // installation. It holds object/write on that id and no object/read.
    const occupied = fixture.b.state.snapshotId;
    const ids = [occupied, ...NEW_IDS.slice(1)];
    const expected = demandsOfUpgrade(fixture, ids);
    const refused = readOf(DST, occupied);
    const refusedAt = expected.findIndex((demand) => demand.operation === refused.operation && demand.resource === refused.resource);
    const seen = observe(fixture.runtime, expected.filter((demand, index) => index !== refusedAt));
    const outcome = await upgradeRecorded(seen, fixture, {crypto: mintingCrypto(ids)});
    assert.equal(outcome.error?.name, 'AuthorityError', `${outcome.error?.name}: ${outcome.error?.message}`);
    assert.deepEqual({operation: outcome.error.operation, resource: outcome.error.resource}, refused);
    assert.deepEqual(demandsOf(seen), expected.slice(0, refusedAt + 1));
    // Nothing was read at that id, so nothing about its occupant is told, and nothing is written.
    assert.deepEqual(backendReadsOf(seen, occupied), []);
    assert.deepEqual(backendReadsWithoutDemand(seen), []);
    assert.deepEqual(mutationsOf(seen), []);
    assert.equal((await fixture.runtime.images.history(DST)).length, fixture.historyLength);
  });

  // With object/read on the occupied id as well, the Image service's own refusal of the insert
  // reaches the caller. It is about a record the caller may read. Nothing is written.
  await withWideFixture(async (fixture) => {
    const occupied = fixture.b.state.snapshotId;
    const ids = [occupied, ...NEW_IDS.slice(1)];
    const seen = observe(fixture.runtime, demandsOfUpgrade(fixture, ids));
    const outcome = await upgradeRecorded(seen, fixture, {crypto: mintingCrypto(ids)});
    assert.equal(outcome.error?.name, 'VersionConflictError', `${outcome.error?.name}: ${outcome.error?.message}`);
    assert.deepEqual(backendReadsWithoutDemand(seen), []);
    assert.deepEqual(mutationsOf(seen), ['publishRecordChangesAtFrontier']);
    assert.equal((await fixture.runtime.images.history(DST)).length, fixture.historyLength);
  });
});

test('(a) a caller that may read the head, the snapshot and the member records is told the installed release; one that may not read the snapshot is not', async () => {
  await withWideFixture(async (fixture) => {
    const installationReads = demandsOfUpgrade(fixture).slice(0, 3 + fixture.a.state.installation.members.length);

    // A stale expectation: the installed release id is in the snapshot record, which this caller
    // may read.
    const stale = observe(fixture.runtime, installationReads);
    const conflict = await upgradeRecorded(stale, fixture, {expectedReleaseId: 'a-guess'});
    assert.equal(conflict.error?.name, 'ManagedProjectInstallationConflictError');
    assert.equal(conflict.error.currentReleaseId, fixture.a1.release.releaseId);
    assert.deepEqual(demandsOf(stale), installationReads);
    assert.deepEqual(readsWithoutDemand(stale), []);
    assert.deepEqual(backendReadsWithoutDemand(stale), []);
    assert.deepEqual(mutationsOf(stale), []);

    // A replay of the installed release returns the installation those records hold.
    const replayed = observe(fixture.runtime, installationReads);
    const replay = await upgradeRecorded(replayed, fixture, {release: fixture.a1.release, material: fixture.a1.material});
    assert.equal(replay.result?.upgraded, false, `${replay.error?.name}: ${replay.error?.message}`);
    assert.deepEqual(replay.result.installation, fixture.a.state.installation);
    assert.deepEqual(demandsOf(replayed), installationReads);
    assert.deepEqual(readsWithoutDemand(replayed), []);
    assert.deepEqual(backendReadsWithoutDemand(replayed), []);
    assert.deepEqual(mutationsOf(replayed), []);

    // Write and read on the head alone: refused at the snapshot, before the release id is read.
    const headOnly = observe(fixture.runtime, installationReads.slice(0, 2));
    const refusal = await upgradeRecorded(headOnly, fixture, {expectedReleaseId: 'a-guess'});
    assert.equal(refusal.error?.name, 'AuthorityError');
    assert.deepEqual({operation: refusal.error.operation, resource: refusal.error.resource}, installationReads[2]);
    assert.ok(!told(refusal).includes(fixture.a1.release.releaseId));
    assert.deepEqual(headOnly.calls('getRecord').map((call) => call.ids), [[HEAD_A]]);
    assert.deepEqual(backendReadsOf(headOnly, fixture.a.state.snapshotId), []);
  });
});

test('a missing installation Shape is refused, not created, by the authorized upgrade', async () => {
  await withWideFixture(async (fixture) => {
    const seen = observe(fixture.runtime, demandsOfUpgrade(fixture));
    // A store that does not hold the member Shape.
    const images = new Proxy(seen.images, {
      get(target, property) {
        if (property !== 'getRecord') return target[property];
        return async (imageId, objectId) => (
          objectId === PROJECT_INSTALLATION_MEMBER_SHAPE_ID ? null : await target.getRecord(imageId, objectId)
        );
      },
    });
    const outcome = await upgrade({require: seen.require, images}, fixture, {crypto: mintingCrypto(NEW_IDS)});
    assert.equal(outcome.error?.name, 'ManagedProjectInstallationError', `${outcome.error?.name}: ${outcome.error?.message}`);
    assert.deepEqual(mutationsOf(seen), []);
    assert.equal((await fixture.runtime.images.history(DST)).length, fixture.historyLength);
  });
});

// The upgrade publishes atomically in ONE `publishRecordChangesAtFrontier` call. When another
// upgrade moves the head before publication, ZERO records of the losing batch are written, and
// the seam re-reads the winner's installation under demands to answer.
test('a head that moved during the upgrade is re-read under demands: the winner\'s snapshot is demanded before it is read', async () => {
  await withWideFixture(async (fixture) => {
    const expected = demandsOfUpgrade(fixture);
    const seen = observe(fixture.runtime, expected);
    let raced = false;
    const images = new Proxy(seen.images, {
      get(target, property) {
        if (property !== 'publishRecordChangesAtFrontier') return target[property];
        return async (...args) => {
          if (!raced) {
            raced = true;
            await upgradeManagedProjectRelease({
              images: fixture.runtime.images,
              targetImageId: DST,
              release: fixture.a2.release,
              material: fixture.a2.material,
              crypto: countingCrypto('winner'),
            });
          }
          return await target.publishRecordChangesAtFrontier(...args);
        };
      },
    });
    const outcome = await upgrade({require: seen.require, images}, fixture, {crypto: mintingCrypto(NEW_IDS)});
    const winner = await readManagedProjectInstallationState({images: fixture.runtime.images, targetImageId: DST, projectId: A});
    assert.ok(winner.snapshotId.startsWith('winner-'), 'the other upgrade won the head');

    assert.equal(outcome.error?.name, 'AuthorityError', `${outcome.error?.name}: ${outcome.error?.message}`);
    assert.deepEqual({operation: outcome.error.operation, resource: outcome.error.resource}, readOf(DST, winner.snapshotId));
    assert.deepEqual(demandsOf(seen), [...expected, readOf(DST, winner.snapshotId)]);
    assert.deepEqual(seen.events.filter((event) => event.kind === 'call' && event.ids.includes(winner.snapshotId)), []);
    assert.ok(!told(outcome).includes(fixture.a2.release.releaseId));
    // Atomicity: ZERO records of the losing batch landed in storage.
    for (const id of NEW_IDS) {
      assert.equal((await fixture.runtime.images.getRecord(DST, id)) ?? null, null, `losing batch record ${id} was not written`);
    }
  });
});

// The reuse discovery and the import preparation of an authorized upgrade read through this
// reader. They read nothing outside the demanded closure today, so the refusal is not reachable
// through the seam; it is what keeps a later change from reading past what was demanded.
test('the reader of a demanded closure is told each round whole, serves the records that were demanded and refuses any other read', async () => {
  await withWideFixture(async (fixture) => {
    const targets = fixture.a.state.installation.members.map((member) => member.target);
    const targetIds = targets.map((target) => target.objectId).sort();
    const referenced = [...fixture.a.closure.keys()].filter((id) => !targetIds.includes(id)).sort();
    // What the walk is told, and what it then reads before it is told the next round.
    const rounds = [];
    const images = {
      getRecord: async (imageId, objectId) => {
        rounds.at(-1).reads.push(objectId);
        return await fixture.runtime.images.getRecord(imageId, objectId);
      },
    };
    const reader = await observeRecordsInDemandRounds({
      images,
      targets,
      demandRead: (identities) => rounds.push({told: identities.map(({objectId}) => objectId).sort(), reads: []}),
      refuse: (imageId, objectId) => {
        throw new Error(`refused ${imageId}/${objectId}`);
      },
    });
    // Two rounds, each told whole before any record of it is read, each record read once.
    assert.deepEqual(
      rounds.filter((round) => round.told.length > 0).map((round) => ({told: round.told, reads: [...round.reads].sort()})),
      [{told: targetIds, reads: targetIds}, {told: referenced, reads: referenced}],
    );
    assert.ok(targetIds.length >= 2 && referenced.length >= 2, 'both rounds hold several records');

    const readsBefore = rounds.flatMap((round) => round.reads).length;
    assert.equal((await reader.getRecord(DST, targetIds[0])).id, targetIds[0]);
    assert.equal(rounds.flatMap((round) => round.reads).length, readsBefore, 'an observed record is served without another read');
    await assert.rejects(reader.getRecord(DST, HEAD_B), {message: `refused ${DST}/${HEAD_B}`});
  });
});

test('(c) the authorized upgrade refuses reuseAcrossInstallations before any read, whatever the caller holds; the trusted-host upgrade keeps it', async () => {
  await withWideFixture(async (fixture) => {
    // Every grant of the upgrade, and object/read on every record of Project B's installation.
    const everything = [
      ...demandsOfUpgrade(fixture),
      ...[HEAD_B, ...fixture.b.own.keys(), ...fixture.b.closure.keys()].map((id) => readOf(DST, id)),
    ];
    const seen = observe(fixture.runtime, everything);
    const outcome = await upgradeRecorded(seen, fixture, {reuseAcrossInstallations: true, crypto: mintingCrypto(NEW_IDS)});
    assert.equal(outcome.error?.name, 'TypeError', `${outcome.error?.name}: ${outcome.error?.message}`);
    assert.match(outcome.error.message, /reuseAcrossInstallations/);
    // The two head demands and nothing else: no listing, no read (none reached the backend), no
    // write.
    assert.deepEqual(seen.events, [{kind: 'demand', ...write(DST, HEAD_A)}, {kind: 'demand', ...readOf(DST, HEAD_A)}]);
    assert.equal((await fixture.runtime.images.history(DST)).length, fixture.historyLength);

    // The trusted host, which demands nothing, still reuses Project B's installed kernel (and
    // Project A's own unchanged member).
    const trusted = await upgradeManagedProjectRelease({
      images: fixture.runtime.images,
      targetImageId: DST,
      release: fixture.a2.release,
      material: fixture.a2.material,
      reuseAcrossInstallations: true,
    });
    assert.deepEqual(trusted.provenance.reusedInstallations, [
      {projectId: A, releaseId: fixture.a1.release.releaseId},
      {projectId: B, releaseId: fixture.b1.release.releaseId},
    ]);
    assert.deepEqual(trusted.reusedMemberKeys, ['app/pair', 'lib/kernel']);
  });
});
