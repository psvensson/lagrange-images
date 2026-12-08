import {normalizeProjectReleaseManifest} from './model.js';
import {validateProjectReleaseMaterialForRelease} from './graph-release-materialization.js';
import {listManagedProjectInstallations} from './installation-state.js';

// ADR 0102: trusted-host local discovery snapshot. This is not a wire format,
// publisher authenticator, installation plan, acquisition or authority seam.
function exactRecord(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError(`${label} must be a plain record`);
  }
  const keys = Object.keys(value);
  if (keys.length !== fields.length || fields.some((key) => !Object.hasOwn(value, key))) {
    throw new TypeError(`${label} must contain exactly these fields: ${fields.join(', ')}`);
  }
}

function text(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be non-empty text`);
  return value;
}

function exactReleaseId(value) {
  text(value, 'releaseId');
  // V1 release identities use this spelling; the Project model remains
  // authoritative for the hash of an actual supplied manifest.
  if (!/^sha256:[0-9a-f]{64}$/.test(value)) throw new TypeError('releaseId must name an exact v1 SHA-256 release');
  return value;
}

const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function createLocalReleaseLibrary({publisherBindings, entries} = {}) {
  if (!Array.isArray(publisherBindings) || !Array.isArray(entries)) {
    throw new TypeError('publisherBindings and entries must be arrays');
  }
  // Both lists are operator-provided local configuration; publisherId is a
  // local label, NOT evidence of a verified publisher or a grant.
  const publisherByProject = new Map();
  for (const binding of publisherBindings) {
    exactRecord(binding, ['projectId', 'publisherId'], 'publisher binding');
    const projectId = text(binding.projectId, 'projectId');
    const publisherId = text(binding.publisherId, 'publisherId');
    if (publisherByProject.has(projectId)) throw new TypeError(`duplicate publisher binding for ${projectId}`);
    publisherByProject.set(projectId, publisherId);
  }

  const byProject = new Map();
  const normalized = [];
  for (const candidate of entries) {
    exactRecord(candidate, ['projectId', 'releaseId', 'publisherId', 'name', 'category'], 'catalog entry');
    const projectId = text(candidate.projectId, 'projectId');
    const releaseId = exactReleaseId(candidate.releaseId);
    const publisherId = text(candidate.publisherId, 'publisherId');
    if (publisherByProject.get(projectId) !== publisherId) {
      throw new TypeError(`catalog entry has no matching local publisher binding for ${projectId}`);
    }
    const entry = Object.freeze({projectId, releaseId, publisherId,
      name: text(candidate.name, 'name'), category: text(candidate.category, 'category')});
    // Nested maps preserve arbitrary opaque project IDs. Equal display names
    // are not equal Projects; no ordering by version or implicit selection.
    if (!byProject.has(projectId)) byProject.set(projectId, new Map());
    const releases = byProject.get(projectId);
    if (releases.has(releaseId)) throw new TypeError(`duplicate release for ${projectId}`);
    releases.set(releaseId, entry);
    normalized.push(entry);
  }
  const snapshot = Object.freeze(normalized.sort((a, b) =>
    compareText(a.projectId, b.projectId) || compareText(a.releaseId, b.releaseId)));

  function listEntries() {
    return snapshot;
  }

  function inspectRelease({projectId, releaseId, release, material} = {}) {
    const entry = byProject.get(text(projectId, 'projectId'))?.get(exactReleaseId(releaseId));
    if (!entry) throw new TypeError('selected release is not cataloged');
    const manifest = normalizeProjectReleaseManifest(release);
    if (manifest.projectId !== entry.projectId || manifest.releaseId !== entry.releaseId) {
      throw new TypeError('manifest does not match the selected release');
    }
    const linked = validateProjectReleaseMaterialForRelease({release: manifest, material});
    // Integrity inspection only. No trust verdict, mutation, cache receipt,
    // target compatibility, dependency admission or execution authority.
    return Object.freeze({entry, release: manifest, materialContentIdentity: linked.contentIdentity});
  }

  async function read({images, targetImageId} = {}) {
    // Trusted caller supplies the Image read facade; no authorized public read
    // is claimed. Always consult the actual owner, never cache installed state.
    const installations = await listManagedProjectInstallations({images, targetImageId});
    const installedByProject = new Map(installations.map(({projectId, releaseId}) => [projectId, releaseId]));
    const viewEntries = snapshot.map((entry) => {
      const installedReleaseId = installedByProject.get(entry.projectId) ?? null;
      return Object.freeze({...entry, installedReleaseId, matchesInstalledRelease: installedReleaseId === entry.releaseId});
    });
    // Equality means selected installation identity only, not a pristine
    // current graph, healthy runtime, or active service.
    return Object.freeze({entries: Object.freeze(viewEntries), installations});
  }

  return Object.freeze({listEntries, inspectRelease, read});
}

export {createLocalReleaseLibrary};
