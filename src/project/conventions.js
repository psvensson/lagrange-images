import {
  AuthorityContext,
  AuthorityError,
  assertSynchronousRequire,
  assertSynchronousRequireResult,
} from '../authority/authority-service.js';
import {OBJECT_READ_OPERATION, objectResource} from '../authority/object-resource.js';
import {ensureShape} from '../graph/ensure-records.js';
import {SHAPE_INDEXED} from '../object/model.js';
import {base64urlEncode, utf8EncodeStrict} from '../support/portable-bytes.js';
import {TupleMap, TupleSet} from '../support/tuple-map.js';
import {
  VALUE_KIND,
  booleanValue,
  canonicalizeValue,
  integerValue,
  isObjectRef,
  isValue,
  objectRef,
  textValue,
} from '../value/index.js';
import {
  PROJECT_SHAPE_ID,
  addProjectMember,
  projectObjectId,
  readProjectDescriptor,
} from './working-state.js';

const PROJECT_GRAPH_V1 = 'lagrange-project-graph/v1';
const PROJECT_TEST_REPORT_V1 = 'lagrange-project-test-report/v1';
const PROJECT_NOTE_SHAPE_ID = 'lagrange-project/note/v1';
const PROJECT_WORK_ITEM_SHAPE_ID = 'lagrange-project/work-item/v1';
// New test cases are written as v2 (ADR 0103).
const PROJECT_TEST_CASE_SHAPE_ID = 'lagrange-project/test-case/v2';
// Legacy v1 test cases are read, never written (ADR 0103). A v1 test case without an
// expectation names a marker object at this fixed id. Only the authoring Image still holds
// that exact id. A release remints it, and the reminted copy stays an ordinary expected ref.
const PROJECT_TEST_CASE_V1_SHAPE_ID = 'lagrange-project/test-case/v1';
const PROJECT_TEST_NONE_V1_ID = 'lagrange-project/test-none/v1';
const GLOBAL_BINDING_SHAPE_ID = 'smalltalk/global-binding-shape/v1';

// ADR 0104: the authority to START a Project test entry through the authorized runner.
//
// It is not `object/read`, not Project membership and not a general "send" capability. Image-native
// code never checks it: once an entry runs, its sends, slot writes and allocations need no grant
// (ADR 0046 decision 10, ADR 0048 decision 10). So the grant is the effect boundary, and it names
// exactly one entry: a receiver with the language and selector it is sent, or a Block to invoke.
// The resource is a pure, injective function of that entry. Each part is base64url-encoded, which
// excludes the `.` separator, and the first part names the entry kind.
const PROJECT_TEST_EXECUTE_OPERATION = 'project-test/execute';
const PROJECT_TEST_ENTRY_RESOURCE_V0 = 'project-test-entry-resource/v0';
const ENTRY_RESOURCE_SEPARATOR = '.';
const SEND_ENTRY_KEYS = Object.freeze(['kind', 'languageId', 'receiver', 'selector']);
const BLOCK_ENTRY_KEYS = Object.freeze(['block', 'kind']);

const PROJECT_MEMBER_ROLES = Object.freeze({
  CODE: 'code',
  SOURCE: 'source',
  NOTE: 'note',
  TEST: 'test',
  DATA: 'data',
  WORK_ITEM: 'work-item',
  SUBPROJECT: 'subproject',
  RELATED_PROJECT: 'related-project',
  NAMESPACE: 'namespace',
});

const WORK_ITEM_STATUSES = Object.freeze([
  'open',
  'in_progress',
  'blocked',
  'completed',
  'cancelled',
]);

const NOTE_SLOT = Object.freeze({
  noteId: 'project-note-id',
  projectId: 'project-note-project-id',
  title: 'project-note-title',
  body: 'project-note-body',
});

const WORK_ITEM_SLOT = Object.freeze({
  workItemId: 'project-work-item-id',
  projectId: 'project-work-item-project-id',
  title: 'project-work-item-title',
  description: 'project-work-item-description',
  status: 'project-work-item-status',
  priority: 'project-work-item-priority',
  assignee: 'project-work-item-assignee',
});

const TEST_CASE_V1_SLOT = Object.freeze({
  testId: 'project-test-id',
  name: 'project-test-name',
  target: 'project-test-target',
  languageId: 'project-test-language-id',
  selector: 'project-test-selector',
  expected: 'project-test-expected',
});

// The v2 test case (ADR 0103). Its slot layout is its identity: a release remints the Shape
// and drops metadata, but keeps slot ids. Every slot id is specific to v2. An older runner
// recognizes a test case by the v1 target slot, so it never mistakes a v2 record for v1.
const TEST_CASE_SLOT = Object.freeze({
  testId: 'project-test-v2-test-id',
  name: 'project-test-v2-name',
  target: 'project-test-v2-target',
  languageId: 'project-test-v2-language-id',
  selector: 'project-test-v2-selector',
  hasExpected: 'project-test-v2-has-expected',
  expected: 'project-test-v2-expected',
});
const TEST_CASE_SLOT_IDS = Object.freeze(Object.values(TEST_CASE_SLOT));
const TEST_CASE_SLOT_ID_SET = new Set(TEST_CASE_SLOT_IDS);
// `hasExpected` says whether a declaration has an expectation. When it is false, the
// expected slot holds exactly this Value. The filler is not a ref, so it names no object.
const NO_EXPECTATION_FILLER = booleanValue(false);

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function optionalText(value, label, fallback = '') {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  return value;
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) deepFreeze(entry);
    Object.freeze(value);
  }
  return value;
}

function valueEquals(a, b) {
  return JSON.stringify(canonicalizeValue(a)) === JSON.stringify(canonicalizeValue(b));
}

function projectNoteObjectId(projectId, noteId) {
  return `project/${requiredText(projectId, 'projectId')}/note/${requiredText(noteId, 'noteId')}`;
}

function projectWorkItemObjectId(projectId, workItemId) {
  return `project/${requiredText(projectId, 'projectId')}/work-item/${requiredText(workItemId, 'workItemId')}`;
}

function projectTestCaseObjectId(projectId, testId) {
  return `project/${requiredText(projectId, 'projectId')}/test-case/${requiredText(testId, 'testId')}`;
}

