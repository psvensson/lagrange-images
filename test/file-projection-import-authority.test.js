import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  addProjectMember,
  authorizedImportProjectFileProjection,
  createProject,
  createRuntime,
  exportProjectFileProjection,
  objectRef,
  objectResource,
  projectObjectId,
  textValue,
} from '../src/runtime.js';

// Witnesses for bead lagrange-images-wnxa. The authorized file-projection import demands
// `object/write` on the Project object and nothing else, then reads and writes whatever records
// the caller's files name. The rule these tests assert: a grant on one object is authority over
// that object only; a reference or an id in a file confers identity, not permission; every
// mutation is authorized before the first effect; a denial refuses the whole import before any
// output or mutation.

const IMG = 'img';
const PROJECT = 'app'; // the caller's Project
const OTHER_PROJECT = 'other'; // somebody else's Project in the same Image
const CONFIG_MEMBER = 'data/config';

const grant = (operation, objectId) => ({operation, resource: objectResource(IMG, objectId)});
const write = (objectId) => grant(OBJECT_WRITE_OPERATION, objectId);
const read = (objectId) => grant(OBJECT_READ_OPERATION, objectId);

// What the bead's scenario gives the caller: write on its own Project object, nothing else.
const PROJECT_WRITE_ONLY = Object.freeze([write(projectObjectId(PROJECT))]);
// Everything a correct import of the caller's own Project could demand: read and write on the
// Project and on every record its members name. No grant on any record outside the Project.
const OWN_RECORDS = Object.freeze(['root', 'dep', 'config', 'config-shape']);
const PROJECT_OWNER = Object.freeze([projectObjectId(PROJECT), ...OWN_RECORDS].flatMap((id) => [read(id), write(id)]));

const artifact = (id, extra = {}) => ({
  id,
  languageId: 'common-lisp',
  representation: 'common-lisp/source-v0',
  content: textValue(`content-of-${id}`),
  ...extra,
});

async function seed(images) {
  await images.createImage({id: IMG});
  await images.putCodeArtifact(IMG, artifact('dep'));
  await images.putCodeArtifact(IMG, artifact('root', {dependencies: [{role: 'component:dep', artifact: objectRef(IMG, 'dep')}]}));
  await images.putShape(IMG, {id: 'config-shape', slots: [{id: 'label', name: 'label'}]});
  await images.putObject(IMG, {id: 'config', shape: objectRef(IMG, 'config-shape'), slots: {label: textValue('content-of-config')}});
  await createProject({images, imageId: IMG, projectId: PROJECT, name: 'app'});
  await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'code/root', role: 'source', target: objectRef(IMG, 'root')});
  await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: CONFIG_MEMBER, role: 'source', target: objectRef(IMG, 'config')});
  // Records the caller holds no grant on: a plain object, a CodeArtifact, and another Project.
  await images.putShape(IMG, {id: 'victim-shape', slots: [{id: 'secret', name: 'secret'}]});
  await images.putObject(IMG, {id: 'victim', shape: objectRef(IMG, 'victim-shape'), slots: {secret: textValue('content-of-victim')}});
  await images.putCodeArtifact(IMG, artifact('secret'));
  await createProject({images, imageId: IMG, projectId: OTHER_PROJECT, name: 'other'});
  await addProjectMember({images, imageId: IMG, projectId: OTHER_PROJECT, key: 'code/secret', role: 'source', target: objectRef(IMG, 'secret')});
}

const VICTIMS = Object.freeze(['victim', 'victim-shape', 'secret', projectObjectId(OTHER_PROJECT)]);

async function withFixture(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await seed(runtime.images);
    // The caller's own honest export is the valid projection every test starts from.
    const exported = await exportProjectFileProjection({images: runtime.images, imageId: IMG, projectId: PROJECT});
    return await body(runtime, exported);
  } finally {
    await runtime.close();
  }
}

const recordsOf = async (runtime, ids) => Object.fromEntries(
  await Promise.all(ids.map(async (id) => [id, await runtime.images.getRecord(IMG, id)])),
);

