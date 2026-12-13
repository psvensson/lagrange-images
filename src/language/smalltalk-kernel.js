import {base64urlEncode, utf8Encode} from '../support/portable-bytes.js';
import {createObjects, ensureObject as ensureRecordObject, ensureObjects, ensureShape as ensureRecordShape} from '../graph/ensure-records.js';
import {VALUE_KIND, isObjectRef, objectRef, textValue} from '../value/index.js';
import {
  METHOD_DICTIONARY_SHAPE_ID,
  buildMethodBuckets,
  isMethodDictionary,
  methodDictionaryRecordFields,
} from './smalltalk-method-dictionary.js';
import {ensureMethodDictionaryShape} from './smalltalk-method-dictionary-migration.js';
import {currentSelectorBindings} from './smalltalk-class-builder.js';
import {SYMMETRIC_SMALLTALK_ID} from './symmetric-smalltalk.js';

// The Symmetric Smalltalk kernel: the durable object graph ADR 0044 dispatches against.
//
// This module installs and rediscovers it. It deliberately performs no dispatch: execution starts
// depending on the kernel in a later change, once dispatch-image context exists. What lands here is
// identity — the shapes, the singleton and class graph, and a way to find all of it again from
// nothing but an image id.
//
// Discoverability is the point. Returning refs from an installer is not enough: the refs die with
// the process while the image survives, so the kernel is reachable at one well-known object id and
// everything else is found through it. The dispatcher will know this protocol, never an `Integer`
// object id.
const SMALLTALK_KERNEL_PROTOCOL_V1 = 'smalltalk-kernel/v1';
const SMALLTALK_KERNEL_OBJECT_ID = 'smalltalk-kernel/v1';

// Fixed shapes, per ADR 0044 decision 1. A Behavior's shape never changes, which is what keeps
// adding a method from restructuring the class.
const BEHAVIOR_SHAPE_ID = 'smalltalk/behavior-shape/v1';
const KERNEL_SHAPE_ID = 'smalltalk/kernel-shape/v1';
const EMPTY_SHAPE_ID = 'smalltalk/empty-shape/v1';

const BEHAVIOR_SLOTS = Object.freeze([
  {id: 'behavior-name', name: 'name'},
  {id: 'behavior-superclass', name: 'superclass'},
  {id: 'behavior-methods', name: 'methods'},
  {id: 'behavior-instance-shape', name: 'instanceShape'},
]);

// The kernel carries the immediate-value classes decision 5 dispatches through, the singletons of
// decision 7, and the three classes the metaclass knot is tied from.
const KERNEL_SLOTS = Object.freeze([
  {id: 'kernel-nil', name: 'nil'},
  {id: 'kernel-true', name: 'true'},
  {id: 'kernel-false', name: 'false'},
  {id: 'kernel-object-class', name: 'objectClass'},
  {id: 'kernel-class-class', name: 'classClass'},
  {id: 'kernel-metaclass-class', name: 'metaclassClass'},
  {id: 'kernel-boolean-class', name: 'booleanClass'},
  {id: 'kernel-integer-class', name: 'integerClass'},
  {id: 'kernel-float-class', name: 'floatClass'},
  {id: 'kernel-text-class', name: 'textClass'},
  {id: 'kernel-byte-array-class', name: 'byteArrayClass'},
]);

const KERNEL_SLOT_BY_NAME = Object.freeze(Object.fromEntries(
  KERNEL_SLOTS.map(({id, name}) => [name, id]),
));

// ADR 0044 decision 2. Generic Shapes reject a duplicate slot *id* and say nothing about names, so
// two slots may both be named `+` and a find-based lookup would resolve by position. That is a
// MethodDictionary invariant, checked here, and deliberately not imposed on generic Shape — which
// has other legitimate users whose slot names are not selectors.
function methodDictionarySlots(selectors) {
  if (!Array.isArray(selectors)) throw new TypeError('method dictionary selectors must be an array');
  const seen = new Set();
  return selectors.map((selector, index) => {
    if (typeof selector !== 'string' || selector.length === 0) {
      throw new TypeError(`method dictionary selector ${index} must be non-empty text`);
    }
    if (seen.has(selector)) {
      throw new TypeError(`method dictionary declares duplicate selector: ${selector}`);
    }
    seen.add(selector);
    return {id: `selector:${base64urlEncode(utf8Encode(selector))}`, name: selector};
  });
}