async function ensureConventionShapes(images, imageId) {
  const noteShapeRef = objectRef(imageId, PROJECT_NOTE_SHAPE_ID);
  await ensureShape(images, imageId, {
    id: PROJECT_NOTE_SHAPE_ID,
    slots: [
      {id: NOTE_SLOT.noteId, name: 'noteId'},
      {id: NOTE_SLOT.projectId, name: 'projectId'},
      {id: NOTE_SLOT.title, name: 'title'},
      {id: NOTE_SLOT.body, name: 'body'},
    ],
    indexed: SHAPE_INDEXED.VALUES,
  });

  const workItemShapeRef = objectRef(imageId, PROJECT_WORK_ITEM_SHAPE_ID);
  await ensureShape(images, imageId, {
    id: PROJECT_WORK_ITEM_SHAPE_ID,
    slots: [
      {id: WORK_ITEM_SLOT.workItemId, name: 'workItemId'},
      {id: WORK_ITEM_SLOT.projectId, name: 'projectId'},
      {id: WORK_ITEM_SLOT.title, name: 'title'},
      {id: WORK_ITEM_SLOT.description, name: 'description'},
      {id: WORK_ITEM_SLOT.status, name: 'status'},
      {id: WORK_ITEM_SLOT.priority, name: 'priority'},
      {id: WORK_ITEM_SLOT.assignee, name: 'assignee'},
    ],
    indexed: SHAPE_INDEXED.VALUES,
  });

  const testCaseShapeRef = objectRef(imageId, PROJECT_TEST_CASE_SHAPE_ID);
  await ensureShape(images, imageId, {
    id: PROJECT_TEST_CASE_SHAPE_ID,
    slots: [
      {id: TEST_CASE_SLOT.testId, name: 'testId'},
      {id: TEST_CASE_SLOT.name, name: 'name'},
      {id: TEST_CASE_SLOT.target, name: 'target'},
      {id: TEST_CASE_SLOT.languageId, name: 'languageId'},
      {id: TEST_CASE_SLOT.selector, name: 'selector'},
      {id: TEST_CASE_SLOT.hasExpected, name: 'hasExpected'},
      {id: TEST_CASE_SLOT.expected, name: 'expected'},
    ],
  });

  return {noteShapeRef, workItemShapeRef, testCaseShapeRef};
}

// --- Member Organization & Classification ---

function classifyProjectMembers(descriptor) {
  const members = Array.isArray(descriptor?.members) ? descriptor.members : [];
  const classified = {
    code: [],
    notes: [],
    tests: [],
    data: [],
    workItems: [],
    subprojects: [],
    relatedProjects: [],
    namespaces: [],
    other: [],
  };

  for (const member of members) {
    switch (member.role) {
      case PROJECT_MEMBER_ROLES.CODE:
      case PROJECT_MEMBER_ROLES.SOURCE:
        classified.code.push(member);
        break;
      case PROJECT_MEMBER_ROLES.NOTE:
        classified.notes.push(member);
        break;
      case PROJECT_MEMBER_ROLES.TEST:
        classified.tests.push(member);
        break;
      case PROJECT_MEMBER_ROLES.DATA:
        classified.data.push(member);
        break;
      case PROJECT_MEMBER_ROLES.WORK_ITEM:
        classified.workItems.push(member);
        break;
      case PROJECT_MEMBER_ROLES.SUBPROJECT:
        classified.subprojects.push(member);
        break;
      case PROJECT_MEMBER_ROLES.RELATED_PROJECT:
        classified.relatedProjects.push(member);
        break;
      case PROJECT_MEMBER_ROLES.NAMESPACE:
        classified.namespaces.push(member);
        break;
      default:
        classified.other.push(member);
        break;
    }
  }
  return deepFreeze(classified);
}

// --- Notes ---

