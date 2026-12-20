import {assertSynchronousRequire, assertSynchronousRequireResult} from '../authority/authority-service.js';
import {OBJECT_READ_OPERATION, OBJECT_WRITE_OPERATION} from '../authority/object-resource.js';
import {OBJECT_EDGE_WRITE_OPERATION} from '../callable/image-creation-binding.js';
import {createBlockRecord, createCodeArtifactRecord, createLexicalEnvironmentRecord} from '../execution/model.js';
import {
  assertGraphBundleV1,
  contentIdentityForBundle,
  exportGraphBundleWithSourceMap,
  prepareGraphBundleImport,
} from '../graph/bundle.js';
import {ensureShape, objectProjection} from '../graph/ensure-records.js';
import {addedReferencesOfRecord, referencesOfRecord} from '../graph/references.js';
import {sanitizePublicationFailureError} from '../image/graph-image-service.js';
import {createObjectRecord, createShapeRecord} from '../object/model.js';
import {getDefaultCryptoProvider} from '../support/default-crypto.js';
import {utf8Encode} from '../support/portable-bytes.js';
import {TupleMap, TupleSet} from '../support/tuple-map.js';
import {
  canonicalizeValue,
  isObjectRef,
  objectRef,
  textValue,
} from '../value/index.js';
import {normalizeProjectDescriptor} from './model.js';
import {
  OwnerAllocationCollisionError,
  createCanonicalRecordAllocator,
  isReservedAllocatedRecordId,
  observeRecordsInDemandRounds,
  requireObjectsInCanonicalOrder,
  requireProjectMaterializations,
  translateOwnerAllocationCollision,
} from './object-demands.js';
import {
  PROJECT_MEMBER_SHAPE_ID,
  PROJECT_SHAPE_ID,
  addProjectMember,
  createProject,
  isProjectMemberObjectId,
  projectMemberKeyIsUnambiguous,
  projectMemberObjectId,
  projectObjectId,
  readProjectDescriptor,
} from './working-state.js';

const PROJECT_NONE_ID = 'lagrange-project/none/v1';
const PROJECT_NONE_SHAPE_ID = 'lagrange-project/none-shape/v1';
// The slot of the Project object that holds its namespace.
const PROJECT_NAMESPACE_SLOT = 'project-namespace';
// The records of the Project representation itself, which the working-state module writes at ids
// and with contents of its own. If that module renames one, the import demands the new id like any
// other record, so a stale entry here refuses instead of admitting.
const PROJECT_REPRESENTATION_IDS = Object.freeze(new Set([
  PROJECT_SHAPE_ID,
  PROJECT_MEMBER_SHAPE_ID,
  PROJECT_NONE_ID,
  PROJECT_NONE_SHAPE_ID,
]));
const PROJECT_FILE_PROJECTION_V1 = 'lagrange-project-file-projection/v1';
const PROJECT_FILE_PROJECTION_MANIFEST_V1 = 'lagrange-project-file-manifest/v1';
const PROJECT_FILE_PROJECTION_DIFF_V1 = 'lagrange-project-file-projection-diff/v1';
const GIT_DEPENDENCY_SPEC_V1 = 'lagrange-git-dependency/v1';
const DEFAULT_PROJECT_MANIFEST_PATH = 'lagrange-project.json';

class ProjectFileProjectionError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ProjectFileProjectionError';
    Object.assign(this, details);
  }
}

function fail(message, details = {}) {
  throw new ProjectFileProjectionError(message, details);
}

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`${label} must be a non-empty string`);
  }
  return value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Validate a relative POSIX projection path: no leading/trailing slash, no empty
// segments, no `.` or `..`, no backslashes, and no NUL characters.
function normalizeRelativeProjectionPath(pathText, label = 'projection file path') {
  requiredText(pathText, label);
  if (pathText.includes('\0') || pathText.includes('\\')) {
    fail(`${label} must be a normalized POSIX relative path without backslashes or NUL: ${JSON.stringify(pathText)}`);
  }
  if (pathText.startsWith('/') || pathText.endsWith('/')) {
    fail(`${label} must not start or end with '/': ${JSON.stringify(pathText)}`);
  }
  const segments = pathText.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      fail(`${label} contains an invalid path segment ${JSON.stringify(segment)} in ${JSON.stringify(pathText)}`);
    }
  }
  return pathText;
}

function sanitizePathSegment(text) {
  return String(text)
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'item';
}

function memberKeyToSafeSubpath(memberKey) {
  const rawSegments = String(memberKey).split('/').filter((s) => s.length > 0);
  if (rawSegments.length === 0) return 'member';
  return rawSegments.map((seg) => sanitizePathSegment(seg)).join('/');
}

function computeFilesContentIdentity(files, {crypto} = {}) {
  const provider = crypto ?? getDefaultCryptoProvider();
  const sortedPaths = Object.keys(files).sort(compareText);
  const canonicalEntries = sortedPaths.map((p) => [p, files[p]]);
  const bytes = utf8Encode(JSON.stringify(canonicalEntries));
  return `sha256:${provider.sha256(bytes)}`;
}

// --- Git / Private-Registry Dependency Conventions (Roadmap §5) ---

const PINNED_REVISION_RE = /^(?:[0-9a-f]{7,64}|sha256:[0-9a-f]{64}|tag:[A-Za-z0-9._/-]+)$/;

function normalizeGitDependencySpec(spec, {requirePinnedRevision = true} = {}) {
  if (!isPlainObject(spec)) {
    fail('Git dependency specification must be a plain object');
  }
  const name = requiredText(spec.name, 'Git dependency name');
  const repository = requiredText(spec.repository, 'Git dependency repository');
  const revision = requiredText(spec.revision, 'Git dependency revision');
  if (requirePinnedRevision && !PINNED_REVISION_RE.test(revision)) {
    fail(
      `Git dependency ${name} revision ${JSON.stringify(revision)} must be an immutable commit hash, tag:<name>, or sha256:<hex>`,
      {dependencyName: name, revision},
    );
  }
  const subdir = spec.subdir === undefined || spec.subdir === null || spec.subdir === ''
    ? null
    : normalizeRelativeProjectionPath(spec.subdir, `Git dependency ${name} subdir`);
  const role = spec.role === undefined || spec.role === null
    ? 'dependency'
    : requiredText(spec.role, `Git dependency ${name} role`);
  const registry = spec.registry === undefined || spec.registry === null
    ? null
    : requiredText(spec.registry, `Git dependency ${name} registry`);
  const targetProjectId = spec.targetProjectId === undefined || spec.targetProjectId === null
    ? null
    : requiredText(spec.targetProjectId, `Git dependency ${name} targetProjectId`);

  return deepFreeze({
    format: GIT_DEPENDENCY_SPEC_V1,
    name,
    repository,
    revision,
    subdir,
    role,
    registry,
    targetProjectId,
  });
}

function normalizeGitDependencyList(list = [], options = {}) {
  if (!Array.isArray(list)) {
    fail('gitDependencies must be an array');
  }
  const seen = new Set();
  const normalized = list.map((item) => {
    const entry = normalizeGitDependencySpec(item, options);
    if (seen.has(entry.name)) {
      fail(`duplicate Git dependency name: ${entry.name}`);
    }
    seen.add(entry.name);
    return entry;
  });
  normalized.sort((a, b) => compareText(a.name, b.name));
  return Object.freeze(normalized);
}

// --- CodeArtifact Closure Inspection ---

async function collectCodeArtifactClosure(images, rootRef) {
  const visited = new Map(); // objectId -> record
  const order = [];
  const queue = [rootRef];

  while (queue.length > 0) {
    const ref = queue.shift();
    if (!isObjectRef(ref)) return null;
    if (ref.imageId !== rootRef.imageId) return null;
    if (visited.has(ref.objectId)) continue;

    // eslint-disable-next-line no-await-in-loop
    const record = await images.getRecord(ref.imageId, ref.objectId);
    if (!record || record.kind !== 'code-artifact') {
      return null;
    }
    // Check that content itself does not embed raw object references that require
    // non-CodeArtifact graph records.
    const allRefs = referencesOfRecord(record);
    const depSet = new Set([
      ...(record.dependencies ?? []).map((d) => d.artifact.objectId),
      ...(record.derivedFrom ?? []).map((d) => d.objectId),
    ]);
    for (const edgeRef of allRefs) {
      if (edgeRef.imageId !== rootRef.imageId || !depSet.has(edgeRef.objectId)) {
        return null;
      }
    }

    visited.set(ref.objectId, record);
    order.push(record);

    for (const dep of record.dependencies ?? []) {
      queue.push(dep.artifact);
    }
    for (const origin of record.derivedFrom ?? []) {
      queue.push(origin);
    }
  }

  // Post-order topological sort (leaves/dependencies first, root last) so
  // importing in array order always satisfies dependencies before dependents.
  const emitted = new Set();
  const topo = [];
  function visit(id) {
    if (emitted.has(id)) return;
    emitted.add(id);
    const rec = visited.get(id);
    if (!rec) return;
    for (const dep of rec.dependencies ?? []) visit(dep.artifact.objectId);
    for (const origin of rec.derivedFrom ?? []) visit(origin.objectId);
    topo.push(rec);
  }
  for (const rec of order) visit(rec.id);
  return topo;
}

// --- Export Project File Projection ---

async function exportProjectFileProjection({
  images,
  imageId,
  projectId,
  gitDependencies = [],
  manifestPath = DEFAULT_PROJECT_MANIFEST_PATH,
  crypto,
} = {}) {
  if (!images || typeof images.getRecord !== 'function' || typeof images.getObject !== 'function') {
    fail('exportProjectFileProjection requires images with getRecord and getObject');
  }
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  // Arguments are validated before the first read, as they always were.
  normalizeRelativeProjectionPath(manifestPath, 'manifestPath');
  normalizeGitDependencyList(gitDependencies);
  const descriptor = await readProjectDescriptor({images, imageId, projectId});
  return await projectDescriptorToFiles({images, imageId, descriptor, gitDependencies, manifestPath, crypto});
}

