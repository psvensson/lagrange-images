import {canonicalizeValue, isObjectRef} from '../value/index.js';
import {DispatchRegistry, normalizeLanguageId} from './registry.js';

function sameKeys(value, expected) {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function normalizeObjectRef(value, label) {
  const normalized = canonicalizeValue(value);
  if (!isObjectRef(normalized)) throw new TypeError(`${label} must be an unpinned object ref`);
  return normalized;
}

// Provenance of prepared activations (ADR 0112 decision 7).
//
// This service is the only producer of an activation request. Every one it returns is recorded
// here, by the identity of the exact object returned. That object is immutable data all the way
// down, built here from canonical frozen parts: the Block ref, the Block record's code and
// environment refs, the receiver, the arguments and the dispatch record.
//
// So another owner that must bind a decision to an activation does not inspect a host object's
// properties. It asks `preparedActivationOf`, and uses what that answers: the service's own
// request, or null. An object built elsewhere, a copy, an object with accessors and a Proxy over
// a prepared activation are all different objects, and are not recorded.
const PREPARED_ACTIVATIONS = new WeakSet();

function preparedActivationOf(candidate) {
  if (candidate === null || typeof candidate !== 'object') return null;
  return PREPARED_ACTIVATIONS.has(candidate) ? candidate : null;
}

function normalizeArguments(values) {
  if (!Array.isArray(values)) throw new TypeError('arguments must be an array');
  return Object.freeze(values.map((value) => canonicalizeValue(value)));
}

function createMessageSendRequest({languageId, receiver, message, arguments: args = []}) {
  return Object.freeze({
    kind: 'message-send',
    languageId: normalizeLanguageId(languageId),
    receiver: canonicalizeValue(receiver),
    message: canonicalizeValue(message),
    arguments: normalizeArguments(args),
  });
}

// ADR 0045 decision 7. A resolution names the Block to activate and, optionally, the object that
// should actually receive it. The key is absent for every send in the substrate today; a language
// personality uses it when the thing a message was sent to and the thing that runs the method are
// deliberately different — as a Symmetric Smalltalk boolean Value and its `true`/`false` singleton
// are.
//
// An unpinned object ref, and nothing else. The purpose is to nominate an *object* as the effective
// receiver; permitting an immediate Value would let a personality substitute one Value for another
// with nothing to detect it. Relaxing this later is easy, and discovering it after the fact is not.
function normalizeDispatchResolution(resolution) {
  if (!resolution || typeof resolution !== 'object' || Array.isArray(resolution)) {
    throw new TypeError('message dispatcher must return a resolution object');
  }
  const optional = ['effectiveReceiver', 'effectiveArguments', 'frame', 'inheritsFrame'];
  const extra = Object.keys(resolution).filter((key) => key !== 'block' && !optional.includes(key));
  if (!Object.hasOwn(resolution, 'block') || extra.length > 0) {
    throw new TypeError(
      `message dispatcher resolution must contain block, and may contain ${optional.join(', ')}`,
    );
  }
  const block = normalizeObjectRef(resolution.block, 'message dispatcher block');
  const frame = normalizeInvocationFrame(resolution);
  let effectiveReceiver = null;
  if (Object.hasOwn(resolution, 'effectiveReceiver')) {
    // Present but empty is a caller mistake, not a second way to spell the default: absence is the
    // only way to say "the original receiver".
    if (resolution.effectiveReceiver === null || resolution.effectiveReceiver === undefined) {
      throw new TypeError(
        'message dispatcher effectiveReceiver must be an unpinned object ref; '
        + 'omit the key to keep the original receiver',
      );
    }
    effectiveReceiver = normalizeObjectRef(
      resolution.effectiveReceiver,
      'message dispatcher effectiveReceiver',
    );
  }
  const normalized = {block, effectiveReceiver, ...frame};
  if (Object.hasOwn(resolution, 'effectiveArguments')) {
    if (!Array.isArray(resolution.effectiveArguments)) {
      throw new TypeError(
        'message dispatcher effectiveArguments must be an array; '
        + 'omit the key to keep the original arguments',
      );
    }
    normalized.effectiveArguments = normalizeArguments(resolution.effectiveArguments);
  }
  return Object.freeze(normalized);
}

function normalizeFrameMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new TypeError('message dispatcher frame metadata must be a plain object when present');
  }
  return Object.freeze({...metadata});
}