// Bootstrap must be safe on a populated image and restartable after a partial failure. The two
// record kinds fail differently on their own: `putObject` is an upsert, so a plain write would
// silently replace an existing `smalltalk/nil` or `Integer`; `putShape` is create-once, so a retry
// after a half-finished install would be rejected by the shapes it had already written.
//
// One rule covers both. Every bootstrap write is ensure-exact-or-create:
//
//   absent                  -> create
//   present and identical   -> reuse, write nothing
//   present and different   -> fail, overwrite nothing
class SmalltalkKernelConflictError extends TypeError {
  constructor(kind, imageId, objectId) {
    super(`${kind} ${imageId}/${objectId} already exists and differs from the kernel definition; refusing to overwrite it`);
    this.name = 'SmalltalkKernelConflictError';
    this.imageId = imageId;
    this.objectId = objectId;
  }
}

// Key order is not part of a record's meaning, so compare a canonical projection rather than
// whatever order the caller or the backend happened to produce. Shared by the Smalltalk builders'
// own (non-admission) comparisons; admission itself lives in graph/ensure-records.js.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// Shape admission is owned by graph/ensure-records.js (layout = slots + indexed, ADR 0047; insert-
// only; convergent under a concurrent first install). Only the conflict class is Smalltalk's.
async function ensureShape(service, imageId, desired) {
  return await ensureRecordShape(service, imageId, desired, {
    conflict: (kind, image, id) => new SmalltalkKernelConflictError(kind, image, id),
  });
}

// Object admission is owned by graph/ensure-records.js (insert-only; convergent on an identical
// concurrent winner; conflict on a divergent one; identity = shape/behavior/slots/indexed-when-
// present/metadata, ADR 0060). The kernel only requests the object and names its conflict class.
async function ensureObject(service, imageId, desired, {seed = false} = {}) {
  return await ensureRecordObject(service, imageId, desired, {
    seed,
    conflict: (kind, image, id) => new SmalltalkKernelConflictError(kind, image, id),
  });
}

// The global invariant, checked against stored data rather than assumed from how it was built.
// Generic graph writes can produce a dictionary shape with duplicate selector names, and any
// name-based lookup over that resolves by position — the first-wins defect ADR 0044 decision 2
// exists to remove. Validating the *whole* shape rather than only the selector being sent is what
// makes the invariant global rather than incidental to the send.
function assertUniqueSelectorShape(shape, label) {
  const seen = new Set();
  for (const {name} of shape.slots) {
    if (seen.has(name)) throw new TypeError(`${label} declares duplicate selector: ${name}`);
    seen.add(name);
  }
  return shape;
}

function assertImages(images) {
  if (!images || typeof images !== 'object') throw new TypeError('images service is required');
  for (const method of ['putShape', 'getShape', 'putObject', 'getObject']) {
    if (typeof images[method] !== 'function') throw new TypeError(`images service must implement ${method}`);
  }
  return images;
}

