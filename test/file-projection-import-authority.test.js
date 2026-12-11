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
  importProjectFileProjection,
  objectRef,
  objectResource,
  projectMemberObjectId,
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

// --- Witnesses added with the repair (ADR 0110) ---
//
// The attackers above hold a Project write grant alone, and the repaired seam refuses them at its
// first demand, `object/read` on the Project object. The callers below hold every grant on their
// own Project and records, so each test reaches one later guard: the read demand on a record the
// files name, the write demands before the first write, the rounds and their order.

const owner = (...extra) => [...PROJECT_OWNER, ...extra];
const memberRecord = (key) => projectMemberObjectId(PROJECT, key);
const demandsOf = (seen) => seen.events
  .filter((event) => event.kind === 'demand')
  .map(({operation, resource}) => ({operation, resource}));
// Consecutive demands with no image call between them are one round.
function roundsOf(seen) {
  const rounds = [];
  let open = null;
  for (const event of seen.events) {
    if (event.kind !== 'demand') {
      open = null;
      continue;
    }
    if (!open) {
      open = [];
      rounds.push(open);
    }
    open.push({operation: event.operation, resource: event.resource});
  }
  return rounds;
}

// A member the caller adds: two new CodeArtifacts, the root `alpha-art` depending on `zeta-art`.
// The manifest lists the dependency first, so file order and canonical order differ.
const withTwoArtifactMember = (exported) => forge(exported, ({files, manifest}) => {
  files['zeta.src'] = 'zeta';
  files['alpha.src'] = 'alpha';
  const spec = (id, extra = {}) => ({
    id, filePath: `${id.split('-')[0]}.src`, languageId: 'common-lisp', representation: 'common-lisp/source-v0', contentKind: 'text', ...extra,
  });
  manifest.members.push({
    key: 'code/extra',
    role: 'source',
    projectionKind: 'code-artifact-closure',
    targetObjectId: 'alpha-art',
    entryPath: 'alpha.src',
    artifacts: [spec('zeta-art'), spec('alpha-art', {dependencies: [{role: 'component:zeta', artifactId: 'zeta-art'}]})],
  });
});

test('the import demands the Project, then each round of records before reading it, then every write before the first write', async () => {
  await withFixture(async (runtime) => {
    // One more member of the caller's Project: an object that references two others, so that its
    // closure has a round of more than one record.
    const {images} = runtime;
    await images.putShape(IMG, {id: 'pair-shape', slots: [{id: 'left', name: 'left'}, {id: 'right', name: 'right'}]});
    for (const id of ['zz-leaf', 'aa-leaf']) {
      await images.putObject(IMG, {id, shape: objectRef(IMG, 'config-shape'), slots: {label: textValue(`content-of-${id}`)}});
    }
    await images.putObject(IMG, {id: 'pair', shape: objectRef(IMG, 'pair-shape'), slots: {left: objectRef(IMG, 'zz-leaf'), right: objectRef(IMG, 'aa-leaf')}});
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'data/pair', role: 'source', target: objectRef(IMG, 'pair')});
    const exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});

    const before = await recordsOf(runtime, VICTIMS);
    const seen = observe(runtime, owner(
      read('alpha-art'), write('alpha-art'), read('zeta-art'), write('zeta-art'), write(memberRecord('code/extra')),
      read('pair'), read('pair-shape'), read('aa-leaf'), read('zz-leaf'),
    ));
    const {outcome, result} = await attempt(seen, withTwoArtifactMember(exported));
    assert.equal(outcome, 'returned');
    assert.deepEqual(
      {added: result.addedMemberKeys, unchanged: result.unchangedMemberKeys, created: result.createdArtifactIds},
      {added: ['code/extra'], unchanged: ['code/root', CONFIG_MEMBER, 'data/pair'], created: ['alpha-art', 'zeta-art']},
    );
    assert.deepEqual(roundsOf(seen), [
      // The Project object, to read and to write, before anything is read.
      [read(projectObjectId(PROJECT)), write(projectObjectId(PROJECT))],
      // Each member in key order. A round is demanded whole, in canonical order, then read.
      [read('alpha-art'), read('zeta-art')],
      [read('dep'), read('root')],
      // The existing target of the object member, then what it references (as the export does).
      [read('config')],
      [read('config-shape')],
      [read('pair')],
      [read('aa-leaf'), read('pair-shape'), read('zz-leaf')],
      // Every record the plan creates or updates, in canonical order, before the first write. The
      // Project object's write was demanded at the start.
      [write('alpha-art'), write(memberRecord('code/extra')), write('zeta-art')],
    ]);
    // No record the files name or reference is read before its own demand.
    for (const id of ['alpha-art', 'zeta-art', 'dep', 'root', 'config', 'config-shape', 'pair', 'pair-shape', 'aa-leaf', 'zz-leaf']) {
      const demanded = seen.events.findIndex((event) => event.kind === 'demand' && event.resource === read(id).resource);
      const firstCall = seen.events.findIndex((event) => event.kind === 'call' && event.ids.includes(id));
      assert.ok(demanded !== -1 && firstCall > demanded, `${id} must be demanded before it is read`);
    }
    // No write happens before the last demand, and the writes are exactly the plan's.
    const lastDemand = seen.events.findLastIndex((event) => event.kind === 'demand');
    const firstMutation = seen.events.findIndex((event) => event.kind === 'call' && !READ_METHOD.test(event.method));
    assert.ok(firstMutation > lastDemand, 'every demand precedes the first write');
    assert.deepEqual(seen.mutations(), [
      `putCodeArtifact ${IMG}/zeta-art`,
      `putCodeArtifact ${IMG}/alpha-art`,
      `putObject ${IMG}/${memberRecord('code/extra')}`,
      `putObject ${IMG}/${projectObjectId(PROJECT)}`,
    ]);
    assert.deepEqual(await recordsOf(runtime, VICTIMS), before);
  });
});

