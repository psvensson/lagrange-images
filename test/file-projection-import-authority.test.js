import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOCK_EXECUTE_OPERATION,
  COMMON_LISP_PROGRAM_EXECUTE_OPERATION,
  NEUTRAL_EXPRESSION_V0,
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  PROJECT_MATERIALIZE_OPERATION,
  PROJECT_MEMBER_SHAPE_ID,
  PROJECT_SHAPE_ID,
  PROJECT_TEST_EXECUTE_OPERATION,
  RecordPublicationNotCommittedError,
  RecordPublicationOutcomeUnknownError,
  StreamRevisionConflictError,
  VersionConflictError,
  addProjectMember,
  authorizedImportProjectFileProjection,
  createProject,
  createRuntime,
  exportProjectFileProjection,
  importProjectFileProjection,
  integerValue,
  objectRef,
  objectResource,
  projectMaterializeResource,
  projectMemberKeyIsUnambiguous,
  projectMemberObjectId,
  projectObjectId,
  textValue,
} from '../src/runtime.js';
import {PUBLICATION_NON_COMMIT_SETTLEMENT} from '../src/backend/backend-contract.js';
import {OBJECT_EDGE_WRITE_OPERATION} from '../src/callable/image-creation-binding.js';
import {getDefaultCryptoProvider, setDefaultCryptoProvider} from '../src/support/default-crypto.js';
import {createNodeCryptoProvider} from '../src/support/node-crypto-provider.js';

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
// A new or changed edge to an existing record needs this on its target (ADR 0062, ADR 0110).
const edge = (objectId) => grant(OBJECT_EDGE_WRITE_OPERATION, objectId);
// Every freshly created record in an import needs `project/materialize` on `(imageId, projectId, kind[, representation])`.
const materialize = (kind, options, projectId = PROJECT) => ({
  operation: PROJECT_MATERIALIZE_OPERATION,
  resource: projectMaterializeResource(IMG, projectId, kind, options),
});
const CL_SOURCE = 'common-lisp/source-v0';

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
const idsOf = (arg) => (Array.isArray(arg) ? arg : [arg])
  .map((entry) => (typeof entry === 'string' ? entry : (entry?.insert?.id ?? entry?.update?.id ?? entry?.remove ?? entry?.id)));

// The Image service validates a record it stores by reading others (`putObject` reads the Shape,
// `putCodeArtifact` the dependencies, `createRecords` any existing referenced Shape/parent/code),
// through its own `getRecord`. A wrapper around the service does not see those reads, so the backend object itself
// is tapped: the service, its locator and its remote resolution all hold that one object.
// The tap records until `stop()`, so what a test reads afterwards to check the outcome is not
// taken for a read of the import.
const RECORDS = `image:${IMG}:objects`;
function tapBackend(runtime, events) {
  const {backend} = runtime.images;
  let live = true;
  const log = (method, collection, key) => {
    if (live) events.push({kind: 'backend', method, collection, key});
  };
  const get = backend.get;
  const scan = backend.scan;
  const transaction = backend.transaction;
  backend.get = function tappedGet(collection, key) {
    log('get', collection, key);
    return get.apply(this, arguments);
  };
  backend.scan = function tappedScan(collection) {
    log('scan', collection, null);
    return scan.apply(this, arguments);
  };
  backend.transaction = function tappedTransaction(work) {
    return transaction.call(this, (scoped) => work({
      ...scoped,
      get(collection, key) {
        log('get', collection, key);
        return scoped.get(collection, key);
      },
      put(collection, key, value, options) {
        log('put', collection, key);
        return scoped.put(collection, key, value, options);
      },
    }));
  };
  return () => {
    live = false;
  };
}

function observe(runtime, grants) {
  const events = [];
  const stop = tapBackend(runtime, events);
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
  const recordAccess = (method) => events
    .map((event, index) => ({...event, index}))
    .filter((event) => event.kind === 'backend' && event.method === method && event.collection === RECORDS);
  const demandedBefore = (operation, id, index) => events
    .slice(0, index)
    .some((event) => event.kind === 'demand' && event.operation === operation && event.resource === objectResource(IMG, id));
  const distinct = (ids) => [...new Set(ids)].sort();
  return {
    require,
    images,
    events,
    stop,
    mutations: () => calls((event) => !READ_METHOD.test(event.method)),
    callsNaming: (id) => calls((event) => event.ids.includes(id)).filter((entry) => entry.endsWith(`/${id}`)),
    // What reached the backend for the records of the Image, whoever asked.
    recordsRead: () => distinct(recordAccess('get').map((event) => event.key)),
    recordsWritten: () => distinct(recordAccess('put').map((event) => event.key)),
    recordScans: () => recordAccess('scan').length,
    readWithoutDemand: () => distinct(recordAccess('get')
      .filter((event) => !demandedBefore(OBJECT_READ_OPERATION, event.key, event.index))
      .map((event) => event.key)),
    writtenWithoutDemand: () => distinct(recordAccess('put')
      .filter((event) => !demandedBefore(OBJECT_WRITE_OPERATION, event.key, event.index))
      .map((event) => event.key)),
  };
}

// Run the authorized import and say how it ended: the error's name, or `returned`.
async function attempt(seen, files, extra = {}) {
  try {
    const result = await authorizedImportProjectFileProjection({require: seen.require, images: seen.images, imageId: IMG, files, ...extra});
    return {outcome: 'returned', result};
  } catch (error) {
    return {outcome: error.name === 'AuthorityError' ? 'AuthorityError' : `${error.name}: ${error.message}`, error};
  } finally {
    seen.stop();
  }
}

// The exported files with the manifest (and the config member's bundle file) edited by `change`.
function forge(exported, change, memberKey = CONFIG_MEMBER) {
  const files = {...exported.files};
  const manifest = JSON.parse(files[exported.manifestPath]);
  const bundlePath = manifest.members.find((member) => member.key === memberKey).entryPath;
  const payload = JSON.parse(files[bundlePath]);
  const localIdOf = (objectId) => Object.keys(payload.localIdToObjectId).find((localId) => payload.localIdToObjectId[localId] === objectId);
  change({files, manifest, payload, localIdOf, object: localIdOf('config'), shape: localIdOf('config-shape')});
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
const withArtifactMember = (exported, artifactId, content, dependencies = [], {key = 'code/extra', role = 'source', derivedFrom = []} = {}) => forge(exported, ({files, manifest}) => {
  files['extra.src'] = content;
  manifest.members.push({
    key,
    role,
    projectionKind: 'code-artifact-closure',
    targetObjectId: artifactId,
    entryPath: 'extra.src',
    artifacts: [{id: artifactId, filePath: 'extra.src', languageId: 'common-lisp', representation: 'common-lisp/source-v0', contentKind: 'text', dependencies, derivedFrom}],
  });
});

// The records of the Project representation. The import reads them, and the member records the
// Project object links, as the Project's own storage: under the demand on the Project object.
const REPRESENTATION = Object.freeze([PROJECT_SHAPE_ID, PROJECT_MEMBER_SHAPE_ID, 'lagrange-project/none-shape/v1', 'lagrange-project/none/v1']);
const sorted = (ids) => [...ids].sort();

const memberRecord = (key) => projectMemberObjectId(PROJECT, key);
// What an import of the seeded Project reads with no demand of its own: the Project's own storage.
const SEEDED_STORAGE = Object.freeze(sorted([...REPRESENTATION, memberRecord('code/root'), memberRecord(CONFIG_MEMBER)]));

test('control: the owner of a Project imports an edit of its own member object', async () => {
  await withFixture(async (runtime, exported) => {
    const before = await recordsOf(runtime, VICTIMS);
    const seen = observe(runtime, PROJECT_OWNER);
    const {outcome, result} = await attempt(seen, relabelledAt(exported, 'config'));
    assert.equal(outcome, 'returned');
    assert.deepEqual(result.updatedMemberKeys, [CONFIG_MEMBER]);
    assert.deepEqual(result.unchangedMemberKeys, ['code/root']);
    assert.equal((await runtime.images.getObject(IMG, 'config')).slots.label.value, 'written-by-the-caller');
    assert.deepEqual(seen.mutations(), [`publishRecordChangesAtFrontier ${IMG}/config`], 'only the member object is written, via one atomic publication');
    assert.deepEqual(
      {written: seen.recordsWritten(), writtenWithoutDemand: seen.writtenWithoutDemand(), readWithoutDemand: seen.readWithoutDemand()},
      {written: ['config'], writtenWithoutDemand: [], readWithoutDemand: SEEDED_STORAGE},
    );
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
const demandsOf = (seen) => seen.events
  .filter((event) => event.kind === 'demand')
  .map(({operation, resource}) => ({operation, resource}));
const edgeDemandsOf = (seen) => demandsOf(seen).filter((demand) => demand.operation === OBJECT_EDGE_WRITE_OPERATION);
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

// A member the caller adds: two new CodeArtifacts, the root `alpha-art` depending on `zeta-art`
// and on whatever `outside` names. The manifest lists the dependency first, so file order and
// canonical order differ.
const withTwoArtifactMember = (exported, outside = []) => forge(exported, ({files, manifest}) => {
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
    artifacts: [spec('zeta-art'), spec('alpha-art', {dependencies: [{role: 'component:zeta', artifactId: 'zeta-art'}, ...outside]})],
  });
});

// One more member of the caller's Project: the object `pair`, which references two others, so
// that its closure has a round of more than one record.
async function addPairMember(images) {
  await images.putShape(IMG, {id: 'pair-shape', slots: [{id: 'left', name: 'left'}, {id: 'right', name: 'right'}]});
  for (const id of ['zz-leaf', 'aa-leaf']) {
    await images.putObject(IMG, {id, shape: objectRef(IMG, 'config-shape'), slots: {label: textValue(`content-of-${id}`)}});
  }
  await images.putObject(IMG, {id: 'pair', shape: objectRef(IMG, 'pair-shape'), slots: {left: objectRef(IMG, 'zz-leaf'), right: objectRef(IMG, 'aa-leaf')}});
  await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'data/pair', role: 'source', target: objectRef(IMG, 'pair')});
}

test('control: the backend tap sees the reads the Image service makes to validate a write', async () => {
  await withFixture(async (runtime) => {
    const seen = observe(runtime, []);
    await seen.images.putObject(IMG, {id: 'probe', shape: objectRef(IMG, 'config-shape'), slots: {label: textValue('probe')}});
    seen.stop();
    assert.deepEqual(seen.callsNaming('config-shape'), [], 'the wrapper around the service does not see the read of the Shape');
    assert.deepEqual(
      {read: seen.recordsRead(), readWithoutDemand: seen.readWithoutDemand(), written: seen.recordsWritten(), writtenWithoutDemand: seen.writtenWithoutDemand()},
      {read: ['config-shape'], readWithoutDemand: ['config-shape'], written: ['probe'], writtenWithoutDemand: ['probe']},
    );
    await runtime.images.getRecord(IMG, 'victim');
    assert.deepEqual(seen.recordsRead(), ['config-shape'], 'nothing is recorded after stop()');
  });
});

test('the import demands the Project, then each round of records before reading it, then every write before the first write', async () => {
  await withFixture(async (runtime) => {
    const {images} = runtime;
    await addPairMember(images);
    // And one whose target references the CodeArtifact `lib`, which depends on two more. The
    // member the caller adds names `lib` as a dependency, so `lib` is demanded and read before
    // the walk over this member's closure reaches it.
    for (const id of ['lib-base-a', 'lib-base-b']) await images.putCodeArtifact(IMG, artifact(id));
    await images.putCodeArtifact(IMG, artifact('lib', {
      dependencies: ['lib-base-b', 'lib-base-a'].map((id) => ({role: `component:${id}`, artifact: objectRef(IMG, id)})),
    }));
    await images.putObject(IMG, {id: 'tool', shape: objectRef(IMG, 'config-shape'), slots: {label: objectRef(IMG, 'lib')}});
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'data/tool', role: 'source', target: objectRef(IMG, 'tool')});
    const exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});

    const before = await recordsOf(runtime, VICTIMS);
    const seen = observe(runtime, owner(
      read('alpha-art'), write('alpha-art'), read('zeta-art'), write('zeta-art'),
      read(memberRecord('code/extra')), write(memberRecord('code/extra')),
      read('pair'), read('pair-shape'), read('aa-leaf'), read('zz-leaf'),
      read('tool'), read('lib'), read('lib-base-a'), read('lib-base-b'),
      edge('lib'),
      materialize('code-artifact', {representation: CL_SOURCE}),
      materialize('object'),
    ));
    const {outcome, result} = await attempt(seen, withTwoArtifactMember(exported, [{role: 'component:lib', artifactId: 'lib'}]));
    assert.equal(outcome, 'returned');
    assert.deepEqual(
      {added: result.addedMemberKeys, unchanged: result.unchangedMemberKeys, created: result.createdArtifactIds},
      {added: ['code/extra'], unchanged: ['code/root', CONFIG_MEMBER, 'data/pair', 'data/tool'], created: ['alpha-art', 'zeta-art']},
    );
    assert.deepEqual(roundsOf(seen), [
      // The Project object, to read and to write, before anything is read.
      [read(projectObjectId(PROJECT)), write(projectObjectId(PROJECT))],
      // Each member in key order. A round is demanded whole, in canonical order, then read. The
      // round of a CodeArtifact member holds its artifact ids and every dependency id they name.
      [read('alpha-art'), read('lib'), read('zeta-art')],
      // The member record id of a key the Project does not link yet.
      [read(memberRecord('code/extra'))],
      [read('dep'), read('root')],
      // The existing target of the object member, then what it references (as the export does).
      [read('config')],
      [read('config-shape')],
      [read('pair')],
      [read('aa-leaf'), read('pair-shape'), read('zz-leaf')],
      // `tool` references `lib` and `config-shape`, both demanded above and not demanded again;
      // what `lib` references is still one round of this walk.
      [read('tool')],
      [read('lib-base-a'), read('lib-base-b')],
      // Every record the plan creates or updates, in canonical order, before the first write. The
      // Project object's write was demanded at the start. Then every new edge to a record the
      // import does not create: `alpha-art` depends on the existing `lib`. Its edge to `zeta-art`,
      // and the new member record's edge to `alpha-art`, go to records this import creates in the
      // same atomic publication. The new member record's edge to its Shape and the Project object's
      // edge to the new member record are the Project representation's own, and are not demanded.
      // Finally `project/materialize` for every distinct `(kind, representation?)` created.
      [
        write('alpha-art'),
        write(memberRecord('code/extra')),
        write('zeta-art'),
        edge('lib'),
        materialize('code-artifact', {representation: CL_SOURCE}),
        materialize('object'),
      ],
    ]);
    // No record the files name or reference reaches the backend before its own demand: the only
    // records read without one are the Project's own storage. Nothing is written without one.
    assert.deepEqual(
      {readWithoutDemand: seen.readWithoutDemand(), writtenWithoutDemand: seen.writtenWithoutDemand(), scans: seen.recordScans()},
      {
        readWithoutDemand: sorted([...REPRESENTATION, ...['code/root', CONFIG_MEMBER, 'data/pair', 'data/tool'].map(memberRecord)]),
        writtenWithoutDemand: [],
        scans: 0,
      },
    );
    // No write happens before the last demand, and the writes are committed by ONE atomic publication.
    const lastDemand = seen.events.findLastIndex((event) => event.kind === 'demand');
    const firstMutation = seen.events.findIndex((event) => event.kind === 'call' && !READ_METHOD.test(event.method));
    const firstPut = seen.events.findIndex((event) => event.kind === 'backend' && event.method === 'put');
    assert.ok(firstMutation > lastDemand && firstPut > lastDemand, 'every demand precedes the first write');
    assert.deepEqual(seen.mutations(), [
      `publishRecordChangesAtFrontier ${IMG}/zeta-art`,
      `publishRecordChangesAtFrontier ${IMG}/alpha-art`,
      `publishRecordChangesAtFrontier ${IMG}/${memberRecord('code/extra')}`,
      `publishRecordChangesAtFrontier ${IMG}/${projectObjectId(PROJECT)}`,
    ]);
    assert.deepEqual(seen.recordsWritten(), sorted(['alpha-art', 'zeta-art', memberRecord('code/extra'), projectObjectId(PROJECT)]));
    assert.deepEqual(await recordsOf(runtime, VICTIMS), before);
  });
});