// ADR 0050 decision 5b. The trusted facts of one dispatch, kept out of the activation record on
// purpose: a permission fact does not belong in the closed model ADR 0005 defined and every executor
// consumes. `inheritsFrame` is the language saying "this callee is my own host operation", which is
// the only case that may borrow the invoker's frame.
//
// Two valid frame shapes are supported:
// 1. An OO method frame: `{self, definingBehavior, metadata?}` (used by Symmetric Smalltalk).
// 2. A language-neutral lexical/module frame: `{environment?, metadata?}` (for non-OO languages that
//    attach a home activation frame or lexical/module scope without OO receiver/class authority).
function normalizeInvocationFrame(resolution) {
  if (Object.hasOwn(resolution, 'inheritsFrame')) {
    if (resolution.inheritsFrame !== true) throw new TypeError('message dispatcher inheritsFrame must be true when present');
    if (Object.hasOwn(resolution, 'frame')) throw new TypeError('a resolution may inherit a frame or supply one, not both');
    return {inheritsFrame: true};
  }
  if (!Object.hasOwn(resolution, 'frame')) return {};
  const {frame} = resolution;
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    throw new TypeError('message dispatcher frame must contain exactly self and definingBehavior, or neutral environment/metadata');
  }
  const hasSelf = Object.hasOwn(frame, 'self');
  const hasDefiningBehavior = Object.hasOwn(frame, 'definingBehavior');
  if (hasSelf || hasDefiningBehavior) {
    const allowed = hasSelf && hasDefiningBehavior
      && Object.keys(frame).every((key) => key === 'self' || key === 'definingBehavior' || key === 'metadata');
    if (!allowed) {
      throw new TypeError('message dispatcher frame must contain exactly self and definingBehavior');
    }
    const normalized = {
      self: canonicalizeValue(frame.self),
      definingBehavior: normalizeObjectRef(frame.definingBehavior, 'message dispatcher frame definingBehavior'),
    };
    if (Object.hasOwn(frame, 'metadata')) {
      normalized.metadata = normalizeFrameMetadata(frame.metadata);
    }
    return {frame: Object.freeze(normalized)};
  }
  const keys = Object.keys(frame);
  if (keys.length === 0 || !keys.every((key) => key === 'environment' || key === 'metadata')) {
    throw new TypeError('message dispatcher frame must contain exactly self and definingBehavior, or neutral environment/metadata');
  }
  const normalized = {};
  if (Object.hasOwn(frame, 'environment')) {
    normalized.environment = normalizeObjectRef(frame.environment, 'message dispatcher frame environment');
  }
  if (Object.hasOwn(frame, 'metadata')) {
    normalized.metadata = normalizeFrameMetadata(frame.metadata);
  }
  return {frame: Object.freeze(normalized)};
}

function normalizeDispatchInfo(dispatch) {
  if (dispatch === null) return null;
  if (!dispatch || typeof dispatch !== 'object' || Array.isArray(dispatch)) {
    throw new TypeError('dispatch info must be an object or null');
  }
  if (!sameKeys(dispatch, ['languageId', 'message'])) {
    throw new TypeError('dispatch info must contain exactly languageId and message');
  }
  return Object.freeze({
    languageId: normalizeLanguageId(dispatch.languageId),
    message: canonicalizeValue(dispatch.message),
  });
}