test("a Project's member record is written only under its own object/write demand", async () => {
  await withFixture(async (runtime, exported) => {
    const seen = observe(runtime, owner(read('alpha-art'), write('alpha-art'), read('zeta-art'), write('zeta-art')));
    const {outcome} = await attempt(seen, withTwoArtifactMember(exported));
    const created = await recordsOf(runtime, ['alpha-art', 'zeta-art', memberRecord('code/extra')]);
    assert.deepEqual(
      {outcome, refusedAt: demandsOf(seen).at(-1), mutations: seen.mutations(), created: Object.keys(created).filter((id) => created[id])},
      {outcome: 'AuthorityError', refusedAt: write(memberRecord('code/extra')), mutations: [], created: []},
    );
  });
});

test('the Project object is demanded to read and to write before any read, whether or not it exists', async () => {
  const everyRead = [projectObjectId(PROJECT), ...OWN_RECORDS, ...VICTIMS].map(read);
  const events = (grants, projectId) => withFixture(async (runtime, exported) => {
    const seen = observe(runtime, grants);
    const manifest = {...JSON.parse(exported.files[exported.manifestPath]), projectId};
    const {outcome} = await attempt(seen, {...exported.files, [exported.manifestPath]: JSON.stringify(manifest)});
    return {outcome, events: seen.events};
  });
  const demand = (grant) => ({kind: 'demand', ...grant});
  for (const projectId of [PROJECT, 'no-such-project']) {
    const id = projectObjectId(projectId);
    // No grant: refused at the first demand. Read on everything but no write: refused at the
    // second. Neither caller reads anything, so neither learns whether the Project exists.
    assert.deepEqual(await events([], projectId), {outcome: 'AuthorityError', events: [demand(read(id))]});
    assert.deepEqual(
      await events([...everyRead, read(id)], projectId),
      {outcome: 'AuthorityError', events: [demand(read(id)), demand(write(id))]},
    );
  }
});