test("a Project's member record is written only under its own object/write demand", async () => {
  await withFixture(async (runtime, exported) => {
    const seen = observe(runtime, owner(read('alpha-art'), write('alpha-art'), read('zeta-art'), write('zeta-art'), read(memberRecord('code/extra'))));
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
      const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER)), materialize('object'), materialize('shape')));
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

// The config member's bundle with a new label and no id mapping: every record is minted an id.
const unmapped = (exported) => forge(exported, ({payload, object}) => {
  payload.bundle.records[object].slots.label = textValue('written-by-the-caller');
  delete payload.localIdToObjectId;
});
// The caller's own artifact `root` with an edited source file.
const editedRoot = (exported) => forge(exported, ({files, manifest}) => {
  const root = manifest.members.find((member) => member.key === 'code/root').artifacts.find((spec) => spec.id === 'root');
  files[root.filePath] = 'edited-by-the-caller';
});
// The revision id the import derives from that edit, learned from the trusted-host import.
const revisionIdOfEditedRoot = async () => {
  const trusted = await withFixture(async (runtime, exported) => importProjectFileProjection({images: runtime.images, imageId: IMG, files: editedRoot(exported)}));
  assert.equal(trusted.createdArtifactIds.length, 1);
  return trusted.createdArtifactIds[0];
};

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
    // The new revision keeps the dependency on the existing `dep`: a new edge to it.
    const seen = observe(runtime, owner(
      write(memberRecord('code/root')),
      edge('dep'),
      materialize('code-artifact', {representation: CL_SOURCE}),
      ...extra,
    ));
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
        calls: [`getRecord ${IMG}/${revisionId}`, `publishRecordChangesAtFrontier ${IMG}/${revisionId}`],
        mutations: [`publishRecordChangesAtFrontier ${IMG}/${revisionId}`, `publishRecordChangesAtFrontier ${IMG}/${memberRecord('code/root')}`],
        created: [revisionId],
        root: 'content-of-root',
      },
    },
  );

  // When a different CodeArtifact already holds that revision id, the import mints one more id
  // itself, from a UUID. No file decides that id, so it is the owner's allocation: the record is
  // created there with no id-scoped `object/write` demand, while `project/materialize` and the
  // member record's write are still demanded.
  const collided = await withFixture(async (runtime, exported) => {
    await runtime.images.putCodeArtifact(IMG, artifact(revisionId));
    const seen = observe(runtime, owner(
      write(memberRecord('code/root')),
      edge('dep'),
      read(revisionId),
      materialize('code-artifact', {representation: CL_SOURCE}),
    ));
    const {outcome, result} = await attempt(seen, edited(exported));
    return {outcome, created: result?.createdArtifactIds, writtenWithoutDemand: seen.writtenWithoutDemand(), written: seen.recordsWritten()};
  });
  assert.equal(collided.outcome, 'returned');
  assert.equal(collided.created.length, 1);
  assert.match(collided.created[0], /^root@[0-9a-f]{8}-[0-9a-f-]{27}$/);
  assert.deepEqual(collided.writtenWithoutDemand, collided.created);
  assert.deepEqual(collided.written, sorted([...collided.created, memberRecord('code/root')]));
});

test('records a bundle without an id mapping creates are stored at ids the import mints, under the demands on the Project and the member record', async () => {
  // Without `localIdToObjectId` the import mints a new id for every record of the bundle. The
  // caller's files do not select those ids, so no demand names them (ADR 0110). What the caller
  // does select is demanded: the member record that will point at the new root.
  const run = (extra, mapping = undefined) => withFixture(async (runtime, exported) => {
    const before = await runtime.images.listRecords(IMG);
    const victims = await recordsOf(runtime, VICTIMS);
    const seen = observe(runtime, owner(...extra));
    const files = forge(exported, ({payload, object}) => {
      payload.bundle.records[object].slots.label = textValue('written-by-the-caller');
      if (mapping) payload.localIdToObjectId = mapping(object);
      else delete payload.localIdToObjectId;
    });
    const {outcome, result} = await attempt(seen, files);
    const known = new Set(before.map((record) => record.id));
    const created = (await runtime.images.listRecords(IMG)).filter((record) => !known.has(record.id));
    assert.deepEqual(await recordsOf(runtime, VICTIMS), victims);
    assert.equal((await runtime.images.getObject(IMG, 'config')).slots.label.value, 'content-of-config');
    return {
      outcome,
      refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
      updated: result?.updatedMemberKeys ?? null,
      target: result?.descriptor.members.find((member) => member.key === CONFIG_MEMBER).target.objectId ?? null,
      created,
      seen,
    };
  });

  const refused = await run([]);
  assert.deepEqual(
    {outcome: refused.outcome, refusedAt: refused.refusedAt, created: refused.created, written: refused.seen.recordsWritten()},
    {outcome: 'AuthorityError', refusedAt: write(memberRecord(CONFIG_MEMBER)), created: [], written: []},
  );

  // Allocation alone is NOT creation authority: default host crypto without `project/materialize`
  // is refused with zero writes.
  const noMaterialize = await run([write(memberRecord(CONFIG_MEMBER))]);
  assert.deepEqual(
    {outcome: noMaterialize.outcome, refusedAt: noMaterialize.refusedAt, created: noMaterialize.created, written: noMaterialize.seen.recordsWritten()},
    {outcome: 'AuthorityError', refusedAt: materialize('object'), created: [], written: []},
  );
  const missingShape = await run([write(memberRecord(CONFIG_MEMBER)), materialize('object')]);
  assert.deepEqual(
    {outcome: missingShape.outcome, refusedAt: missingShape.refusedAt, created: missingShape.created, written: missingShape.seen.recordsWritten()},
    {outcome: 'AuthorityError', refusedAt: materialize('shape'), created: [], written: []},
  );

  const bundleMaterialize = [write(memberRecord(CONFIG_MEMBER)), materialize('object'), materialize('shape')];
  const imported = await run(bundleMaterialize);
  assert.deepEqual({outcome: imported.outcome, updated: imported.updated}, {outcome: 'returned', updated: [CONFIG_MEMBER]});
  const mintedIds = sorted(imported.created.map((record) => record.id));
  assert.deepEqual(imported.created.map((record) => record.kind).sort(), ['object', 'shape']);
  for (const id of mintedIds) assert.match(id, /^[0-9a-f]{8}-[0-9a-f-]{27}$/);
  assert.ok(mintedIds.includes(imported.target), 'the member points at the new root');
  assert.deepEqual(
    {
      written: imported.seen.recordsWritten(),
      writtenWithoutDemand: imported.seen.writtenWithoutDemand(),
      readWithoutDemand: imported.seen.readWithoutDemand(),
    },
    {
      written: sorted([...mintedIds, memberRecord(CONFIG_MEMBER)]),
      writtenWithoutDemand: mintedIds,
      // The Project's own storage, and the minted ids: RESOLVE reads each to find it free.
      readWithoutDemand: sorted([...SEEDED_STORAGE, ...mintedIds]),
    },
  );

  // The ids are fresh: the same files, imported again, are minted other ids.
  const again = await run(bundleMaterialize);
  assert.deepEqual(again.created.map((record) => record.id).filter((id) => mintedIds.includes(id)), []);

  // Nothing in the files decides a minted id. A mapping that names an id for one record only does
  // not map the bundle, so every record is minted an id and the named one is not touched.
  const steered = await run(bundleMaterialize, (object) => ({[object]: 'victim'}));
  assert.equal(steered.outcome, 'returned');
  assert.equal(steered.created.length, 2);
  for (const {id} of steered.created) assert.match(id, /^[0-9a-f]{8}-[0-9a-f-]{27}$/);
  assert.deepEqual(
    {victimRead: steered.seen.recordsRead().includes('victim'), writtenWithoutDemand: steered.seen.writtenWithoutDemand()},
    {victimRead: false, writtenWithoutDemand: sorted(steered.created.map((record) => record.id))},
  );
});

test('an id minted from a crypto the caller supplies is caller-selected: demanded to read and to write like an id in a file', async () => {
  // The exemption above holds for the installed default provider only. Whoever passes `crypto`
  // decides what `uuid()` returns, and so decides where the import creates its records.
  const run = (uuids, extra) => withFixture(async (runtime, exported) => {
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER)), ...extra));
    const files = unmapped(exported);
    let minted = 0;
    const crypto = {...createNodeCryptoProvider(), uuid: () => uuids[minted++ % uuids.length]};
    const {outcome} = await attempt(seen, files, {crypto});
    if (outcome !== 'returned') assert.deepEqual(await runtime.images.listRecords(IMG), before);
    return {
      outcome,
      refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
      read: seen.recordsRead().filter((id) => uuids.includes(id)),
      written: seen.recordsWritten(),
      writtenWithoutDemand: seen.writtenWithoutDemand(),
      readWithoutDemand: outcome === 'returned' ? seen.readWithoutDemand() : null,
    };
  });
  const refusedAt = (demand, readIds = []) => ({outcome: 'AuthorityError', refusedAt: demand, read: readIds, written: [], writtenWithoutDemand: [], readWithoutDemand: null});
  const FREE = ['free-a', 'free-b'];
  assert.deepEqual(
    {
      // An id another caller's record occupies, and ids nothing occupies: refused the same way,
      // before the Image service reads the id to find it free.
      occupied: await run(['victim'], []),
      free: await run(FREE, []),
      // Read on the ids does not admit creating records there.
      readOnly: await run(FREE, FREE.map(read)),
      // With read, write, and project/materialize on both, the import creates its two records at them.
      granted: await run(FREE, [...FREE.flatMap((id) => [read(id), write(id)]), materialize('object'), materialize('shape')]),
    },
    {
      occupied: refusedAt(read('victim')),
      free: refusedAt(read('free-a')),
      // The ids were demanded to read, and were then read to compare the planned edges.
      readOnly: refusedAt(write('free-a'), FREE),
      granted: {
        outcome: 'returned',
        refusedAt: null,
        read: FREE,
        written: sorted([...FREE, memberRecord(CONFIG_MEMBER)]),
        writtenWithoutDemand: [],
        readWithoutDemand: SEEDED_STORAGE,
      },
    },
  );

  // Trusted composition: a `crypto` that is passed is the caller's whatever it is, the installed
  // default provider's own object included. Its ids are random, and still demanded.
  await withFixture(async (runtime, exported) => {
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER)), materialize('object'), materialize('shape')));
    const {outcome} = await attempt(seen, unmapped(exported), {crypto: getDefaultCryptoProvider()});
    const refused = demandsOf(seen).at(-1);
    assert.deepEqual({outcome, operation: refused.operation, written: seen.recordsWritten()}, {outcome: 'AuthorityError', operation: OBJECT_READ_OPERATION, written: []});
    assert.ok(!before.some((record) => objectResource(IMG, record.id) === refused.resource), 'the refused id is a new one');
    assert.deepEqual(await runtime.images.listRecords(IMG), before);
  });

  // The `<id>@<uuid>` fallback goes through the same rule. A different CodeArtifact holds the
  // revision id of the caller's edit, so the import mints `root@<uuid>` from the supplied `crypto`.
  const revisionId = await revisionIdOfEditedRoot();
  const fallback = (uuid, extra, occupied = false) => withFixture(async (runtime, exported) => {
    await runtime.images.putCodeArtifact(IMG, artifact(revisionId));
    if (occupied) await runtime.images.putCodeArtifact(IMG, artifact(`root@${uuid}`));
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(
      write(memberRecord('code/root')),
      edge('dep'),
      read(revisionId),
      materialize('code-artifact', {representation: CL_SOURCE}),
      ...extra,
    ));
    const {outcome, result} = await attempt(seen, editedRoot(exported), {crypto: {...createNodeCryptoProvider(), uuid: () => uuid}});
    if (outcome !== 'returned') assert.deepEqual(await runtime.images.listRecords(IMG), before);
    return {
      outcome,
      refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
      read: outcome === 'returned' ? null : seen.recordsRead().includes(`root@${uuid}`),
      written: seen.recordsWritten(),
      writtenWithoutDemand: seen.writtenWithoutDemand(),
      created: result?.createdArtifactIds ?? null,
    };
  });
  const fallbackRefused = (id) => ({outcome: 'AuthorityError', refusedAt: read(id), read: false, written: [], writtenWithoutDemand: [], created: null});
  assert.deepEqual(
    {
      occupied: await fallback('taken', [], true),
      free: await fallback('chosen', []),
      granted: await fallback('chosen', [read('root@chosen'), write('root@chosen')]),
    },
    {
      occupied: fallbackRefused('root@taken'),
      free: fallbackRefused('root@chosen'),
      granted: {
        outcome: 'returned',
        refusedAt: null,
        read: null,
        written: sorted(['root@chosen', memberRecord('code/root')]),
        writtenWithoutDemand: [],
        created: ['root@chosen'],
      },
    },
  );
});

// --- Witnesses added after the review of the repair ---