// Project one already-read descriptor into files. Every target and closure record is read through
// `images.getRecord`, and nothing else of `images` is used, so the authorized export can pass the
// records it demanded and observed instead of live storage.
async function projectDescriptorToFiles({images, imageId, descriptor, gitDependencies, manifestPath, crypto}) {
  const normalizedManifestPath = normalizeRelativeProjectionPath(manifestPath, 'manifestPath');
  const normalizedGitDeps = normalizeGitDependencyList(gitDependencies);

  const files = {};
  const usedPaths = new Set([normalizedManifestPath]);
  // Track artifactId -> assigned filePath so shared CodeArtifacts across members
  // map to one canonical file in the projected tree.
  const artifactIdToFilePath = new Map();
  const memberEntries = [];

  for (const member of descriptor.members) {
    // eslint-disable-next-line no-await-in-loop
    const artifactClosure = await collectCodeArtifactClosure(images, member.target);
    if (artifactClosure !== null) {
      const artifactSpecs = [];
      for (const artifact of artifactClosure) {
        let filePath = artifactIdToFilePath.get(artifact.id);
        const isTextContent = artifact.content?.kind === 'text' && typeof artifact.content.value === 'string';
        const serializedContent = isTextContent
          ? artifact.content.value
          : `${JSON.stringify(artifact.content, null, 2)}\n`;

        if (!filePath) {
          let candidatePath = null;
          if (typeof artifact.logicalPath === 'string' && artifact.logicalPath.length > 0) {
            try {
              const normLogical = normalizeRelativeProjectionPath(artifact.logicalPath, 'logicalPath');
              if (!usedPaths.has(normLogical)) {
                candidatePath = normLogical;
              }
            } catch {
              candidatePath = null;
            }
          }
          if (!candidatePath) {
            const ext = isTextContent ? 'src' : 'json';
            const baseCandidate = `artifacts/${memberKeyToSafeSubpath(member.key)}/${sanitizePathSegment(artifact.id)}.${ext}`;
            candidatePath = baseCandidate;
            let suffix = 1;
            while (usedPaths.has(candidatePath)) {
              candidatePath = `artifacts/${memberKeyToSafeSubpath(member.key)}/${sanitizePathSegment(artifact.id)}_${suffix}.${ext}`;
              suffix += 1;
            }
          }
          filePath = candidatePath;
          usedPaths.add(filePath);
          artifactIdToFilePath.set(artifact.id, filePath);
          files[filePath] = serializedContent;
        }

        artifactSpecs.push({
          id: artifact.id,
          filePath,
          languageId: artifact.languageId ?? null,
          representation: artifact.representation,
          logicalPath: artifact.logicalPath ?? null,
          contentKind: isTextContent ? 'text' : 'value',
          dependencies: (artifact.dependencies ?? []).map((d) => ({
            role: d.role,
            artifactId: d.artifact.objectId,
          })),
          derivedFrom: (artifact.derivedFrom ?? []).map((ref) => ref.objectId),
          metadata: artifact.metadata ?? {},
        });
      }

      const rootSpec = artifactSpecs[artifactSpecs.length - 1];
      memberEntries.push({
        key: member.key,
        role: member.role,
        projectionKind: 'code-artifact-closure',
        targetObjectId: member.target.objectId,
        entryPath: rootSpec.filePath,
        artifacts: artifactSpecs,
      });
    } else {
      // General graph closure (objects, shapes, blocks, mixed records): project as a
      // canonical, readable graph bundle JSON file with source-id mapping.
      // eslint-disable-next-line no-await-in-loop
      const exported = await exportGraphBundleWithSourceMap({
        images,
        roots: {root: member.target},
        referencePolicy: {classify: () => 'internal'},
        crypto,
      });
      let bundlePath = `objects/${memberKeyToSafeSubpath(member.key)}.bundle.json`;
      let suffix = 1;
      while (usedPaths.has(bundlePath)) {
        bundlePath = `objects/${memberKeyToSafeSubpath(member.key)}_${suffix}.bundle.json`;
        suffix += 1;
      }
      usedPaths.add(bundlePath);

      const localIdToObjectId = {};
      for (const [localId, ref] of Object.entries(exported.localToSourceRef)) {
        localIdToObjectId[localId] = ref.objectId;
      }
      const bundlePayload = {
        format: exported.bundle.format,
        contentIdentity: exported.contentIdentity,
        bundle: exported.bundle,
        localIdToObjectId,
      };
      files[bundlePath] = `${JSON.stringify(bundlePayload, null, 2)}\n`;

      memberEntries.push({
        key: member.key,
        role: member.role,
        projectionKind: 'graph-bundle',
        targetObjectId: member.target.objectId,
        entryPath: bundlePath,
        contentIdentity: exported.contentIdentity,
      });
    }
  }

  const manifest = {
    format: PROJECT_FILE_PROJECTION_MANIFEST_V1,
    projectId: descriptor.projectId,
    name: descriptor.name,
    namespaceObjectId: descriptor.namespace ? descriptor.namespace.objectId : null,
    gitDependencies: normalizedGitDeps,
    members: memberEntries,
  };
  files[normalizedManifestPath] = `${JSON.stringify(manifest, null, 2)}\n`;

  const orderedFiles = {};
  for (const pathKey of Object.keys(files).sort(compareText)) {
    orderedFiles[pathKey] = files[pathKey];
  }
  const contentIdentity = computeFilesContentIdentity(orderedFiles, {crypto});

  return deepFreeze({
    format: PROJECT_FILE_PROJECTION_V1,
    projectId: descriptor.projectId,
    imageId,
    manifestPath: normalizedManifestPath,
    manifest,
    files: orderedFiles,
    contentIdentity,
  });
}

// --- Manifest Validation ---

function normalizeProjectFileProjectionManifest(rawManifest) {
  if (!isPlainObject(rawManifest)) {
    fail('Project file projection manifest must be a plain object');
  }
  if (rawManifest.format !== PROJECT_FILE_PROJECTION_MANIFEST_V1) {
    fail(`unsupported Project file projection manifest format: ${JSON.stringify(rawManifest.format)}`);
  }
  const projectId = requiredText(rawManifest.projectId, 'manifest projectId');
  const name = requiredText(rawManifest.name, 'manifest name');
  const namespaceObjectId =
    rawManifest.namespaceObjectId === null || rawManifest.namespaceObjectId === undefined
      ? null
      : requiredText(rawManifest.namespaceObjectId, 'manifest namespaceObjectId');
  const gitDependencies = normalizeGitDependencyList(rawManifest.gitDependencies ?? []);
  if (!Array.isArray(rawManifest.members)) {
    fail('manifest members must be an array');
  }
  const seenKeys = new Set();
  const members = rawManifest.members.map((m, index) => {
    if (!isPlainObject(m)) fail(`manifest member ${index} must be a plain object`);
    const key = requiredText(m.key, `manifest member ${index} key`);
    if (seenKeys.has(key)) fail(`duplicate manifest member key: ${key}`);
    seenKeys.add(key);
    const role = requiredText(m.role, `manifest member ${key} role`);
    const projectionKind = requiredText(m.projectionKind, `manifest member ${key} projectionKind`);
    const targetObjectId = requiredText(m.targetObjectId, `manifest member ${key} targetObjectId`);
    const entryPath = normalizeRelativeProjectionPath(m.entryPath, `manifest member ${key} entryPath`);

    if (projectionKind === 'code-artifact-closure') {
      if (!Array.isArray(m.artifacts) || m.artifacts.length === 0) {
        fail(`manifest member ${key} artifacts must be a non-empty array`);
      }
      const artifacts = m.artifacts.map((a, aIdx) => {
        if (!isPlainObject(a)) fail(`manifest member ${key} artifact ${aIdx} must be an object`);
        return {
          id: requiredText(a.id, `member ${key} artifact ${aIdx} id`),
          filePath: normalizeRelativeProjectionPath(a.filePath, `member ${key} artifact ${aIdx} filePath`),
          languageId: a.languageId === null || a.languageId === undefined ? null : requiredText(a.languageId, 'languageId'),
          representation: requiredText(a.representation, `member ${key} artifact ${aIdx} representation`),
          logicalPath: a.logicalPath === null || a.logicalPath === undefined ? null : requiredText(a.logicalPath, 'logicalPath'),
          contentKind: a.contentKind === 'value' ? 'value' : 'text',
          dependencies: Array.isArray(a.dependencies)
            ? a.dependencies.map((d) => ({
                role: requiredText(d.role, 'dependency role'),
                artifactId: requiredText(d.artifactId, 'dependency artifactId'),
              }))
            : [],
          derivedFrom: Array.isArray(a.derivedFrom)
            ? a.derivedFrom.map((id) => requiredText(id, 'derivedFrom id'))
            : [],
          metadata: isPlainObject(a.metadata) ? structuredClone(a.metadata) : {},
        };
      });
      return {
        key,
        role,
        projectionKind,
        targetObjectId,
        entryPath,
        artifacts,
      };
    }
    if (projectionKind === 'graph-bundle') {
      return {
        key,
        role,
        projectionKind,
        targetObjectId,
        entryPath,
        contentIdentity:
          typeof m.contentIdentity === 'string' && m.contentIdentity.length > 0
            ? m.contentIdentity
            : null,
      };
    }
    fail(`unsupported member projectionKind ${JSON.stringify(projectionKind)} for member ${key}`);
  });
  members.sort((a, b) => compareText(a.key, b.key));

  return deepFreeze({
    format: PROJECT_FILE_PROJECTION_MANIFEST_V1,
    projectId,
    name,
    namespaceObjectId,
    gitDependencies,
    members,
  });
}