// One ordered log of demands and ImageService calls, so a test can tell demands from reads from
// writes. A call is a mutation unless its method is a known read.
const READ_METHOD = /^(get|list|history|frontier|requireRecordKind)/;
const idsOf = (arg) => (Array.isArray(arg) ? arg : [arg]).map((entry) => (typeof entry === 'string' ? entry : entry?.id));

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
      return async (...args) => {
        events.push({kind: 'call', method: String(property), imageId: args[0], ids: idsOf(args[1])});
        return await value.apply(target, args);
      };
    },
  });
  const calls = (wanted) => events
    .filter((event) => event.kind === 'call' && wanted(event))
    .flatMap((event) => event.ids.map((id) => `${event.method} ${event.imageId}/${id}`));
  return {
    require,
    images,
    events,
    mutations: () => calls((event) => !READ_METHOD.test(event.method)),
    callsNaming: (id) => calls((event) => event.ids.includes(id)),
  };
}

// Run the authorized import and say how it ended: the error's name, or `returned`.
async function attempt(seen, files) {
  try {
    const result = await authorizedImportProjectFileProjection({require: seen.require, images: seen.images, imageId: IMG, files});
    return {outcome: 'returned', result};
  } catch (error) {
    return {outcome: error.name === 'AuthorityError' ? 'AuthorityError' : `${error.name}: ${error.message}`, error};
  }
}

// The exported files with the manifest (and the config member's bundle file) edited by `change`.
function forge(exported, change) {
  const files = {...exported.files};
  const manifest = JSON.parse(files[exported.manifestPath]);
  const bundlePath = manifest.members.find((member) => member.key === CONFIG_MEMBER).entryPath;
  const payload = JSON.parse(files[bundlePath]);
  const localIdOf = (objectId) => Object.keys(payload.localIdToObjectId).find((localId) => payload.localIdToObjectId[localId] === objectId);
  change({files, manifest, payload, object: localIdOf('config'), shape: localIdOf('config-shape')});
  files[bundlePath] = JSON.stringify(payload);
  files[exported.manifestPath] = JSON.stringify(manifest);
  return files;
}

// The config member's bundle with a new label, its object record mapped to `objectId`.
const relabelledAt = (exported, objectId, shapeId = 'config-shape') => forge(exported, ({payload, object, shape}) => {
  payload.bundle.records[object].slots.label = textValue('written-by-the-caller');
  payload.localIdToObjectId[object] = objectId;
  payload.localIdToObjectId[shape] = shapeId;
});

// A CodeArtifact member the caller adds to its manifest, at an artifact id of its choosing.
const withArtifactMember = (exported, artifactId, content) => forge(exported, ({files, manifest}) => {
  files['extra.src'] = content;
  manifest.members.push({
    key: 'code/extra',
    role: 'source',
    projectionKind: 'code-artifact-closure',
    targetObjectId: artifactId,
    entryPath: 'extra.src',
    artifacts: [{id: artifactId, filePath: 'extra.src', languageId: 'common-lisp', representation: 'common-lisp/source-v0', contentKind: 'text'}],
  });
});

test('control: the owner of a Project imports an edit of its own member object', async () => {
  await withFixture(async (runtime, exported) => {
    const before = await recordsOf(runtime, VICTIMS);
    const seen = observe(runtime, PROJECT_OWNER);
    const {outcome, result} = await attempt(seen, relabelledAt(exported, 'config'));
    assert.equal(outcome, 'returned');
    assert.deepEqual(result.updatedMemberKeys, [CONFIG_MEMBER]);
    assert.deepEqual(result.unchangedMemberKeys, ['code/root']);
    assert.equal((await runtime.images.getObject(IMG, 'config')).slots.label.value, 'written-by-the-caller');
    assert.deepEqual(seen.mutations(), [`putObject ${IMG}/config`], 'only the member object is written');
    assert.deepEqual(await recordsOf(runtime, VICTIMS), before);
  });
});