test('a dependency a CodeArtifact member names outside the member is demanded to read before anything is stored', async () => {
  // The Image service reads every dependency of a CodeArtifact when it stores it. The caller's
  // new artifact `mine` names one by id; that id is the caller's choice, not a grant.
  const probe = (dependencyId, extra = []) => withFixture(async (runtime, exported) => {
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(
      read('mine'),
      write('mine'),
      read(memberRecord('code/extra')),
      write(memberRecord('code/extra')),
      materialize('code-artifact', {representation: CL_SOURCE}),
      materialize('object'),
      ...extra,
    ));
    const {outcome} = await attempt(seen, withArtifactMember(exported, 'mine', 'mine-src', [{role: 'component:x', artifactId: dependencyId}]));
    const mine = await runtime.images.getRecord(IMG, 'mine');
    return {
      outcome,
      refusedAt: outcome === 'AuthorityError' ? demandsOf(seen).at(-1) : null,
      read: seen.recordsRead().includes(dependencyId),
      written: seen.recordsWritten(),
      edge: mine?.dependencies[0].artifact.objectId ?? null,
      unchanged: mine ? null : assert.deepEqual(await runtime.images.listRecords(IMG), before) ?? true,
    };
  });
  const refusedAt = (id) => ({outcome: 'AuthorityError', refusedAt: read(id), read: false, written: [], edge: null, unchanged: true});
  assert.deepEqual(
    {
      // Another caller's CodeArtifact, an object that is not a CodeArtifact, an id with no record.
      artifact: await probe('secret'),
      object: await probe('victim'),
      noSuchId: await probe('no-such-artifact'),
    },
    {artifact: refusedAt('secret'), object: refusedAt('victim'), noSuchId: refusedAt('no-such-artifact')},
  );
  // `object/read` lets the caller learn what the dependency is. Naming it is a new edge to it,
  // which needs `object/edge-write` on it as well.
  assert.deepEqual(await probe('secret', [read('secret')]), {
    outcome: 'AuthorityError', refusedAt: edge('secret'), read: true, written: [], edge: null, unchanged: true,
  });
  assert.deepEqual(await probe('secret', [read('secret'), edge('secret')]), {
    outcome: 'returned',
    refusedAt: null,
    read: true,
    written: sorted(['mine', memberRecord('code/extra'), projectObjectId(PROJECT)]),
    edge: 'secret',
    unchanged: null,
  });
  const readable = await probe('victim', [read('victim'), edge('victim')]);
  assert.match(readable.outcome, /^TypeError: .*must reference a code-artifact/);
  assert.deepEqual({written: readable.written, unchanged: readable.unchanged}, {written: [], unchanged: true});

  // An origin an artifact is derived from is an edge and nothing more: the Image service does not
  // read it, so no `object/read` is demanded for it. The new edge needs `object/edge-write`.
  const derived = (extra) => withFixture(async (runtime, exported) => {
    const seen = observe(runtime, owner(
      read('mine'),
      write('mine'),
      read(memberRecord('code/extra')),
      write(memberRecord('code/extra')),
      materialize('code-artifact', {representation: CL_SOURCE}),
      materialize('object'),
      ...extra,
    ));
    const {outcome} = await attempt(seen, withArtifactMember(exported, 'mine', 'mine-src', [], {derivedFrom: ['victim']}));
    return {
      outcome,
      refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
      read: seen.recordsRead().includes('victim'),
      written: seen.recordsWritten().length,
      origin: (await runtime.images.getRecord(IMG, 'mine'))?.derivedFrom[0].objectId ?? null,
    };
  });
  assert.deepEqual(
    {without: await derived([]), withEdgeWrite: await derived([edge('victim')])},
    {
      without: {outcome: 'AuthorityError', refusedAt: edge('victim'), read: false, written: 0, origin: null},
      withEdgeWrite: {outcome: 'returned', refusedAt: null, read: false, written: 3, origin: 'victim'},
    },
  );
});

test('the authorized import refuses an Image service that cannot write, before any demand or read', async () => {
  await withFixture(async (runtime, exported) => {
    const seen = observe(runtime, PROJECT_OWNER);
    const readOnly = {
      getRecord: (...args) => seen.images.getRecord(...args),
      getObject: (...args) => seen.images.getObject(...args),
    };
    await assert.rejects(
      authorizedImportProjectFileProjection({require: seen.require, images: readOnly, imageId: IMG, files: {...exported.files}}),
      /requires an ImageService with getRecord, getObject, frontier, and publishRecordChangesAtFrontier/,
    );
    assert.deepEqual(seen.events, []);
  });
});

test('every record of one batch is demanded to write: a bundle creating three objects is refused when any one lacks the grant', async () => {
  const NEW = Object.freeze({pair: 'new-pair', 'zz-leaf': 'new-zz', 'aa-leaf': 'new-aa'});
  const run = (ungranted) => withFixture(async (runtime) => {
    await addPairMember(runtime.images);
    const exported = await exportProjectFileProjection({images: runtime.images, imageId: IMG, projectId: PROJECT});
    const before = await runtime.images.listRecords(IMG);
    const files = forge(exported, ({payload, localIdOf}) => {
      payload.bundle.records[localIdOf('zz-leaf')].slots.label = textValue('written-by-the-caller');
      for (const [from, to] of Object.entries(NEW)) payload.localIdToObjectId[localIdOf(from)] = to;
    }, 'data/pair');
    const seen = observe(runtime, owner(
      ...['pair', 'pair-shape', 'zz-leaf', 'aa-leaf', ...Object.values(NEW)].map(read),
      ...Object.values(NEW).filter((id) => id !== ungranted).map(write),
      write(memberRecord('data/pair')),
      // The new objects name two existing Shapes.
      edge('config-shape'), edge('pair-shape'),
      materialize('object'),
    ));
    const {outcome} = await attempt(seen, files);
    const batches = seen.events
      .filter((event) => event.kind === 'call' && event.method === 'publishRecordChangesAtFrontier')
      .map((event) => sorted(event.ids));
    if (outcome !== 'returned') assert.deepEqual(await runtime.images.listRecords(IMG), before);
    return {
      outcome,
      refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
      batches,
      written: seen.recordsWritten(),
      undemanded: outcome === 'returned' ? {read: seen.readWithoutDemand(), written: seen.writtenWithoutDemand()} : null,
    };
  });
  // With every grant the three objects and the member update commit in ONE atomic publication.
  assert.deepEqual(await run(null), {
    outcome: 'returned',
    refusedAt: null,
    batches: [sorted([...Object.values(NEW), memberRecord('data/pair')])],
    written: sorted([...Object.values(NEW), memberRecord('data/pair')]),
    undemanded: {read: sorted([...SEEDED_STORAGE, memberRecord('data/pair')]), written: []},
  });
  for (const ungranted of Object.values(NEW)) {
    assert.deepEqual(
      await run(ungranted),
      {outcome: 'AuthorityError', refusedAt: write(ungranted), batches: [], written: [], undemanded: null},
      `without object/write on ${ungranted}`,
    );
  }
});

test('an import into an empty Image demands object/write on each record of the Project representation it creates', async () => {
  const members = ['code/root', CONFIG_MEMBER].map(memberRecord);
  const everything = owner(
    ...REPRESENTATION.map(write),
    ...members.flatMap((id) => [read(id), write(id)]),
    materialize('shape'),
    materialize('object'),
    materialize('code-artifact', {representation: CL_SOURCE}),
  );
  const run = (grants) => withFixture(async (_, exported) => {
    const runtime = await createRuntime({backend: {mode: 'mock'}});
    try {
      await runtime.images.createImage({id: IMG});
      const seen = observe(runtime, grants);
      const {outcome} = await attempt(seen, {...exported.files});
      return {
        outcome,
        refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
        written: seen.recordsWritten(),
        writtenWithoutDemand: seen.writtenWithoutDemand(),
        readWithoutDemand: seen.readWithoutDemand(),
        stored: sorted((await runtime.images.listRecords(IMG)).map((record) => record.id)),
      };
    } finally {
      await runtime.close();
    }
  });
  const all = sorted([...REPRESENTATION, ...OWN_RECORDS, ...members, projectObjectId(PROJECT)]);
  assert.deepEqual(await run(everything), {
    outcome: 'returned',
    refusedAt: null,
    written: all,
    writtenWithoutDemand: [],
    // The representation records are read with no demand of their own, and nothing else is.
    readWithoutDemand: sorted(REPRESENTATION),
    stored: all,
  });
  for (const id of REPRESENTATION) {
    const without = everything.filter((grant) => grant.operation !== OBJECT_WRITE_OPERATION || grant.resource !== write(id).resource);
    const {outcome, refusedAt, written, stored} = await run(without);
    assert.deepEqual(
      {outcome, refusedAt, written, stored},
      {outcome: 'AuthorityError', refusedAt: write(id), written: [], stored: []},
      `without object/write on ${id}`,
    );
  }
});

test('the member record id of a key the Project does not link is demanded to read before it is read', async () => {
  // `project/app/member/k` is the member record of key `k` of the caller's Project `app`, and it
  // is also the object of a Project named `app/member/k`. A key names an id; it grants nothing.
  const probe = ({key, role = 'source', others = async () => {}}) => withFixture(async (runtime, exported) => {
    await others(runtime.images);
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(read('mine'), write('mine')));
    const {outcome} = await attempt(seen, withArtifactMember(exported, 'mine', 'mine-src', [], {key, role}));
    assert.deepEqual(await runtime.images.listRecords(IMG), before);
    return {outcome, refusedAt: demandsOf(seen).at(-1), read: seen.recordsRead().includes(`project/${PROJECT}/member/${key}`), written: seen.recordsWritten()};
  });
  const refusedAt = (key) => ({outcome: 'AuthorityError', refusedAt: read(memberRecord(key)), read: false, written: []});
  const keyRefused = {
    outcome: 'ProjectFileProjectionError: Project file projection import refused: the member key x/member/y cannot be imported, '
      + 'because the record id it derives could be a member record of another Project',
    // Refused from the manifest, before any demand.
    refusedAt: undefined,
    read: false,
    written: [],
  };
  const otherProject = (images) => images.putObject(IMG, {
    id: memberRecord('k'),
    shape: objectRef(IMG, 'victim-shape'),
    slots: {secret: textValue('theirs')},
  });
  const otherMember = (images) => images.putObject(IMG, {
    id: `project/${PROJECT}/member/x/member/y`,
    shape: objectRef(IMG, 'victim-shape'),
    slots: {secret: textValue('theirs')},
  });
  assert.deepEqual(
    {
      // Whether another Project's object sits at the id.
      free: await probe({key: 'k'}),
      taken: await probe({key: 'k', others: otherProject}),
      // Whether a guess at the role of another Project's member is right. The key `x/member/y`
      // derives the id of that Project's member record, so it is refused as a key, the same way
      // for both guesses, and nothing is demanded or read.
      rightRole: await probe({key: 'x/member/y', role: 'source', others: otherMember}),
      wrongRole: await probe({key: 'x/member/y', role: 'test', others: otherMember}),
    },
    {free: refusedAt('k'), taken: refusedAt('k'), rightRole: keyRefused, wrongRole: keyRefused},
  );
});

test('a bundle record cannot make the import read a record outside the bundle: a raw reference or an external is refused unread', async () => {
  // A record of a bundle names its Shape, and whatever its slots hold, by a local id of the same
  // bundle. The ids those local ids map to are demanded as one round, or minted. The two other
  // ways to name a record, here or in another Image, are refused before what they name is read.
  const ELSEWHERE = 'elsewhere';
  const probe = (change) => withFixture(async (runtime, exported) => {
    await runtime.images.createImage({id: ELSEWHERE});
    await runtime.images.putShape(ELSEWHERE, {id: 'victim-shape', slots: [{id: 'label', name: 'label'}]});
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER)), materialize('object'), materialize('shape')));
    const {outcome} = await attempt(seen, forge(exported, change));
    assert.deepEqual(await runtime.images.listRecords(IMG), before);
    return {
      outcome: outcome.replace(/ at .*$/, '').replace(/ for .*$/, ''),
      read: seen.recordsRead().filter((id) => VICTIMS.includes(id)),
      elsewhere: seen.events.filter((event) => event.kind === 'backend' && String(event.collection).includes(ELSEWHERE)).length,
      written: seen.recordsWritten(),
    };
  });
  const external = (imageId) => ({payload, object}) => {
    payload.bundle.externals = {e0: {pinned: false, imageId, objectId: 'victim-shape'}};
    payload.bundle.records[object].slots.label = {kind: 'external-ref', externalKey: 'e0'};
  };
  const smuggled = {outcome: 'TypeError: raw source ref smuggled into portable material', read: [], elsewhere: 0, written: []};
  const unbound = {outcome: 'GraphBundleImportError: missing external binding', read: [], elsewhere: 0, written: []};
  assert.deepEqual(
    {
      shapeHere: await probe(({payload, object}) => { payload.bundle.records[object].shape = objectRef(IMG, 'victim-shape'); }),
      shapeElsewhere: await probe(({payload, object}) => { payload.bundle.records[object].shape = objectRef(ELSEWHERE, 'victim-shape'); }),
      slotHere: await probe(({payload, object}) => { payload.bundle.records[object].slots.label = objectRef(IMG, 'victim'); }),
      externalHere: await probe(external(IMG)),
      externalElsewhere: await probe(external(ELSEWHERE)),
    },
    {shapeHere: smuggled, shapeElsewhere: smuggled, slotHere: smuggled, externalHere: unbound, externalElsewhere: unbound},
  );
});

test('an import that changes a role, removes a member and names a namespace reads only the Project storage without a demand', async () => {
  // The member record of the changed role is rewritten at its current version, and the Project
  // object loses one member and gains a namespace. The namespace is a new edge to `victim`:
  // `victim` is not read, and `object/edge-write` on it is demanded.
  const run = (extra) => withFixture(async (runtime, exported) => {
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER)), ...extra));
    const manifest = JSON.parse(exported.files[exported.manifestPath]);
    manifest.members = manifest.members.filter((member) => member.key === CONFIG_MEMBER).map((member) => ({...member, role: 'data'}));
    manifest.namespaceObjectId = 'victim';
    const {outcome, result} = await attempt(seen, {...exported.files, [exported.manifestPath]: JSON.stringify(manifest)});
    if (outcome !== 'returned') assert.deepEqual(await runtime.images.listRecords(IMG), before);
    return {
      outcome,
      refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
      updated: result?.updatedMemberKeys ?? null,
      removed: result?.removedMemberKeys ?? null,
      role: result?.descriptor.members.map((member) => member.role) ?? null,
      namespace: (await runtime.images.getObject(IMG, projectObjectId(PROJECT))).slots['project-namespace'].objectId,
      written: seen.recordsWritten(),
      writtenWithoutDemand: seen.writtenWithoutDemand(),
      readWithoutDemand: outcome === 'returned' ? seen.readWithoutDemand() : null,
      victimRead: seen.recordsRead().includes('victim'),
    };
  });
  assert.deepEqual(
    {without: await run([]), withEdgeWrite: await run([edge('victim')])},
    {
      without: {
        outcome: 'AuthorityError',
        refusedAt: edge('victim'),
        updated: null,
        removed: null,
        role: null,
        namespace: 'lagrange-project/none/v1',
        written: [],
        writtenWithoutDemand: [],
        readWithoutDemand: null,
        victimRead: false,
      },
      withEdgeWrite: {
        outcome: 'returned',
        refusedAt: null,
        updated: [CONFIG_MEMBER],
        removed: ['code/root'],
        role: ['data'],
        namespace: 'victim',
        written: sorted([memberRecord(CONFIG_MEMBER), projectObjectId(PROJECT)]),
        writtenWithoutDemand: [],
        readWithoutDemand: SEEDED_STORAGE,
        victimRead: false,
      },
    },
  );
});

// --- Witnesses added after the verification of the corrections ---