// Cross-image shape and slot references are legal, so an object id alone is not identity. Another
// image may hold its own `smalltalk/behavior-shape/v1`, and treating a ref to it as this image's
// kernel shape would misclassify a foreign record.
function isLocalRef(value, imageId, objectId) {
  return isObjectRef(value) && value.imageId === imageId && (objectId === undefined || value.objectId === objectId);
}

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be non-empty text`);
  return value;
}

// The kernel classes. `super` is the instance-side superclass name; the metaclass chain is derived
// from it by decision 4 rather than written out, so the two cannot drift apart.
const KERNEL_CLASSES = Object.freeze([
  {name: 'Object', super: null},
  {name: 'Class', super: 'Object'},
  {name: 'Metaclass', super: 'Object'},
  {name: 'UndefinedObject', super: 'Object'},
  {name: 'Boolean', super: 'Object'},
  {name: 'True', super: 'Boolean'},
  {name: 'False', super: 'Boolean'},
  {name: 'Integer', super: 'Object'},
  {name: 'Float', super: 'Object'},
  {name: 'Text', super: 'Object'},
  {name: 'ByteArray', super: 'Object'},
]);

const classId = (name) => `smalltalk/class/${name}`;
const metaclassId = (name) => `smalltalk/metaclass/${name}`;
const methodsId = (ownerId) => `${ownerId}/methods`;


// ADR 0049 decision 7: a class defined after this ADR gets the hashed representation immediately.
//
// Tolerant of a legacy record at the same id on purpose. Installing this machinery migrates nothing
// (decision 7), so re-running an installer against an image bootstrapped before it must reuse the
// legacy dictionary rather than demand it be replaced — that is a job for explicit migration, not a
// side effect of running the installer again.
// A record at this deterministic id is reused only when it is *provably* a valid legacy method
// dictionary. Accepting any non-hashed object would contradict both the ensure-exact-or-create rule
// and ADR 0049's promise that a class defined now gets the hashed representation: an unrelated
// squatter would be adopted as the class's method dictionary.
async function isLegacyMethodDictionary(service, imageId, record) {
  if (!record || record.kind !== 'object') return false;
  if (isMethodDictionary(record)) return false;
  // An empty legacy dictionary is structurally an ordinary empty object, so structure alone cannot
  // tell one from an unrelated record squatting on this deterministic id. Every legacy dictionary
  // this substrate ever wrote declares itself one, so the tag is the discriminator — a metadata
  // *label*, which hides no ref and is exactly what metadata is for.
  if (record.metadata?.smalltalk !== 'method-dictionary') return false;
  if (!isObjectRef(record.shape)) return false;
  // Delegate structural, selector-uniqueness, undeclared-slot and local-Block-ref validation to the
  // class builder's single `currentSelectorBindings` owner (bead lagrange-images-jtz.6).
  try {
    await currentSelectorBindings({
      images: service,
      dictionaryRef: objectRef(imageId, record.id),
      record,
      nilRef: null,
    });
    return true;
  } catch {
    return false;
  }
}

async function emptyMethodDictionaryRequest(service, imageId, id, metadata, nilRef) {
  const existing = await service.getObject(imageId, id);
  if (await isLegacyMethodDictionary(service, imageId, existing)) return {existing};
  const {buckets} = buildMethodBuckets([]);
  return {desired: {
    id,
    ...methodDictionaryRecordFields({
      buckets,
      shapeRef: objectRef(imageId, METHOD_DICTIONARY_SHAPE_ID),
      nilRef,
      metadata,
    }),
  }};
}

// The class builder also uses this exported single-dictionary admission seam.
async function ensureEmptyMethodDictionary(service, imageId, id, metadata, nilRef) {
  const {existing, desired} = await emptyMethodDictionaryRequest(service, imageId, id, metadata, nilRef);
  return existing ?? await ensureObject(service, imageId, desired);
}

// The fixed language-owned pair, in durable history order. Legacy recognition stays in the
// same private request owner as the five-argument helper; exact admission stays in ensureObjects.
// Only newly missing records share a transaction. An adopted dictionary is never rewritten.
async function ensureEmptyMethodDictionaryAndBehavior(service, imageId, {behavior, nilRef, mustCreate = false} = {}) {
  requiredText(imageId, 'image id');
  requiredText(behavior?.id, 'Behavior id');
  const dictionaryId = methodsId(behavior.id);
  if (!isLocalRef(behavior.shape, imageId, BEHAVIOR_SHAPE_ID)
    || !isLocalRef(behavior.slots?.['behavior-methods'], imageId, dictionaryId)) {
    throw new TypeError('dictionary/Behavior pair requires the local Behavior shape and matching methods edge');
  }
  for (const method of ['getObject', 'getRecord', 'createRecords']) {
    if (typeof service?.[method] !== 'function') throw new TypeError(`dictionary/Behavior pair requires images.${method}`);
  }
  const {existing, desired} = await emptyMethodDictionaryRequest(
    service, imageId, dictionaryId, {owner: behavior.id}, nilRef,
  );
  if (mustCreate) {
    if (existing) throw new SmalltalkKernelConflictError('object', imageId, dictionaryId);
    const stored = await createObjects(service, imageId, [desired, behavior], {
      conflict: (kind, image, id) => new SmalltalkKernelConflictError(kind, image, id),
    });
    return Object.freeze({dictionary: stored[0], behavior: stored[1]});
  }
  const stored = await ensureObjects(service, imageId, desired ? [desired, behavior] : [behavior], {
    conflict: (kind, image, id) => new SmalltalkKernelConflictError(kind, image, id),
  });
  return Object.freeze({dictionary: existing ?? stored[0], behavior: stored[stored.length - 1]});
}

async function installSmalltalkKernel({images, imageId} = {}) {
  const service = assertImages(images);
  requiredText(imageId, 'kernel image id');
  for (const method of ['getRecord', 'createRecords']) {
    if (typeof service[method] !== 'function') throw new TypeError(`kernel installer requires images.${method}`);
  }
  const ref = (objectId) => objectRef(imageId, objectId);

  await ensureMethodDictionaryShape(service, imageId);
  const shapes = {
    behavior: await ensureShape(service, imageId, {id: BEHAVIOR_SHAPE_ID, slots: [...BEHAVIOR_SLOTS]}),
    kernel: await ensureShape(service, imageId, {id: KERNEL_SHAPE_ID, slots: [...KERNEL_SLOTS]}),
    empty: await ensureShape(service, imageId, {id: EMPTY_SHAPE_ID, slots: []}),
  };
  // Assemble each existing metaclass/class phase in historical dictionary/Behavior order. The
  // kernel alone recognizes valid legacy dictionaries; the generic ensure owner sees only exact
  // object requests, and atomically admits each phase's missing subset after a partial install.
  const behaviorGraph = [];
  const admitBehaviorPhase = async () => {
    await ensureObjects(service, imageId, behaviorGraph, {
      conflict: (kind, image, id) => new SmalltalkKernelConflictError(kind, image, id),
    });
    behaviorGraph.length = 0;
  };
  const describeBehavior = async ({id, name, superclassRef, behaviorRef, instanceShapeRef}) => {
    const {desired: dictionary} = await emptyMethodDictionaryRequest(
      service, imageId, methodsId(id), {owner: id}, ref('smalltalk/nil'),
    );
    if (dictionary) behaviorGraph.push(dictionary);
    behaviorGraph.push({
      id,
      shape: ref(BEHAVIOR_SHAPE_ID),
      behavior: behaviorRef,
      slots: {
        'behavior-name': textValue(name),
        'behavior-superclass': superclassRef,
        'behavior-methods': ref(methodsId(id)),
        'behavior-instance-shape': instanceShapeRef,
      },
      metadata: {smalltalk: 'behavior', name},
    });
  };

  // The singletons first, so `nil` exists to stand in every absent slot. They are ordinary objects
  // with no slots; what makes them singular is that the kernel names them.
  const singletons = {};
  for (const [slotName, className, objectId] of [
    ['nil', 'UndefinedObject', 'smalltalk/nil'],
    ['true', 'True', 'smalltalk/true'],
    ['false', 'False', 'smalltalk/false'],
  ]) {
    singletons[slotName] = await ensureObject(service, imageId, {
      id: objectId,
      shape: ref(EMPTY_SHAPE_ID),
      behavior: ref(classId(className)),
      slots: {},
      metadata: {smalltalk: 'singleton', name: slotName},
    });
  }
  const nilRef = ref('smalltalk/nil');

  // Metaclasses. `behavior(aMetaclass) == Metaclass` for every one of them, including Metaclass's
  // own metaclass — which is the knot: `behavior(Metaclass class) == Metaclass`.
  //
  // Decision 4's chain rule is applied here rather than written out per class, so the class and
  // metaclass hierarchies cannot drift apart: `C class superclass == S class`, with `Object class
  // superclass == Class` as the root case.
  for (const {name, super: superName} of KERNEL_CLASSES) {
    await describeBehavior({
      id: metaclassId(name),
      name: `${name} class`,
      superclassRef: superName === null ? ref(classId('Class')) : ref(metaclassId(superName)),
      behaviorRef: ref(classId('Metaclass')),
      instanceShapeRef: nilRef,
    });
  }
  await admitBehaviorPhase();

  // Classes. `behavior(aClass) == that class's metaclass`, and `nil` stands for "no superclass".
  for (const {name, super: superName} of KERNEL_CLASSES) {
    await describeBehavior({
      id: classId(name),
      name,
      superclassRef: superName === null ? nilRef : ref(classId(superName)),
      behaviorRef: ref(metaclassId(name)),
      instanceShapeRef: nilRef,
    });
  }
  await admitBehaviorPhase();

  const kernel = await ensureObject(service, imageId, {
    id: SMALLTALK_KERNEL_OBJECT_ID,
    shape: ref(KERNEL_SHAPE_ID),
    behavior: ref(classId('Object')),
    slots: {
      'kernel-nil': ref('smalltalk/nil'),
      'kernel-true': ref('smalltalk/true'),
      'kernel-false': ref('smalltalk/false'),
      'kernel-object-class': ref(classId('Object')),
      'kernel-class-class': ref(classId('Class')),
      'kernel-metaclass-class': ref(classId('Metaclass')),
      'kernel-boolean-class': ref(classId('Boolean')),
      'kernel-integer-class': ref(classId('Integer')),
      'kernel-float-class': ref(classId('Float')),
      'kernel-text-class': ref(classId('Text')),
      'kernel-byte-array-class': ref(classId('ByteArray')),
    },
    metadata: {protocol: SMALLTALK_KERNEL_PROTOCOL_V1},
  });

  return Object.freeze({
    protocol: SMALLTALK_KERNEL_PROTOCOL_V1,
    ref: ref(SMALLTALK_KERNEL_OBJECT_ID),
    kernel,
    shapes: Object.freeze(shapes),
    singletons: Object.freeze(singletons),
  });
}