async function createProjectNote({
  images,
  imageId,
  projectId,
  noteId,
  title,
  body,
  tags = [],
  memberKey = null,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  requiredText(noteId, 'noteId');
  requiredText(title, 'note title');
  const noteBody = optionalText(body, 'note body', '');
  if (!Array.isArray(tags)) throw new TypeError('note tags must be an array of strings');
  const tagValues = tags.map((t, i) => textValue(requiredText(t, `tag[${i}]`)));

  const {noteShapeRef} = await ensureConventionShapes(images, imageId);
  const id = projectNoteObjectId(projectId, noteId);
  const existing = await images.getObject(imageId, id);

  await images.putObject(
    imageId,
    {
      id,
      shape: noteShapeRef,
      behavior: null,
      slots: {
        [NOTE_SLOT.noteId]: textValue(noteId),
        [NOTE_SLOT.projectId]: textValue(projectId),
        [NOTE_SLOT.title]: textValue(title),
        [NOTE_SLOT.body]: textValue(noteBody),
      },
      indexed: tagValues,
      metadata: {project: 'note'},
    },
    existing ? {expectedVersion: existing._version} : {expectedVersion: 0},
  );

  const noteRef = objectRef(imageId, id);
  const key = memberKey ?? `note/${noteId}`;
  await addProjectMember({
    images,
    imageId,
    projectId,
    key,
    role: PROJECT_MEMBER_ROLES.NOTE,
    target: noteRef,
  });

  return deepFreeze({
    noteId,
    projectId,
    title,
    body: noteBody,
    tags: [...tags],
    memberKey: key,
    target: noteRef,
  });
}

async function readProjectNote({images, imageId, projectId = null, noteId = null, objectId = null} = {}) {
  requiredText(imageId, 'imageId');
  const id = objectId
    ? requiredText(objectId, 'objectId')
    : projectNoteObjectId(requiredText(projectId, 'projectId'), requiredText(noteId, 'noteId'));
  const record = await images.getObject(imageId, id);
  if (
    !record
    || (record.shape?.objectId !== PROJECT_NOTE_SHAPE_ID && record.slots?.[NOTE_SLOT.noteId] === undefined)
  ) {
    return null;
  }
  return deepFreeze({
    noteId: record.slots[NOTE_SLOT.noteId]?.value ?? noteId ?? id,
    projectId: record.slots[NOTE_SLOT.projectId]?.value ?? projectId ?? '',
    title: record.slots[NOTE_SLOT.title]?.value ?? '',
    body: record.slots[NOTE_SLOT.body]?.value ?? '',
    tags: (record.indexed ?? []).map((v) => v.value),
    target: objectRef(imageId, id),
  });
}

// --- Work Items ---

function assertWorkItemStatus(status) {
  requiredText(status, 'work item status');
  if (!WORK_ITEM_STATUSES.includes(status)) {
    throw new TypeError(
      `unsupported work item status ${JSON.stringify(status)}; expected one of ${WORK_ITEM_STATUSES.join(', ')}`,
    );
  }
  return status;
}

async function createProjectWorkItem({
  images,
  imageId,
  projectId,
  workItemId,
  title,
  description = '',
  status = 'open',
  priority = 2,
  assignee = '',
  relatedTargets = [],
  memberKey = null,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  requiredText(workItemId, 'workItemId');
  requiredText(title, 'work item title');
  const normalizedStatus = assertWorkItemStatus(status);
  const normalizedDesc = optionalText(description, 'work item description', '');
  const normalizedAssignee = optionalText(assignee, 'work item assignee', '');
  if (!Number.isInteger(priority) || priority < 0) {
    throw new TypeError('work item priority must be a non-negative integer');
  }
  if (!Array.isArray(relatedTargets) || relatedTargets.some((ref) => !isObjectRef(ref))) {
    throw new TypeError('work item relatedTargets must be an array of unpinned ObjectRefs');
  }

  const {workItemShapeRef} = await ensureConventionShapes(images, imageId);
  const id = projectWorkItemObjectId(projectId, workItemId);
  const existing = await images.getObject(imageId, id);

  await images.putObject(
    imageId,
    {
      id,
      shape: workItemShapeRef,
      behavior: null,
      slots: {
        [WORK_ITEM_SLOT.workItemId]: textValue(workItemId),
        [WORK_ITEM_SLOT.projectId]: textValue(projectId),
        [WORK_ITEM_SLOT.title]: textValue(title),
        [WORK_ITEM_SLOT.description]: textValue(normalizedDesc),
        [WORK_ITEM_SLOT.status]: textValue(normalizedStatus),
        [WORK_ITEM_SLOT.priority]: integerValue(priority),
        [WORK_ITEM_SLOT.assignee]: textValue(normalizedAssignee),
      },
      indexed: relatedTargets,
      metadata: {project: 'work-item'},
    },
    existing ? {expectedVersion: existing._version} : {expectedVersion: 0},
  );

  const workItemRef = objectRef(imageId, id);
  const key = memberKey ?? `work-item/${workItemId}`;
  await addProjectMember({
    images,
    imageId,
    projectId,
    key,
    role: PROJECT_MEMBER_ROLES.WORK_ITEM,
    target: workItemRef,
  });

  return readProjectWorkItem({images, imageId, projectId, workItemId});
}

// ONE observation of a work item: the stored record, and the public fields projected from that
// same record. An update takes both what it keeps and the version it writes at from here, so
// nothing committed between two reads can be replaced (bead lagrange-images-inkr). The record,
// and so its version, stays inside this module.
async function observeProjectWorkItem({images, imageId, projectId = null, workItemId = null, objectId = null}) {
  requiredText(imageId, 'imageId');
  const id = objectId
    ? requiredText(objectId, 'objectId')
    : projectWorkItemObjectId(requiredText(projectId, 'projectId'), requiredText(workItemId, 'workItemId'));
  const record = await images.getObject(imageId, id);
  if (
    !record
    || (record.shape?.objectId !== PROJECT_WORK_ITEM_SHAPE_ID && record.slots?.[WORK_ITEM_SLOT.workItemId] === undefined)
  ) {
    return null;
  }
  const item = deepFreeze({
    workItemId: record.slots[WORK_ITEM_SLOT.workItemId]?.value ?? workItemId ?? id,
    projectId: record.slots[WORK_ITEM_SLOT.projectId]?.value ?? projectId ?? '',
    title: record.slots[WORK_ITEM_SLOT.title]?.value ?? '',
    description: record.slots[WORK_ITEM_SLOT.description]?.value ?? '',
    status: record.slots[WORK_ITEM_SLOT.status]?.value ?? 'open',
    priority: Number(record.slots[WORK_ITEM_SLOT.priority]?.value ?? 2),
    assignee: record.slots[WORK_ITEM_SLOT.assignee]?.value ?? '',
    relatedTargets: [...(record.indexed ?? [])],
    target: objectRef(imageId, id),
  });
  return {id, record, item};
}

async function readProjectWorkItem({images, imageId, projectId = null, workItemId = null, objectId = null} = {}) {
  return (await observeProjectWorkItem({images, imageId, projectId, workItemId, objectId}))?.item ?? null;
}

async function updateProjectWorkItem({
  images,
  imageId,
  projectId,
  workItemId,
  title,
  description,
  status,
  priority,
  assignee,
  relatedTargets,
} = {}) {
  const observed = await observeProjectWorkItem({images, imageId, projectId, workItemId});
  if (!observed) {
    throw new TypeError(`Project work item not found: ${workItemId} in Project ${projectId}`);
  }
  const {id, record, item: current} = observed;
  const nextTitle = title !== undefined ? requiredText(title, 'work item title') : current.title;
  const nextDesc = description !== undefined ? optionalText(description, 'description', '') : current.description;
  const nextStatus = status !== undefined ? assertWorkItemStatus(status) : current.status;
  const nextPriority = priority !== undefined ? priority : current.priority;
  if (!Number.isInteger(nextPriority) || nextPriority < 0) {
    throw new TypeError('work item priority must be a non-negative integer');
  }
  const nextAssignee = assignee !== undefined ? optionalText(assignee, 'assignee', '') : current.assignee;
  const nextTargets = relatedTargets !== undefined ? relatedTargets : current.relatedTargets;
  if (!Array.isArray(nextTargets) || nextTargets.some((ref) => !isObjectRef(ref))) {
    throw new TypeError('work item relatedTargets must be an array of unpinned ObjectRefs');
  }

  await images.putObject(
    imageId,
    {
      id,
      shape: record.shape,
      behavior: null,
      slots: {
        [WORK_ITEM_SLOT.workItemId]: textValue(workItemId),
        [WORK_ITEM_SLOT.projectId]: textValue(projectId),
        [WORK_ITEM_SLOT.title]: textValue(nextTitle),
        [WORK_ITEM_SLOT.description]: textValue(nextDesc),
        [WORK_ITEM_SLOT.status]: textValue(nextStatus),
        [WORK_ITEM_SLOT.priority]: integerValue(nextPriority),
        [WORK_ITEM_SLOT.assignee]: textValue(nextAssignee),
      },
      indexed: nextTargets,
      metadata: record.metadata ?? {project: 'work-item'},
    },
    {expectedVersion: record._version},
  );

  return readProjectWorkItem({images, imageId, projectId, workItemId});
}

async function listProjectWorkItems({images, imageId, projectId, status = null} = {}) {
  const descriptor = await readProjectDescriptor({images, imageId, projectId});
  const workItemMembers = descriptor.members.filter((m) => m.role === PROJECT_MEMBER_ROLES.WORK_ITEM);
  const items = [];
  for (const member of workItemMembers) {
    // eslint-disable-next-line no-await-in-loop
    const record = await images.getObject(member.target.imageId, member.target.objectId);
    if (!record || record.shape?.objectId !== PROJECT_WORK_ITEM_SHAPE_ID) continue;
    const item = {
      key: member.key,
      workItemId: record.slots[WORK_ITEM_SLOT.workItemId]?.value ?? member.key,
      projectId: record.slots[WORK_ITEM_SLOT.projectId]?.value ?? projectId,
      title: record.slots[WORK_ITEM_SLOT.title]?.value ?? '',
      description: record.slots[WORK_ITEM_SLOT.description]?.value ?? '',
      status: record.slots[WORK_ITEM_SLOT.status]?.value ?? 'open',
      priority: Number(record.slots[WORK_ITEM_SLOT.priority]?.value ?? 2),
      assignee: record.slots[WORK_ITEM_SLOT.assignee]?.value ?? '',
      relatedTargets: [...(record.indexed ?? [])],
      target: member.target,
    };
    if (status === null || item.status === status) {
      items.push(item);
    }
  }
  items.sort((a, b) => a.priority - b.priority || compareText(a.workItemId, b.workItemId));
  return deepFreeze(items);
}

// --- Nested / Related Projects & Namespace Conventions ---

async function addSubprojectMember({
  images,
  imageId,
  projectId,
  subprojectId,
  subprojectImageId = imageId,
  key = null,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  requiredText(subprojectId, 'subprojectId');
  requiredText(subprojectImageId, 'subprojectImageId');
  if (imageId === subprojectImageId && projectId === subprojectId) {
    throw new TypeError(`Project ${projectId} cannot add itself as a subproject`);
  }
  const memberKey = key ?? `subproject/${subprojectId}`;
  const target = objectRef(subprojectImageId, projectObjectId(subprojectId));
  return addProjectMember({
    images,
    imageId,
    projectId,
    key: memberKey,
    role: PROJECT_MEMBER_ROLES.SUBPROJECT,
    target,
  });
}

async function addRelatedProjectMember({
  images,
  imageId,
  projectId,
  relatedProjectId,
  relatedProjectImageId = imageId,
  key = null,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  requiredText(relatedProjectId, 'relatedProjectId');
  requiredText(relatedProjectImageId, 'relatedProjectImageId');
  const memberKey = key ?? `related/${relatedProjectId}`;
  const target = objectRef(relatedProjectImageId, projectObjectId(relatedProjectId));
  return addProjectMember({
    images,
    imageId,
    projectId,
    key: memberKey,
    role: PROJECT_MEMBER_ROLES.RELATED_PROJECT,
    target,
  });
}

async function addProjectNamespaceMember({
  images,
  imageId,
  projectId,
  namespaceRef,
  name,
  key = null,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  if (!isObjectRef(namespaceRef)) {
    throw new TypeError('namespaceRef must be an unpinned ObjectRef');
  }
  requiredText(name, 'namespace name');
  const memberKey = key ?? `namespace/${name}`;
  return addProjectMember({
    images,
    imageId,
    projectId,
    key: memberKey,
    role: PROJECT_MEMBER_ROLES.NAMESPACE,
    target: namespaceRef,
  });
}

function parseProjectIdFromRef(ref) {
  if (!isObjectRef(ref) || typeof ref.objectId !== 'string') return null;
  if (!ref.objectId.startsWith('project/')) return null;
  const rest = ref.objectId.slice('project/'.length);
  if (rest.length === 0 || rest.includes('/')) return null;
  return {imageId: ref.imageId, projectId: rest};
}

async function resolveNestedProjectGraph({
  images,
  imageId,
  projectId,
  includeRelated = true,
  onReadProject = null,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');

  const descriptorsByKey = new Map(); // `${imageId}:${projectId}` -> {imageId, projectId, descriptor}
  const subprojectEdges = [];
  const relatedProjectEdges = [];
  const namespaces = [];
  const cycles = [];

  const visiting = new Set();
  const visited = new Set();
  const topologicalOrder = [];

  async function dfs(currImageId, currProjectId, followKind = 'subproject') {
    const nodeKey = `${currImageId}:${currProjectId}`;
    if (visiting.has(nodeKey)) {
      cycles.push({imageId: currImageId, projectId: currProjectId, kind: followKind});
      return;
    }
    if (visited.has(nodeKey)) return;

    visiting.add(nodeKey);
    if (typeof onReadProject === 'function') {
      onReadProject(currImageId, currProjectId);
    }
    const descriptor = await readProjectDescriptor({
      images,
      imageId: currImageId,
      projectId: currProjectId,
    });
    descriptorsByKey.set(nodeKey, {imageId: currImageId, projectId: currProjectId, descriptor});

    if (descriptor.namespace) {
      namespaces.push({
        imageId: currImageId,
        projectId: currProjectId,
        key: '<primary-namespace>',
        target: descriptor.namespace,
      });
    }
    for (const member of descriptor.members) {
      if (member.role === PROJECT_MEMBER_ROLES.NAMESPACE) {
        namespaces.push({
          imageId: currImageId,
          projectId: currProjectId,
          key: member.key,
          target: member.target,
        });
      } else if (member.role === PROJECT_MEMBER_ROLES.SUBPROJECT) {
        const parsed = parseProjectIdFromRef(member.target);
        if (parsed) {
          subprojectEdges.push({
            fromImageId: currImageId,
            fromProjectId: currProjectId,
            memberKey: member.key,
            toImageId: parsed.imageId,
            toProjectId: parsed.projectId,
          });
          // eslint-disable-next-line no-await-in-loop
          await dfs(parsed.imageId, parsed.projectId, 'subproject');
        }
      } else if (includeRelated && member.role === PROJECT_MEMBER_ROLES.RELATED_PROJECT) {
        const parsed = parseProjectIdFromRef(member.target);
        if (parsed) {
          relatedProjectEdges.push({
            fromImageId: currImageId,
            fromProjectId: currProjectId,
            memberKey: member.key,
            toImageId: parsed.imageId,
            toProjectId: parsed.projectId,
          });
          // eslint-disable-next-line no-await-in-loop
          await dfs(parsed.imageId, parsed.projectId, 'related-project');
        }
      }
    }

    visiting.delete(nodeKey);
    visited.add(nodeKey);
    topologicalOrder.push({
      imageId: currImageId,
      projectId: currProjectId,
      descriptor,
    });
  }

  await dfs(imageId, projectId, 'root');

  return deepFreeze({
    format: PROJECT_GRAPH_V1,
    rootImageId: imageId,
    rootProjectId: projectId,
    projects: topologicalOrder,
    subprojectEdges,
    relatedProjectEdges,
    namespaces,
    cycles,
  });
}

// --- In-Image Project Test Cases & Runner ---

async function createProjectTestCase({
  images,
  imageId,
  projectId,
  testId,
  name,
  target,
  languageId = 'symmetric-smalltalk',
  selector = '',
  expected = null,
  memberKey = null,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  requiredText(testId, 'testId');
  const testName = optionalText(name, 'test name', testId);
  if (!isObjectRef(target)) {
    throw new TypeError('test case target must be an unpinned ObjectRef');
  }
  const normalizedLang = optionalText(languageId, 'languageId', 'symmetric-smalltalk');
  const normalizedSelector = optionalText(selector, 'selector', '');
  // `null`/`undefined` is the caller saying "no expectation". Any Value, including `false`
  // or a ref to any object, is an expectation.
  const hasExpected = expected !== null && expected !== undefined;
  const expectedValue = hasExpected ? canonicalizeValue(expected) : NO_EXPECTATION_FILLER;

  const {testCaseShapeRef} = await ensureConventionShapes(images, imageId);
  const id = projectTestCaseObjectId(projectId, testId);
  const existing = await images.getObject(imageId, id);

  // A re-declaration replaces the whole record, a legacy v1 record included. It reads nothing
  // from the old record except its version, so no stored v1 value is reinterpreted (ADR 0103).
  await images.putObject(
    imageId,
    {
      id,
      shape: testCaseShapeRef,
      behavior: null,
      slots: {
        [TEST_CASE_SLOT.testId]: textValue(testId),
        [TEST_CASE_SLOT.name]: textValue(testName),
        [TEST_CASE_SLOT.target]: target,
        [TEST_CASE_SLOT.languageId]: textValue(normalizedLang),
        [TEST_CASE_SLOT.selector]: textValue(normalizedSelector),
        [TEST_CASE_SLOT.hasExpected]: booleanValue(hasExpected),
        [TEST_CASE_SLOT.expected]: expectedValue,
      },
      metadata: {project: 'test-case'},
    },
    existing ? {expectedVersion: existing._version} : {expectedVersion: 0},
  );

  const testCaseRef = objectRef(imageId, id);
  const key = memberKey ?? `test/${testId}`;
  await addProjectMember({
    images,
    imageId,
    projectId,
    key,
    role: PROJECT_MEMBER_ROLES.TEST,
    target: testCaseRef,
  });

  return deepFreeze({
    testId,
    projectId,
    name: testName,
    target,
    languageId: normalizedLang,
    selector: normalizedSelector,
    expected: hasExpected ? expectedValue : null,
    memberKey: key,
    testCaseRef,
  });
}

function isFalsyTestOutcome(actual) {
  if (actual?.kind === 'boolean' && actual.value === false) return true;
  if (
    isObjectRef(actual)
    && (actual.objectId === 'smalltalk/false' || actual.objectId === 'smalltalk/nil')
  ) {
    return true;
  }
  return false;
}

// `execution` is the executor's execution context. The trusted runner passes none, which is the
// executor's own default (no authority context). The authorized runner always passes
// `{authority: executionAuthority}`, so what the test code runs under is stated, never inherited.
async function sendTestMessage({invocations, executor, languageId, receiver, selector, execution = undefined}) {
  if (invocations && typeof invocations.sendMessage === 'function' && typeof executor.execute === 'function') {
    const activation = await invocations.sendMessage(
      {
        languageId,
        receiver,
        message: textValue(selector),
        arguments: [],
      },
      {dispatchImage: receiver.imageId},
    );
    return executor.execute(activation, execution);
  }
  if (typeof executor.send === 'function') {
    return executor.send({
      languageId,
      receiver,
      selector,
      arguments: [],
    });
  }
  throw new TypeError('runProjectTests requires invocations.sendMessage + executor.execute or executor.send');
}

async function invokeTestBlock({invocations, executor, blockRef, execution = undefined}) {
  if (invocations && typeof invocations.invokeBlock === 'function' && typeof executor.execute === 'function') {
    const activation = await invocations.invokeBlock(blockRef, []);
    return executor.execute(activation, execution);
  }
  if (typeof executor.executeBlock === 'function') {
    return executor.executeBlock({
      block: blockRef,
      arguments: [],
    });
  }
  throw new TypeError('runProjectTests requires invocations.invokeBlock + executor.execute or executor.executeBlock');
}

// A record claims to be a v2 test case when it carries any v2 slot id. The claim is decided by
// slot layout alone, never by Shape id or metadata, because a release remints the one and
// drops the other (ADR 0074, ADR 0103).
function claimsTestCaseV2(record) {
  return record.kind === 'object'
    && Object.keys(record.slots ?? {}).some((slotId) => TEST_CASE_SLOT_ID_SET.has(slotId));
}

// Reads a v2 declaration, or refuses it. A malformed or contradictory declaration is never
// guessed at: the runner reports it failed and never runs its target.
function readTestCaseV2Declaration(record, targetRef, defaultLanguageId) {
  const malformed = (reason) => new TypeError(
    `malformed Project test case v2 at ${targetRef.imageId}/${targetRef.objectId}: ${reason}`,
  );
  const slots = record.slots ?? {};
  const missing = TEST_CASE_SLOT_IDS.filter((slotId) => !Object.hasOwn(slots, slotId));
  const extra = Object.keys(slots).filter((slotId) => !TEST_CASE_SLOT_ID_SET.has(slotId));
  if (missing.length > 0 || extra.length > 0) {
    throw malformed(
      `slot layout is not v2; missing: ${missing.join(', ') || '-'}; extra: ${extra.join(', ') || '-'}`,
    );
  }
  if (Object.hasOwn(record, 'indexed')) {
    throw malformed('a test case has no indexed part');
  }
  const slotValue = (key, kind) => {
    const value = slots[TEST_CASE_SLOT[key]];
    if (!isValue(value) || value.kind !== kind) {
      throw malformed(`${key} must be a canonical ${kind} Value`);
    }
    return canonicalizeValue(value);
  };
  const testId = slotValue('testId', VALUE_KIND.TEXT).value;
  if (testId.length === 0) throw malformed('testId must not be empty');
  const name = slotValue('name', VALUE_KIND.TEXT).value;
  const languageId = slotValue('languageId', VALUE_KIND.TEXT).value;
  const selector = slotValue('selector', VALUE_KIND.TEXT).value;
  const target = slotValue('target', VALUE_KIND.REF);
  // A canonical Boolean, never truthiness: the Text 'true' or the Integer 1 is malformed.
  const hasExpected = slotValue('hasExpected', VALUE_KIND.BOOLEAN);
  const expected = slots[TEST_CASE_SLOT.expected];
  if (!isValue(expected)) throw malformed('expected must be a canonical Value');
  if (hasExpected.value === false && !valueEquals(expected, NO_EXPECTATION_FILLER)) {
    throw malformed('hasExpected is false, so expected must hold the filler Boolean false');
  }
  return {
    name: name.length > 0 ? name : testId,
    target,
    languageId: languageId.length > 0 ? languageId : defaultLanguageId,
    selector,
    expected: hasExpected.value === true ? canonicalizeValue(expected) : null,
  };
}

// Reads a legacy v1 declaration with its original rules, unchanged. Only the exact fixed
// marker id means "no expectation". Any other ref, a reminted marker included, is an
// expectation: its original intent cannot be recovered from its structure (ADR 0103).
function readTestCaseV1Declaration(record, targetRef, defaultLanguageId) {
  const rawExpected = record.slots[TEST_CASE_V1_SLOT.expected];
  const hasExpected =
    rawExpected
    && !(isObjectRef(rawExpected) && rawExpected.objectId === PROJECT_TEST_NONE_V1_ID);
  return {
    name: record.slots[TEST_CASE_V1_SLOT.name]?.value
      || record.slots[TEST_CASE_V1_SLOT.testId]?.value
      || targetRef.objectId,
    target: record.slots[TEST_CASE_V1_SLOT.target],
    languageId: record.slots[TEST_CASE_V1_SLOT.languageId]?.value || defaultLanguageId,
    selector: record.slots[TEST_CASE_V1_SLOT.selector]?.value || '',
    expected: hasExpected ? rawExpected : null,
  };
}

// What a read test-case declaration (v2 or legacy v1) means, as one classification step. It reads
// nothing and runs nothing. A declaration with a selector sends it to the target. A declaration
// with an empty selector makes the runner follow its target. The expected Value is only compared
// with the answer: an expected ref is never read or followed. `expected === null` means the
// declaration has no expectation; the declaration reader alone decides that (ADR 0103).
function classifyTestDeclaration(declaration, defaultSelector) {
  const {name, target, languageId, selector, expected} = declaration;
  const evaluate = (actual) => {
    if (expected !== null) {
      const passed = valueEquals(actual, expected);
      return {
        name,
        passed,
        actual,
        expected,
        error: passed ? null : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      };
    }
    const passed = !isFalsyTestOutcome(actual);
    return {
      name,
      passed,
      actual,
      expected: null,
      error: passed ? null : 'test returned falsy outcome',
    };
  };
  if (selector.length > 0) {
    return {kind: 'send', receiver: target, languageId, selector, finish: evaluate};
  }
  return {
    kind: 'follow',
    ref: target,
    defaultLanguageId: languageId,
    defaultSelector,
    wrap: (inner) => evaluate(inner.actual),
  };
}

// THE classification of a test target: given the record a test reaches, what does running it mean?
// Both runners step through this one function, so the trusted and the authorized runner cannot
// disagree about which entry a test member runs. It reads nothing and runs nothing. It answers one
// step, or throws for a missing record or an unsupported kind:
//
//   {kind: 'send',   receiver, languageId, selector, finish(actual) -> outcome}
//   {kind: 'block',  block, finish(actual) -> outcome}
//   {kind: 'follow', ref, defaultLanguageId, defaultSelector, wrap(innerOutcome) -> outcome}
//
// A `follow` step means the runner must read another record (`ref`) before it knows what runs.
function classifyTestRecord(record, targetRef, {defaultLanguageId, defaultSelector}) {
  if (!record) {
    throw new TypeError(`test target record not found: ${targetRef.imageId}/${targetRef.objectId}`);
  }

  // Case 1a: a v2 Project test case, recognized by its slot layout. A malformed v2 declaration
  // throws here, so it is reported failed and its target is never run (ADR 0103).
  if (claimsTestCaseV2(record)) {
    return classifyTestDeclaration(
      readTestCaseV2Declaration(record, targetRef, defaultLanguageId),
      defaultSelector,
    );
  }

  // Case 1b: a legacy v1 Project test case, recognized as it always was.
  if (
    record.kind === 'object'
    && (record.shape?.objectId === PROJECT_TEST_CASE_V1_SHAPE_ID || record.slots?.[TEST_CASE_V1_SLOT.target] !== undefined)
  ) {
    return classifyTestDeclaration(
      readTestCaseV1Declaration(record, targetRef, defaultLanguageId),
      defaultSelector,
    );
  }

  // Case 2: Direct executable Block record
  if (record.kind === 'block') {
    return {
      kind: 'block',
      block: targetRef,
      finish: (actual) => {
        const passed = !isFalsyTestOutcome(actual);
        return {
          name: targetRef.objectId,
          passed,
          actual,
          expected: null,
          error: passed ? null : 'test block returned falsy outcome',
        };
      },
    };
  }

  // Case 3: GlobalBinding object holding a Block or callable target in its value slot
  const boundRef = record.slots?.['global-binding-value'] ?? record.slots?.value;
  if (
    record.kind === 'object'
    && isObjectRef(boundRef)
    && (record.shape?.objectId === GLOBAL_BINDING_SHAPE_ID || isObjectRef(boundRef))
  ) {
    const name =
      record.slots?.['global-binding-name']?.value
      || record.slots?.name?.value
      || targetRef.objectId;
    return {
      kind: 'follow',
      ref: boundRef,
      defaultLanguageId,
      defaultSelector,
      wrap: (inner) => ({...inner, name}),
    };
  }

  // Case 4: Ordinary Object receiver -> send defaultSelector (e.g. `run` or `value`)
  if (record.kind === 'object') {
    return {
      kind: 'send',
      receiver: targetRef,
      languageId: defaultLanguageId,
      selector: defaultSelector,
      finish: (actual) => {
        const passed = !isFalsyTestOutcome(actual);
        return {
          name: targetRef.objectId,
          passed,
          actual,
          expected: null,
          error: passed ? null : `test receiver #${defaultSelector} returned falsy outcome`,
        };
      },
    };
  }

  throw new TypeError(`unsupported test target kind ${JSON.stringify(record.kind)} at ${targetRef.objectId}`);
}

// The trusted runner's driver: read, classify, and run each test as soon as it is classified.
async function executeSingleTestTarget({
  images,
  invocations = null,
  executor,
  targetRef,
  defaultLanguageId = 'symmetric-smalltalk',
  defaultSelector = 'run',
}) {
  const record = await images.getRecord(targetRef.imageId, targetRef.objectId);
  const step = classifyTestRecord(record, targetRef, {defaultLanguageId, defaultSelector});
  if (step.kind === 'follow') {
    const inner = await executeSingleTestTarget({
      images,
      invocations,
      executor,
      targetRef: step.ref,
      defaultLanguageId: step.defaultLanguageId,
      defaultSelector: step.defaultSelector,
    });
    return step.wrap(inner);
  }
  const actual = step.kind === 'send'
    ? await sendTestMessage({
      invocations,
      executor,
      languageId: step.languageId,
      receiver: step.receiver,
      selector: step.selector,
    })
    : await invokeTestBlock({invocations, executor, blockRef: step.block});
  return step.finish(actual);
}

function testResult(projEntry, key, outcome) {
  return {
    projectId: projEntry.projectId,
    imageId: projEntry.imageId,
    key,
    name: outcome.name,
    status: outcome.passed ? 'passed' : 'failed',
    actual: outcome.actual,
    expected: outcome.expected,
    error: outcome.error,
  };
}

function failedTestResult(projEntry, key, message) {
  return {
    projectId: projEntry.projectId,
    imageId: projEntry.imageId,
    key,
    name: key,
    status: 'failed',
    actual: null,
    expected: null,
    error: message,
  };
}

function projectTestReport({projectId, imageId, results}) {
  const passedCount = results.filter((r) => r.status === 'passed').length;
  const failedCount = results.length - passedCount;

  return deepFreeze({
    format: PROJECT_TEST_REPORT_V1,
    projectId,
    imageId,
    passed: failedCount === 0,
    totalCount: results.length,
    passedCount,
    failedCount,
    results,
  });
}

async function runProjectTests({
  runtime = null,
  images: rawImages = null,
  invocations: rawInvocations = null,
  executor: rawExecutor = null,
  imageId,
  projectId,
  includeSubprojects = false,
  filterKeys = null,
  languageId = 'symmetric-smalltalk',
  defaultSelector = 'run',
  onReadProject = null,
} = {}) {
  const images = rawImages ?? runtime?.images;
  const invocations = rawInvocations ?? runtime?.invocations ?? null;
  const executor = rawExecutor ?? runtime?.executor;
  if (!images || typeof images.getRecord !== 'function' || typeof images.getObject !== 'function') {
    throw new TypeError('runProjectTests requires an ImageService');
  }
  if (
    !executor
    || (typeof executor.execute !== 'function'
      && (typeof executor.executeBlock !== 'function' || typeof executor.send !== 'function'))
  ) {
    throw new TypeError('runProjectTests requires an ActivationExecutor');
  }
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');

  const filterSet = Array.isArray(filterKeys) ? new Set(filterKeys) : null;
  let projectEntries;
  if (includeSubprojects) {
    const graph = await resolveNestedProjectGraph({
      images,
      imageId,
      projectId,
      includeRelated: false,
      onReadProject,
    });
    projectEntries = graph.projects;
  } else {
    if (typeof onReadProject === 'function') {
      onReadProject(imageId, projectId);
    }
    const descriptor = await readProjectDescriptor({images, imageId, projectId});
    projectEntries = [{imageId, projectId, descriptor}];
  }

  const results = [];
  for (const projEntry of projectEntries) {
    const testMembers = projEntry.descriptor.members.filter(
      (m) => m.role === PROJECT_MEMBER_ROLES.TEST && (filterSet === null || filterSet.has(m.key)),
    );
    for (const member of testMembers) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const outcome = await executeSingleTestTarget({
          images,
          invocations,
          executor,
          targetRef: member.target,
          defaultLanguageId: languageId,
          defaultSelector,
        });
        results.push(testResult(projEntry, member.key, outcome));
      } catch (error) {
        results.push(failedTestResult(projEntry, member.key, error?.message ?? String(error)));
      }
    }
  }

  return projectTestReport({projectId, imageId, results});
}

// --- Authorized Seams ---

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
  const label = 'authorized project convention operation';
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

async function authorizedResolveNestedProjectGraph({
  authority,
  authorityContext,
  require,
  images,
  imageId,
  projectId,
  includeRelated = true,
} = {}) {
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  assertRequireOrAuthority(require, authority, 'authorizedResolveNestedProjectGraph');
  const onReadProject = (targetImageId, targetProjectId) => {
    invokeRequire(
      require,
      authority,
      authorityContext,
      OBJECT_READ_OPERATION,
      objectResource(targetImageId, projectObjectId(targetProjectId)),
    );
  };
  return resolveNestedProjectGraph({
    images,
    imageId,
    projectId,
    includeRelated,
    onReadProject,
  });
}

function encodeEntryPart(value, label) {
  // Ill-formed text is refused, never replaced by U+FFFD: the name stays injective (ADR 0108).
  return base64urlEncode(utf8EncodeStrict(requiredText(value, label), label));
}

function assertExactEntryKeys(entry, keys) {
  const actual = Object.keys(entry).sort();
  if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) {
    throw new TypeError(`Project test entry must contain exactly ${keys.join(', ')}`);
  }
}

// The canonical `project-test-entry-resource/v0` name of one test entry (ADR 0104). Pure: naming
// an entry reads nothing and says nothing about whether the receiver, the method or the Block
// exists.
//
//   {kind: 'send', receiver, languageId, selector}   send `selector` to `receiver` in `languageId`
//   {kind: 'block', block}                            invoke `block` with no arguments
function projectTestEntryResource(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError('Project test entry must be an object');
  }
  if (entry.kind === 'send') {
    assertExactEntryKeys(entry, SEND_ENTRY_KEYS);
    if (!isObjectRef(entry.receiver)) {
      throw new TypeError('Project test entry receiver must be an unpinned ObjectRef');
    }
    return [
      encodeEntryPart('send', 'Project test entry kind'),
      encodeEntryPart(entry.receiver.imageId, 'Project test entry receiver imageId'),
      encodeEntryPart(entry.receiver.objectId, 'Project test entry receiver objectId'),
      encodeEntryPart(entry.languageId, 'Project test entry languageId'),
      encodeEntryPart(entry.selector, 'Project test entry selector'),
    ].join(ENTRY_RESOURCE_SEPARATOR);
  }
  if (entry.kind === 'block') {
    assertExactEntryKeys(entry, BLOCK_ENTRY_KEYS);
    if (!isObjectRef(entry.block)) {
      throw new TypeError('Project test entry block must be an unpinned ObjectRef');
    }
    return [
      encodeEntryPart('block', 'Project test entry kind'),
      encodeEntryPart(entry.block.imageId, 'Project test entry block imageId'),
      encodeEntryPart(entry.block.objectId, 'Project test entry block objectId'),
    ].join(ENTRY_RESOURCE_SEPARATOR);
  }
  throw new TypeError('Project test entry kind must be send or block');
}

function compareRefs(a, b) {
  return compareText(a.imageId, b.imageId) || compareText(a.objectId, b.objectId);
}

function entryRef(entry) {
  return entry.kind === 'send' ? entry.receiver : entry.block;
}

// Canonical order: the entry's (imageId, objectId), then kind, language and selector.
function compareEntries(a, b) {
  return compareRefs(entryRef(a), entryRef(b))
    || compareText(a.kind, b.kind)
    || compareText(a.languageId ?? '', b.languageId ?? '')
    || compareText(a.selector ?? '', b.selector ?? '');
}

// The AUTHORIZED Project test runner (ADR 0104). It runs the same tests the trusted runner runs,
// classified by the same `classifyTestRecord`, under three distinct permissions:
//
//   discover  object/read on each Project object, demanded immediately before that Project's
//             descriptor is read. The root first, then each subproject in traversal order: a
//             subproject is only named by its parent's (authorized) descriptor.
//   inspect   object/read on every record the runner reads to decide what a test runs: each test
//             member's target, then every target it follows (an empty-selector test case's inner
//             target, a global binding's value). Demanded in rounds; within a round every demand is
//             issued in canonical (imageId, objectId) order before any record of that round is read.
//   execute   project-test/execute on the exact entry that runs: the receiver with the language and
//             selector it is sent, or the Block that is invoked. Every planned entry is demanded,
//             in canonical order, before ANY entry runs. One missing grant runs nothing.
//
// Nothing is inferred from Project membership, from object/read, or from a returned ref. A denial is
// an AuthorityError for the whole run; it is never folded into a failed test result.
//
// Executed code runs under `executionAuthority`, passed explicitly to the executor. It is REQUIRED:
// an authority context the host issued for the tests. A context with no grants is a legitimate,
// explicit choice for image-native tests. Absent, null or not an issued context, the run is refused
// with an AuthorityError before any demand, read or execution, as the authority owner refuses a
// missing context. The runner never inherits the caller's context, never selects an ambient one
// and never falls back to the trusted runner. That bounds host capabilities only. Image-native
// effects (slot writes, sends to any reachable object, allocation) need no grant once the entry
// runs, which is why the execute grant names one exact entry. This is admission control, not a
// sandbox for arbitrary code.
//
// Admission is the whole run: every test is planned and every entry admitted before the first
// entry runs, and after admission the runner reads nothing and decides nothing again. It runs
// exactly the admitted entries. A change made after admission to a Project member, a test
// declaration or a binding does not change which entry runs. A send entry names a logical method
// position (receiver, language, selector), not code: a send is late-bound, so a method replaced
// after admission runs as replaced.
async function authorizedRunProjectTests({
  authority,
  authorityContext,
  require,
  executionAuthority,
  runtime = null,
  images: rawImages = null,
  invocations: rawInvocations = null,
  executor: rawExecutor = null,
  imageId,
  projectId,
  includeSubprojects = false,
  filterKeys = null,
  languageId = 'symmetric-smalltalk',
  defaultSelector = 'run',
} = {}) {
  // 1. Caller input. Nothing here reads the image or demands anything.
  const images = rawImages ?? runtime?.images;
  const invocations = rawInvocations ?? runtime?.invocations ?? null;
  const executor = rawExecutor ?? runtime?.executor;
  if (!images || typeof images.getRecord !== 'function' || typeof images.getObject !== 'function') {
    throw new TypeError('authorizedRunProjectTests requires an ImageService');
  }
  // The execution authority reaches test code only through `executor.execute(activation, options)`,
  // so the legacy `executor.send` / `executor.executeBlock` shapes are refused here.
  if (
    !invocations
    || typeof invocations.sendMessage !== 'function'
    || typeof invocations.invokeBlock !== 'function'
    || !executor
    || typeof executor.execute !== 'function'
  ) {
    throw new TypeError(
      'authorizedRunProjectTests requires invocations.sendMessage/invokeBlock and executor.execute',
    );
  }
  requiredText(imageId, 'imageId');
  requiredText(projectId, 'projectId');
  requiredText(languageId, 'languageId');
  requiredText(defaultSelector, 'defaultSelector');
  // Required, with no default (owner decision, ADR 0104). Refused like the authority owner refuses a
  // missing context: an AuthorityError, before any demand or read.
  if (!(executionAuthority instanceof AuthorityContext)) {
    throw new AuthorityError(
      'authorizedRunProjectTests requires an explicit executionAuthority: an issued authority context (it may hold no grants)',
    );
  }
  assertRequireOrAuthority(require, authority, 'authorizedRunProjectTests');
  const demand = (operation, resource) => invokeRequire(require, authority, authorityContext, operation, resource);
  const filterSet = Array.isArray(filterKeys) ? new Set(filterKeys) : null;

  // 2. Discover.
  let projectEntries;
  if (includeSubprojects) {
    const graph = await resolveNestedProjectGraph({
      images,
      imageId,
      projectId,
      includeRelated: false,
      onReadProject: (targetImageId, targetProjectId) => demand(
        OBJECT_READ_OPERATION,
        objectResource(targetImageId, projectObjectId(targetProjectId)),
      ),
    });
    projectEntries = graph.projects;
  } else {
    demand(OBJECT_READ_OPERATION, objectResource(imageId, projectObjectId(projectId)));
    const descriptor = await readProjectDescriptor({images, imageId, projectId});
    projectEntries = [{imageId, projectId, descriptor}];
  }

  const plans = [];
  for (const projEntry of projectEntries) {
    for (const member of projEntry.descriptor.members) {
      if (member.role !== PROJECT_MEMBER_ROLES.TEST) continue;
      if (filterSet !== null && !filterSet.has(member.key)) continue;
      plans.push({
        projEntry,
        key: member.key,
        ref: member.target,
        languageId,
        selector: defaultSelector,
        visited: new TupleSet(2),
        wraps: [],
        entry: null,
        finish: null,
        error: null,
      });
    }
  }

  // 3. Inspect, in rounds, until every test has an entry or a failure. A failure here is the
  // inspected record's own answer (missing, unsupported, a cycle) and is disclosed only after the
  // caller's object/read on that record succeeded.
  const records = new TupleMap(2);
  let pending = plans;
  while (pending.length > 0) {
    const toRead = new TupleMap(2);
    for (const plan of pending) {
      if (!isObjectRef(plan.ref)) {
        plan.error = 'test target must be an unpinned ObjectRef';
        continue;
      }
      const parts = [plan.ref.imageId, plan.ref.objectId];
      if (plan.visited.has(parts)) {
        plan.error = `test target cycle at ${plan.ref.imageId}/${plan.ref.objectId}`;
        continue;
      }
      plan.visited.add(parts);
      if (!records.has(parts)) toRead.set(parts, plan.ref);
    }
    const round = [...toRead.values()].sort(compareRefs);
    for (const ref of round) {
      demand(OBJECT_READ_OPERATION, objectResource(ref.imageId, ref.objectId));
    }
    for (const ref of round) {
      try {
        // eslint-disable-next-line no-await-in-loop
        records.set([ref.imageId, ref.objectId], {record: await images.getRecord(ref.imageId, ref.objectId)});
      } catch (error) {
        records.set([ref.imageId, ref.objectId], {error: error?.message ?? String(error)});
      }
    }

    const next = [];
    for (const plan of pending) {
      if (plan.error !== null) continue;
      const read = records.get([plan.ref.imageId, plan.ref.objectId]);
      if (read.error !== undefined) {
        plan.error = read.error;
        continue;
      }
      let step;
      try {
        step = classifyTestRecord(read.record, plan.ref, {
          defaultLanguageId: plan.languageId,
          defaultSelector: plan.selector,
        });
      } catch (error) {
        plan.error = error?.message ?? String(error);
        continue;
      }
      if (step.kind === 'follow') {
        plan.wraps.push(step.wrap);
        plan.ref = step.ref;
        plan.languageId = step.defaultLanguageId;
        plan.selector = step.defaultSelector;
        next.push(plan);
      } else {
        plan.entry = step.kind === 'send'
          ? {kind: 'send', receiver: step.receiver, languageId: step.languageId, selector: step.selector}
          : {kind: 'block', block: step.block};
        plan.finish = step.finish;
      }
    }
    pending = next;
  }

  // 4. Authorize execution: every planned entry, canonical order, before anything runs.
  const executeDemands = new Map();
  for (const plan of plans) {
    if (plan.error !== null) continue;
    let resource;
    try {
      resource = projectTestEntryResource(plan.entry);
    } catch (error) {
      plan.error = error?.message ?? String(error);
      continue;
    }
    if (!executeDemands.has(resource)) executeDemands.set(resource, plan.entry);
  }
  const orderedExecuteDemands = [...executeDemands.entries()].sort(([, a], [, b]) => compareEntries(a, b));
  for (const [resource] of orderedExecuteDemands) {
    demand(PROJECT_TEST_EXECUTE_OPERATION, resource);
  }

  // 5. Execute exactly the authorized entries, each under the explicit execution authority.
  const execution = {authority: executionAuthority};
  const results = [];
  for (const plan of plans) {
    if (plan.error !== null) {
      results.push(failedTestResult(plan.projEntry, plan.key, plan.error));
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const actual = plan.entry.kind === 'send'
        ? await sendTestMessage({
          invocations,
          executor,
          languageId: plan.entry.languageId,
          receiver: plan.entry.receiver,
          selector: plan.entry.selector,
          execution,
        })
        : await invokeTestBlock({invocations, executor, blockRef: plan.entry.block, execution});
      let outcome = plan.finish(actual);
      for (let index = plan.wraps.length - 1; index >= 0; index -= 1) {
        outcome = plan.wraps[index](outcome);
      }
      results.push(testResult(plan.projEntry, plan.key, outcome));
    } catch (error) {
      results.push(failedTestResult(plan.projEntry, plan.key, error?.message ?? String(error)));
    }
  }

  return projectTestReport({projectId, imageId, results});
}

export {
  PROJECT_GRAPH_V1,
  PROJECT_MEMBER_ROLES,
  PROJECT_NOTE_SHAPE_ID,
  PROJECT_TEST_CASE_SHAPE_ID,
  PROJECT_TEST_ENTRY_RESOURCE_V0,
  PROJECT_TEST_EXECUTE_OPERATION,
  PROJECT_TEST_REPORT_V1,
  PROJECT_WORK_ITEM_SHAPE_ID,
  WORK_ITEM_STATUSES,
  addProjectNamespaceMember,
  addRelatedProjectMember,
  addSubprojectMember,
  authorizedResolveNestedProjectGraph,
  authorizedRunProjectTests,
  classifyProjectMembers,
  createProjectNote,
  createProjectTestCase,
  createProjectWorkItem,
  listProjectWorkItems,
  projectNoteObjectId,
  projectTestCaseObjectId,
  projectTestEntryResource,
  projectWorkItemObjectId,
  readProjectNote,
  readProjectWorkItem,
  resolveNestedProjectGraph,
  runProjectTests,
  updateProjectWorkItem,
};