test('controls: with the grants on the records the files name, the same files reach those records', async () => {
  // The refusals above are refusals of authority only if the operation otherwise gets there. Each
  // case is the files of a refused witness, run by a caller that also holds the grants it lacked.
  const run = (files, extra) => withFixture(async (runtime, exported) => {
    const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER)), ...extra));
    const {outcome, result} = await attempt(seen, files(exported));
    return {outcome, result, seen, runtime, record: (id) => runtime.images.getRecord(IMG, id)};
  });
  const both = (...ids) => ids.flatMap((id) => [read(id), write(id)]);

  for (const victimId of [projectObjectId(OTHER_PROJECT), 'victim']) {
    // The object now names the Shape `config-shape`, and the member now names the object.
    const overwritten = await run((exported) => relabelledAt(exported, victimId), [...both(victimId), edge(victimId), edge('config-shape')]);
    assert.equal(overwritten.outcome, 'returned', victimId);
    assert.ok(overwritten.seen.recordsWritten().includes(victimId), `${victimId} is written`);
  }

  const planted = await run(
    (exported) => relabelledAt(exported, 'planted', 'planted-shape'),
    [...both('planted', 'planted-shape'), materialize('object'), materialize('shape')],
  );
  assert.deepEqual(
    {outcome: planted.outcome, written: planted.seen.recordsWritten()},
    {outcome: 'returned', written: sorted(['planted', 'planted-shape', memberRecord(CONFIG_MEMBER)])},
  );

  const extraMember = [...both(memberRecord('code/extra')), materialize('object')];
  const created = await run(
    (exported) => withArtifactMember(exported, 'planted-art', 'planted'),
    [...both('planted-art'), ...extraMember, materialize('code-artifact', {representation: CL_SOURCE})],
  );
  assert.deepEqual({outcome: created.outcome, created: created.result?.createdArtifactIds}, {outcome: 'returned', created: ['planted-art']});

  // The new member names the existing `secret`.
  const rightGuess = await run((exported) => withArtifactMember(exported, 'secret', 'content-of-secret'), [read('secret'), edge('secret'), ...extraMember]);
  assert.deepEqual({outcome: rightGuess.outcome, reused: rightGuess.result?.reusedArtifactIds.includes('secret')}, {outcome: 'returned', reused: true});

  const noSuchId = await run(
    (exported) => withArtifactMember(exported, 'no-such-artifact', 'anything'),
    [...both('no-such-artifact'), ...extraMember, materialize('code-artifact', {representation: CL_SOURCE})],
  );
  assert.deepEqual({outcome: noSuchId.outcome, created: noSuchId.result?.createdArtifactIds}, {outcome: 'returned', created: ['no-such-artifact']});

  // With `object/read` on the Shape the import gets as far as comparing its layout with the file's.
  const shapeLayout = await run((exported) => relabelledAt(exported, 'config', 'victim-shape'), [read('victim-shape')]);
  assert.match(shapeLayout.outcome, /^RecordConflictError: shape img\/victim-shape already exists and differs/);
  assert.deepEqual(shapeLayout.seen.recordsWritten(), []);

  // A new member key whose member record id is free.
  const newKey = await run(
    (exported) => withArtifactMember(exported, 'mine', 'mine-src', [], {key: 'k'}),
    [...both('mine'), ...both(memberRecord('k')), materialize('object'), materialize('code-artifact', {representation: CL_SOURCE})],
  );
  assert.deepEqual({outcome: newKey.outcome, added: newKey.result?.addedMemberKeys}, {outcome: 'returned', added: ['k']});
});

test("a file cannot select a record of the Project's own representation as a destination", async () => {
  // A caller's files select member targets and their closures. Mapping a bundle record onto the
  // Project object would let the file write its indexed part, which later imports read as the
  // Project's member records with no demand. The caller here holds every grant, so each refusal
  // is the rule and not a missing grant.
  const everything = (...ids) => ids.flatMap((id) => [read(id), write(id)]);
  const run = (files, grants, extra = {}) => withFixture(async (runtime, exported) => {
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER)), ...grants));
    const {outcome} = await attempt(seen, files(exported), extra);
    if (outcome !== 'returned') assert.deepEqual(await runtime.images.listRecords(IMG), before);
    return {outcome, written: seen.recordsWritten(), writtenWithoutDemand: seen.writtenWithoutDemand()};
  });
  const refused = (id) => ({
    outcome: `ProjectFileProjectionError: Project file projection import refused: a file selects ${IMG}/${id} as a destination, and that is a record of the Project's own representation`,
    written: [],
    writtenWithoutDemand: [],
  });
  const reservedRefused = {
    outcome: 'TypeError: file projection import record id must be an unnamespaced opaque identifier (must not contain "/" or start with "~")',
    written: [],
    writtenWithoutDemand: [],
  };
  const mappedTo = (id) => (exported) => relabelledAt(exported, id);
  const NONE = 'lagrange-project/none/v1';
  assert.deepEqual(
    {
      // Control: the same edit mapped onto an id that is not the Project's is admitted.
      control: await run(mappedTo('planted'), [...everything('planted'), edge('config-shape'), materialize('object')]),
      projectObject: await run(mappedTo(projectObjectId(PROJECT)), []),
      linkedMember: await run(mappedTo(memberRecord('code/root')), everything(memberRecord('code/root'))),
      // A member record the stored Project links whose key the manifest no longer names.
      linkedMemberBeingRemoved: await run(
        (exported) => forge(exported, ({manifest, payload, object}) => {
          manifest.members = manifest.members.filter((member) => member.key === CONFIG_MEMBER);
          payload.bundle.records[object].slots.label = textValue('written-by-the-caller');
          payload.localIdToObjectId[object] = memberRecord('code/root');
        }),
        everything(memberRecord('code/root')),
      ),
      representation: await run(mappedTo(NONE), everything(NONE)),
      // An artifact id that is the member record id its own key derives.
      derivedMember: await run(
        (exported) => withArtifactMember(exported, memberRecord('k'), 'planted', [], {key: 'k'}),
        everything(memberRecord('k')),
      ),
      // An id a supplied `crypto` yields.
      supplied: await run(unmapped, [], {crypto: {...createNodeCryptoProvider(), uuid: () => projectObjectId(PROJECT)}}),
    },
    {
      control: {outcome: 'returned', written: sorted(['planted', memberRecord(CONFIG_MEMBER)]), writtenWithoutDemand: []},
      projectObject: refused(projectObjectId(PROJECT)),
      linkedMember: refused(memberRecord('code/root')),
      linkedMemberBeingRemoved: refused(memberRecord('code/root')),
      representation: refused(NONE),
      derivedMember: refused(memberRecord('k')),
      // Under bead lagrange-images-0pw6, the canonical allocator refuses reserved `/` ids statically.
      supplied: reservedRefused,
    },
  );
});

test('a member whose closure reaches the representation records still imports: an identical record there is not written', async () => {
  // A subproject member targets another Project's object, whose closure holds the representation
  // Shapes and the "none" marker. The bundle maps those records to their own ids. The file does
  // not change them, so the import writes nothing there and needs no `object/write` on them.
  await withFixture(async (runtime) => {
    const {images} = runtime;
    const SUB = 'sub';
    await createProject({images, imageId: IMG, projectId: SUB, name: 'sub'});
    await addProjectMember({images, imageId: IMG, projectId: SUB, key: 'data/victim', role: 'source', target: objectRef(IMG, 'victim')});
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'sub/sub', role: 'subproject', target: objectRef(IMG, projectObjectId(SUB))});
    const exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});
    const subRecords = [projectObjectId(SUB), projectMemberObjectId(SUB, 'data/victim'), 'victim'];
    const marker = await images.getRecord(IMG, 'lagrange-project/none/v1');

    const files = forge(exported, ({payload, localIdOf}) => {
      payload.bundle.records[localIdOf('victim')].slots.secret = textValue('written-by-the-caller');
    }, 'sub/sub');
    const seen = observe(runtime, owner(
      ...[...subRecords, 'victim-shape', ...REPRESENTATION].map(read),
      ...subRecords.map(write),
    ));
    const {outcome, result} = await attempt(seen, files);
    assert.equal(outcome, 'returned');
    assert.deepEqual(
      {updated: result.updatedMemberKeys, written: seen.recordsWritten(), writtenWithoutDemand: seen.writtenWithoutDemand()},
      {updated: ['sub/sub'], written: sorted(subRecords), writtenWithoutDemand: []},
    );
    assert.equal((await images.getObject(IMG, 'victim')).slots.secret.value, 'written-by-the-caller');
    assert.deepEqual(await images.getRecord(IMG, 'lagrange-project/none/v1'), marker);
  });
});

test('a default-allocated id that is already in use refuses the import before any write, and says nothing of the occupant', async () => {
  // The installed default provider is stubbed, as the host's own composition, to return two known
  // UUIDs. The exemption of a default-allocated id from the demands rests on what happens here.
  const IDS = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'];
  const installed = getDefaultCryptoProvider();
  const run = (occupied) => withFixture(async (runtime, exported) => {
    if (occupied) await runtime.images.putObject(IMG, {id: IDS[1], shape: objectRef(IMG, 'victim-shape'), slots: {secret: textValue('occupant')}});
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER)), materialize('object'), materialize('shape')));
    let allocated = 0;
    setDefaultCryptoProvider({...installed, uuid: () => IDS[allocated++ % IDS.length]});
    let attempted;
    try {
      attempted = await attempt(seen, unmapped(exported));
    } finally {
      setDefaultCryptoProvider(installed);
    }
    const after = await runtime.images.listRecords(IMG);
    return {outcome: attempted.outcome, written: seen.recordsWritten(), unchanged: JSON.stringify(after) === JSON.stringify(before)};
  });
  assert.deepEqual(
    {free: await run(false), occupied: await run(true)},
    {
      // Control: the stubbed provider's ids are where the import creates its records.
      free: {outcome: 'returned', written: sorted([...IDS, memberRecord(CONFIG_MEMBER)]), unchanged: false},
      occupied: {
        outcome: 'OwnerAllocationCollisionError: owner-allocated record identity collided with an existing record',
        written: [],
        unchanged: true,
      },
    },
  );
});

// --- Edge authority and creation (owner decisions of 2026-12-12, ADR 0110) ---

test('the edges of the Project representation are not demanded, and a file cannot point one of them at another record', async () => {
  // The import adds the member `code/extra`. It writes the Project object, which gains a link to
  // the new member record, and the new member record, which names the member Shape. Those are
  // the working-state owner's edges. Every reference a file can set is tried below.
  const extraMember = [
    read(memberRecord('code/extra')),
    write(memberRecord('code/extra')),
    materialize('object'),
    materialize('code-artifact', {representation: CL_SOURCE}),
  ];
  const run = (artifactId, change, extra = []) => withFixture(async (runtime, exported) => {
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(read(artifactId), write(artifactId), ...extraMember, ...extra));
    const files = withArtifactMember(exported, artifactId, `content-of-${artifactId}`);
    const manifest = JSON.parse(files[exported.manifestPath]);
    change(manifest);
    const {outcome} = await attempt(seen, {...files, [exported.manifestPath]: JSON.stringify(manifest)});
    if (outcome !== 'returned') assert.deepEqual(await runtime.images.listRecords(IMG), before);
    const project = await runtime.images.getObject(IMG, projectObjectId(PROJECT));
    const member = await runtime.images.getObject(IMG, memberRecord('code/extra'));
    return {
      outcome,
      edgeDemands: edgeDemandsOf(seen),
      projectShape: project.shape.objectId,
      namespace: project.slots['project-namespace'].objectId,
      links: project.indexed.map((reference) => reference.objectId),
      memberShape: member?.shape.objectId ?? null,
    };
  });
  const seededLinks = [memberRecord('code/root'), memberRecord(CONFIG_MEMBER)];
  const imported = {
    outcome: 'returned',
    edgeDemands: [],
    projectShape: PROJECT_SHAPE_ID,
    namespace: 'lagrange-project/none/v1',
    links: [...seededLinks, memberRecord('code/extra')],
    memberShape: PROJECT_MEMBER_SHAPE_ID,
  };
  const refused = (demand) => ({...imported, outcome: 'AuthorityError', edgeDemands: [demand], links: seededLinks, memberShape: null});

  // The exemption: the new link, the member record's Shape and the "none" marker are not demanded.
  // The member's target `mine` is a record this import creates.
  assert.deepEqual(await run('mine', () => {}), imported);

  // A Project created in an Image that already holds the representation records: its object
  // names the Project Shape and the "none" marker, two existing records, with no edge demand.
  const fresh = await withFixture(async (runtime, exported) => {
    const manifest = JSON.parse(exported.files[exported.manifestPath]);
    Object.assign(manifest, {projectId: 'fresh', name: 'fresh', members: []});
    const id = projectObjectId('fresh');
    const seen = observe(runtime, [read(id), write(id), materialize('object', {}, 'fresh')]);
    const {outcome} = await attempt(seen, {[exported.manifestPath]: JSON.stringify(manifest)});
    const project = await runtime.images.getObject(IMG, id);
    return {
      outcome,
      edgeDemands: edgeDemandsOf(seen),
      projectShape: project?.shape.objectId ?? null,
      namespace: project?.slots['project-namespace'].objectId ?? null,
    };
  });
  assert.deepEqual(fresh, {outcome: 'returned', edgeDemands: [], projectShape: PROJECT_SHAPE_ID, namespace: 'lagrange-project/none/v1'});

  // The Project object's namespace is the file's choice. Pointed at an arbitrary record, at a
  // representation record, or at one of the Project's own member records, it is demanded: the
  // only namespace that is not is the "none" marker.
  for (const target of ['victim', PROJECT_MEMBER_SHAPE_ID, memberRecord(CONFIG_MEMBER)]) {
    const namespace = (manifest) => {
      manifest.namespaceObjectId = target;
    };
    assert.deepEqual(await run('mine', namespace), refused(edge(target)), `namespace ${target}, no grant`);
    assert.deepEqual(await run('mine', namespace, [edge(target)]), {...imported, edgeDemands: [edge(target)], namespace: target}, `namespace ${target}, granted`);
  }
  // A member record's target is the file's choice, and an existing record there is demanded.
  assert.deepEqual(await run('secret', () => {}), refused(edge('secret')));
  assert.deepEqual(await run('secret', () => {}, [edge('secret')]), {...imported, edgeDemands: [edge('secret')]});

  // The links of the Project object are the member record ids its manifest keys derive, and the
  // Shapes are the owner's: a manifest that names others changes nothing.
  assert.deepEqual(
    await run('mine', (manifest) => {
      manifest.shape = objectRef(IMG, 'victim-shape');
      manifest.indexed = [objectRef(IMG, 'victim')];
      manifest.members.at(-1).shape = objectRef(IMG, 'victim-shape');
      manifest.members.at(-1).memberObjectId = 'victim';
    }),
    imported,
  );

  // The exemption belongs to the member records the working-state owner writes for this
  // Project's keys. A subproject member's bundle holds the other Project's member record; mapped
  // to an id of the caller's choosing, even one spelled like a member record id of this Project,
  // it is a new object that names the member Shape, and that edge is demanded like any other.
  const FORGED = memberRecord('forged');
  const forged = (extra) => withFixture(async (runtime) => {
    const {images} = runtime;
    const SUB = 'sub';
    await createProject({images, imageId: IMG, projectId: SUB, name: 'sub'});
    await addProjectMember({images, imageId: IMG, projectId: SUB, key: 'data/victim', role: 'source', target: objectRef(IMG, 'victim')});
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'sub/sub', role: 'subproject', target: objectRef(IMG, projectObjectId(SUB))});
    const exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});
    const subRecords = [projectObjectId(SUB), projectMemberObjectId(SUB, 'data/victim'), 'victim'];
    const before = await images.listRecords(IMG);
    const files = forge(exported, ({payload, localIdOf}) => {
      payload.bundle.records[localIdOf('victim')].slots.secret = textValue('written-by-the-caller');
      payload.localIdToObjectId[localIdOf(projectMemberObjectId(SUB, 'data/victim'))] = FORGED;
    }, 'sub/sub');
    const seen = observe(runtime, owner(
      ...[...subRecords, 'victim-shape', FORGED, ...REPRESENTATION].map(read),
      ...[...subRecords, FORGED].map(write),
      materialize('object'),
      ...extra,
    ));
    const {outcome} = await attempt(seen, files);
    if (outcome !== 'returned') assert.deepEqual(await images.listRecords(IMG), before);
    return {outcome, edgeDemands: edgeDemandsOf(seen), shape: (await images.getObject(IMG, FORGED))?.shape.objectId ?? null};
  });
  assert.deepEqual(
    {without: await forged([edge('victim')]), granted: await forged([edge('victim'), edge(PROJECT_MEMBER_SHAPE_ID)])},
    {
      without: {outcome: 'AuthorityError', edgeDemands: [edge(PROJECT_MEMBER_SHAPE_ID)], shape: null},
      granted: {outcome: 'returned', edgeDemands: [edge(PROJECT_MEMBER_SHAPE_ID), edge('victim')], shape: PROJECT_MEMBER_SHAPE_ID},
    },
  );
});