// Rediscovery: one image id in, the whole kernel out. Nothing here depends on having run the
// installer in this process.
async function findSmalltalkKernel({images, imageId} = {}) {
  const service = assertImages(images);
  requiredText(imageId, 'kernel image id');
  const cached = service.cachedProtocol?.(SMALLTALK_KERNEL_PROTOCOL_V1, imageId);
  if (cached) return cached;
  const record = await service.getObject(imageId, SMALLTALK_KERNEL_OBJECT_ID);
  if (!record) return null;
  if (record.metadata?.protocol !== SMALLTALK_KERNEL_PROTOCOL_V1) {
    throw new TypeError(
      `object ${imageId}/${SMALLTALK_KERNEL_OBJECT_ID} does not declare ${SMALLTALK_KERNEL_PROTOCOL_V1}`,
    );
  }
  // Declaring the protocol is not enough: the record must actually have the kernel shape, in this
  // image, and every slot must be an unpinned local ref. Otherwise a partially-written or
  // deliberately-shaped impostor would be handed to the dispatcher.
  if (!isLocalRef(record.shape, imageId, KERNEL_SHAPE_ID)) {
    throw new TypeError(`Smalltalk kernel ${imageId}/${record.id} does not have shape ${KERNEL_SHAPE_ID}`);
  }
  const slots = {};
  for (const {id, name} of KERNEL_SLOTS) {
    const value = record.slots[id];
    if (!isLocalRef(value, imageId)) {
      throw new TypeError(`Smalltalk kernel slot ${name} must be an unpinned ref in ${imageId}`);
    }
    slots[name] = value;
  }
  const kernel = Object.freeze({protocol: SMALLTALK_KERNEL_PROTOCOL_V1, ref: objectRef(imageId, record.id), record, ...slots});
  return service.cacheProtocol ? service.cacheProtocol(SMALLTALK_KERNEL_PROTOCOL_V1, imageId, kernel) : kernel;
}

