// Which records an Image keeps for their own sake: the intrinsic-root policy of graph
// reachability and garbage collection (bead lagrange-images-z0jr).
//
// The reachability owner (`src/graph/reachability.js`) owns traversal. It consults this module one
// record at a time through `isIntrinsicRootRecord`. This module owns only the answer: it walks
// nothing, reads nothing and keeps no state. Each convention the graph layer recognizes is a named
// pure predicate over one stored record, so a change to a language or Project convention has one
// place to look. One contract test, `test/graph-root-policy.test.js`, lists every rule.
//
// The graph layer recognizes these conventions by stored ids, metadata values and Shape ids only.
// It imports nothing from the Smalltalk, Common Lisp or Project owners that define them, because
// dependencies point from languages to the image graph, never back.
//
// Retention contract: these are exactly the rules of main 95e5e04. Removing or narrowing one can
// let garbage collection sweep a live record, so that is a retention decision of its own, never a
// refactor. There is deliberately no registration mechanism.

const SMALLTALK_ROOT_IDS = new Set([
  'smalltalk-kernel/v1',
  'smalltalk/kernel',
  'smalltalk-global-namespace/v1',
  'smalltalk/globals',
  'smalltalk-block-protocol/v1',
  'smalltalk/block-protocol',
  'smalltalk-block-unwind/v1',
  'smalltalk/block-unwind',
  'smalltalk/symbol-table',
  'smalltalk/subclasses',
]);
// Interned Symbols and Characters.
const SMALLTALK_ROOT_ID_PREFIXES = Object.freeze(['smalltalk/symbol/', 'smalltalk/char/']);
// `metadata.smalltalk` roles: Behaviors (classes and metaclasses), singletons, class state, the
// subclass registry and kernel primitives.
const SMALLTALK_ROOT_ROLES = new Set(['behavior', 'singleton', 'class-state', 'subclass-registry', 'kernel-primitive']);
const SMALLTALK_ROOT_PROTOCOLS = new Set([
  'smalltalk-kernel/v1',
  'smalltalk-kernel-protocol/v1',
  'smalltalk-global-namespace/v1',
  'smalltalk-block-protocol/v1',
  'smalltalk-block-unwind/v1',
  'smalltalk-block-unwind-protocol/v1',
]);
const SMALLTALK_GLOBAL_NAMESPACE_SHAPE_IDS = new Set([
  'smalltalk/global-namespace-shape/v2',
  'smalltalk/global-namespace-shape/v1',
]);
const PROJECT_OR_BRANCH_ROOT_SHAPE_IDS = new Set([
  'lagrange-project/project/v1',
  'lagrange-project-installation/head-shape/v1',
  'lagrange-branch/head-shape/v1',
]);

function recordIdOf(record) {
  if (!record || typeof record !== 'object') return null;
  const {id} = record;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

// The Image's designated root object (`image.rootObjectId`), when it has one.
function isDesignatedImageRoot(record, imageRootObjectId) {
  const id = recordIdOf(record);
  return id !== null && Boolean(imageRootObjectId) && id === imageRootObjectId;
}

// Versioned system and protocol Shapes: Smalltalk, Project and Project-installation Shapes, and
// any Shape whose hierarchical id ends in a version segment (`<domain>/<name>/v<digits>`).
// `isIntrinsicRootRecord` consults this rule only while `preserveSystemShapes` holds.
function isVersionedSystemShape(record) {
  const id = recordIdOf(record);
  if (id === null || record.kind !== 'shape') return false;
  return id.startsWith('smalltalk/')
    || id.startsWith('lagrange-project/')
    || id.startsWith('lagrange-project-installation/')
    || (id.includes('/') && /\/v\d+$/.test(id));
}

// The Symmetric Smalltalk kernel, global namespace and protocol objects, interned Symbols and
// Characters, Behaviors and the other kernel roles, and the global namespace objects.
function isSmalltalkIntrinsicRoot(record) {
  const id = recordIdOf(record);
  if (id === null) return false;
  if (SMALLTALK_ROOT_IDS.has(id)) return true;
  if (SMALLTALK_ROOT_ID_PREFIXES.some((prefix) => id.startsWith(prefix))) return true;
  if (SMALLTALK_ROOT_ROLES.has(record.metadata?.smalltalk)) return true;
  if (SMALLTALK_ROOT_PROTOCOLS.has(record.metadata?.protocol)) return true;
  return record.kind === 'object' && SMALLTALK_GLOBAL_NAMESPACE_SHAPE_IDS.has(record.shape?.objectId);
}

// Namespace and system descriptors. Today these are the Common Lisp personality's namespace
// (`common-lisp/namespace/v1`), its sentinel (`{commonLisp: 'sentinel'}`) and its systems
// (`{commonLisp: 'defsystem'}`). The rule itself names no language: any id ending in
// `/namespace/v1`, and any metadata field whose value is `sentinel` or `defsystem`.
function isNamespaceOrSystemDescriptorRoot(record) {
  const id = recordIdOf(record);
  if (id === null) return false;
  if (id.endsWith('/namespace/v1')) return true;
  return Boolean(record.metadata)
    && typeof record.metadata === 'object'
    && Object.values(record.metadata).some((value) => value === 'sentinel' || value === 'defsystem');
}

// Project working state, the Project `none` sentinel, Project installation heads and named branch
// heads (the last are owned by `src/graph/branches.js`).
function isProjectOrBranchIntrinsicRoot(record) {
  const id = recordIdOf(record);
  if (id === null) return false;
  if (
    id === 'lagrange-project/none/v1'
    || id.startsWith('lagrange-branch/head/')
    || (id.startsWith('lagrange-project-installation/') && id.endsWith('/head'))
  ) {
    return true;
  }
  return record.kind === 'object' && (
    PROJECT_OR_BRANCH_ROOT_SHAPE_IDS.has(record.shape?.objectId)
    || record.metadata?.project === 'working-state'
    || record.metadata?.branch === 'head'
  );
}

// A record is an intrinsic root when any rule above holds. A value that is not a record with a
// non-empty text id never is.
function isIntrinsicRootRecord(record, {imageRootObjectId = null, preserveSystemShapes = true} = {}) {
  if (recordIdOf(record) === null) return false;
  return isDesignatedImageRoot(record, imageRootObjectId)
    || Boolean(preserveSystemShapes && isVersionedSystemShape(record))
    || isSmalltalkIntrinsicRoot(record)
    || isNamespaceOrSystemDescriptorRoot(record)
    || isProjectOrBranchIntrinsicRoot(record);
}

export {
  isDesignatedImageRoot,
  isIntrinsicRootRecord,
  isNamespaceOrSystemDescriptorRoot,
  isProjectOrBranchIntrinsicRoot,
  isSmalltalkIntrinsicRoot,
  isVersionedSystemShape,
};