test('a reference a file moves to another existing record is a changed edge; a rewrite that keeps its references demands none', async () => {
  // `pair` holds `left -> zz-leaf` and `right -> aa-leaf`.
  const run = (change, extra = []) => withFixture(async (runtime) => {
    await addPairMember(runtime.images);
    const exported = await exportProjectFileProjection({images: runtime.images, imageId: IMG, projectId: PROJECT});
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(
      ...['pair', 'pair-shape', 'zz-leaf', 'aa-leaf'].flatMap((id) => [read(id), write(id)]),
      write(memberRecord('data/pair')),
      ...extra,
    ));
    const {outcome} = await attempt(seen, forge(exported, change, 'data/pair'));
    if (outcome !== 'returned') assert.deepEqual(await runtime.images.listRecords(IMG), before);
    const pair = await runtime.images.getObject(IMG, 'pair');
    return {
      outcome,
      edgeDemands: edgeDemandsOf(seen),
      written: seen.recordsWritten(),
      left: pair.slots.left.objectId,
      right: pair.slots.right.objectId,
    };
  });
  const relabel = ({payload, localIdOf}) => {
    payload.bundle.records[localIdOf('zz-leaf')].slots.label = textValue('written-by-the-caller');
  };
  const swap = ({payload, localIdOf}) => {
    const {slots} = payload.bundle.records[localIdOf('pair')];
    [slots.left, slots.right] = [slots.right, slots.left];
  };
  const all = ['aa-leaf', 'pair', 'zz-leaf'];
  assert.deepEqual(
    {
      kept: await run(relabel),
      swapped: await run(swap),
      swappedWithOne: await run(swap, [edge('aa-leaf')]),
      swappedGranted: await run(swap, [edge('aa-leaf'), edge('zz-leaf')]),
    },
    {
      // The member's three records are rewritten with the references they had: `pair` keeps its
      // Shape and both leaves where they were, each leaf its Shape. Nothing is demanded.
      kept: {outcome: 'returned', edgeDemands: [], written: all, left: 'zz-leaf', right: 'aa-leaf'},
      // Both references moved: each target is demanded, in canonical order, before any write.
      swapped: {outcome: 'AuthorityError', edgeDemands: [edge('aa-leaf')], written: [], left: 'zz-leaf', right: 'aa-leaf'},
      swappedWithOne: {outcome: 'AuthorityError', edgeDemands: [edge('aa-leaf'), edge('zz-leaf')], written: [], left: 'zz-leaf', right: 'aa-leaf'},
      swappedGranted: {outcome: 'returned', edgeDemands: [edge('aa-leaf'), edge('zz-leaf')], written: all, left: 'aa-leaf', right: 'zz-leaf'},
    },
  );
});

// Every method of the runtime's services that evaluate, compile or dispatch code, tapped on the
// service objects themselves.
const EVALUATORS = Object.freeze(['executor', 'invocations', 'compilation', 'codeExecutors', 'codeCompilers', 'groupCompilers', 'dispatchers', 'foreignRuntimes', 'toolchains']);
function tapEvaluators(runtime) {
  const calls = [];
  for (const name of EVALUATORS) {
    const service = runtime[name];
    const methods = new Map();
    for (let holder = service; holder && holder !== Object.prototype; holder = Object.getPrototypeOf(holder)) {
      for (const key of Object.getOwnPropertyNames(holder)) {
        const {value} = Object.getOwnPropertyDescriptor(holder, key);
        if (key !== 'constructor' && typeof value === 'function' && !methods.has(key)) methods.set(key, value);
      }
    }
    for (const [key, method] of methods) {
      Object.defineProperty(service, key, {
        configurable: true,
        writable: true,
        value(...args) {
          calls.push(`${name}.${key}`);
          return method.apply(this, args);
        },
      });
    }
  }
  return calls;
}

test('the import stores executable definitions and evaluates none: no Block is entered and nothing is compiled', async () => {
  // A member whose closure holds a Block and its CodeArtifact, exported from one Image.
  const source = await createRuntime({backend: {mode: 'mock'}});
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = source;
    await images.createImage({id: IMG});
    await images.putCodeArtifact(IMG, {
      id: 'add-code',
      representation: NEUTRAL_EXPRESSION_V0,
      content: textValue(JSON.stringify({
        parameters: 2,
        body: {op: 'integer-add', left: {op: 'argument', index: 0}, right: {op: 'argument', index: 1}},
      })),
    });
    await images.putBlock(IMG, {id: 'add', code: objectRef(IMG, 'add-code'), environment: null});
    await images.putShape(IMG, {id: 'holder-shape', slots: [{id: 'run', name: 'run'}]});
    await images.putObject(IMG, {id: 'holder', shape: objectRef(IMG, 'holder-shape'), slots: {run: objectRef(IMG, 'add')}});
    await createProject({images, imageId: IMG, projectId: PROJECT, name: 'app'});
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'data/holder', role: 'source', target: objectRef(IMG, 'holder')});
    const exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});

    // Imported into an empty Image of a second runtime, whose evaluating services are tapped.
    await runtime.images.createImage({id: IMG});
    const calls = tapEvaluators(runtime);
    const member = memberRecord('data/holder');
    const seen = observe(runtime, owner(
      ...REPRESENTATION.map(write),
      read(member),
      write(member),
      materialize('block'),
      materialize('code-artifact', {representation: NEUTRAL_EXPRESSION_V0}),
      materialize('object'),
      materialize('shape'),
    ));
    const {outcome} = await attempt(seen, {...exported.files});
    const stored = await runtime.images.listRecords(IMG);
    const block = stored.find((record) => record.kind === 'block');
    const executeDemands = demandsOf(seen).filter((demand) => (
      demand.operation === BLOCK_EXECUTE_OPERATION
      || demand.operation === PROJECT_TEST_EXECUTE_OPERATION
      || demand.operation === COMMON_LISP_PROGRAM_EXECUTE_OPERATION
    ));
    assert.deepEqual(executeDemands, [], 'inert Block and CodeArtifact materialization demands zero execute authority');
    assert.deepEqual(
      {outcome, kinds: sorted(stored.map((record) => record.kind)), evaluated: [...calls]},
      {
        outcome: 'returned',
        kinds: ['block', 'code-artifact', 'object', 'object', 'object', 'object', 'shape', 'shape', 'shape', 'shape'],
        evaluated: [],
      },
    );

    // Control: the Block the import stored runs through the executor, and the tap sees it.
    const activation = await runtime.invocations.invokeBlock(objectRef(IMG, block.id), [integerValue(20), integerValue(22)]);
    assert.deepEqual(await runtime.executor.execute(activation), integerValue(42));
    assert.ok(calls.includes('invocations.invokeBlock') && calls.includes('executor.execute'), `tapped: ${calls.join(' ')}`);
    assert.ok(calls.some((call) => call.startsWith('codeExecutors.')), `tapped: ${calls.join(' ')}`);
  } finally {
    await runtime.close();
    await source.close();
  }
});

// --- Witnesses for the second verification (reviewer probes e1, e2, e5, e6, e7, e8) ---

const local = (localId) => ({kind: 'local-ref', localId});
const bundleFile = (records, localIdToObjectId, root = 'r0') => JSON.stringify({
  bundle: {format: 'lagrange-graph-bundle/v1', roots: {root}, records, externals: {}},
  ...(localIdToObjectId ? {localIdToObjectId} : {}),
});
// The exported files with one more graph-bundle member.
const withBundleMember = (files, manifestPath, {key, targetObjectId, entryPath, bundle}) => {
  const manifest = JSON.parse(files[manifestPath]);
  manifest.members.push({key, role: 'source', projectionKind: 'graph-bundle', targetObjectId, entryPath});
  return {...files, [entryPath]: bundle, [manifestPath]: JSON.stringify(manifest)};
};
const TWO_WRITES = (id) => `ProjectFileProjectionError: Project file projection import refused: two writes of this import select ${IMG}/${id}, and they are not one identical object`;

test('two writes of one import at one id: the second is refused in RESOLVE, so it cannot hide the edges of the first', async () => {
  // A CodeArtifact member `mine`, derived from `victim`. Alone it needs `object/edge-write` on
  // `victim`. A later member maps an object onto the same id `mine`.
  const SHAPE = {kind: 'shape', slots: [{id: 'label', name: 'label'}]};
  const artifactAlone = (exported) => withArtifactMember(exported, 'mine', 'mine-src', [], {derivedFrom: ['victim']});
  const thenAnObject = (exported) => withBundleMember(artifactAlone(exported), exported.manifestPath, {
    key: 'data/second',
    targetObjectId: 'mine',
    entryPath: 'second.json',
    bundle: bundleFile({r0: {kind: 'object', shape: local('r1'), behavior: null, slots: {label: textValue('x')}}, r1: SHAPE}, {r0: 'mine', r1: 'config-shape'}),
  });
  const run = (files, extra) => withFixture(async (runtime, exported) => {
    const before = await runtime.images.listRecords(IMG);
    const seen = observe(runtime, owner(
      read('mine'), write('mine'), edge('config-shape'),
      ...['code/extra', 'data/second'].map(memberRecord).flatMap((id) => [read(id), write(id)]),
      materialize('code-artifact', {representation: CL_SOURCE}),
      materialize('object'),
      ...extra,
    ));
    const {outcome} = await attempt(seen, files(exported));
    const mine = await runtime.images.getRecord(IMG, 'mine');
    return {
      outcome,
      refusedAt: outcome === 'AuthorityError' ? demandsOf(seen).at(-1) : null,
      written: seen.recordsWritten(),
      mine: mine ? `${mine.kind} derived from ${mine.derivedFrom.map((reference) => reference.objectId).join()}` : null,
      unchanged: JSON.stringify(await runtime.images.listRecords(IMG)) === JSON.stringify(before),
    };
  });
  assert.deepEqual(
    {
      alone: await run(artifactAlone, []),
      aloneGranted: await run(artifactAlone, [edge('victim')]),
      thenAnObject: await run(thenAnObject, []),
      thenAnObjectGranted: await run(thenAnObject, [edge('victim')]),
    },
    {
      // Controls: the artifact alone is refused at the edge, and imports with the grant.
      alone: {outcome: 'AuthorityError', refusedAt: edge('victim'), written: [], mine: null, unchanged: true},
      aloneGranted: {outcome: 'returned', refusedAt: null, written: sorted(['mine', memberRecord('code/extra'), projectObjectId(PROJECT)]), mine: 'code-artifact derived from victim', unchanged: false},
      // The second write at `mine` is refused before any write, with or without the grant.
      thenAnObject: {outcome: TWO_WRITES('mine'), refusedAt: null, written: [], mine: null, unchanged: true},
      thenAnObjectGranted: {outcome: TWO_WRITES('mine'), refusedAt: null, written: [], mine: null, unchanged: true},
    },
  );

  // Two members whose closures share a record. `data/aa` targets `aa-leaf`; `data/pair` reaches it
  // too. Both files are edited, so both members write `aa-leaf`.
  const shared = (labelInPair) => withFixture(async (runtime) => {
    const {images} = runtime;
    await addPairMember(images);
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'data/aa', role: 'source', target: objectRef(IMG, 'aa-leaf')});
    const exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});
    const before = await images.listRecords(IMG);
    const relabel = (key, labels) => (files) => forge({...exported, files}, ({payload, localIdOf}) => {
      for (const [id, label] of Object.entries(labels)) payload.bundle.records[localIdOf(id)].slots.label = textValue(label);
    }, key);
    const files = relabel('data/pair', {'aa-leaf': labelInPair, 'zz-leaf': 'zz-edited'})(relabel('data/aa', {'aa-leaf': 'aa-edited'})(exported.files));
    const seen = observe(runtime, owner(...['pair', 'pair-shape', 'zz-leaf', 'aa-leaf'].flatMap((id) => [read(id), write(id)])));
    const {outcome} = await attempt(seen, files);
    return {
      outcome,
      writesOfShared: seen.mutations().filter((call) => call.endsWith('/aa-leaf')),
      written: seen.recordsWritten(),
      labels: await Promise.all(['aa-leaf', 'zz-leaf'].map(async (id) => (await images.getObject(IMG, id)).slots.label.value)),
      unchanged: JSON.stringify(await images.listRecords(IMG)) === JSON.stringify(before),
    };
  });
  assert.deepEqual(
    {same: await shared('aa-edited'), different: await shared('aa-other')},
    {
      // Control: the two files agree. The identical second write is dropped, and the import works.
      same: {outcome: 'returned', writesOfShared: [`publishRecordChangesAtFrontier ${IMG}/aa-leaf`], written: ['aa-leaf', 'pair', 'zz-leaf'], labels: ['aa-edited', 'zz-edited'], unchanged: false},
      // The two files give the record different contents: refused, nothing written.
      different: {outcome: TWO_WRITES('aa-leaf'), writesOfShared: [], written: [], labels: ['content-of-aa-leaf', 'content-of-zz-leaf'], unchanged: true},
    },
  );
});

test('a reference moved to another structural position of the same record is a new edge', async () => {
  // The stored object `x2` holds `victim-shape` in its slot `peer` and has no behavior. The file
  // makes `peer` a text and names `victim-shape` as the behavior. A flat list of the record's
  // references has `victim-shape` in the same place before and after.
  const TWO = {kind: 'shape', slots: [{id: 'label', name: 'label'}, {id: 'peer', name: 'peer'}]};
  const VICTIM_SHAPE = {kind: 'shape', slots: [{id: 'secret', name: 'secret'}]};
  const run = (peer, extra) => withFixture(async (runtime, exported) => {
    const {images} = runtime;
    await images.putShape(IMG, {id: 'two-shape', slots: TWO.slots});
    await images.putObject(IMG, {id: 'x2', shape: objectRef(IMG, 'two-shape'), slots: {label: textValue('l'), peer}});
    const before = await images.listRecords(IMG);
    const files = withBundleMember(exported.files, exported.manifestPath, {
      key: 'data/x2',
      targetObjectId: 'x2',
      entryPath: 'x2.json',
      bundle: bundleFile(
        {r0: {kind: 'object', shape: local('r1'), behavior: local('r2'), slots: {label: textValue('l'), peer: textValue('gone')}}, r1: TWO, r2: VICTIM_SHAPE},
        {r0: 'x2', r1: 'two-shape', r2: 'victim-shape'},
      ),
    });
    const seen = observe(runtime, owner(
      read('x2'), write('x2'), read('two-shape'), read('victim-shape'), edge('x2'),
      read(memberRecord('data/x2')), write(memberRecord('data/x2')),
      materialize('object'),
      ...extra,
    ));
    const {outcome} = await attempt(seen, files);
    if (outcome !== 'returned') assert.deepEqual(await images.listRecords(IMG), before);
    return {
      outcome,
      refusedAt: outcome === 'AuthorityError' ? demandsOf(seen).at(-1) : null,
      behavior: (await images.getObject(IMG, 'x2')).behavior?.objectId ?? null,
    };
  });
  const refused = {outcome: 'AuthorityError', refusedAt: edge('victim-shape'), behavior: null};
  assert.deepEqual(
    {
      noEdgeBefore: await run(textValue('none'), []),
      movedFromSlot: await run(objectRef(IMG, 'victim-shape'), []),
      movedFromSlotGranted: await run(objectRef(IMG, 'victim-shape'), [edge('victim-shape')]),
    },
    {
      noEdgeBefore: refused,
      movedFromSlot: refused,
      // Control: with the grant the behavior is stored.
      movedFromSlotGranted: {outcome: 'returned', refusedAt: null, behavior: 'victim-shape'},
    },
  );
});