function assertImageService(images) {
  if (!images || typeof images !== 'object') throw new TypeError('images service is required');
  for (const method of ['getBlock', 'getCodeArtifact', 'getLexicalEnvironment']) {
    if (typeof images[method] !== 'function') {
      throw new TypeError(`images service must implement ${method}`);
    }
  }
  return images;
}

class InvocationService {
  constructor({images, dispatchers = new DispatchRegistry()} = {}) {
    this.images = assertImageService(images);
    // ADR 0050 decision 5b's envelope, keyed on the activation this dispatch produced. Keeping it
    // beside the activation rather than *in* it is the point; keeping it here rather than in a
    // return value is what lets the ordinary `sendMessage` -> `execute` path carry a frame too,
    // without every caller learning that frames exist.
    //
    // This is not the "ask which dictionary holds this Block" shortcut ADR 0050 rules out: the key
    // is the object identity of one dispatch's activation, which is process memory rather than graph
    // data, so durable reuse and forged records cannot steer it. It is weakly held and dies with the
    // activation.
    this.invocationFrames = new WeakMap();
    if (!dispatchers || typeof dispatchers.get !== 'function') {
      throw new TypeError('dispatchers must be a DispatchRegistry-compatible object');
    }
    this.dispatchers = dispatchers;
  }

  async invokeBlock(blockRef, args = []) {
    return await this.prepareActivation({
      block: blockRef,
      arguments: args,
      receiver: null,
      dispatch: null,
    });
  }

  // `dispatchImage` is execution context, exactly as depth and authority are: it never appears on
  // the request, on a Value, or in the durable graph. An immediate receiver carries no image, so
  // this is what says which kernel's Integer applies (ADR 0044 decision 5a).
  // The activation alone, for every caller that does not need the envelope. The frame is still
  // recorded, so a root `sendMessage` -> `execute` reaches a method with its frame intact.
  async sendMessage(input, options = {}) {
    return (await this.prepareDispatch(input, options)).activation;
  }

  // The envelope for an activation this service dispatched, or null. `invokeBlock` records none, so
  // a directly invoked Block has no frame — which is what makes the slot primitives unusable there.
  frameFor(activation) {
    return this.invocationFrames.get(activation) ?? null;
  }

  // ADR 0050 decision 5b: the activation request *and* the transient envelope beside it. Built here,
  // from the normalized resolution, so nothing a guest supplied can reach it — a message-send request
  // validates exact keys and the envelope is not one of them. `invokeBlock` produces none, so a
  // directly invoked Block has no frame at all.
  // ADR 0052 decision 5a. `images` here is an arena-first *view*, supplied per execution exactly as
  // `dispatchImage` is: it lets this service and the language dispatcher see a closure instance that
  // has not escaped, without either learning what an arena is. Absent, resolution is durable-only,
  // which is what a root dispatch outside any execution should do.
  async prepareDispatch(input, {dispatchImage = null, images = null} = {}) {
    const request = createMessageSendRequest(input);
    const dispatcher = this.dispatchers.get(request.languageId);
    const resolution = normalizeDispatchResolution(
      await dispatcher.resolveMessage(request, {images: images ?? this.images, dispatchImage}),
    );

    const activation = await this.prepareActivation({
      images,
      block: resolution.block,
      arguments: resolution.effectiveArguments ?? request.arguments,
      // The effective receiver is what the method's `self` is. It is transient in exactly the way
      // the dispatch image is: it reaches the activation and nothing else — no request field, no
      // Value, no durable record.
      receiver: resolution.effectiveReceiver ?? request.receiver,
      dispatch: {
        languageId: request.languageId,
        message: request.message,
      },
    });
    if (resolution.frame) this.invocationFrames.set(activation, resolution.frame);
    return Object.freeze({
      activation,
      frame: resolution.frame ?? null,
      inheritsFrame: resolution.inheritsFrame === true,
    });
  }