for (const [what, victimId] of [
  ["another Project's object", projectObjectId(OTHER_PROJECT)],
  ['a plain object outside the Project', 'victim'],
]) {
  test(`a Project write grant does not overwrite ${what} named by localIdToObjectId`, async () => {
    await withFixture(async (runtime, exported) => {
      const before = await runtime.images.getRecord(IMG, victimId);
      const seen = observe(runtime, PROJECT_WRITE_ONLY);
      const {outcome} = await attempt(seen, relabelledAt(exported, victimId));
      const after = await runtime.images.getRecord(IMG, victimId);
      assert.deepEqual(
        {outcome, mutations: seen.mutations(), victim: after},
        {outcome: 'AuthorityError', mutations: [], victim: before},
      );
    });
  });
}

test('a Project write grant does not create an object and a Shape at ids the caller chose', async () => {
  await withFixture(async (runtime, exported) => {
    const seen = observe(runtime, PROJECT_WRITE_ONLY);
    const {outcome} = await attempt(seen, relabelledAt(exported, 'planted', 'planted-shape'));
    const created = await recordsOf(runtime, ['planted', 'planted-shape']);
    assert.deepEqual(
      {outcome, mutations: seen.mutations(), created: Object.keys(created).filter((id) => created[id])},
      {outcome: 'AuthorityError', mutations: [], created: []},
    );
  });
});

test('a Project write grant does not create a CodeArtifact at an id the caller chose', async () => {
  await withFixture(async (runtime, exported) => {
    const seen = observe(runtime, PROJECT_WRITE_ONLY);
    const {outcome} = await attempt(seen, withArtifactMember(exported, 'planted-art', 'planted'));
    assert.deepEqual(
      {outcome, mutations: seen.mutations(), created: Boolean(await runtime.images.getRecord(IMG, 'planted-art'))},
      {outcome: 'AuthorityError', mutations: [], created: false},
    );
  });
});

test('an import naming a CodeArtifact outside the Project is refused the same whatever that artifact holds', async () => {
  // The caller guesses the content of `secret`, a CodeArtifact it holds no grant on. A right and a
  // wrong guess (and a guess at an id that does not exist) must be indistinguishable: refused
  // before the artifact is read, with nothing returned.
  const probe = (artifactId, content) => withFixture(async (runtime, exported) => {
    const seen = observe(runtime, PROJECT_WRITE_ONLY);
    const {outcome, result} = await attempt(seen, withArtifactMember(exported, artifactId, content));
    return {
      outcome,
      reused: result?.reusedArtifactIds.includes(artifactId) ?? null,
      created: result ? [...result.createdArtifactIds] : null,
      calls: seen.callsNaming(artifactId),
    };
  });
  const refused = {outcome: 'AuthorityError', reused: null, created: null, calls: []};
  assert.deepEqual(
    {
      rightGuess: await probe('secret', 'content-of-secret'),
      wrongGuess: await probe('secret', 'not-the-content'),
      noSuchId: await probe('no-such-artifact', 'anything'),
    },
    {rightGuess: refused, wrongGuess: refused, noSuchId: refused},
  );
});

test('a caller without object/read on the Project learns nothing of its existing members from an import', async () => {
  // `object/write` authorizes causing a mutation, `object/read` observing state (ADR 0042). The
  // caller replaces the member list with an empty one, which is its to write. Either the import
  // demands `object/read` and is refused, or what it returns says nothing about what was there.
  await withFixture(async (runtime, exported) => {
    const seen = observe(runtime, PROJECT_WRITE_ONLY);
    const manifest = {...JSON.parse(exported.files[exported.manifestPath]), members: []};
    const {outcome, result} = await attempt(seen, {[exported.manifestPath]: JSON.stringify(manifest)});
    if (outcome === 'AuthorityError') return;
    assert.equal(outcome, 'returned');
    const returned = JSON.stringify(result);
    assert.deepEqual(
      ['code/root', CONFIG_MEMBER].filter((key) => returned.includes(key)),
      [],
      `the import returned existing member keys to a caller that may not read the Project: ${returned}`,
    );
  });
});