test('a member key whose record id could be another Project\'s is not added, and a record planted in the indexed part earns no exemption', async () => {
  // Another Project id containing `/member/` and an ambiguous key `x/member/y` are both refused
  // by `working-state.js` (`ij3q`); a crafted manifest key `x/member/y` whose derived id would
  // be `project/app/member/x/member/y` is refused from the manifest before any demand.
  const THEIRS = 'app/member/x';
  const V = `project/${PROJECT}/member/x/member/y`;
  assert.throws(() => projectObjectId(THEIRS), /must not contain "\/member\/"/);
  assert.throws(() => projectMemberObjectId(THEIRS, 'y'), /must not be ambiguous around "\/member\/"/);
  // The working-state owner's predicate: the derived id splits into a Project id and a key in
  // exactly one way.
  assert.deepEqual(
    [['app', 'k'], ['app', 'code/root'], ['app', 'x/members/y'], ['app', 'x/member/y'], [THEIRS, 'y'], ['app/member', 'k'], ['app', 'member/k'], ['app', '/member/k']]
      .map(([projectId, key]) => projectMemberKeyIsUnambiguous(projectId, key)),
    [true, true, true, false, false, false, false, false],
  );
  const KEY_REFUSED = 'ProjectFileProjectionError: Project file projection import refused: the member key x/member/y cannot be imported, '
    + 'because the record id it derives could be a member record of another Project';
  const NONE = 'lagrange-project/none/v1';
  const run = ({key = null, namespace = null, victim = true}, extra) => withFixture(async (runtime, exported) => {
    const {images} = runtime;
    if (victim) {
      await images.putObject(IMG, {id: V, shape: objectRef(IMG, 'victim-shape'), slots: {secret: textValue('theirs')}});
    }
    const before = await images.listRecords(IMG);
    const files = key ? withArtifactMember(exported, 'secret', 'content-of-secret', [], {key}) : {...exported.files};
    const manifest = JSON.parse(files[exported.manifestPath]);
    if (namespace) manifest.namespaceObjectId = namespace;
    const seen = observe(runtime, owner(read('secret'), ...extra));
    const {outcome} = await attempt(seen, {...files, [exported.manifestPath]: JSON.stringify(manifest)});
    const project = await images.getObject(IMG, projectObjectId(PROJECT));
    return {
      outcome,
      refusedAt: outcome === 'AuthorityError' ? demandsOf(seen).at(-1) : null,
      demands: demandsOf(seen).length > 0,
      read: seen.recordsRead().includes(V),
      namespace: project.slots['project-namespace'].objectId,
      linked: key ? project.indexed.some((reference) => reference.objectId === `project/${PROJECT}/member/${key}`) : null,
      unchanged: JSON.stringify(await images.listRecords(IMG)) === JSON.stringify(before),
    };
  });
  const everyGrant = [read(V), write(V), edge(V), edge('secret')];
  const keyRefused = {outcome: KEY_REFUSED, refusedAt: null, demands: false, read: false, namespace: NONE, linked: false, unchanged: true};
  const OK_KEY = 'x/members/y';
  assert.deepEqual(
    {
      namespaceOnly: await run({namespace: V}, [read(V)]),
      withTheKey: await run({key: 'x/member/y', namespace: V}, [read(V)]),
      withTheKeyAndEveryGrant: await run({key: 'x/member/y', namespace: V}, everyGrant),
      keyAlone: await run({key: 'x/member/y'}, everyGrant),
      keyAloneNoOtherProject: await run({key: 'x/member/y', victim: false}, everyGrant),
      anotherKey: await run({key: OK_KEY}, [read(memberRecord(OK_KEY)), write(memberRecord(OK_KEY)), edge('secret'), materialize('object')]),
    },
    {
      // Control: a namespace naming that record needs `object/edge-write` on it.
      namespaceOnly: {outcome: 'AuthorityError', refusedAt: edge(V), demands: true, read: false, namespace: NONE, linked: null, unchanged: true},
      // Naming the key as well does not make the record this Project's: the key is refused, from
      // the caller's input alone, before any demand, whatever is stored and whatever the grants.
      withTheKey: keyRefused,
      withTheKeyAndEveryGrant: keyRefused,
      keyAlone: keyRefused,
      keyAloneNoOtherProject: keyRefused,
      // Control: the same member under a key whose id can only be this Project's is added.
      anotherKey: {outcome: 'returned', refusedAt: null, demands: true, read: false, namespace: NONE, linked: true, unchanged: false},
    },
  );

  // `addProjectMember` itself refuses an ambiguous key under `ij3q`, and a crafted manifest
  // carrying one is refused before any demand or read.
  await withFixture(async (runtime, exported) => {
    const {images} = runtime;
    await assert.rejects(
      addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'x/member/y', role: 'source', target: objectRef(IMG, 'config')}),
      /must not be ambiguous around "\/member\/"/,
    );
    const seen = observe(runtime, PROJECT_OWNER);
    const {outcome} = await attempt(seen, withArtifactMember(exported, 'mine', 'mine', [], {key: 'x/member/y'}));
    assert.deepEqual(
      {outcome, demands: demandsOf(seen).length, written: seen.recordsWritten()},
      {outcome: KEY_REFUSED, demands: 0, written: []},
    );
  });

  // A reference planted in the stored Project object's indexed part by another seam (bead
  // `lagrange-images-ij3q`): the other Project's member record. `working-state.js` confines
  // indexed reads before reading the planted record, so the import refuses with zero reads of
  // `PLANTED` and zero writes. On an uncorrupted Project, naming `PLANTED` as namespace still
  // demands `object/edge-write`.
  const PLANTED = projectMemberObjectId(OTHER_PROJECT, 'code/secret');
  const planted = (corruptIndexed, extra) => withFixture(async (runtime, exported) => {
    const {images} = runtime;
    if (corruptIndexed) {
      const project = await images.getObject(IMG, projectObjectId(PROJECT));
      await images.putObject(IMG, {
        id: project.id, shape: project.shape, behavior: null, slots: project.slots,
        indexed: [...project.indexed, objectRef(IMG, PLANTED)], metadata: project.metadata,
      }, {expectedVersion: project._version});
    }
    const manifest = JSON.parse(exported.files[exported.manifestPath]);
    manifest.namespaceObjectId = PLANTED;
    const seen = observe(runtime, owner(...extra));
    const {outcome} = await attempt(seen, {...exported.files, [exported.manifestPath]: JSON.stringify(manifest)});
    return {
      outcome,
      refusedAt: outcome === 'AuthorityError' ? demandsOf(seen).at(-1) : null,
      readPlanted: seen.recordsRead().includes(PLANTED),
      written: seen.recordsWritten(),
      namespace: (await images.getObject(IMG, projectObjectId(PROJECT))).slots['project-namespace'].objectId,
    };
  });
  assert.deepEqual(
    {
      corruptedProject: await planted(true, [edge(PLANTED)]),
      without: await planted(false, []),
      granted: await planted(false, [edge(PLANTED)]),
    },
    {
      corruptedProject: {
        outcome: `TypeError: durable Project ${PROJECT} indexed linkage contains a non-member or foreign reference`,
        refusedAt: null,
        readPlanted: false,
        written: [],
        namespace: NONE,
      },
      without: {outcome: 'AuthorityError', refusedAt: edge(PLANTED), readPlanted: false, written: [], namespace: NONE},
      granted: {outcome: 'returned', refusedAt: null, readPlanted: false, written: [projectObjectId(PROJECT)], namespace: PLANTED},
    },
  );

});

test('a destination id from a supplied crypto is demanded when it is minted, and a destination of the Project\'s own is refused from the id alone', async () => {
  // The supplied `crypto` yields the member record id the manifest key `zz` derives, then the id
  // of an existing Shape. The caller holds no grant on the first. Whatever sits there, the
  // import must end the same way and must not read it.
  const ZZ = memberRecord('zz');
  const occupant = (label) => async (images) => {
    await images.putObject(IMG, {id: ZZ, shape: objectRef(IMG, 'config-shape'), slots: {label: textValue(label)}});
  };
  const run = (seedOccupant, extra) => withFixture(async (runtime, exported) => {
    if (seedOccupant) await seedOccupant(runtime.images);
    const before = await runtime.images.listRecords(IMG);
    const files = unmapped({...exported, files: withArtifactMember(exported, 'art-zz', 'zz', [], {key: 'zz'})});
    const uuids = [ZZ, 'config-shape'];
    let minted = 0;
    const seen = observe(runtime, owner(write(memberRecord(CONFIG_MEMBER)), ...extra));
    const {outcome} = await attempt(seen, files, {crypto: {...createNodeCryptoProvider(), uuid: () => uuids[minted++ % uuids.length]}});
    assert.deepEqual(await runtime.images.listRecords(IMG), before);
    return {
      outcome,
      refusedAt: outcome === 'AuthorityError' ? demandsOf(seen).at(-1) : null,
      read: seen.recordsRead().includes(ZZ),
      written: seen.recordsWritten(),
    };
  });
  // What the unmapped bundle would store there is an object of `config-shape` with this label.
  const variants = {sameAsTheFile: occupant('written-by-the-caller'), different: occupant('SECRET'), nothingThere: null};
  const outcomes = async (extra) => Object.fromEntries(await Promise.all(
    Object.entries(variants).map(async ([name, seedOccupant]) => [name, await run(seedOccupant, extra)]),
  ));
  const each = (expected) => Object.fromEntries(Object.keys(variants).map((name) => [name, expected]));
  // Under bead lagrange-images-0pw6, the canonical allocator statically refuses any reserved `/`
  // or `~` id (such as `project/app/member/zz`) BEFORE any demand or storage read, regardless of
  // what sits at that id or what grants are held.
  const reservedRefused = {
    outcome: 'TypeError: file projection import record id must be an unnamespaced opaque identifier (must not contain "/" or start with "~")',
    refusedAt: null,
    read: false,
    written: [],
  };
  assert.deepEqual(await outcomes([]), each(reservedRefused));
  assert.deepEqual(await outcomes([read(ZZ), read('config-shape')]), each(reservedRefused));
});

test('a default-allocated id taken between RESOLVE and APPLY refuses the import atomically with zero partial writes and zero id/occupant leakage', async () => {
  const IDS = ['00000000-0000-4000-8000-00000000000a', '00000000-0000-4000-8000-00000000000b'];
  const installed = getDefaultCryptoProvider();
  const revisionId = await revisionIdOfEditedRoot();
  // The import plans a revision of `root`, its member retarget, and the two owner-allocated
  // records of the unmapped bundle — ALL committed in ONE atomic `publishRecordChangesAtFrontier`.
  const run = (mode) => withFixture(async (runtime, exported) => {
    const files = unmapped({...exported, files: editedRoot(exported)});
    const seen = observe(runtime, owner(
      write(memberRecord('code/root')),
      write(memberRecord(CONFIG_MEMBER)),
      edge('dep'),
      read(revisionId),
      write(revisionId),
      materialize('code-artifact', {representation: CL_SOURCE}),
      materialize('object'),
      materialize('shape'),
    ));
    let raced = false;
    const images = new Proxy(seen.images, {
      get(target, property) {
        if (property !== 'publishRecordChangesAtFrontier' || mode === 'control') return target[property];
        return async (...args) => {
          if (!raced) {
            raced = true;
            if (mode === 'frontier-race') {
              await runtime.images.putObject(IMG, {id: IDS[1], shape: objectRef(IMG, 'victim-shape'), slots: {secret: textValue('occupant')}});
            } else if (mode === 'in-tx-version-conflict') {
              throw new VersionConflictError({
                collection: `image:${IMG}:objects`,
                key: IDS[1],
                expectedVersion: 0,
                actualVersion: 9,
              });
            }
          }
          return await target.publishRecordChangesAtFrontier(...args);
        };
      },
    });
    let allocated = 0;
    setDefaultCryptoProvider({...installed, uuid: () => IDS[allocated++ % IDS.length]});
    let attempted;
    try {
      attempted = await attempt({...seen, images}, files);
    } finally {
      setDefaultCryptoProvider(installed);
    }
    const occupantRecord = await runtime.images.getRecord(IMG, IDS[1]);
    return {
      outcomeName: attempted.error ? attempted.error.name : 'returned',
      leaksId: attempted.outcome.includes(IDS[1]),
      cause: attempted.error?.cause === undefined ? null : String(attempted.error.cause),
      stored: await Promise.all([revisionId, ...IDS].map(async (id) => Boolean(await runtime.images.getRecord(IMG, id)))),
      occupant: occupantRecord?.slots.secret?.value ?? null,
      rootMemberTarget: (await runtime.images.getObject(IMG, memberRecord('code/root'))).slots['project-member-target'].objectId,
    };
  });
  assert.deepEqual(
    {
      control: await run('control'),
      frontierRace: await run('frontier-race'),
      inTxVersionConflict: await run('in-tx-version-conflict'),
    },
    {
      control: {
        outcomeName: 'returned',
        leaksId: false,
        cause: null,
        stored: [true, true, true],
        occupant: null,
        rootMemberTarget: revisionId,
      },
      // Another writer committed to `IMG` between RESOLVE and APPLY: frontier binding atomically
      // rejects the ENTIRE publication with StreamRevisionConflictError — ZERO partial writes
      // (neither `revisionId` nor `code/root` member retarget landed) and zero id/occupant leak.
      frontierRace: {
        outcomeName: 'StreamRevisionConflictError',
        leaksId: false,
        cause: null,
        stored: [false, false, true],
        occupant: 'occupant',
        rootMemberTarget: 'root',
      },
      // An owner-allocated VersionConflictError from `publishRecordChangesAtFrontier` translates
      // statically to OwnerAllocationCollisionError (zero leaked id/version/cause, zero writes).
      inTxVersionConflict: {
        outcomeName: 'OwnerAllocationCollisionError',
        leaksId: false,
        cause: null,
        stored: [false, false, false],
        occupant: null,
        rootMemberTarget: 'root',
      },
    },
  );
});