for (const [what, victimId] of [
  ["another Project's object", projectObjectId(OTHER_PROJECT)],
  ['a plain object outside the Project', 'victim'],
]) {
  test(`the owner of a Project does not read ${what} named by localIdToObjectId without object/read on it`, async () => {
    await withFixture(async (runtime, exported) => {
      const before = await runtime.images.getRecord(IMG, victimId);
      const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER))));
      const {outcome} = await attempt(seen, relabelledAt(exported, victimId));
      assert.deepEqual(
        {outcome, refusedAt: demandsOf(seen).at(-1), calls: seen.callsNaming(victimId), mutations: seen.mutations(), victim: await runtime.images.getRecord(IMG, victimId)},
        {outcome: 'AuthorityError', refusedAt: read(victimId), calls: [], mutations: [], victim: before},
      );
    });
  });

  test(`object/read on ${what} does not admit overwriting it: the import is refused before any write`, async () => {
    await withFixture(async (runtime, exported) => {
      const before = await runtime.images.getRecord(IMG, victimId);
      const seen = observe(runtime, owner(read(victimId), write(memberRecord(CONFIG_MEMBER))));
      const {outcome} = await attempt(seen, relabelledAt(exported, victimId));
      assert.deepEqual(
        {outcome, refusedAt: demandsOf(seen).at(-1), mutations: seen.mutations(), victim: await runtime.images.getRecord(IMG, victimId)},
        {outcome: 'AuthorityError', refusedAt: write(victimId), mutations: [], victim: before},
      );
    });
  });
}

test('every write of the plan is demanded before the first one: a refusal for a later write leaves an earlier one unwritten', async () => {
  // The plan writes the Shape `planted-shape` first and the object `planted` after it. The caller
  // may write the Shape and may not write the object.
  await withFixture(async (runtime, exported) => {
    const seen = observe(runtime, owner(
      read('planted'), read('planted-shape'), write('planted-shape'), write(memberRecord(CONFIG_MEMBER)),
    ));
    const {outcome} = await attempt(seen, relabelledAt(exported, 'planted', 'planted-shape'));
    const created = await recordsOf(runtime, ['planted', 'planted-shape']);
    assert.deepEqual(
      {outcome, refusedAt: demandsOf(seen).at(-1), mutations: seen.mutations(), created: Object.keys(created).filter((id) => created[id])},
      {outcome: 'AuthorityError', refusedAt: write('planted'), mutations: [], created: []},
    );
    // The ids the file maps its records to were demanded as one round, before either was read.
    assert.deepEqual(roundsOf(seen).slice(-2), [[read('planted'), read('planted-shape')], [write('planted')]]);
  });
});

test('the owner of a Project learns nothing of a CodeArtifact outside it, or of a Shape, that its files name', async () => {
  const probe = (files, namedId) => withFixture(async (runtime, exported) => {
    const seen = observe(runtime, owner(write(memberRecord('code/extra')), write(memberRecord(CONFIG_MEMBER))));
    const {outcome, result} = await attempt(seen, files(exported));
    return {outcome, refusedAt: demandsOf(seen).at(-1), returned: result ?? null, calls: seen.callsNaming(namedId), mutations: seen.mutations()};
  });
  const refusedAt = (id) => ({outcome: 'AuthorityError', refusedAt: read(id), returned: null, calls: [], mutations: []});
  assert.deepEqual(
    {
      rightGuess: await probe((exported) => withArtifactMember(exported, 'secret', 'content-of-secret'), 'secret'),
      wrongGuess: await probe((exported) => withArtifactMember(exported, 'secret', 'not-the-content'), 'secret'),
      noSuchId: await probe((exported) => withArtifactMember(exported, 'no-such-artifact', 'anything'), 'no-such-artifact'),
      // A Shape that differs from the one in the file would be a conflict naming its layout.
      shapeLayout: await probe((exported) => relabelledAt(exported, 'config', 'victim-shape'), 'victim-shape'),
    },
    {
      rightGuess: refusedAt('secret'),
      wrongGuess: refusedAt('secret'),
      noSuchId: refusedAt('no-such-artifact'),
      shapeLayout: refusedAt('victim-shape'),
    },
  );
});