// ADR 0044 decision 10: a behavior record means what its own shape says it means. A fixed-shape
// Behavior gets ADR 0044 lookup; anything else is a legacy behavior and keeps legacy lookup.
// Installing the kernel therefore reinterprets nothing that already exists.
function isBehaviorObject(record) {
  return Boolean(record)
    && record.kind === 'object'
    && isLocalRef(record.shape, record.imageId, BEHAVIOR_SHAPE_ID);
}

async function readBehavior(images, ref, {record: preloaded = null} = {}) {
  const service = assertImages(images);
  const record = preloaded ?? await service.getObject(ref.imageId, ref.objectId);
  if (!record) throw new TypeError(`behavior not found: ${ref.imageId}/${ref.objectId}`);
  if (!isBehaviorObject(record)) throw new TypeError(`not a ${BEHAVIOR_SHAPE_ID} behavior: ${ref.objectId}`);
  // The next change makes this part of dispatch, so the slot types are checked here rather than
  // trusted there.
  const name = record.slots['behavior-name'];
  if (name?.kind !== VALUE_KIND.TEXT) throw new TypeError(`behavior ${ref.objectId} name must be a text Value`);
  if (!isLocalRef(record.behavior, record.imageId)) {
    throw new TypeError(`behavior ${ref.objectId} behavior must be an unpinned ref in ${record.imageId}`);
  }
  const refSlots = {};
  for (const [slotId, label] of [
    ['behavior-superclass', 'superclass'],
    ['behavior-methods', 'methods'],
    ['behavior-instance-shape', 'instanceShape'],
  ]) {
    const value = record.slots[slotId];
    if (!isLocalRef(value, record.imageId)) {
      throw new TypeError(`behavior ${ref.objectId} ${label} must be an unpinned ref in ${record.imageId}`);
    }
    refSlots[label] = value;
  }
  return Object.freeze({record, name, behavior: record.behavior, ...refSlots});
}