  // ADR 0089. The one seam through which a language personality activates a method IT already
  // resolved, and the reason `super` needs no second activation path.
  //
  // A Symmetric Smalltalk super send cannot go through `prepareDispatch`: that asks the dispatcher
  // to look the selector up, and the dispatcher starts from the receiver's own Behavior — precisely
  // the starting point a super send exists to avoid. What the language must NOT do instead is build
  // its own activation and hang its own frame beside it, because those rules are this service's.
  //
  // So the split is: the language supplies the Block its own lookup owner chose and the frame that
  // lookup produced; everything after that is identical to an ordinary dispatch. The frame goes
  // through the SAME `normalizeDispatchResolution` validation, lands in the SAME weakly-held
  // envelope keyed on the SAME activation identity, and is therefore discovered by the executor's
  // existing priority walk — which is what makes the callee OWN its frame, so a second `super`
  // inside it starts above its own defining Behavior rather than the caller's.
  async prepareResolvedDispatch({
    languageId, block, receiver, message, arguments: args = [], frame, images = null,
  }) {
    // Present-and-valid, not optional: a resolution with no frame would produce a method activation
    // whose `self`/`definingBehavior` are unknown, which is exactly the state this path exists to
    // avoid manufacturing.
    if (!frame) throw new TypeError('a resolved dispatch must carry the frame its lookup produced');
    const resolution = normalizeDispatchResolution({block, frame});
    const activation = await this.prepareActivation({
      images,
      block: resolution.block,
      arguments: args,
      receiver: canonicalizeValue(receiver),
      dispatch: {languageId, message},
    });
    this.invocationFrames.set(activation, resolution.frame);
    return Object.freeze({activation, frame: resolution.frame});
  }

  async prepareActivation({block, arguments: args = [], receiver = null, dispatch = null, images = null}) {
    const resolver = images ?? this.images;
    const blockRef = normalizeObjectRef(block, 'activation block');
    const normalizedArguments = normalizeArguments(args);
    const normalizedReceiver = receiver === null ? null : canonicalizeValue(receiver);
    const normalizedDispatch = normalizeDispatchInfo(dispatch);

    const blockRecord = await resolver.getBlock(blockRef.imageId, blockRef.objectId);
    if (!blockRecord) {
      throw new TypeError(`activation block not found: ${blockRef.imageId}/${blockRef.objectId}`);
    }

    const code = await resolver.getCodeArtifact(blockRecord.code.imageId, blockRecord.code.objectId);
    if (!code) {
      throw new TypeError(`activation code artifact not found: ${blockRecord.code.imageId}/${blockRecord.code.objectId}`);
    }

    if (blockRecord.environment) {
      const environment = await resolver.getLexicalEnvironment(
        blockRecord.environment.imageId,
        blockRecord.environment.objectId,
      );
      if (!environment) {
        throw new TypeError(
          `activation lexical environment not found: ${blockRecord.environment.imageId}/${blockRecord.environment.objectId}`,
        );
      }
    }

    // Canonical frozen refs, like every other field: a prepared activation is immutable data all
    // the way down, and it is recorded as this service's own (ADR 0112 decision 7).
    const activation = Object.freeze({
      kind: 'activation-request',
      block: blockRef,
      code: normalizeObjectRef(blockRecord.code, 'activation code'),
      environment: blockRecord.environment
        ? normalizeObjectRef(blockRecord.environment, 'activation lexical environment')
        : blockRecord.environment,
      receiver: normalizedReceiver,
      arguments: normalizedArguments,
      dispatch: normalizedDispatch,
    });
    PREPARED_ACTIVATIONS.add(activation);
    return activation;
  }
}

export {
  InvocationService,
  createMessageSendRequest,
  normalizeDispatchResolution,
  preparedActivationOf,
};
export {
  DispatchNotFoundError,
  DispatchRegistrationError,
  DispatchRegistry,
} from './registry.js';