test("the comparison with a member's existing target reads that target's closure only under demand", async () => {
  // The caller may read the object `config` and not its Shape. The import would export the
  // existing target to compare it with the file, which reads the Shape.
  await withFixture(async (runtime, exported) => {
    const withoutShapeRead = PROJECT_OWNER.filter((grant) => grant.operation !== OBJECT_READ_OPERATION || grant.resource !== read('config-shape').resource);
    const seen = observe(runtime, withoutShapeRead);
    const {outcome} = await attempt(seen, {...exported.files});
    assert.deepEqual(
      {outcome, refusedAt: demandsOf(seen).at(-1), calls: seen.callsNaming('config-shape'), mutations: seen.mutations()},
      {outcome: 'AuthorityError', refusedAt: read('config-shape'), calls: [], mutations: []},
    );
  });
});

test('the revision id minted for a changed CodeArtifact is part of the plan: demanded to read, then to write', async () => {
  // The caller edits the source file of its own artifact `root`. An existing CodeArtifact is never
  // overwritten: the import mints a revision id from the new content and creates the record there.
  const edited = (exported) => forge(exported, ({files, manifest}) => {
    const root = manifest.members.find((member) => member.key === 'code/root').artifacts.find((spec) => spec.id === 'root');
    files[root.filePath] = 'edited-by-the-caller';
  });
  // What the trusted-host import does with these files, in a fixture of its own.
  const trusted = await withFixture(async (runtime, exported) => importProjectFileProjection({images: runtime.images, imageId: IMG, files: edited(exported)}));
  assert.equal(trusted.createdArtifactIds.length, 1);
  const [revisionId] = trusted.createdArtifactIds;
  assert.notEqual(revisionId, 'root');

  const run = (extra) => withFixture(async (runtime, exported) => {
    const seen = observe(runtime, owner(write(memberRecord('code/root')), ...extra));
    const {outcome, result} = await attempt(seen, edited(exported));
    return {
      outcome,
      refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
      calls: seen.callsNaming(revisionId),
      mutations: seen.mutations(),
      created: result ? [...result.createdArtifactIds] : null,
      root: (await runtime.images.getRecord(IMG, 'root')).content.value,
    };
  });
  assert.deepEqual(
    {
      noGrant: await run([]),
      readOnly: await run([read(revisionId)]),
      readAndWrite: await run([read(revisionId), write(revisionId)]),
    },
    {
      noGrant: {outcome: 'AuthorityError', refusedAt: read(revisionId), calls: [], mutations: [], created: null, root: 'content-of-root'},
      readOnly: {
        outcome: 'AuthorityError', refusedAt: write(revisionId), calls: [`getRecord ${IMG}/${revisionId}`], mutations: [], created: null, root: 'content-of-root',
      },
      readAndWrite: {
        outcome: 'returned',
        refusedAt: null,
        calls: [`getRecord ${IMG}/${revisionId}`, `putCodeArtifact ${IMG}/${revisionId}`],
        mutations: [`putCodeArtifact ${IMG}/${revisionId}`, `putObject ${IMG}/${memberRecord('code/root')}`],
        created: [revisionId],
        root: 'content-of-root',
      },
    },
  );
});

test('records a bundle without an id mapping would create at freshly minted ids are refused: no grant names them', async () => {
  // Without `localIdToObjectId` the import mints a new id for every record of the bundle. The
  // write demand on each stands; nobody holds a grant on an id minted during the call, so the
  // authorized import refuses and writes nothing (ADR 0110, not established: creation authority).
  await withFixture(async (runtime, exported) => {
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER))));
    const files = forge(exported, ({payload, object}) => {
      payload.bundle.records[object].slots.label = textValue('written-by-the-caller');
      delete payload.localIdToObjectId;
    });
    const {outcome} = await attempt(seen, files);
    assert.deepEqual({outcome, mutations: seen.mutations()}, {outcome: 'AuthorityError', mutations: []});
    assert.equal(demandsOf(seen).at(-1).operation, OBJECT_WRITE_OPERATION);
    assert.deepEqual(await runtime.images.listRecords(IMG), before);
  });
});