// ADR 0044 decision 8's policy half, scoped exactly as the ADR scopes it: ADR 0043 decision 9 is
// superseded for bootstrapped *Symmetric Smalltalk* execution, so an artifact of any other language
// gets nothing back and its temporaries start UNBOUND — even in an image that carries a kernel.
//
// Deliberately unmemoized. Bootstrap is an installer for an existing image, so a runtime that
// observed an image before its kernel existed must see the kernel afterwards; caching would make
// execution depend on what the process happened to observe earlier rather than on current graph
// state. A cache without an invalidation contract hides later graph changes too, and there is no
// such contract to write against yet.
function createSmalltalkTemporaryInitializer() {
  return async ({images, dispatchImage, languageId}) => {
    if (!dispatchImage || languageId !== SYMMETRIC_SMALLTALK_ID) return null;
    const kernel = await findSmalltalkKernel({images, imageId: dispatchImage});
    return kernel ? kernel.nil : null;
  };
}

export {
  BEHAVIOR_SHAPE_ID,
  KERNEL_CLASSES,
  ensureEmptyMethodDictionary,
  ensureEmptyMethodDictionaryAndBehavior,
  isLegacyMethodDictionary,
  createSmalltalkTemporaryInitializer,
  SmalltalkKernelConflictError,
  canonicalJson,
  assertUniqueSelectorShape,
  ensureObject,
  ensureShape,
  isLocalRef,
  BEHAVIOR_SLOTS,
  EMPTY_SHAPE_ID,
  KERNEL_SHAPE_ID,
  KERNEL_SLOTS,
  KERNEL_SLOT_BY_NAME,
  SMALLTALK_KERNEL_OBJECT_ID,
  SMALLTALK_KERNEL_PROTOCOL_V1,
  findSmalltalkKernel,
  installSmalltalkKernel,
  isBehaviorObject,
  methodDictionarySlots,
  readBehavior,
};