test('the edges of a Block and of a LexicalEnvironment to existing records are demanded', async () => {
  // A bundle with a Block, its CodeArtifact, its LexicalEnvironment, that environment's parent
  // and an object one of its bindings holds. Bundles with such records are imported at minted
  // ids. A supplied `crypto` yields the ids of four existing records for the CodeArtifact, the
  // environment, the parent and the bound object, so the Block and the environment name existing records.
  const source = await createRuntime({backend: {mode: 'mock'}});
  let exported;
  try {
    const {images} = source;
    await images.createImage({id: IMG});
    await images.putCodeArtifact(IMG, {id: 'code', representation: NEUTRAL_EXPRESSION_V0, content: textValue(JSON.stringify({parameters: 0, body: {op: 'literal', value: integerValue(1)}}))});
    await images.putCodeArtifact(IMG, {id: 'code2', representation: NEUTRAL_EXPRESSION_V0, content: textValue(JSON.stringify({parameters: 0, body: {op: 'literal', value: integerValue(2)}}))});
    await images.putShape(IMG, {id: 'bound-shape', slots: [{id: 'label', name: 'label'}]});
    await images.putObject(IMG, {id: 'bound', shape: objectRef(IMG, 'bound-shape'), slots: {label: textValue('bound')}});
    await images.putLexicalEnvironment(IMG, {id: 'parent', bindings: {}});
    await images.putLexicalEnvironment(IMG, {id: 'env', parent: objectRef(IMG, 'parent'), bindings: {'binding-x': {name: 'x', value: objectRef(IMG, 'bound')}}});
    await images.putLexicalEnvironment(IMG, {id: 'env2', bindings: {}});
    await images.putBlock(IMG, {id: 'block', code: objectRef(IMG, 'code'), environment: objectRef(IMG, 'env2')});
    await images.putBlock(IMG, {id: 'block2', code: objectRef(IMG, 'code2'), environment: objectRef(IMG, 'env')});
    await images.putShape(IMG, {id: 'holder-shape', slots: [{id: 'run', name: 'run'}, {id: 'run2', name: 'run2'}]});
    await images.putObject(IMG, {id: 'holder', shape: objectRef(IMG, 'holder-shape'), slots: {run: objectRef(IMG, 'block'), run2: objectRef(IMG, 'block2')}});
    await createProject({images, imageId: IMG, projectId: PROJECT, name: 'app'});
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'data/holder', role: 'source', target: objectRef(IMG, 'holder')});
    exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});
  } finally {
    await source.close();
  }
  const sourceManifest = JSON.parse(exported.files[exported.manifestPath]);
  const holder = sourceManifest.members.find((member) => member.key === 'data/holder');
  const payload = JSON.parse(exported.files[holder.entryPath]);
  // The ids the import mints, in the bundle owner's order of local ids.
  const EXISTING = {code: 'ex-code', env2: 'ex-env', parent: 'ex-parent', bound: 'ex-bound'};
  const localIds = Object.keys(payload.bundle.records).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const minted = localIds.map((localId) => EXISTING[payload.localIdToObjectId[localId]] ?? `new-${payload.localIdToObjectId[localId]}`);

  const run = (extra) => withFixture(async (runtime, own) => {
    const {images} = runtime;
    await images.putCodeArtifact(IMG, artifact('ex-code'));
    await images.putLexicalEnvironment(IMG, {id: 'ex-parent', bindings: {}});
    await images.putLexicalEnvironment(IMG, {id: 'ex-env', bindings: {}});
    await images.putObject(IMG, {id: 'ex-bound', shape: objectRef(IMG, 'config-shape'), slots: {label: textValue('existing')}});
    const before = await images.listRecords(IMG);
    const files = withBundleMember(own.files, own.manifestPath, {key: 'data/holder', targetObjectId: 'holder', entryPath: 'holder.json', bundle: JSON.stringify({bundle: payload.bundle})});
    const member = memberRecord('data/holder');
    const seen = observe(runtime, owner(
      read(member),
      write(member),
      ...minted.flatMap((id) => [read(id), write(id)]),
      materialize('block'),
      materialize('code-artifact', {representation: NEUTRAL_EXPRESSION_V0}),
      materialize('lexical-environment'),
      materialize('object'),
      materialize('shape'),
      ...extra,
    ));
    let next = 0;
    const {outcome} = await attempt(seen, files, {crypto: {...createNodeCryptoProvider(), uuid: () => minted[next++]}});
    assert.deepEqual(await images.listRecords(IMG), before);
    return {
      outcome: outcome.split(':')[0],
      refusedAt: outcome === 'AuthorityError' ? demandsOf(seen).at(-1) : null,
      edgeDemands: edgeDemandsOf(seen),
      reachedTheWrite: seen.mutations().some((call) => call.startsWith('publishRecordChangesAtFrontier ')),
    };
  });
  const targets = Object.values(EXISTING).sort();
  const results = {none: await run([]), all: await run(targets.map(edge))};
  for (const missing of targets) {
    results[`without ${missing}`] = await run(targets.filter((id) => id !== missing).map(edge));
  }
  assert.deepEqual(results, {
    none: {outcome: 'AuthorityError', refusedAt: edge(targets[0]), edgeDemands: [edge(targets[0])], reachedTheWrite: false},
    // Control: with the four grants every edge demand passes and the import goes on to its
    // write, which the Image service refuses because the supplied ids are taken. Those ids are
    // the caller's choice, so that conflict is reported as it is.
    all: {outcome: 'VersionConflictError', refusedAt: null, edgeDemands: targets.map(edge), reachedTheWrite: true},
    // The Block's code and environment, the environment's parent and the binding's value are each demanded.
    ...Object.fromEntries(targets.map((missing) => [`without ${missing}`, {
      outcome: 'AuthorityError',
      refusedAt: edge(missing),
      edgeDemands: targets.slice(0, targets.indexOf(missing) + 1).map(edge),
      reachedTheWrite: false,
    }])),
  });
});

test('a default-allocated lexical-environment id taken between RESOLVE and APPLY by another kind or an incompatible environment refuses without leaking id or occupant', async () => {
  // Build a bundle containing a Block, its CodeArtifact, its LexicalEnvironment (with a binding)
  // and a holder Object, exported from a source Image.
  const source = await createRuntime({backend: {mode: 'mock'}});
  let exported;
  try {
    const {images} = source;
    await images.createImage({id: IMG});
    await images.putCodeArtifact(IMG, {
      id: 'code',
      representation: NEUTRAL_EXPRESSION_V0,
      content: textValue(JSON.stringify({parameters: 0, body: {op: 'literal', value: integerValue(1)}})),
    });
    await images.putLexicalEnvironment(IMG, {id: 'env', bindings: {'b-x': {name: 'x', value: integerValue(1)}}});
    await images.putBlock(IMG, {id: 'block', code: objectRef(IMG, 'code'), environment: objectRef(IMG, 'env')});
    await images.putShape(IMG, {id: 'holder-shape', slots: [{id: 'run', name: 'run'}]});
    await images.putObject(IMG, {id: 'holder', shape: objectRef(IMG, 'holder-shape'), slots: {run: objectRef(IMG, 'block')}});
    await createProject({images, imageId: IMG, projectId: PROJECT, name: 'app'});
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'data/holder', role: 'source', target: objectRef(IMG, 'holder')});
    exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});
  } finally {
    await source.close();
  }
  const sourceManifest = JSON.parse(exported.files[exported.manifestPath]);
  const holder = sourceManifest.members.find((member) => member.key === 'data/holder');
  const payload = JSON.parse(exported.files[holder.entryPath]);
  const localIds = Object.keys(payload.bundle.records).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const allocatedIds = localIds.map((localId, index) => `00000000-0000-4000-8000-00000000010${index}`);
  const envId = allocatedIds[localIds.findIndex((localId) => payload.localIdToObjectId[localId] === 'env')];
  assert.ok(envId, 'allocated id for lexical-environment exists');

  const installed = getDefaultCryptoProvider();
  const run = (raceOccupant) => withFixture(async (runtime, own) => {
    const files = withBundleMember(own.files, own.manifestPath, {
      key: 'data/holder',
      targetObjectId: 'holder',
      entryPath: 'holder.json',
      bundle: JSON.stringify({bundle: payload.bundle}),
    });
    const member = memberRecord('data/holder');
    const seen = observe(runtime, owner(
      read(member),
      write(member),
      materialize('block'),
      materialize('code-artifact', {representation: NEUTRAL_EXPRESSION_V0}),
      materialize('lexical-environment'),
      materialize('object'),
      materialize('shape'),
    ));
    let raced = false;
    const images = new Proxy(seen.images, {
      get(target, property) {
        if (property !== 'publishRecordChangesAtFrontier' || !raceOccupant) return target[property];
        return async (...args) => {
          if (!raced) {
            raced = true;
            await raceOccupant(runtime.images);
          }
          return await target.publishRecordChangesAtFrontier(...args);
        };
      },
    });
    let next = 0;
    setDefaultCryptoProvider({...installed, uuid: () => allocatedIds[next++ % allocatedIds.length]});
    let attempted;
    try {
      attempted = await attempt({...seen, images}, files);
    } finally {
      setDefaultCryptoProvider(installed);
    }
    const storedEnv = await runtime.images.getRecord(IMG, envId);
    return {
      outcomeName: attempted.error ? attempted.error.name : 'returned',
      cause: attempted.error?.cause === undefined ? null : String(attempted.error.cause),
      leaksId: attempted.outcome.includes(envId),
      occupantKind: storedEnv?.kind ?? null,
    };
  });

  const expectedRefusal = {
    outcomeName: 'StreamRevisionConflictError',
    cause: null,
    leaksId: false,
  };
  assert.deepEqual(
    {
      control: await run(null),
      occupiedByOtherKind: await run((images) => images.putObject(IMG, {
        id: envId, shape: objectRef(IMG, 'victim-shape'), slots: {secret: textValue('occupant')},
      })),
      occupiedByIncompatibleEnv: await run((images) => images.putLexicalEnvironment(IMG, {
        id: envId, bindings: {'other-binding': {name: 'secret-binding', value: integerValue(9)}},
      })),
    },
    {
      control: {outcomeName: 'returned', cause: null, leaksId: false, occupantKind: 'lexical-environment'},
      occupiedByOtherKind: {...expectedRefusal, occupantKind: 'object'},
      occupiedByIncompatibleEnv: {...expectedRefusal, occupantKind: 'lexical-environment'},
    },
  );
});

// --- Witnesses for Steps 2 & 3 (project/materialize + atomic publishRecordChangesAtFrontier) ---

test('project/materialize is demanded per distinct (kind, representation?) before APPLY: omitting any single kind or CodeArtifact representation refuses with zero writes', async () => {
  // Build a bundle holding a Shape, Object, LexicalEnvironment, Block, and neutral-expression/v0
  // CodeArtifact, plus a separate common-lisp/source-v0 CodeArtifact member.
  const source = await createRuntime({backend: {mode: 'mock'}});
  let blockBundlePayload;
  try {
    const {images} = source;
    await images.createImage({id: IMG});
    await images.putCodeArtifact(IMG, {
      id: 'fn-code',
      representation: NEUTRAL_EXPRESSION_V0,
      content: textValue(JSON.stringify({parameters: 0, body: {op: 'literal', value: integerValue(7)}})),
    });
    await images.putLexicalEnvironment(IMG, {id: 'fn-env', bindings: {'b-1': {name: 'x', value: integerValue(1)}}});
    await images.putBlock(IMG, {id: 'fn-block', code: objectRef(IMG, 'fn-code'), environment: objectRef(IMG, 'fn-env')});
    await images.putShape(IMG, {id: 'holder-shape', slots: [{id: 'fn', name: 'fn'}]});
    await images.putObject(IMG, {id: 'holder', shape: objectRef(IMG, 'holder-shape'), slots: {fn: objectRef(IMG, 'fn-block')}});
    await createProject({images, imageId: IMG, projectId: PROJECT, name: 'app'});
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'data/holder', role: 'source', target: objectRef(IMG, 'holder')});
    const exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});
    const manifest = JSON.parse(exported.files[exported.manifestPath]);
    const holder = manifest.members.find((m) => m.key === 'data/holder');
    blockBundlePayload = JSON.parse(exported.files[holder.entryPath]);
  } finally {
    await source.close();
  }

  const ALL_MAT = [
    ['block', materialize('block')],
    ['code-artifact:cl', materialize('code-artifact', {representation: CL_SOURCE})],
    ['code-artifact:neutral', materialize('code-artifact', {representation: NEUTRAL_EXPRESSION_V0})],
    ['lexical-environment', materialize('lexical-environment')],
    ['object', materialize('object')],
    ['shape', materialize('shape')],
  ];

  const run = (omitLabel) => withFixture(async (runtime, exported) => {
    const beforeFrontier = await runtime.images.frontier(IMG);
    const beforeRecords = await runtime.images.listRecords(IMG);
    const withArt = withArtifactMember(exported, 'extra-cl', '(+ 1 2)', [], {key: 'code/extra'});
    const files = withBundleMember(withArt, exported.manifestPath, {
      key: 'data/holder',
      targetObjectId: 'holder',
      entryPath: 'holder.json',
      bundle: JSON.stringify({bundle: blockBundlePayload.bundle}),
    });
    const extraMembers = ['code/extra', 'data/holder'].map(memberRecord);
    const matGrants = ALL_MAT.filter(([label]) => label !== omitLabel).map(([, g]) => g);
    const seen = observe(runtime, owner(
      read('extra-cl'), write('extra-cl'),
      ...extraMembers.flatMap((id) => [read(id), write(id)]),
      ...matGrants,
    ));
    const {outcome} = await attempt(seen, files);
    const afterFrontier = await runtime.images.frontier(IMG);
    if (outcome !== 'returned') {
      assert.equal(afterFrontier, beforeFrontier, `omitting ${omitLabel} must not advance frontier`);
      assert.deepEqual(await runtime.images.listRecords(IMG), beforeRecords);
    }
    return {
      outcome,
      refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
      materializeDemands: demandsOf(seen).filter((d) => d.operation === PROJECT_MATERIALIZE_OPERATION),
      writtenCount: seen.recordsWritten().length,
    };
  });

  // Positive control: holding every distinct (kind, representation?) succeeds atomically.
  const control = await run(null);
  assert.equal(control.outcome, 'returned');
  assert.deepEqual(control.materializeDemands, ALL_MAT.map(([, g]) => g));
  assert.ok(control.writtenCount > 0);

  // Removing ANY single kind or CodeArtifact representation refuses with AuthorityError and zero writes.
  for (const [label, expectedGrant] of ALL_MAT) {
    const refused = await run(label);
    assert.deepEqual(
      {outcome: refused.outcome, refusedAt: refused.refusedAt, writtenCount: refused.writtenCount},
      {outcome: 'AuthorityError', refusedAt: expectedGrant, writtenCount: 0},
      `omitting ${label} must refuse at its exact project/materialize demand`,
    );
  }
});

