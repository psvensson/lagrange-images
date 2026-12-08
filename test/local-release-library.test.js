import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import './ensure-node-crypto.test-helper.js';
import {
  addProjectMember,
  captureCurrentGraphProjectRelease,
  createDeploymentProfile,
  createLocalReleaseLibrary,
  createProject,
  createRuntime,
  installManagedProjectRelease,
  integerValue,
  listManagedProjectInstallations,
  objectRef,
  readProjectDescriptor,
} from '../src/runtime.js';

const digest = (c) => `sha256:${c.repeat(64)}`;
const entry = (projectId, releaseId, publisherId = 'local', name = 'Life') => ({
  projectId, releaseId, publisherId, name, category: 'application',
});
const config = (entries) => ({
  publisherBindings: [...new Set(entries.map((x) => x.projectId))].map((projectId) => ({projectId, publisherId: 'local'})),
  entries,
});

test('local discovery requires explicit publisher binding and exact unique identity, not display name', () => {
  const a = entry('project:a', digest('a'));
  const b = entry('project:b', digest('b'));
  const c = entry('project:a', digest('c'));
  const input = config([b, c, a]);
  const library = createLocalReleaseLibrary(input);
  assert.deepEqual(library.listEntries(), [a, c, b]);
  assert.deepEqual(createLocalReleaseLibrary(config([c, a, b])).listEntries(), library.listEntries());
  assert.ok(Object.isFrozen(library));
  assert.ok(Object.isFrozen(library.listEntries()));
  assert.ok(library.listEntries().every(Object.isFrozen));
  input.entries[0].name = 'changed';
  input.publisherBindings[0].publisherId = 'changed';
  input.entries.pop();
  assert.equal(library.listEntries().length, 3);
  assert.equal(library.listEntries()[2].name, 'Life');
  assert.equal(library.listEntries()[2].publisherId, 'local');
  const first = entry('project:a', digest('a'));
  assert.throws(() => createLocalReleaseLibrary(config([first, {...first, name: 'other name'}])), /duplicate release/);
  assert.throws(() => createLocalReleaseLibrary(config([{...first, publisherId: 'impostor'}])), /publisher binding/);
  assert.throws(() => createLocalReleaseLibrary({entries: [first], publisherBindings: []}), /publisher binding/);
  assert.throws(() => createLocalReleaseLibrary({
    entries: [first], publisherBindings: [
      {projectId: first.projectId, publisherId: 'local'},
      {projectId: first.projectId, publisherId: 'impostor'},
    ],
  }), /duplicate publisher binding/);
  for (const extra of [{url: 'https://example.invalid'}, {installHook: 'run'}, {capabilities: []}]) {
    assert.throws(() => createLocalReleaseLibrary(config([{...first, ...extra}])), /fields/);
  }
  assert.throws(() => createLocalReleaseLibrary(config([{...first, releaseId: 'latest'}])), /releaseId/);
  assert.throws(() => library.inspectRelease({projectId: 'project:a'}), /releaseId/);
  assert.throws(() => library.inspectRelease({projectId: 'project:a', releaseId: digest('d')}), /not cataloged/);
  // Identifiers remain opaque, including property-name-shaped strings.
  const odd = ['__proto__', 'constructor', 'a\u0000b', 'a:b'].map((id) => entry(id, digest('a')));
  assert.equal(createLocalReleaseLibrary(config(odd)).listEntries().length, odd.length);
});

