import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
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
  readManagedProjectInstallationState,
  readProjectDescriptor,
  textValue,
} from '../src/runtime.js';

// Red witnesses for bead lagrange-images-awai. The authorized managed-Project upgrade demands
// `object/write` on the installation head and nothing else. The rule it is held to here: a grant
// on one object is authority over that object only; a reference confers identity, not permission;
// every record that is read, returned or written needs its own demand first; all mutation
// authority is established before the first effect; a denial refuses the whole operation.
//
// Every test asserts the CORRECT behaviour for a caller that holds `object/write` on its own
// installation head and nothing else. The two controls pass today.

const DST = 'dst';
const A = 'project-a';
const B = 'project-b';
const INSTALLER_NOTE = 'installer-note-for-a1';

const write = (imageId, objectId) => ({operation: OBJECT_WRITE_OPERATION, resource: objectResource(imageId, objectId)});
const readOf = (imageId, objectId) => ({operation: OBJECT_READ_OPERATION, resource: objectResource(imageId, objectId)});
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
    const fixture = {
      runtime, a1, a2, b1,
      a: await installationRecords(images, A),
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
  if (Array.isArray(arg)) return arg.map((entry) => entry?.id);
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