test('atomic APPLY via publishRecordChangesAtFrontier: mid-transaction backend failure commits zero records and leaves frontier unchanged', async () => {
  const run = (mode) => withFixture(async (runtime, exported) => {
    const beforeFrontier = await runtime.images.frontier(IMG);
    const beforeRecords = await runtime.images.listRecords(IMG);
    const beforeHistory = await runtime.images.history(IMG);
    const files = withArtifactMember(exported, 'atomic-art', 'atomic-src', [], {key: 'code/atomic'});
    const extraMember = memberRecord('code/atomic');
    const seen = observe(runtime, owner(
      read('atomic-art'), write('atomic-art'),
      read(extraMember), write(extraMember),
      materialize('code-artifact', {representation: CL_SOURCE}),
      materialize('object'),
    ));

    if (mode !== 'control') {
      const backend = runtime.images.backend;
      const origTx = backend.transaction;
      if (mode === 'confirmed-no-commit') {
        backend.confirmsNoCommit = (error) => error?.code === 'INJECTED_NO_COMMIT';
      }
      backend.transaction = function injectedTx(work) {
        let puts = 0;
        return origTx.call(this, (scoped) => work({
          ...scoped,
          async put(...args) {
            const stored = await scoped.put(...args);
            puts += 1;
            if (puts === 2) {
              const err = new Error('injected mid-transaction failure');
              if (mode === 'confirmed-no-commit') err.code = 'INJECTED_NO_COMMIT';
              throw err;
            }
            return stored;
          },
        }));
      };
    }

    const {outcome, error} = await attempt(seen, files);
    const afterFrontier = await runtime.images.frontier(IMG);
    const afterRecords = await runtime.images.listRecords(IMG);
    const afterHistory = await runtime.images.history(IMG);
    return {
      outcomeName: error ? error.name : outcome,
      isNotCommitted: error instanceof RecordPublicationNotCommittedError,
      isUnknown: error instanceof RecordPublicationOutcomeUnknownError,
      frontierDelta: afterFrontier - beforeFrontier,
      historyDelta: afterHistory.length - beforeHistory.length,
      recordsUnchanged: JSON.stringify(afterRecords) === JSON.stringify(beforeRecords),
      hasAtomicArt: Boolean(await runtime.images.getRecord(IMG, 'atomic-art')),
      hasMember: Boolean(await runtime.images.getRecord(IMG, extraMember)),
    };
  });

  assert.deepEqual(
    {
      control: await run('control'),
      unknownOutcome: await run('unknown-outcome'),
      confirmedNoCommit: await run('confirmed-no-commit'),
    },
    {
      control: {
        outcomeName: 'returned',
        isNotCommitted: false,
        isUnknown: false,
        frontierDelta: 3,
        historyDelta: 3,
        recordsUnchanged: false,
        hasAtomicArt: true,
        hasMember: true,
      },
      unknownOutcome: {
        outcomeName: 'RecordPublicationOutcomeUnknownError',
        isNotCommitted: false,
        isUnknown: true,
        frontierDelta: 0,
        historyDelta: 0,
        recordsUnchanged: true,
        hasAtomicArt: false,
        hasMember: false,
      },
      confirmedNoCommit: {
        outcomeName: 'RecordPublicationNotCommittedError',
        isNotCommitted: true,
        isUnknown: false,
        frontierDelta: 0,
        historyDelta: 0,
        recordsUnchanged: true,
        hasAtomicArt: false,
        hasMember: false,
      },
    },
  );
});

test('stale plan protection: mutating a non-mutated dependency in the same Image or in another Image between RESOLVE and APPLY refuses with zero writes', async () => {
  // 1. Same-Image non-mutated record (dependency or unrelated record) mutated between RESOLVE and APPLY.
  const sameImage = (mutateBetween) => withFixture(async (runtime, exported) => {
    const files = withArtifactMember(exported, 'stale-art', 'stale-src', [{role: 'component:dep', artifactId: 'dep'}], {key: 'code/stale'});
    const extraMember = memberRecord('code/stale');
    const seen = observe(runtime, owner(
      read('stale-art'), write('stale-art'),
      read(extraMember), write(extraMember),
      edge('dep'),
      materialize('code-artifact', {representation: CL_SOURCE}),
      materialize('object'),
    ));
    let injected = false;
    const images = new Proxy(seen.images, {
      get(target, property) {
        if (property !== 'getRecord' || !mutateBetween) return target[property];
        return async (imgId, objId) => {
          const rec = await target.getRecord(imgId, objId);
          // Mutate an existing, non-mutated record in `IMG` right after RESOLVE reads `dep`
          // (after RESOLVE captured `expectedFrontier`, BEFORE `applyImportPlan` begins!).
          if (!injected && imgId === IMG && objId === 'dep') {
            injected = true;
            const victim = await runtime.images.getObject(IMG, 'victim');
            await runtime.images.putObject(IMG, {
              id: victim.id,
              shape: victim.shape,
              slots: {secret: textValue('concurrent-change')},
            }, {expectedVersion: victim._version});
          }
          return rec;
        };
      },
    });
    const {outcome, error} = await attempt({...seen, images}, files);
    return {
      outcomeName: error ? error.name : outcome,
      isStreamConflict: error instanceof StreamRevisionConflictError,
      hasStaleArt: Boolean(await runtime.images.getRecord(IMG, 'stale-art')),
      hasStaleMember: Boolean(await runtime.images.getRecord(IMG, extraMember)),
    };
  });
  assert.deepEqual(
    {control: await sameImage(false), drifted: await sameImage(true)},
    {
      control: {outcomeName: 'returned', isStreamConflict: false, hasStaleArt: true, hasStaleMember: true},
      drifted: {outcomeName: 'StreamRevisionConflictError', isStreamConflict: true, hasStaleArt: false, hasStaleMember: false},
    },
  );

  // 2. Cross-Image dependency mutated between RESOLVE and APPLY.
  const DEP_IMG = 'dep-img';
  const crossImage = (mutateCross) => withFixture(async (runtime) => {
    const {images} = runtime;
    await images.createImage({id: DEP_IMG});
    await images.putShape(DEP_IMG, {id: 'remote-shape', slots: [{id: 'v', name: 'v'}]});
    await images.putObject(DEP_IMG, {id: 'remote-dep', shape: objectRef(DEP_IMG, 'remote-shape'), slots: {v: textValue('v1')}});
    // Link `config` in `IMG` to `dep-img/remote-dep` so RESOLVE reads `dep-img/remote-dep` via closure!
    await images.putShape(IMG, {id: 'link-shape', slots: [{id: 'remote', name: 'remote'}]});
    await images.putObject(IMG, {id: 'linker', shape: objectRef(IMG, 'link-shape'), slots: {remote: objectRef(DEP_IMG, 'remote-dep')}});
    await addProjectMember({images, imageId: IMG, projectId: PROJECT, key: 'data/linker', role: 'source', target: objectRef(IMG, 'linker')});
    const exported = await exportProjectFileProjection({images, imageId: IMG, projectId: PROJECT});
    // Also edit `config` so the import has real writes to publish in `IMG`.
    const files = relabelledAt(exported, 'config');
    const beforeFrontier = await images.frontier(IMG);
    const seen = observe(runtime, owner(
      read('linker'), read('link-shape'),
      {operation: OBJECT_READ_OPERATION, resource: objectResource(DEP_IMG, 'remote-dep')},
      {operation: OBJECT_READ_OPERATION, resource: objectResource(DEP_IMG, 'remote-shape')},
      write(memberRecord('data/linker')),
    ));
    let mutated = false;
    const wrappedImages = new Proxy(seen.images, {
      get(target, property) {
        if (property === 'getRecord' && mutateCross) {
          return async (imgId, objId) => {
            const rec = await target.getRecord(imgId, objId);
            // Right after RESOLVE reads `dep-img/remote-dep`, mutate it in `DEP_IMG`!
            if (imgId === DEP_IMG && objId === 'remote-dep' && !mutated) {
              mutated = true;
              await images.putObject(DEP_IMG, {
                id: 'remote-dep',
                shape: objectRef(DEP_IMG, 'remote-shape'),
                slots: {v: textValue('v2-mutated')},
              }, {expectedVersion: rec._version});
            }
            return rec;
          };
        }
        return target[property];
      },
    });
    const {outcome, error} = await attempt({...seen, images: wrappedImages}, files);
    const afterFrontier = await images.frontier(IMG);
    return {
      outcomeName: error ? error.name : outcome,
      mentionsCrossImage: Boolean(error?.message.includes('cross-Image dependency changed')),
      frontierDelta: afterFrontier - beforeFrontier,
      configLabel: (await images.getObject(IMG, 'config')).slots.label.value,
    };
  });
  assert.deepEqual(
    {control: await crossImage(false), drifted: await crossImage(true)},
    {
      control: {outcomeName: 'returned', mentionsCrossImage: false, frontierDelta: 1, configLabel: 'written-by-the-caller'},
      drifted: {outcomeName: 'ProjectFileProjectionError', mentionsCrossImage: true, frontierDelta: 0, configLabel: 'content-of-config'},
    },
  );
});

test('fresh-target edge exemption applies only to project/materialize-admitted fresh records in the same atomic publication; existing targets still require object/edge-write', async () => {
  const run = ({existingTarget, extraGrants = []}) => withFixture(async (runtime, exported) => {
    const targetId = existingTarget ? 'dep' : 'fresh-dep';
    const files = forge(exported, ({files: f, manifest}) => {
      f['root-new.src'] = 'root-new';
      const artifacts = [];
      if (!existingTarget) {
        f['fresh-dep.src'] = 'fresh-dep';
        artifacts.push({
          id: 'fresh-dep', filePath: 'fresh-dep.src', languageId: 'common-lisp', representation: CL_SOURCE, contentKind: 'text', dependencies: [], derivedFrom: [],
        });
      }
      artifacts.push({
        id: 'root-new',
        filePath: 'root-new.src',
        languageId: 'common-lisp',
        representation: CL_SOURCE,
        contentKind: 'text',
        dependencies: [{role: 'component:dep', artifactId: targetId}],
        derivedFrom: [],
      });
      manifest.members.push({
        key: 'code/edge-check',
        role: 'source',
        projectionKind: 'code-artifact-closure',
        targetObjectId: 'root-new',
        entryPath: 'root-new.src',
        artifacts,
      });
    });
    const extraMember = memberRecord('code/edge-check');
    const seen = observe(runtime, owner(
      read('root-new'), write('root-new'),
      ...(existingTarget ? [] : [read('fresh-dep'), write('fresh-dep')]),
      read(extraMember), write(extraMember),
      ...extraGrants,
    ));
    const {outcome} = await attempt(seen, files);
    return {
      outcome,
      edgeDemands: edgeDemandsOf(seen),
      refusedAt: outcome === 'returned' ? null : demandsOf(seen).at(-1),
      stored: Boolean(await runtime.images.getRecord(IMG, 'root-new')),
    };
  });

  // Fresh target: no `object/edge-write` demanded, BUT still refused without `project/materialize`!
  assert.deepEqual(
    await run({existingTarget: false, extraGrants: []}),
    {outcome: 'AuthorityError', edgeDemands: [], refusedAt: materialize('code-artifact', {representation: CL_SOURCE}), stored: false},
  );
  // Fresh target WITH `project/materialize`: succeeds in ONE atomic publication with ZERO edge demands.
  assert.deepEqual(
    await run({existingTarget: false, extraGrants: [materialize('code-artifact', {representation: CL_SOURCE}), materialize('object')]}),
    {outcome: 'returned', edgeDemands: [], refusedAt: null, stored: true},
  );
  // Existing target WITH `project/materialize` but WITHOUT `object/edge-write`: refused at `edge('dep')`!
  assert.deepEqual(
    await run({existingTarget: true, extraGrants: [materialize('code-artifact', {representation: CL_SOURCE}), materialize('object')]}),
    {outcome: 'AuthorityError', edgeDemands: [edge('dep')], refusedAt: edge('dep'), stored: false},
  );
  // Existing target WITH both `project/materialize` and `object/edge-write`: succeeds!
  assert.deepEqual(
    await run({existingTarget: true, extraGrants: [materialize('code-artifact', {representation: CL_SOURCE}), materialize('object'), edge('dep')]}),
    {outcome: 'returned', edgeDemands: [edge('dep')], refusedAt: null, stored: true},
  );
});

test('authorizedImportProjectFileProjection enforces the strict synchronous undefined-returning require(demand) contract', async () => {
  await withFixture(async (runtime, exported) => {
    const beforeFrontier = await runtime.images.frontier(IMG);
    const files = relabelledAt(exported, 'config');
    let thenCalled = false;
    const badRequires = [
      ['async function', async () => {}],
      ['sync generator', function* () {}],
      ['async generator', async function* () {}],
      ['resolved Promise', () => Promise.resolve(undefined)],
      ['custom thenable', () => ({then() { thenCalled = true; }})],
      ['boolean true', () => true],
      ['number 1', () => 1],
      ['null', () => null],
    ];
    for (const [label, badRequire] of badRequires) {
      await assert.rejects(
        authorizedImportProjectFileProjection({images: runtime.images, imageId: IMG, files, require: badRequire}),
        TypeError,
        `must refuse ${label}`,
      );
    }
    assert.equal(thenCalled, false, 'custom thenable .then must never be invoked');
    assert.equal(await runtime.images.frontier(IMG), beforeFrontier, 'refused require callbacks leave frontier unchanged');

    // Positive control: strict synchronous void-returning require admits.
    const demands = [];
    const ok = await authorizedImportProjectFileProjection({
      images: runtime.images,
      imageId: IMG,
      files,
      require: (demand) => { demands.push(demand); },
    });
    assert.deepEqual(ok.updatedMemberKeys, [CONFIG_MEMBER]);
    assert.ok(demands.length > 0);
  });
});

test('authorizedImportProjectFileProjection strips backend cause on publication failures and preserves closed settlement', async () => {
  await withFixture(async (runtime, exported) => {
    const files = relabelledAt(exported, 'config');
    const secretBackendText = 'SECRET_BACKEND_DIAGNOSTIC_ROW_TOKEN_98765';
    const cases = [
      {
        label: 'not-committed cleanup-pending',
        err: new RecordPublicationNotCommittedError(
          {imageId: IMG, expectedFrontier: 9, changeCount: 2, settlement: PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING},
          {cause: new Error(secretBackendText)},
        ),
        expectedClass: RecordPublicationNotCommittedError,
        expectedSettlement: PUBLICATION_NON_COMMIT_SETTLEMENT.CLEANUP_PENDING,
      },
      {
        label: 'not-committed rolled-back',
        err: new RecordPublicationNotCommittedError(
          {imageId: IMG, expectedFrontier: 9, changeCount: 2, settlement: PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK},
          {cause: new Error(secretBackendText)},
        ),
        expectedClass: RecordPublicationNotCommittedError,
        expectedSettlement: PUBLICATION_NON_COMMIT_SETTLEMENT.ROLLED_BACK,
      },
      {
        label: 'outcome-unknown',
        err: new RecordPublicationOutcomeUnknownError(
          {imageId: IMG, expectedFrontier: 9, changeCount: 2},
          {cause: new Error(secretBackendText)},
        ),
        expectedClass: RecordPublicationOutcomeUnknownError,
        expectedSettlement: undefined,
      },
    ];
    for (const c of cases) {
      const wrappedImages = Object.create(runtime.images);
      wrappedImages.publishRecordChangesAtFrontier = async () => { throw c.err; };
      let caught = null;
      try {
        await authorizedImportProjectFileProjection({
          images: wrappedImages,
          imageId: IMG,
          files,
          require: () => {},
        });
      } catch (error) {
        caught = error;
      }
      assert.ok(caught instanceof c.expectedClass, `${c.label}: expected ${c.expectedClass.name}`);
      assert.equal(caught.cause, undefined, `${c.label}: cause must be stripped across authorized seam`);
      assert.equal(caught.message.includes(secretBackendText), false, `${c.label}: message must not leak backend cause`);
      assert.equal(caught.imageId, IMG);
      assert.equal(caught.expectedFrontier, 9);
      assert.equal(caught.changeCount, 2);
      if (c.expectedSettlement !== undefined) {
        assert.equal(caught.settlement, c.expectedSettlement);
      }
    }
  });
});