function parseManifestFromFiles(files, manifestPath = DEFAULT_PROJECT_MANIFEST_PATH) {
  if (!isPlainObject(files)) {
    fail('projection files must be a plain object mapping relative paths to UTF-8 strings');
  }
  const normalizedManifestPath = normalizeRelativeProjectionPath(manifestPath, 'manifestPath');
  for (const [filePath, content] of Object.entries(files)) {
    normalizeRelativeProjectionPath(filePath, 'projection file path');
    if (typeof content !== 'string') {
      fail(`projection file ${filePath} content must be a UTF-8 string`);
    }
  }
  if (!Object.hasOwn(files, normalizedManifestPath)) {
    fail(`projection is missing manifest file ${normalizedManifestPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(files[normalizedManifestPath]);
  } catch (error) {
    fail(`invalid JSON in ${normalizedManifestPath}: ${error.message}`, {cause: error});
  }
  return {
    manifestPath: normalizedManifestPath,
    manifest: normalizeProjectFileProjectionManifest(parsed),
  };
}

// --- Import / Reconcile Project File Projection into an Image ---

function valueEquals(a, b) {
  return JSON.stringify(canonicalizeValue(a)) === JSON.stringify(canonicalizeValue(b));
}

function codeArtifactEqualsSpec(existing, candidate) {
  if (!existing || existing.kind !== 'code-artifact') return false;
  if ((existing.languageId ?? null) !== (candidate.languageId ?? null)) return false;
  if (existing.representation !== candidate.representation) return false;
  if ((existing.logicalPath ?? null) !== (candidate.logicalPath ?? null)) return false;
  if (!valueEquals(existing.content, candidate.content)) return false;
  const existingDeps = existing.dependencies ?? [];
  const candidateDeps = candidate.dependencies ?? [];
  if (existingDeps.length !== candidateDeps.length) return false;
  for (let i = 0; i < existingDeps.length; i += 1) {
    if (
      existingDeps[i].role !== candidateDeps[i].role
      || existingDeps[i].artifact.imageId !== candidateDeps[i].artifact.imageId
      || existingDeps[i].artifact.objectId !== candidateDeps[i].artifact.objectId
    ) {
      return false;
    }
  }
  const existingDerived = existing.derivedFrom ?? [];
  const candidateDerived = candidate.derivedFrom ?? [];
  if (existingDerived.length !== candidateDerived.length) return false;
  for (let i = 0; i < existingDerived.length; i += 1) {
    if (
      existingDerived[i].imageId !== candidateDerived[i].imageId
      || existingDerived[i].objectId !== candidateDerived[i].objectId
    ) {
      return false;
    }
  }
  return true;
}

async function importCodeArtifactMemberClosure({
  images,
  imageId,
  memberSpec,
  files,
  artifactIdRemap,
  reusedArtifactIds,
  createdArtifactIds,
  observe,
  mint,
  crypto,
}) {
  const provider = crypto ?? getDefaultCryptoProvider();
  // One round: the record at every artifact id this member names is read below, and the Image
  // service reads the record at every dependency id when it stores the artifact that names it.
  await observe(
    memberSpec.artifacts
      .flatMap((spec) => [spec.id, ...spec.dependencies.map((dependency) => dependency.artifactId)])
      .map((objectId) => ({imageId, objectId})),
  );
  for (const spec of memberSpec.artifacts) {
    if (!Object.hasOwn(files, spec.filePath)) {
      fail(`missing projected source file ${spec.filePath} for member ${memberSpec.key}`);
    }
    const rawText = files[spec.filePath];
    let contentValue;
    if (spec.contentKind === 'text') {
      contentValue = textValue(rawText);
    } else {
      try {
        contentValue = canonicalizeValue(JSON.parse(rawText));
      } catch (error) {
        fail(`invalid Value JSON in ${spec.filePath}: ${error.message}`, {cause: error});
      }
    }

    const dependencies = spec.dependencies.map((d) => ({
      role: d.role,
      artifact: objectRef(imageId, artifactIdRemap.get(d.artifactId) ?? d.artifactId),
    }));
    const derivedFrom = spec.derivedFrom.map((originId) =>
      objectRef(imageId, artifactIdRemap.get(originId) ?? originId),
    );

    const candidateInput = {
      languageId: spec.languageId,
      representation: spec.representation,
      logicalPath: spec.logicalPath,
      content: contentValue,
      dependencies,
      derivedFrom,
      metadata: spec.metadata,
    };

    // Check if an artifact already exists at spec.id (or a previously remapped id in this import)
    const alreadyMappedId = artifactIdRemap.get(spec.id);
    if (alreadyMappedId) {
      // eslint-disable-next-line no-await-in-loop
      const mappedExisting = await images.getRecord(imageId, alreadyMappedId);
      if (codeArtifactEqualsSpec(mappedExisting, candidateInput)) {
        reusedArtifactIds.add(alreadyMappedId);
        continue;
      }
    }

    // eslint-disable-next-line no-await-in-loop
    const existingAtOriginalId = await images.getRecord(imageId, spec.id);
    if (!existingAtOriginalId) {
      // Create at the original id!
      // eslint-disable-next-line no-await-in-loop
      await images.putCodeArtifact(imageId, {
        id: spec.id,
        ...candidateInput,
      });
      artifactIdRemap.set(spec.id, spec.id);
      createdArtifactIds.add(spec.id);
    } else if (codeArtifactEqualsSpec(existingAtOriginalId, candidateInput)) {
      // Unchanged: reuse existing CodeArtifact at spec.id with zero writes!
      artifactIdRemap.set(spec.id, spec.id);
      reusedArtifactIds.add(spec.id);
    } else {
      // Content or dependency changed on an existing immutable CodeArtifact id:
      // mint a deterministic revision id from content hash (or reuse if that revision id already exists).
      const hashHex = provider.sha256(utf8Encode(JSON.stringify(candidateInput))).slice(0, 12);
      let newId = `${spec.id}@${hashHex}`;
      // eslint-disable-next-line no-await-in-loop
      const existingAtRevisionId = await images.getRecord(imageId, newId);
      if (existingAtRevisionId) {
        if (codeArtifactEqualsSpec(existingAtRevisionId, candidateInput)) {
          artifactIdRemap.set(spec.id, newId);
          reusedArtifactIds.add(newId);
          continue;
        }
        const prefix = `${spec.id}@`;
        newId = mint(imageId, isReservedAllocatedRecordId(prefix) ? '' : prefix);
      }
      // eslint-disable-next-line no-await-in-loop
      await images.putCodeArtifact(imageId, {
        id: newId,
        ...candidateInput,
      });
      artifactIdRemap.set(spec.id, newId);
      createdArtifactIds.add(newId);
    }
  }

  const rootOriginalId = memberSpec.artifacts[memberSpec.artifacts.length - 1].id;
  const resolvedRootId = artifactIdRemap.get(rootOriginalId) ?? rootOriginalId;
  return objectRef(imageId, resolvedRootId);
}

async function importGraphBundleMemberClosure({
  images,
  imageId,
  memberSpec,
  files,
  existingMemberTarget,
  strictBundleContentIdentity = false,
  observe,
  observeClosure,
  mint,
  crypto,
}) {
  if (!Object.hasOwn(files, memberSpec.entryPath)) {
    fail(`missing projected bundle file ${memberSpec.entryPath} for member ${memberSpec.key}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(files[memberSpec.entryPath]);
  } catch (error) {
    fail(`invalid JSON in projected bundle ${memberSpec.entryPath}: ${error.message}`, {cause: error});
  }
  const bundle = parsed?.bundle ?? parsed;
  assertGraphBundleV1(bundle);
  const actualIdentity = contentIdentityForBundle(bundle, {crypto});
  if (strictBundleContentIdentity && parsed?.contentIdentity && parsed.contentIdentity !== actualIdentity) {
    fail(
      `projected bundle ${memberSpec.entryPath} contentIdentity mismatch: declared ${parsed.contentIdentity}, actual ${actualIdentity}`,
    );
  }

  // Check if the currently linked member target in `imageId` already has the exact same bundle contentIdentity!
  if (existingMemberTarget && existingMemberTarget.imageId === imageId) {
    // The comparison below exports the existing target, so it reads that target's whole reference
    // closure: the same records, in the same rounds, as the export of that member (ADR 0106).
    await observeClosure([existingMemberTarget]);
    const existingRecord = await images.getRecord(imageId, existingMemberTarget.objectId);
    if (existingRecord) {
      const currentExport = await exportGraphBundleWithSourceMap({
        images,
        roots: {root: existingMemberTarget},
        referencePolicy: {classify: () => 'internal'},
        crypto,
      });
      if (currentExport.contentIdentity === actualIdentity) {
        return {
          targetRef: existingMemberTarget,
          reused: true,
        };
      }
    }
  }

  // If `localIdToObjectId` is present and all records are shapes/objects that can be
  // created or updated at their stable objectIds in `imageId`, reconcile in place!
  const localIdToObjectId = isPlainObject(parsed?.localIdToObjectId) ? parsed.localIdToObjectId : null;
  const canReconcileInPlace =
    localIdToObjectId !== null
    && Object.keys(bundle.externals ?? {}).length === 0
    && Object.entries(bundle.records).every(
      ([localId, rec]) =>
        typeof localIdToObjectId[localId] === 'string'
        && localIdToObjectId[localId].length > 0
        && (rec.kind === 'shape' || rec.kind === 'object'),
    );

  if (canReconcileInPlace) {
    function rewritePortableValue(val) {
      if (!val || typeof val !== 'object') return val;
      if (val.kind === 'local-ref') {
        return objectRef(imageId, localIdToObjectId[val.localId]);
      }
      if (Array.isArray(val)) return val.map(rewritePortableValue);
      if (val.kind === 'array' && Array.isArray(val.elements)) {
        return {kind: 'array', elements: val.elements.map(rewritePortableValue)};
      }
      if (val.kind === 'map' && Array.isArray(val.entries)) {
        return {
          kind: 'map',
          entries: val.entries.map(([k, v]) => [rewritePortableValue(k), rewritePortableValue(v)]),
        };
      }
      return val;
    }

    // One round: the record at every id the file maps a bundle record to is read below.
    await observe(Object.keys(bundle.records).map((localId) => ({imageId, objectId: localIdToObjectId[localId]})));

    // 1. Ensure all Shapes first
    for (const [localId, rec] of Object.entries(bundle.records)) {
      if (rec.kind !== 'shape') continue;
      const shapeId = localIdToObjectId[localId];
      // eslint-disable-next-line no-await-in-loop
      await ensureShape(images, imageId, {
        id: shapeId,
        slots: rec.slots,
        ...(rec.indexed !== undefined ? {indexed: rec.indexed} : {}),
      });
    }

    // 2. Partition Objects into missing (create atomically via createRecords) and existing (update via putObject)
    const missingObjectInputs = [];
    const existingObjectUpdates = [];
    for (const [localId, rec] of Object.entries(bundle.records)) {
      if (rec.kind !== 'object') continue;
      const objId = localIdToObjectId[localId];
      // eslint-disable-next-line no-await-in-loop
      const existingObj = await images.getObject(imageId, objId);
      const shapeRef = rewritePortableValue(rec.shape);
      const behaviorRef = rec.behavior ? rewritePortableValue(rec.behavior) : null;
      const slots = {};
      for (const [slotId, slotVal] of Object.entries(rec.slots ?? {})) {
        slots[slotId] = rewritePortableValue(slotVal);
      }
      const indexed = Array.isArray(rec.indexed) ? rec.indexed.map(rewritePortableValue) : undefined;
      const candidateObj = {
        kind: 'object',
        id: objId,
        shape: shapeRef,
        behavior: behaviorRef,
        slots,
        ...(indexed !== undefined ? {indexed} : {}),
        metadata: existingObj?.metadata ?? {},
      };
      if (!existingObj) {
        missingObjectInputs.push(candidateObj);
      } else {
        existingObjectUpdates.push({existingObj, candidateObj});
      }
    }

    if (missingObjectInputs.length > 0) {
      await images.createRecords(imageId, missingObjectInputs);
    }
    for (const {existingObj, candidateObj} of existingObjectUpdates) {
      const {kind: _kind, ...putPayload} = candidateObj;
      // eslint-disable-next-line no-await-in-loop
      await images.putObject(imageId, putPayload, {expectedVersion: existingObj._version});
    }

    const rootLocalId = bundle.roots.root ?? Object.values(bundle.roots)[0];
    return {
      targetRef: objectRef(imageId, localIdToObjectId[rootLocalId]),
      reused: false,
    };
  }

  // General heterogeneous graph bundle import via prepareGraphBundleImport + createRecords
  // Every record gets an id minted here, through the plan, which knows which provider made it.
  const hashing = crypto ?? getDefaultCryptoProvider();
  const plan = await prepareGraphBundleImport({
    images,
    targetImageId: imageId,
    bundle,
    expectedContentIdentity: actualIdentity,
    crypto: {sha256: (bytes) => hashing.sha256(bytes), uuid: () => mint(imageId)},
  });
  await images.createRecords(imageId, plan.recordInputs);
  const rootKey = Object.hasOwn(plan.roots, 'root') ? 'root' : Object.keys(plan.roots)[0];
  return {
    targetRef: plan.roots[rootKey],
    reused: false,
  };
}

// --- The import plan: what RESOLVE read and the writes APPLY will make (ADR 0110) ---

// The record model owners, by kind. A planned record is normalized by its owner before the
// references owner enumerates its edges, so the plan has no edge enumeration of its own.
const RECORD_MODEL = Object.freeze({
  shape: createShapeRecord,
  object: createObjectRecord,
  'code-artifact': createCodeArtifactRecord,
  'lexical-environment': createLexicalEnvironmentRecord,
  block: createBlockRecord,
});
// Record kinds that are executable material. The import stores them and evaluates none.
const EXECUTABLE_KINDS = Object.freeze(new Set(['block', 'code-artifact']));
// A position of the references owner (`positionedReferencesOfRecord`), compared part by part.
const isPosition = (position, ...parts) => position.length === parts.length && parts.every((part, index) => position[index] === part);

// Convert a planned record into the canonical createRecords/publishRecordChangesAtFrontier spec,
// stripping plan-internal fields (`imageId`, `_version`) and preserving only the fields the Image
// service's record-input whitelist admits.
function toPublicationSpec(record) {
  switch (record.kind) {
    case 'shape':
      return {
        kind: 'shape',
        id: record.id,
        slots: record.slots ?? [],
        ...(record.indexed !== undefined ? {indexed: record.indexed} : {}),
        ...(record.metadata !== undefined ? {metadata: record.metadata} : {}),
      };
    case 'object':
      return {
        kind: 'object',
        id: record.id,
        shape: record.shape,
        behavior: record.behavior ?? null,
        slots: record.slots ?? {},
        ...(record.indexed !== undefined ? {indexed: record.indexed} : {}),
        ...(record.metadata !== undefined ? {metadata: record.metadata} : {}),
      };
    case 'code-artifact':
      return {
        kind: 'code-artifact',
        id: record.id,
        languageId: record.languageId ?? null,
        representation: record.representation,
        content: record.content,
        logicalPath: record.logicalPath ?? null,
        dependencies: record.dependencies ?? [],
        derivedFrom: record.derivedFrom ?? [],
        ...(record.metadata !== undefined ? {metadata: record.metadata} : {}),
      };
    case 'lexical-environment':
      return {
        kind: 'lexical-environment',
        id: record.id,
        parent: record.parent ?? null,
        bindings: record.bindings ?? {},
        ...(record.metadata !== undefined ? {metadata: record.metadata} : {}),
      };
    case 'block':
      return {
        kind: 'block',
        id: record.id,
        code: record.code,
        environment: record.environment ?? null,
        ...(record.metadata !== undefined ? {metadata: record.metadata} : {}),
      };
    default:
      fail(`unsupported planned record kind: ${record?.kind}`);
  }
}

// A record the plan will write has no stored version yet. A later step that conditions on such a
// record carries this token.
class PlannedVersion {}

// RESOLVE runs the import against a plan, never against the Image. A read comes from storage,
// each record once. A write is not made: it is appended to `writes`, the one list of the plan, and
// the record it would leave is what every later read finds in place of what storage holds.
// `writes` is the only structure a write enters. The write demands, the edge classification, the
// list of created records and APPLY all go over that list, so no write can be applied that was
// not classified. `planned` is its index by id for reads, and is changed in the same place
// (`appendWrite`) and nowhere else.
//
// Two views share one plan. `records` serves the records the caller's files name and what those
// reference: each is demanded (`demandRead`, in rounds through `observe` and `observeClosure`, or
// alone) before it is read from storage. `projectStorage` serves the working-state owner. Through
// it three kinds of record are read with no demand of their own: the Project object `project`,
// which the caller of RESOLVE demands first; the records of the Project representation
// (`PROJECT_REPRESENTATION_IDS`); and the records the stored Project object's indexed part names,
// which the working-state owner reads as the Project's member records. Any other record read
// through it is demanded like a record of `records`: a member record id that the Project does
// not link is only a name the caller's key produced. A record the plan itself holds is the
// plan's content and is served as it is.
//
// A write through `records` is at an id the caller's files select. Two rules decide it before it
// enters the list (`admitSelectedWrite`):
//
// - It never lands on a record of the Project's own representation: the Project object, the
//   representation records, a member record the stored Project links, or the member record id a
//   manifest key derives. Only the working-state owner writes those, through `projectStorage`.
// - It never lands on an id the plan already writes. One id has one write of the files' choosing,
//   so a later write cannot replace, in the plan's index, a record whose edges were never
//   classified, and APPLY never meets two incompatible writes at one id.
//
// In both cases the write is refused in RESOLVE, with nothing written. One case is not a write
// and is dropped: an object identical to the record already there. A member whose closure reaches
// the representation records carries such copies (a subproject member does), and two members
// whose closures share a record both carry it. The record there is compared only if the plan
// holds it or `object/read` on the id has been demanded, and never at an id the import minted;
// otherwise the refusal is decided from the id alone and nothing is read.
//
// The working-state owner writes the Project object several times in one import (create, one
// link per added member, the final name, namespace and member list). Those repeated writes are
// its own sequence and stay in the list, each classified. Every id it writes at is one of the
// Project's own, which a file cannot select, so its writes and the files' never meet at one id.
//
// `mint` allocates an id through `allocateRecordId`. An owner-allocated id is left out of the
// demands under the four conditions stated there. Here (c) holds because the two callers of `mint`
// store the record with an insert-only write (`putCodeArtifact`, `createRecords`), and (d) because
// RESOLVE reads the id and refuses the import, before any write and without describing the
// occupant, if a record is there (`refuseOccupiedAllocations`), and APPLY turns a later collision
// into a refusal that names neither the id nor the occupant. An id from a supplied `crypto` is
// caller-selected: `object/read` on it is demanded in `mint`, before anything inspects it, and
// `object/write` with the other writes (the managed upgrade demands every batch id whatever the
// provider, bead `lagrange-images-awai`).
async function createImportPlan(images, {project, demandRead, crypto}) {
  const allocator = createCanonicalRecordAllocator({crypto, label: 'file projection import record id'});
  const stored = new TupleMap(2);
  const planned = new TupleMap(2);
  const ownerMinted = new TupleMap(2);
  const readDemanded = new TupleSet(2);
  const minted = new TupleSet(2);
  const writes = [];
  let linked = null;

  async function fromStorage(imageId, objectId) {
    if (!stored.has([imageId, objectId])) {
      stored.set([imageId, objectId], (await images.getRecord(imageId, objectId)) ?? null);
    }
    return stored.get([imageId, objectId]);
  }
  async function current(imageId, objectId) {
    if (planned.has([imageId, objectId])) return planned.get([imageId, objectId]);
    return await fromStorage(imageId, objectId);
  }
  // Every read demand of the plan goes through here, so the plan knows which ids `object/read`
  // has been demanded for, and no id is demanded twice.
  function demandReadOnce(identities) {
    const fresh = identities.filter(({imageId, objectId}) => !readDemanded.has([imageId, objectId]));
    demandRead(fresh);
    for (const {imageId, objectId} of fresh) readDemanded.add([imageId, objectId]);
  }
  // The one demand-round helper, reading through the plan.
  const observer = await observeRecordsInDemandRounds({read: current, demandRead: demandReadOnce});
  async function demandedRecord(imageId, objectId) {
    if (!planned.has([imageId, objectId])) await observer.observe([{imageId, objectId}]);
    return await current(imageId, objectId);
  }
  async function isProjectStorage(imageId, objectId) {
    if (imageId !== project.imageId) return false;
    if (objectId === project.objectId || PROJECT_REPRESENTATION_IDS.has(objectId)) return true;
    if (linked === null) {
      const record = await fromStorage(project.imageId, project.objectId);
      const indexed = record?.kind === 'object' && Array.isArray(record.indexed) ? record.indexed : [];
      linked = new Set(
        indexed
          .filter((reference) => (
            isObjectRef(reference)
            && reference.imageId === project.imageId
            && isProjectMemberObjectId(project.projectId, reference.objectId)
          ))
          .map((reference) => reference.objectId),
      );
    }
    return linked.has(objectId);
  }
  async function projectStorageRecord(imageId, objectId) {
    return (await isProjectStorage(imageId, objectId))
      ? await current(imageId, objectId)
      : await demandedRecord(imageId, objectId);
  }
  // A record of the Project's own representation, which no file may select as a destination: its
  // storage, or the member record id a manifest key derives.
  async function isProjectOwned(imageId, objectId) {
    return (await isProjectStorage(imageId, objectId))
      || (imageId === project.imageId && project.memberRecordIds.has(objectId));
  }
  // The edges the working-state owner's representation consists of (ADR 0110, "Edges of the
  // Project representation"), each at its one structural position:
  //   the Project object   its Shape; the "none" marker in the namespace slot; in the indexed
  //                        part, the member record id the working-state owner derives for a
  //                        manifest key (`project.memberRecordIds`)
  //   such a member record its Shape
  // No other edge is infrastructure, whatever record holds it and wherever it points.
  function isInfrastructureEdge(from, position, to) {
    if (from.imageId !== project.imageId || to.imageId !== project.imageId) return false;
    if (from.objectId === project.objectId) {
      if (isPosition(position, 'shape')) return to.objectId === PROJECT_SHAPE_ID;
      if (isPosition(position, 'slot', PROJECT_NAMESPACE_SLOT)) return to.objectId === PROJECT_NONE_ID;
      return isPosition(position, 'indexed') && project.memberRecordIds.has(to.objectId);
    }
    return project.memberRecordIds.has(from.objectId)
      && isPosition(position, 'shape') && to.objectId === PROJECT_MEMBER_SHAPE_ID;
  }
  // Decide a write the caller's files select. Null admits it; a record means the write is dropped
  // because that identical object is already there.
  async function admitSelectedWrite(imageId, kind, input) {
    const key = [imageId, input.id];
    const owned = await isProjectOwned(imageId, input.id);
    if (!owned && !planned.has(key)) return null;
    // The record there is compared only for an object write, only if the plan holds it or its read
    // was demanded, and never at an id the import minted: a minted id is where a new record goes,
    // not a record's own id.
    const comparable = kind === 'object' && !minted.has(key) && (planned.has(key) || readDemanded.has(key));
    const existing = comparable ? await current(imageId, input.id) : null;
    if (kind === 'object' && existing?.kind === 'object' && objectProjection(existing) === objectProjection(input)) {
      return existing;
    }
    return fail(owned
      ? `Project file projection import refused: a file selects ${imageId}/${input.id} as a destination, `
        + "and that is a record of the Project's own representation"
      : `Project file projection import refused: two writes of this import select ${imageId}/${input.id}, `
        + 'and they are not one identical object');
  }
  function mint(imageId, prefix = '') {
    const id = allocator.mint(prefix);
    minted.add([imageId, id]);
    if (allocator.ownerAllocated) ownerMinted.set([imageId, id], {imageId, objectId: id});
    // An id from a supplied `crypto` is the caller's choice: demanded here, before the plan or
    // the Image service looks at what is there.
    else demandReadOnce([{imageId, objectId: id}]);
    return id;
  }
  // Coalesce `writes` into the ONE ordered, deduplicated change list for
  // `GraphImageService.publishRecordChangesAtFrontier(targetImageId, changes, expectedFrontier)`.
  // Repeated writes to the same id (only possible for `projectStorage`, e.g. creating a Project
  // then appending members then setting metadata) collapse to the final planned state while
  // preserving whether the id started as an insert-only creation or an update of an existing
  // stored record.
  async function buildPublicationPlan(targetImageId) {
    const finalById = new Map();
    for (const write of writes) {
      if (write.imageId !== targetImageId) {
        fail(`Project file projection import cannot publish records across Images: ${write.imageId} !== ${targetImageId}`);
      }
      for (const record of write.records) {
        const previous = finalById.get(record.id);
        finalById.set(record.id, {
          record,
          insertOnly: previous ? previous.insertOnly : write.insertOnly,
        });
      }
    }
    const changes = [];
    const creations = [];
    const freshlyCreated = new TupleSet(2);
    for (const {record, insertOnly} of finalById.values()) {
      // eslint-disable-next-line no-await-in-loop
      const before = await fromStorage(targetImageId, record.id);
      const spec = toPublicationSpec(record);
      const isInsert = !before || insertOnly;
      if (isInsert) {
        changes.push({insert: spec});
        creations.push({
          imageId: targetImageId,
          objectId: spec.id,
          kind: spec.kind,
          ...(spec.kind === 'code-artifact' ? {representation: spec.representation} : {}),
          executable: EXECUTABLE_KINDS.has(spec.kind),
        });
        // ADR 0067 fresh-target edge exemption applies ONLY to genuinely new records created
        // by this same atomic publication (never to an occupied pre-existing id).
        if (!before) freshlyCreated.add([targetImageId, spec.id]);
      } else {
        changes.push({update: spec, expectedVersion: before._version});
      }
    }
    return {changes, creations, freshlyCreated};
  }
  // Every edge added by the final planned changes, classified against what storage held at
  // RESOLVE time:
  //   infrastructure  one of the four fixed-position edges of the Project representation
  //                   (`isInfrastructureEdge`).
  //   created         an edge to a genuinely new record created in THIS SAME atomic publication
  //                   (`freshlyCreated`, independently admitted by `project/materialize`).
  //   demanded        any other: `object/edge-write` on the target, whether or not the import
  //                   reads it or it exists.
  async function classifyEdges(targetImageId, changes, freshlyCreated) {
    const edges = [];
    for (const change of changes) {
      const spec = change.insert ?? change.update;
      // eslint-disable-next-line no-await-in-loop
      const before = await fromStorage(targetImageId, spec.id);
      const from = {imageId: targetImageId, objectId: spec.id};
      const normalized = RECORD_MODEL[spec.kind]({...spec, imageId: targetImageId});
      for (const {position, reference} of addedReferencesOfRecord(before, normalized)) {
        const to = {imageId: reference.imageId, objectId: reference.objectId};
        let classification = 'demanded';
        if (isInfrastructureEdge(from, position, to)) classification = 'infrastructure';
        else if (freshlyCreated.has([to.imageId, to.objectId])) classification = 'created';
        edges.push({from, position, to, classification});
      }
    }
    return edges;
  }
  function crossImageReads(targetImageId) {
    const reads = [];
    for (const [[readImageId, objectId], record] of stored.entries()) {
      if (readImageId === targetImageId) continue;
      reads.push({
        imageId: readImageId,
        objectId,
        expectedVersion: record ? record._version : null,
      });
    }
    reads.sort((a, b) => compareText(a.imageId, b.imageId) || compareText(a.objectId, b.objectId));
    return reads;
  }
  async function refuseOccupiedAllocations() {
    for (const {imageId, objectId} of ownerMinted.values()) {
      // eslint-disable-next-line no-await-in-loop
      if (await fromStorage(imageId, objectId)) {
        throw new OwnerAllocationCollisionError();
      }
    }
  }

  // The one place a write enters the plan. `selected` says the caller's files chose the ids
  // (`records`); otherwise the working-state owner did (`projectStorage`). `inputs` are the
  // records of the write, each with its kind, and `insertOnly` records whether the underlying
  // operation is insert-only (`putShape`, `putCodeArtifact`, `createRecords`, or `expectedVersion: 0`).
  async function appendWrite({selected, method, imageId, inputs, argsOf, insertOnly}) {
    const kept = [];
    const result = [];
    for (const input of inputs) {
      const id = requiredText(input.id, 'planned record id');
      // eslint-disable-next-line no-await-in-loop
      const dropped = selected ? await admitSelectedWrite(imageId, input.kind, input) : null;
      if (dropped) {
        result.push({record: dropped, dropped: true});
        continue;
      }
      const record = {...input, imageId, id, _version: new PlannedVersion()};
      // Held before the next input is admitted, so two inputs of one batch at one id meet the
      // same rule as two writes.
      planned.set([imageId, id], record);
      kept.push({input, record});
      result.push({record, dropped: false});
    }
    if (kept.length > 0) {
      writes.push({
        method,
        imageId,
        insertOnly,
        args: argsOf(kept.map(({input}) => input)),
        records: kept.map(({record}) => record),
      });
    }
    return result;
  }
  const planOne = (selected, method, kind, alwaysInsertOnly) => async (imageId, input, options) => {
    const {kind: _kind, ...fields} = input;
    const [{record}] = await appendWrite({
      selected,
      method,
      imageId,
      insertOnly: alwaysInsertOnly || options?.expectedVersion === 0,
      inputs: [{...fields, kind}],
      argsOf: () => (options === undefined ? [input] : [input, options]),
    });
    return record;
  };
  const view = (getRecord, selected) => Object.freeze({
    getRecord,
    async getObject(imageId, objectId) {
      const record = await getRecord(imageId, objectId);
      return record?.kind === 'object' ? record : null;
    },
    putShape: planOne(selected, 'putShape', 'shape', true),
    putObject: planOne(selected, 'putObject', 'object', false),
    putCodeArtifact: planOne(selected, 'putCodeArtifact', 'code-artifact', true),
    async createRecords(imageId, inputs) {
      const outcomes = await appendWrite({
        selected,
        method: 'createRecords',
        imageId,
        insertOnly: true,
        inputs,
        argsOf: (kept) => [kept],
      });
      // What the service returns: the records the batch creates.
      return outcomes.filter(({dropped}) => !dropped).map(({record}) => record);
    },
  });

  return Object.freeze({
    records: view(demandedRecord, true),
    projectStorage: view(projectStorageRecord, false),
    observe: observer.observe,
    observeClosure: observer.observeClosure,
    mint,
    allocator,
    isOwnerMinted: (imageId, objectId) => ownerMinted.has([imageId, objectId]),
    refuseOccupiedAllocations,
    buildPublicationPlan,
    classifyEdges,
    crossImageReads,
    writes,
  });
}

// APPLY: ONE atomic publication via `GraphImageService.publishRecordChangesAtFrontier` (ADR 0109,
// ADR 0110). Commits every admitted record, edge, Project bookkeeping record and history event in
// one backend transaction conditional on `expectedFrontier` (captured at the start of RESOLVE) and
// on every updated record's observed `_version`, or commits nothing.
//
// Cross-Image read stability is pre-flight checked immediately before publication (no multi-Image
// transaction lock exists). An owner-allocated `VersionConflictError` is translated statically to
// `OwnerAllocationCollisionError` (zero leaked id/version/cause, and zero partial writes).
async function applyImportPlan(images, {imageId, changes, expectedFrontier, crossImageReads, allocator}) {
  for (const {imageId: depImageId, objectId, expectedVersion} of crossImageReads) {
    // eslint-disable-next-line no-await-in-loop
    const latest = (await images.getRecord(depImageId, objectId)) ?? null;
    const actualVersion = latest ? latest._version : null;
    if (actualVersion !== expectedVersion) {
      fail(
        'Project file projection import refused: a cross-Image dependency changed between RESOLVE '
        + 'and APPLY; nothing was written',
      );
    }
  }
  if (changes.length === 0) return null;
  try {
    return await images.publishRecordChangesAtFrontier(imageId, changes, expectedFrontier);
  } catch (error) {
    throw translateOwnerAllocationCollision(error, allocator);
  }
}

// RESOLVE (ADR 0110): decide what importing `manifest` does, and write nothing. Captures
// `expectedFrontier` BEFORE reading the Project or any record in `imageId`, so any change to
// `imageId` (including a non-mutated dependency) between RESOLVE and APPLY advances the frontier
// and atomically rejects publication with zero writes.
async function resolveProjectFileProjectionImport({images, imageId, files, manifest, crypto, demandRead}) {
  const expectedFrontier = await images.frontier(imageId);
  const plan = await createImportPlan(images, {
    project: {
      imageId,
      projectId: manifest.projectId,
      objectId: projectObjectId(manifest.projectId),
      // The member record id the working-state owner derives for every manifest key. Each can
      // be no other Project's member record (`importableManifestFromFiles`). None is a
      // destination a file may select, and the links to them are the Project's own edges.
      memberRecordIds: new Set(manifest.members.map((member) => projectMemberObjectId(manifest.projectId, member.key))),
    },
    demandRead,
    crypto,
  });
  const {projectStorage} = plan;

  const namespaceRef = manifest.namespaceObjectId
    ? objectRef(imageId, manifest.namespaceObjectId)
    : null;

  // Ensure Project exists. A Project the plan creates has no members yet.
  const projectExists = Boolean(await projectStorage.getObject(imageId, projectObjectId(manifest.projectId)));
  const projectRef = await createProject({
    images: projectStorage,
    imageId,
    projectId: manifest.projectId,
    name: manifest.name,
    namespace: namespaceRef,
  });

  // Read current Project state so we can reconcile name/namespace/removed members and detect unchanged members
  const existingMembers = projectExists
    ? (await readProjectDescriptor({images: projectStorage, imageId, projectId: manifest.projectId})).members
    : [];
  const existingMemberByKey = new Map(existingMembers.map((m) => [m.key, m]));

  const artifactIdRemap = new Map();
  const reusedArtifactIds = new Set();
  const createdArtifactIds = new Set();
  const unchangedMemberKeys = [];
  const updatedMemberKeys = [];
  const addedMemberKeys = [];

  for (const memberSpec of manifest.members) {
    const prevMember = existingMemberByKey.get(memberSpec.key) ?? null;
    let targetRef;
    let bundleWasReused = false;
    if (memberSpec.projectionKind === 'code-artifact-closure') {
      // eslint-disable-next-line no-await-in-loop
      targetRef = await importCodeArtifactMemberClosure({
        images: plan.records,
        imageId,
        memberSpec,
        files,
        artifactIdRemap,
        reusedArtifactIds,
        createdArtifactIds,
        observe: plan.observe,
        mint: plan.mint,
        crypto,
      });
    } else {
      // eslint-disable-next-line no-await-in-loop
      const bundleResult = await importGraphBundleMemberClosure({
        images: plan.records,
        imageId,
        memberSpec,
        files,
        existingMemberTarget: prevMember?.target ?? null,
        observe: plan.observe,
        observeClosure: plan.observeClosure,
        mint: plan.mint,
        crypto,
      });
      targetRef = bundleResult.targetRef;
      bundleWasReused = bundleResult.reused;
    }

    if (!prevMember) {
      addedMemberKeys.push(memberSpec.key);
      // eslint-disable-next-line no-await-in-loop
      await addProjectMember({
        images: projectStorage,
        imageId,
        projectId: manifest.projectId,
        key: memberSpec.key,
        role: memberSpec.role,
        target: targetRef,
      });
    } else if (
      prevMember.role === memberSpec.role
      && prevMember.target.imageId === targetRef.imageId
      && prevMember.target.objectId === targetRef.objectId
      && (memberSpec.projectionKind === 'code-artifact-closure' || bundleWasReused)
    ) {
      unchangedMemberKeys.push(memberSpec.key);
    } else if (
      prevMember.role === memberSpec.role
      && prevMember.target.imageId === targetRef.imageId
      && prevMember.target.objectId === targetRef.objectId
      && memberSpec.projectionKind === 'graph-bundle'
    ) {
      updatedMemberKeys.push(memberSpec.key);
    } else {
      updatedMemberKeys.push(memberSpec.key);
      if (prevMember.role !== memberSpec.role) {
        // Update member object's role and target directly
        const memId = projectMemberObjectId(manifest.projectId, memberSpec.key);
        // eslint-disable-next-line no-await-in-loop
        const memObj = await projectStorage.getObject(imageId, memId);
        // eslint-disable-next-line no-await-in-loop
        await projectStorage.putObject(
          imageId,
          {
            id: memId,
            shape: memObj.shape,
            behavior: null,
            slots: {
              ...memObj.slots,
              'project-member-role': textValue(memberSpec.role),
              'project-member-target': targetRef,
            },
            metadata: memObj.metadata ?? {project: 'member'},
          },
          {expectedVersion: memObj._version},
        );
      } else {
        // eslint-disable-next-line no-await-in-loop
        await addProjectMember({
          images: projectStorage,
          imageId,
          projectId: manifest.projectId,
          key: memberSpec.key,
          role: memberSpec.role,
          target: targetRef,
        });
      }
    }
  }

  // Reconcile Project name, namespace, and removed members on the Project object if needed
  const desiredMemberKeys = new Set(manifest.members.map((m) => m.key));
  const removedMemberKeys = existingMembers
    .map((m) => m.key)
    .filter((k) => !desiredMemberKeys.has(k));

  const projectObj = await projectStorage.getObject(imageId, projectRef.objectId);
  const currentName = projectObj.slots['project-name']?.value;
  const currentNamespaceRef = projectObj.slots['project-namespace'];
  const desiredNamespaceSlotRef = namespaceRef ?? objectRef(imageId, PROJECT_NONE_ID);
  const namespaceChanged =
    !isObjectRef(currentNamespaceRef)
    || currentNamespaceRef.imageId !== desiredNamespaceSlotRef.imageId
    || currentNamespaceRef.objectId !== desiredNamespaceSlotRef.objectId;

  if (
    currentName !== manifest.name
    || namespaceChanged
    || removedMemberKeys.length > 0
    || manifest.gitDependencies.length > 0
  ) {
    const removedMemberObjectIds = new Set(
      removedMemberKeys.map((k) => projectMemberObjectId(manifest.projectId, k)),
    );
    const updatedIndexed = (projectObj.indexed ?? []).filter(
      (ref) => !(isObjectRef(ref) && removedMemberObjectIds.has(ref.objectId)),
    );
    await projectStorage.putObject(
      imageId,
      {
        id: projectObj.id,
        shape: projectObj.shape,
        behavior: null,
        slots: {
          ...projectObj.slots,
          'project-name': textValue(manifest.name),
          'project-namespace': desiredNamespaceSlotRef,
        },
        indexed: updatedIndexed,
        metadata: {
          ...(projectObj.metadata ?? {project: 'working-state'}),
          ...(manifest.gitDependencies.length > 0 ? {gitDependencies: manifest.gitDependencies} : {}),
        },
      },
      {expectedVersion: projectObj._version},
    );
  }

  // An id the default provider allocated is not demanded by id. If a record is already there the
  // import stops here, before any write, without disclosing the id or occupant.
  await plan.refuseOccupiedAllocations();
  // Every id the plan writes at has now been demanded to read (an id from a supplied `crypto`
  // when it was minted), or is the Project's own storage, or is an owner-allocated id found free.
  const {changes, creations, freshlyCreated} = await plan.buildPublicationPlan(imageId);
  const edges = await plan.classifyEdges(imageId, changes, freshlyCreated);
  const crossImageReads = plan.crossImageReads(imageId);

  return {
    changes,
    edges,
    creations,
    expectedFrontier,
    crossImageReads,
    allocator: plan.allocator,
    isOwnerMinted: plan.isOwnerMinted,
    outcome: {
      projectRef,
      addedMemberKeys: addedMemberKeys.sort(compareText),
      updatedMemberKeys: updatedMemberKeys.sort(compareText),
      removedMemberKeys: removedMemberKeys.sort(compareText),
      unchangedMemberKeys: unchangedMemberKeys.sort(compareText),
      reusedArtifactIds: [...reusedArtifactIds].sort(compareText),
      createdArtifactIds: [...createdArtifactIds].sort(compareText),
    },
  };
}

// The one import, for the unauthorised function and the authorized seam alike: RESOLVE, then
// `demandWrite` on every caller-selected record id, `demandEdgeWrite` on every new/changed edge to
// a non-fresh record, `admitCreations` (`project/materialize`) on every distinct `(kind,
// representation?)` of freshly created records, then ONE atomic `publishRecordChangesAtFrontier`
// APPLY. Nothing is written before every demand returns.
async function importManifestIntoImage({
  images, imageId, files, manifest, crypto, demandRead, demandWrite, demandEdgeWrite, admitCreations,
}) {
  const {
    changes,
    edges,
    creations,
    expectedFrontier,
    crossImageReads,
    allocator,
    isOwnerMinted,
    outcome,
  } = await resolveProjectFileProjectionImport({
    images, imageId, files, manifest, crypto, demandRead,
  });
  demandWrite(
    changes
      .map((change) => ({imageId, objectId: (change.insert ?? change.update).id}))
      .filter((identity) => !isOwnerMinted(identity.imageId, identity.objectId)),
  );
  // A new or changed edge to a record this import does not create needs `object/edge-write` on
  // its target, the operation and resource of the creation and mutation lanes (ADR 0062, 0065).
  // Edges to genuinely new records created in THIS SAME atomic publication are exempt (ADR 0067),
  // once those creations are independently admitted below.
  demandEdgeWrite(edges.filter((edge) => edge.classification === 'demanded').map((edge) => edge.to));
  // Every freshly created record in `changes` (Shapes, Objects, CodeArtifacts with exact
  // representation, LexicalEnvironments, Blocks — owner-allocated and caller-selected alike, with
  // zero hidden creation exemptions) must be explicitly admitted by `project/materialize`.
  admitCreations(creations);
  await applyImportPlan(images, {imageId, changes, expectedFrontier, crossImageReads, allocator});

  const descriptor = await readProjectDescriptor({
    images,
    imageId,
    projectId: manifest.projectId,
  });

  return deepFreeze({
    projectId: manifest.projectId,
    imageId,
    projectRef: outcome.projectRef,
    descriptor,
    gitDependencies: manifest.gitDependencies,
    addedMemberKeys: outcome.addedMemberKeys,
    updatedMemberKeys: outcome.updatedMemberKeys,
    removedMemberKeys: outcome.removedMemberKeys,
    unchangedMemberKeys: outcome.unchangedMemberKeys,
    reusedArtifactIds: outcome.reusedArtifactIds,
    createdArtifactIds: outcome.createdArtifactIds,
  });
}

// The manifest of an import: the parsed manifest, with one more rule than the other readers of a
// manifest have. The import treats the member record id that the working-state owner derives for
// a manifest key as this Project's own record: no file may select it as a destination, and the
// Project's link to it needs no `object/edge-write`. A key whose derived id could also be a
// member record of another Project (`projectMemberKeyIsUnambiguous`) would let the caller's input
// claim that for a record that is not this Project's, so such a key is refused. The refusal is
// decided from the manifest alone, before any authority check and before anything is read.
function importableManifestFromFiles(files, manifestPath) {
  const parsed = parseManifestFromFiles(files, manifestPath);
  projectObjectId(parsed.manifest.projectId);
  for (const member of parsed.manifest.members) {
    if (!projectMemberKeyIsUnambiguous(parsed.manifest.projectId, member.key)) {
      fail(
        `Project file projection import refused: the member key ${member.key} cannot be imported, `
        + 'because the record id it derives could be a member record of another Project',
      );
    }
  }
  return parsed;
}

async function importProjectFileProjection({
  images,
  imageId,
  files,
  manifestPath = DEFAULT_PROJECT_MANIFEST_PATH,
  crypto,
} = {}) {
  if (
    !images
    || typeof images.getRecord !== 'function'
    || typeof images.getObject !== 'function'
    || typeof images.frontier !== 'function'
    || typeof images.publishRecordChangesAtFrontier !== 'function'
  ) {
    fail(
      'importProjectFileProjection requires an ImageService with getRecord, getObject, frontier, '
      + 'and publishRecordChangesAtFrontier',
    );
  }
  requiredText(imageId, 'imageId');
  const {manifest} = importableManifestFromFiles(files, manifestPath);
  // The trusted-host path: the same RESOLVE and APPLY, with demands that ask nothing.
  return await importManifestIntoImage({
    images,
    imageId,
    files,
    manifest,
    crypto,
    demandRead: () => {},
    demandWrite: () => {},
    demandEdgeWrite: () => {},
    admitCreations: () => {},
  });
}

// --- Diff Project File Projections ---

function diffProjectFileProjection({
  leftFiles,
  rightFiles,
  manifestPath = DEFAULT_PROJECT_MANIFEST_PATH,
} = {}) {
  const leftParsed = parseManifestFromFiles(leftFiles, manifestPath);
  const rightParsed = parseManifestFromFiles(rightFiles, manifestPath);

  const allPaths = [...new Set([...Object.keys(leftFiles), ...Object.keys(rightFiles)])].sort(compareText);
  const addedFiles = [];
  const removedFiles = [];
  const modifiedFiles = [];
  const unchangedFiles = [];

  for (const filePath of allPaths) {
    const inLeft = Object.hasOwn(leftFiles, filePath);
    const inRight = Object.hasOwn(rightFiles, filePath);
    if (!inLeft && inRight) {
      addedFiles.push(filePath);
    } else if (inLeft && !inRight) {
      removedFiles.push(filePath);
    } else if (leftFiles[filePath] !== rightFiles[filePath]) {
      modifiedFiles.push(filePath);
    } else {
      unchangedFiles.push(filePath);
    }
  }

  const leftMembers = new Map(leftParsed.manifest.members.map((m) => [m.key, m]));
  const rightMembers = new Map(rightParsed.manifest.members.map((m) => [m.key, m]));
  const allMemberKeys = [...new Set([...leftMembers.keys(), ...rightMembers.keys()])].sort(compareText);
  const modifiedFileSet = new Set([...addedFiles, ...removedFiles, ...modifiedFiles]);

  const addedMembers = [];
  const removedMembers = [];
  const modifiedMembers = [];
  const unchangedMembers = [];

  for (const key of allMemberKeys) {
    const l = leftMembers.get(key);
    const r = rightMembers.get(key);
    if (!l && r) {
      addedMembers.push(key);
    } else if (l && !r) {
      removedMembers.push(key);
    } else {
      const lPaths = l.projectionKind === 'code-artifact-closure'
        ? l.artifacts.map((a) => a.filePath)
        : [l.entryPath];
      const rPaths = r.projectionKind === 'code-artifact-closure'
        ? r.artifacts.map((a) => a.filePath)
        : [r.entryPath];
      const anyFileChanged =
        l.role !== r.role
        || l.projectionKind !== r.projectionKind
        || lPaths.length !== rPaths.length
        || lPaths.some((p, idx) => p !== rPaths[idx] || modifiedFileSet.has(p));
      if (anyFileChanged) {
        modifiedMembers.push(key);
      } else {
        unchangedMembers.push(key);
      }
    }
  }

  const nameChanged = leftParsed.manifest.name !== rightParsed.manifest.name;
  const namespaceChanged = leftParsed.manifest.namespaceObjectId !== rightParsed.manifest.namespaceObjectId;
  const gitDependenciesChanged =
    JSON.stringify(leftParsed.manifest.gitDependencies) !== JSON.stringify(rightParsed.manifest.gitDependencies);

  const identical =
    addedFiles.length === 0
    && removedFiles.length === 0
    && modifiedFiles.length === 0;

  return deepFreeze({
    format: PROJECT_FILE_PROJECTION_DIFF_V1,
    identical,
    manifestChanges: {
      nameChanged,
      namespaceChanged,
      gitDependenciesChanged,
    },
    fileChanges: {
      added: addedFiles,
      removed: removedFiles,
      modified: modifiedFiles,
      unchanged: unchangedFiles,
    },
    memberChanges: {
      added: addedMembers,
      removed: removedMembers,
      modified: modifiedMembers,
      unchanged: unchangedMembers,
    },
  });
}

async function diffProjectAgainstFileProjection({
  images,
  imageId,
  projectId,
  files,
  manifestPath = DEFAULT_PROJECT_MANIFEST_PATH,
  crypto,
} = {}) {
  const {manifest} = parseManifestFromFiles(files, manifestPath);
  const currentProjection = await exportProjectFileProjection({
    images,
    imageId,
    projectId: projectId ?? manifest.projectId,
    gitDependencies: manifest.gitDependencies,
    manifestPath,
    crypto,
  });
  return diffProjectFileProjection({
    leftFiles: currentProjection.files,
    rightFiles: files,
    manifestPath,
  });
}

// --- Filesystem Directory Adapter (Dynamic node:fs/promises + node:path) ---

async function writeProjectFileProjectionToDirectory({
  directory,
  projection,
  cleanStaleFiles = false,
} = {}) {
  requiredText(directory, 'directory');
  const files = isPlainObject(projection?.files) ? projection.files : projection;
  const {manifestPath} = parseManifestFromFiles(files, projection?.manifestPath ?? DEFAULT_PROJECT_MANIFEST_PATH);

  const fs = await import('node:fs/promises');
  const pathMod = await import('node:path');
  const rootDir = pathMod.resolve(directory);
  await fs.mkdir(rootDir, {recursive: true});

  const writtenPaths = [];
  for (const [relPath, content] of Object.entries(files)) {
    const normalizedRel = normalizeRelativeProjectionPath(relPath);
    const targetFullPath = pathMod.resolve(rootDir, normalizedRel);
    const relativeCheck = pathMod.relative(rootDir, targetFullPath);
    if (relativeCheck.startsWith('..') || pathMod.isAbsolute(relativeCheck)) {
      fail(`projection path escapes target directory: ${relPath}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await fs.mkdir(pathMod.dirname(targetFullPath), {recursive: true});
    // eslint-disable-next-line no-await-in-loop
    await fs.writeFile(targetFullPath, content, 'utf8');
    writtenPaths.push(normalizedRel);
  }

  if (cleanStaleFiles) {
    const expectedSet = new Set(writtenPaths);
    async function cleanDir(currentDir, prefix = '') {
      const entries = await fs.readdir(currentDir, {withFileTypes: true});
      for (const entry of entries) {
        if (entry.name === '.git') continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = pathMod.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          // eslint-disable-next-line no-await-in-loop
          await cleanDir(full, rel);
        } else if (entry.isFile() && !expectedSet.has(rel)) {
          // eslint-disable-next-line no-await-in-loop
          await fs.unlink(full);
        }
      }
    }
    await cleanDir(rootDir, '');
  }

  return deepFreeze({
    directory: rootDir,
    manifestPath,
    writtenFiles: writtenPaths.sort(compareText),
  });
}

async function readProjectFileProjectionFromDirectory({
  directory,
  manifestPath = DEFAULT_PROJECT_MANIFEST_PATH,
  crypto,
} = {}) {
  requiredText(directory, 'directory');
  const normalizedManifestPath = normalizeRelativeProjectionPath(manifestPath, 'manifestPath');
  const fs = await import('node:fs/promises');
  const pathMod = await import('node:path');
  const rootDir = pathMod.resolve(directory);

  const files = {};
  async function walk(currentDir, prefix = '') {
    const entries = await fs.readdir(currentDir, {withFileTypes: true});
    entries.sort((a, b) => compareText(a.name, b.name));
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = pathMod.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        // eslint-disable-next-line no-await-in-loop
        await walk(full, rel);
      } else if (entry.isFile()) {
        // eslint-disable-next-line no-await-in-loop
        files[rel] = await fs.readFile(full, 'utf8');
      }
    }
  }
  await walk(rootDir, '');

  const parsed = parseManifestFromFiles(files, normalizedManifestPath);
  const contentIdentity = computeFilesContentIdentity(files, {crypto});
  return deepFreeze({
    format: PROJECT_FILE_PROJECTION_V1,
    projectId: parsed.manifest.projectId,
    imageId: null,
    manifestPath: normalizedManifestPath,
    manifest: parsed.manifest,
    files,
    contentIdentity,
  });
}

// --- Authorized Project File Projection Seams ---

function assertRequireOrAuthority(require, authority, label) {
  if (typeof require === 'function') {
    assertSynchronousRequire(require, label);
    return;
  }
  if (authority && typeof authority.require === 'function') {
    assertSynchronousRequire(authority.require, label);
    return;
  }
  throw new TypeError(`${label} requires a require function or {authority, authorityContext}`);
}

function invokeRequire(require, authority, authorityContext, operation, resource) {
  const label = 'authorized file projection operation';
  if (typeof require === 'function') {
    assertSynchronousRequire(require, label);
    const result = require.length >= 2
      ? require(operation, resource)
      : require({operation, resource});
    assertSynchronousRequireResult(result, label);
    return;
  }
  if (authority) {
    const authorityRequire = authority.require;
    if (typeof authorityRequire === 'function') {
      assertSynchronousRequire(authorityRequire, label);
      const result = authorityRequire.call(authority, authorityContext, {operation, resource});
      assertSynchronousRequireResult(result, label);
      return;
    }
  }
  throw new TypeError(`${label} requires a require function or {authority, authorityContext}`);
}

async function authorizedExportProjectFileProjection({
  authority,
  authorityContext,
  require,
  images,
  imageId,
  projectId,
  gitDependencies = [],
  manifestPath = DEFAULT_PROJECT_MANIFEST_PATH,
  crypto,
} = {}) {
  if (!images || typeof images.getRecord !== 'function' || typeof images.getObject !== 'function') {
    fail('authorizedExportProjectFileProjection requires images with getRecord and getObject');
  }
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  normalizeRelativeProjectionPath(manifestPath, 'manifestPath');
  normalizeGitDependencyList(gitDependencies);
  assertRequireOrAuthority(require, authority, 'authorizedExportProjectFileProjection');

  // Demands go in rounds (ADR 0104's rule, bead lagrange-images-vhr2): reading a Project or a
  // record does not authorize reading what it references, even in the same Image.
  const demandRead = (identities) => requireObjectsInCanonicalOrder(
    (demand) => invokeRequire(require, authority, authorityContext, demand.operation, demand.resource),
    OBJECT_READ_OPERATION,
    identities,
  );

  // 1. The Project object, BEFORE any existence read (no-existence-oracle). Its descriptor is read
  //    once; the export below is made from this observation, not from a second read.
  demandRead([{imageId, objectId: projectObjectId(projectId)}]);
  const descriptor = await readProjectDescriptor({images, imageId, projectId});

  // 2. Every member target, then every record those reference, and so on: each round is demanded
  //    whole before any record of it is read. A refusal leaves nothing exported.
  const observed = await observeExportRecords(images, descriptor.members.map((member) => member.target), demandRead);

  // 3. Project the observed descriptor from the observed records only.
  return await projectDescriptorToFiles({images: observed, imageId, descriptor, gitDependencies, manifestPath, crypto});
}

// Read, in demand rounds, every record the export of `targets` reads. The CodeArtifact closure
// and the graph-bundle fallback both follow a record's non-pinned references
// (`referencesOfRecord`) and read each through `getRecord`, so the rounds follow exactly those.
// Each distinct (imageId, objectId) of the closure is demanded once, then read once. The result serves the
// observed records and refuses any other read, so the export cannot traverse a graph that
// differs from the one that was authorized.
async function observeExportRecords(images, targets, demandRead) {
  return await observeRecordsInDemandRounds({
    images,
    targets,
    demandRead,
    refuse: () => fail('authorized Project file projection export read a record it had not demanded'),
  });
}

// The authorized import (ADR 0110). A grant on the Project object is authority over that object
// only: an id in the caller's files names a record, it does not admit reading or writing it.
//
//   1. Caller input is validated first, the manifest included.
//   2. `object/read` and `object/write` on the Project object, before any read.
//   3. RESOLVE: every record it reads that the files name or reference is demanded with
//      `object/read` before it is read, in rounds, each round in canonical order. So is every
//      record the Image service will read to store a planned CodeArtifact (its dependencies).
//      RESOLVE writes nothing.
//   4. `object/write` on every record the plan creates or updates at an id the caller selected,
//      in canonical order, before the first write. An id is demanded whether or not a record
//      exists there. An id minted during RESOLVE from the default crypto provider is the owner's
//      allocation and is not demanded. With a supplied `crypto`, every id minted from it is
//      caller-selected: `object/read` on it is demanded when minted and `object/write` here.
//   5. `object/edge-write` on the target of every new or changed edge (by structural position,
//      `addedReferencesOfRecord`) to a record this import does not create, excluding the four
//      fixed infrastructure edges (`isInfrastructureEdge`), in canonical order before the first
//      write.
//   6. `project/materialize` on `(imageId, projectId, kind[, representation])` for every distinct
//      `(kind, representation?)` of freshly created records in the planned publication (owner-
//      allocated and caller-selected alike, including Project representation records when created),
//      in canonical order before APPLY.
//   7. APPLY: ONE atomic `publishRecordChangesAtFrontier` conditional on the frontier captured at
//      the start of RESOLVE (and every updated record's observed `_version`), after pre-flight
//      checking any cross-Image read stability.
//
// One refusal at any step refuses the import with nothing written.
async function authorizedImportProjectFileProjection({
  authority,
  authorityContext,
  require,
  images,
  imageId,
  files,
  manifestPath = DEFAULT_PROJECT_MANIFEST_PATH,
  crypto,
} = {}) {
  if (
    !images
    || typeof images.getRecord !== 'function'
    || typeof images.getObject !== 'function'
    || typeof images.frontier !== 'function'
    || typeof images.publishRecordChangesAtFrontier !== 'function'
  ) {
    fail(
      'authorizedImportProjectFileProjection requires an ImageService with getRecord, getObject, '
      + 'frontier, and publishRecordChangesAtFrontier',
    );
  }
  requiredText(imageId, 'imageId');
  // 1. Validate pure caller inputs and manifest BEFORE any authority check or storage read.
  const {manifest} = importableManifestFromFiles(files, manifestPath);
  assertRequireOrAuthority(require, authority, 'authorizedImportProjectFileProjection');

  const demand = (operation) => (identities) => requireObjectsInCanonicalOrder(
    (demanded) => invokeRequire(require, authority, authorityContext, demanded.operation, demanded.resource),
    operation,
    identities,
  );
  const demandRead = demand(OBJECT_READ_OPERATION);
  const demandWrite = demand(OBJECT_WRITE_OPERATION);

  // 2. The Project object, to read and to write, BEFORE any existence read (no-existence-oracle).
  const project = {imageId, objectId: projectObjectId(manifest.projectId)};
  demandRead([project]);
  demandWrite([project]);

  // 3-7. The one import. The Project object's write is already demanded.
  try {
    return await importManifestIntoImage({
      images,
      imageId,
      files,
      manifest,
      crypto,
      demandRead,
      demandWrite: (identities) => demandWrite(identities.filter(
        (identity) => identity.imageId !== project.imageId || identity.objectId !== project.objectId,
      )),
      demandEdgeWrite: demand(OBJECT_EDGE_WRITE_OPERATION),
      admitCreations: (creations) => requireProjectMaterializations(
        (demanded) => invokeRequire(require, authority, authorityContext, demanded.operation, demanded.resource),
        {imageId, projectId: manifest.projectId, entries: creations},
      ),
    });
  } catch (error) {
    throw sanitizePublicationFailureError(error);
  }
}

export {
  DEFAULT_PROJECT_MANIFEST_PATH,
  GIT_DEPENDENCY_SPEC_V1,
  PROJECT_FILE_PROJECTION_DIFF_V1,
  PROJECT_FILE_PROJECTION_MANIFEST_V1,
  PROJECT_FILE_PROJECTION_V1,
  ProjectFileProjectionError,
  authorizedExportProjectFileProjection,
  authorizedImportProjectFileProjection,
  diffProjectAgainstFileProjection,
  diffProjectFileProjection,
  exportProjectFileProjection,
  importProjectFileProjection,
  normalizeGitDependencyList,
  normalizeGitDependencySpec,
  normalizeProjectFileProjectionManifest,
  readProjectFileProjectionFromDirectory,
  writeProjectFileProjectionToDirectory,
};