test('frozen Life release inspection delegates manifest and material linkage; no execution or admission', async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/life-m5-release.json', import.meta.url), 'utf8'));
  const {release, material} = fixture;
  const selected = entry(release.projectId, release.releaseId);
  const library = createLocalReleaseLibrary(config([selected, entry(release.projectId, digest('e'))]));
  const args = {projectId: release.projectId, releaseId: release.releaseId, release, material};
  const inspected = library.inspectRelease(args);
  assert.deepEqual(inspected.entry, selected);
  assert.deepEqual(inspected.release, release);
  assert.equal(inspected.materialContentIdentity, material.contentIdentity);
  assert.ok(Object.isFrozen(inspected));
  assert.ok(Object.isFrozen(inspected.release));
  assert.ok(Object.isFrozen(inspected.release.members[0]));
  assert.throws(() => library.inspectRelease({...args, releaseId: digest('e')}), /selected release/);
  assert.throws(() => library.inspectRelease({...args, release: {...release, releaseId: digest('e')}}), /releaseId/);
  assert.throws(() => library.inspectRelease({...args, material: {...material, releaseId: digest('e')}}), /releaseId/);
  const tampered = structuredClone(material);
  tampered.bundle.records[Object.keys(tampered.bundle.records)[0]].logicalPath = 'different';
  assert.throws(() => library.inspectRelease({...args, material: tampered}), /material|bundle|contentIdentity/);
  assert.equal('install' in library, false);
  assert.equal('activate' in library, false);
  assert.equal('acquire' in library, false);
  assert.equal('trusted' in inspected, false);
  assert.equal('admitted' in inspected, false);
});

async function capture(images, imageId, projectId, value) {
  await images.createImage({id: imageId});
  await images.putShape(imageId, {id: 'shape', slots: [{id: 'n', name: 'n'}]});
  await images.putObject(imageId, {id: 'root', shape: objectRef(imageId, 'shape'), slots: {n: integerValue(value)}});
  await createProject({images, imageId, projectId, name: 'Fixture'});
  await addProjectMember({images, imageId, projectId, key: 'root', role: 'data', target: objectRef(imageId, 'root')});
  const project = await readProjectDescriptor({images, imageId, projectId});
  return captureCurrentGraphProjectRelease({images, projectImageId: imageId, projectId,
    profile: createDeploymentProfile({project, profileId: 'full', members: ['root']})});
}

test('library view derives selected installed releases, including uncataloged installs; removing discovery never mutates graph', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    const {images} = runtime;
    const targetImageId = 'installed';
    const a = await capture(images, 'source-a', 'project:a', 7);
    const b = await capture(images, 'source-b', 'project:a', 8);
    const c = await capture(images, 'source-c', 'project:c', 9);
    const entries = [
      entry(a.release.projectId, a.release.releaseId),
      entry(b.release.projectId, b.release.releaseId),
      entry('project:missing', digest('d')),
    ];
    const library = createLocalReleaseLibrary(config(entries));
    await images.createImage({id: targetImageId});
    const empty = await library.read({images, targetImageId});
    assert.deepEqual(empty.installations, []);
    assert.ok(empty.entries.every((e) => e.installedReleaseId === null && !e.matchesInstalledRelease));
    // Trusted setup uses the existing installer, NEVER a Library install API.
    await installManagedProjectRelease({images, targetImageId, release: a.release, material: a.material});
    await installManagedProjectRelease({images, targetImageId, release: c.release, material: c.material});
    const before = await images.frontier(targetImageId);
    const view = await library.read({images, targetImageId});
    const exact = view.entries.find((e) => e.releaseId === a.release.releaseId);
    const other = view.entries.find((e) => e.releaseId === b.release.releaseId);
    const missing = view.entries.find((e) => e.projectId === 'project:missing');
    assert.equal(exact.matchesInstalledRelease, true);
    assert.equal(exact.installedReleaseId, a.release.releaseId);
    assert.equal(other.matchesInstalledRelease, false);
    assert.equal(other.installedReleaseId, a.release.releaseId);
    assert.equal(missing.installedReleaseId, null);
    assert.equal(missing.matchesInstalledRelease, false);
    assert.deepEqual(view.installations, await listManagedProjectInstallations({images, targetImageId}));
    assert.equal(view.installations.length, 2);
    assert.ok(view.installations.some((e) => e.projectId === 'project:c'));
    const removed = await createLocalReleaseLibrary(config([])).read({images, targetImageId});
    assert.deepEqual(removed.entries, []);
    assert.deepEqual(removed.installations, view.installations);
    assert.equal(await images.frontier(targetImageId), before);
  } finally {
    await runtime.close();
  }
});
