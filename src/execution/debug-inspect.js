import {AuthorityContext, AuthorityError} from '../authority/authority-service.js';
import {OBJECT_READ_OPERATION, objectResource} from '../authority/object-resource.js';
import {requireObjectsInCanonicalOrder} from '../project/object-demands.js';
import {TupleMap, TupleSet} from '../support/tuple-map.js';
import {canonicalizeValue, isObjectRef} from '../value/index.js';
import {assertActivationRequest} from './activation-executor.js';
import {ActivationCancelledError, ConditionRuntime, UnhandledConditionError} from './conditions.js';

const ACTIVATION_STACK_REPORT_V1 = 'lagrange-activation-stack-report/v1';
const CONDITION_INSPECTION_REPORT_V1 = 'lagrange-condition-inspection-report/v1';
// What `authorizedInspectExecutionCondition` returns (ADR 0112 decision 5). Not the trusted
// reports above with fields removed: its own shapes, built field by field from an allowlist.
const AUTHORIZED_ACTIVATION_STACK_REPORT_V1 = 'lagrange-authorized-activation-stack-report/v1';
const AUTHORIZED_CONDITION_INSPECTION_REPORT_V1 = 'lagrange-authorized-condition-inspection-report/v1';

// ADR 0112: the authority to START one Block through `authorizedInspectExecutionCondition`.
//
// It is not `object/read`: reading a Block is not running it. The resource is the entry Block's
// `objectResource(imageId, objectId)`, so a grant names exactly one Block. It is not a general
// "send" or "execute" capability and it is not in `src/authority/`: image-native code never checks
// it. Once the Block runs, its sends, slot writes and allocations need no grant (ADR 0046 decision
// 10, ADR 0048 decision 10), so this grant is the effect boundary, as `project-test/execute` is
// for a Project test entry (ADR 0104).
const BLOCK_EXECUTE_OPERATION = 'block/execute';

// The trusted helpers below read with no demand. The authorized seam passes its own `demandRead`.
const NO_DEMAND = () => {};

function resolveConditionRuntime(source) {
  if (!source) return null;
  if (source instanceof ConditionRuntime) return source;
  if (source.conditions?.runtime instanceof ConditionRuntime) return source.conditions.runtime;
  if (source.runtime instanceof ConditionRuntime) return source.runtime;
  if (typeof source.snapshotActivationFrames === 'function') return source;
  return null;
}

function normalizeFrameEntry(entry, index) {
  const representation = entry?.representation ?? null;
  const executionLane = entry?.executionLane
    ?? (typeof representation === 'string' && representation.startsWith('wasm-function/') ? 'wasm' : 'neutral');
  return Object.freeze({
    frameId: Number.isInteger(entry?.frameId) ? entry.frameId : index + 1,
    depth: Number.isInteger(entry?.depth) ? entry.depth : index,
    block: entry?.block ?? null,
    code: entry?.code ?? null,
    languageId: entry?.languageId ?? null,
    representation,
    executionLane,
    receiver: entry?.receiver ?? null,
    selector: entry?.selector ?? null,
    definingBehavior: entry?.definingBehavior ?? null,
    ownsFrame: Boolean(entry?.ownsFrame),
    argumentCount: Number.isInteger(entry?.argumentCount) ? entry.argumentCount : 0,
    metadata: Object.freeze({...(entry?.metadata ?? {})}),
    wasmState: entry?.wasmState ?? null,
    suspensionCount: Number.isInteger(entry?.suspensionCount) ? entry.suspensionCount : 0,
    resumedCount: Number.isInteger(entry?.resumedCount) ? entry.resumedCount : 0,
    lastSuspension: entry?.lastSuspension ? Object.freeze({...entry.lastSuspension}) : null,
  });
}

function captureActivationStackReport(source = null) {
  let rawFrames = [];
  let runtime = null;
  if (Array.isArray(source)) {
    rawFrames = source;
  } else {
    runtime = resolveConditionRuntime(source);
    if (runtime) {
      const current = runtime.snapshotActivationFrames?.() ?? [];
      rawFrames = current.length > 0
        ? current
        : (runtime.lastSignalSnapshot?.()?.frames ?? []);
    } else if (source?.conditionSnapshot?.frames) {
      rawFrames = source.conditionSnapshot.frames;
    } else if (Array.isArray(source?.frames)) {
      rawFrames = source.frames;
    }
  }

  const frames = Object.freeze(rawFrames.map((entry, idx) => normalizeFrameEntry(entry, idx)));
  const languages = Object.freeze(
    [...new Set(frames.map((frame) => frame.languageId).filter((lang) => typeof lang === 'string' && lang.length > 0))]
      .sort(),
  );
  const suspendedFrameCount = frames.filter((frame) => frame.wasmState === 'suspended').length;
  const totalSuspensions = frames.reduce((sum, frame) => sum + frame.suspensionCount, 0);
  const wasmResumptions = Object.freeze(runtime?.snapshotWasmResumptions?.() ?? []);

  return Object.freeze({
    schema: ACTIVATION_STACK_REPORT_V1,
    depth: frames.length,
    frames,
    languages,
    suspendedFrameCount,
    totalSuspensions,
    wasmResumptions,
  });
}

async function resolveRestartNameFromValue(images, value) {
  if (!value || typeof value !== 'object') return String(value ?? '');
  if (value.kind === 'text') return value.value;
  if (isObjectRef(value) && images && typeof images.getObject === 'function') {
    const obj = await images.getObject(value.imageId, value.objectId);
    const spelling = obj?.slots?.['symbol-spelling'] ?? obj?.slots?.['slot-name'] ?? null;
    if (spelling?.kind === 'text') return spelling.value;
    return value.objectId;
  }
  return String(value.value ?? '');
}

// Walks a restart alist: cell.indexed = [pair, next cell], pair.indexed = [name, handler target].
// Every record is read only after `demandRead` was called with it (ADR 0112). A round is the set of
// records the walk reads next; the whole round is demanded before any record of it is read. A
// cell and a pair are rounds of one. A pair's name object and handler target are one round.
async function extractRestartsFromImagePairChain(images, headValue, demandRead = NO_DEMAND) {
  if (!images || typeof images.getObject !== 'function' || !isObjectRef(headValue)) {
    return [];
  }
  const collected = [];
  const visited = new Set();
  let cursor = headValue;

  while (isObjectRef(cursor)) {
    const key = `${cursor.imageId}/${cursor.objectId}`;
    if (visited.has(key)) break;
    visited.add(key);

    demandRead([cursor]);
    const cell = await images.getObject(cursor.imageId, cursor.objectId);
    if (!cell || !Array.isArray(cell.indexed) || cell.indexed.length < 2) {
      break;
    }
    const pairRef = cell.indexed[0];
    const nextRef = cell.indexed[1];
    if (isObjectRef(pairRef)) {
      demandRead([pairRef]);
      const pairObj = await images.getObject(pairRef.imageId, pairRef.objectId);
      if (pairObj && Array.isArray(pairObj.indexed) && pairObj.indexed.length >= 2) {
        const rawName = pairObj.indexed[0];
        const handlerTarget = pairObj.indexed[1];
        const readsTarget = isObjectRef(handlerTarget) && typeof images.getBlock === 'function';
        demandRead([
          ...(isObjectRef(rawName) ? [rawName] : []),
          ...(readsTarget ? [handlerTarget] : []),
        ]);
        const name = await resolveRestartNameFromValue(images, rawName);
        let blockRef = isObjectRef(handlerTarget) ? handlerTarget : null;
        if (readsTarget) {
          const maybeBlock = await images.getBlock(blockRef.imageId, blockRef.objectId);
          if (!maybeBlock) {
            const wrapperObj = await images.getObject(blockRef.imageId, blockRef.objectId);
            const innerBlock = wrapperObj?.slots?.['slot-block'] ?? wrapperObj?.slots?.block ?? null;
            if (isObjectRef(innerBlock)) blockRef = innerBlock;
          }
        }
        if (name && blockRef) {
          collected.push(Object.freeze({
            restartId: null,
            name,
            block: blockRef,
            description: null,
            source: 'image-alist',
            active: true,
          }));
        }
      }
    }
    cursor = nextRef;
  }
  return collected;
}

async function listAvailableRestarts({
  images = null,
  conditionRuntime = null,
  restartList = null,
  restartBindingRef = null,
  demandRead = NO_DEMAND,
} = {}) {
  const results = [];
  const runtime = resolveConditionRuntime(conditionRuntime);
  if (runtime) {
    const liveRestarts = runtime.snapshotRestarts?.() ?? [];
    const signalRestarts = runtime.lastSignalSnapshot?.()?.restarts ?? [];
    const sourceRestarts = liveRestarts.length > 0 ? liveRestarts : signalRestarts;
    for (const entry of sourceRestarts) {
      results.push(Object.freeze({
        restartId: entry.restartId ?? null,
        name: String(entry.name),
        block: entry.block,
        description: entry.description ?? null,
        source: 'condition-runtime',
        active: true,
      }));
    }
  }

  if (Array.isArray(restartList)) {
    for (const entry of restartList) {
      if (!entry || typeof entry !== 'object') continue;
      const name = String(entry.name ?? '');
      const block = entry.block ?? null;
      if (name && isObjectRef(block)) {
        results.push(Object.freeze({
          restartId: entry.restartId ?? null,
          name,
          block: canonicalizeValue(block),
          description: entry.description ?? null,
          source: 'explicit-list',
          active: true,
        }));
      }
    }
  } else if (isObjectRef(restartList)) {
    const chainEntries = await extractRestartsFromImagePairChain(images, restartList, demandRead);
    results.push(...chainEntries);
  }

  if (isObjectRef(restartBindingRef) && images && typeof images.getObject === 'function') {
    demandRead([restartBindingRef]);
    const bindingObj = await images.getObject(restartBindingRef.imageId, restartBindingRef.objectId);
    const bindingValue = bindingObj?.slots?.['global-binding-value']
      ?? bindingObj?.slots?.['slot-value']
      ?? bindingObj?.slots?.value
      ?? null;
    if (isObjectRef(bindingValue)) {
      const chainEntries = await extractRestartsFromImagePairChain(images, bindingValue, demandRead);
      results.push(...chainEntries);
    }
  }

  return Object.freeze(results);
}

async function captureConditionAndStackReport({
  conditionRuntime = null,
  condition = null,
  error = null,
  images = null,
  restartList = null,
  restartBindingRef = null,
  demandRead = NO_DEMAND,
} = {}) {
  const runtime = resolveConditionRuntime(conditionRuntime);
  const snapshot = error?.conditionSnapshot ?? runtime?.lastSignalSnapshot?.() ?? null;

  const resolvedCondition = condition ?? snapshot?.condition ?? null;
  const description = snapshot?.description
    ?? error?.description
    ?? (typeof error?.message === 'string' ? error.message : 'condition');
  const handled = snapshot ? Boolean(snapshot.handled) : false;
  const handlerScopeId = snapshot?.handlerScopeId ?? null;

  const stackReport = snapshot?.frames
    ? captureActivationStackReport(snapshot.frames)
    : captureActivationStackReport(runtime);

  const scopes = Object.freeze(
    snapshot?.scopes ?? runtime?.snapshotScopes?.() ?? [],
  );
  const occurrences = Object.freeze(
    runtime?.snapshotOccurrences?.() ?? [],
  );
  const restarts = await listAvailableRestarts({
    images,
    conditionRuntime: runtime,
    restartList,
    restartBindingRef,
    demandRead,
  });

  return Object.freeze({
    schema: CONDITION_INSPECTION_REPORT_V1,
    handled,
    condition: resolvedCondition ? canonicalizeValue(resolvedCondition) : null,
    description,
    errorName: error?.name ?? null,
    handlerScopeId,
    stackReport,
    scopes,
    occurrences,
    restarts,
  });
}

async function invokeCapturedRestart({
  executor,
  invocations,
  images = null,
  conditionRuntime = null,
  restart,
  restarts = [],
  arguments: args = [],
  authority = null,
} = {}) {
  if (!executor || typeof executor.execute !== 'function') {
    throw new TypeError('invokeCapturedRestart requires an ActivationExecutor');
  }
  if (!invocations || typeof invocations.prepareActivation !== 'function') {
    throw new TypeError('invokeCapturedRestart requires an InvocationService');
  }

  let targetRestart = null;
  if (typeof restart === 'string') {
    const available = restarts.length > 0
      ? restarts
      : await listAvailableRestarts({images, conditionRuntime});
    targetRestart = available.find((entry) => entry.name === restart) ?? null;
    if (!targetRestart) {
      throw new TypeError(`restart not found: ${restart}`);
    }
  } else if (restart && typeof restart === 'object' && isObjectRef(restart.block)) {
    targetRestart = restart;
  } else if (isObjectRef(restart)) {
    targetRestart = {name: 'anonymous', block: restart};
  } else {
    throw new TypeError('invokeCapturedRestart requires a restart name, descriptor, or Block ref');
  }

  const normalizedArgs = Array.isArray(args) ? args.map((arg) => canonicalizeValue(arg)) : [];
  const prepareOpts = {
    block: canonicalizeValue(targetRestart.block),
    arguments: normalizedArgs,
  };
  if (images) prepareOpts.images = images;
  const activation = await invocations.prepareActivation(prepareOpts);
  const runtime = resolveConditionRuntime(conditionRuntime);

  return await executor.execute(activation, {
    authority,
    ...(runtime ? {conditionRuntime: runtime} : {}),
  });
}

// ADR 0112 decision 8: the seam refused to REPORT, after the activation ran.
//
// A refusal before execution is a plain AuthorityError and nothing ran. This one says the run
// happened: its effects stand, and calling again runs it again. It is an AuthorityError, so a
// caller that treats every AuthorityError as "denied" still does. It carries the denied demand's
// operation and resource and nothing else about the run or the record.
class ExecutedInspectionRefusedError extends AuthorityError {
  constructor(refusal = null) {
    super(
      'the activation was executed and its effects stand, but its inspection report was refused: '
        + 'a record the report reads is not authorized. Calling again executes the activation again',
      {
        operation: typeof refusal?.operation === 'string' ? refusal.operation : null,
        resource: typeof refusal?.resource === 'string' ? refusal.resource : null,
      },
    );
    this.name = 'ExecutedInspectionRefusedError';
    this.executed = true;
  }
}

// Data that answers the same on every later read: a primitive, or a frozen plain object or array
// whose own properties are all data properties holding such data. A Proxy cannot fake this,
// because what it reports for a frozen object is checked against its target.
function isImmutableData(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return typeof value !== 'function';
  if (seen.has(value)) return true;
  seen.add(value);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== Array.prototype && prototype !== null) return false;
  if (!Object.isFrozen(value)) return false;
  return Reflect.ownKeys(value).every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && Object.hasOwn(descriptor, 'value') && isImmutableData(descriptor.value, seen);
  });
}

const ACTIVATION_REQUEST_KEYS = Object.freeze(
  ['arguments', 'block', 'code', 'dispatch', 'environment', 'kind', 'receiver'],
);
// What the invocation service freezes in a prepared activation. It does not freeze `code` and
// `environment`: those are the Block record's own refs, and the executor compares them with the
// Block record before it uses them.
const IMMUTABLE_ACTIVATION_KEYS = Object.freeze(['arguments', 'block', 'dispatch', 'kind', 'receiver']);

// ADR 0112 decision 7: the request is validated once, at admission, and the Block demanded is the
// Block that runs. The executor reads the activation again, and it must receive this exact
// object, because the dispatch frame of a method activation is recorded against it. So the seam
// does not copy the request. It requires exactly what `prepareActivation` and `sendMessage`
// build: a frozen object whose seven properties are own data properties, with the Block ref, the
// receiver, the arguments and the dispatch record immutable data. Such a request cannot answer
// differently on a later read. Anything else is malformed caller input, refused before any demand.
function admittedEntryBlock(activation) {
  const refuse = () => {
    throw new TypeError(
      'authorizedInspectExecutionCondition requires a frozen activation-request, as the invocation service prepares it',
    );
  };
  if (activation === null || typeof activation !== 'object' || !Object.isFrozen(activation)) refuse();
  const keys = Reflect.ownKeys(activation);
  if (keys.length !== ACTIVATION_REQUEST_KEYS.length || !ACTIVATION_REQUEST_KEYS.every((key) => keys.includes(key))) {
    refuse();
  }
  const values = {};
  for (const key of ACTIVATION_REQUEST_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(activation, key);
    if (descriptor === undefined || !Object.hasOwn(descriptor, 'value')) refuse();
    values[key] = descriptor.value;
  }
  if (!IMMUTABLE_ACTIVATION_KEYS.every((key) => isImmutableData(values[key]))) refuse();
  if (!isObjectRef(values.block)) refuse();
  return values.block;
}

// --- ADR 0112 decision 5: what the authorized report returns -----------------------------------
//
// THE ALLOWLIST. The authorized report is built from the trusted report field by field. A field
// that is not copied below is not returned. Three kinds of field are copied:
//
//   structure   positions, flags and counts the condition runtime produced for this one run:
//               frameId, depth, ownsFrame, argumentCount, suspensionCount, resumedCount, scopeId,
//               occurrenceId, restartId, handlerScopeId, active, handled, and the report totals.
//               The ids are counters of the seam's own ConditionRuntime, so they start again in
//               every call. They are not derived from any persistent id.
//   vocabulary  a value from a closed list below, or null when the run produced anything else.
//   identity    a ref the caller was asked `object/read` for in this call is returned as itself.
//               Any other ref becomes an opaque token `{opaqueId: n}`: the same object gets the
//               same token everywhere in one result, and n counts from 1 in order of first
//               appearance. A value that is not a ref (an immediate receiver, say) becomes null.
//
// Withheld, because each is content of a record, or text code chose, that no demand preceded:
// selector, languageId, representation, frame metadata, lastSuspension and suspension detail, the
// languages list, the condition's description and class, the error's own name and message, and
// the name and description of a restart the condition runtime registered.
const EXECUTION_LANES = Object.freeze(['neutral', 'wasm']);
const WASM_STATES = Object.freeze(['running', 'suspended', 'completed', 'retired']);
const WASM_EVENTS = Object.freeze(['suspend', 'resume', 'retire']);
// A scope is a condition handler or an unwind protection. Which protection is language-owned text.
const SCOPE_KIND_HANDLER = 'handler';
const SCOPE_KIND_PROTECTION = 'protection';
// The closed outcome vocabulary of the authorized result.
const INSPECTION_OUTCOMES = Object.freeze({
  completed: Object.freeze({status: 'completed', errorName: null, description: null}),
  cancelled: Object.freeze({
    status: 'cancelled',
    errorName: 'ActivationCancelledError',
    description: 'activation cancelled',
  }),
  unhandled: Object.freeze({
    status: 'unhandled-condition',
    errorName: 'UnhandledConditionError',
    description: 'unhandled condition',
  }),
});

const closedValue = (value, vocabulary) => (vocabulary.includes(value) ? value : null);
const integerOrNull = (value) => (Number.isInteger(value) ? value : null);

// One table per call, so a token means the same object in every report of one result.
function createReportIdentities(demanded) {
  const tokens = new TupleMap(2);
  return (value) => {
    if (!isObjectRef(value)) return null;
    const identity = [value.imageId, value.objectId];
    if (demanded.has(identity)) return canonicalizeValue(value);
    if (!tokens.has(identity)) tokens.set(identity, Object.freeze({opaqueId: tokens.size + 1}));
    return tokens.get(identity);
  };
}

function authorizedFrame(frame, identify) {
  return Object.freeze({
    frameId: integerOrNull(frame.frameId),
    depth: integerOrNull(frame.depth),
    block: identify(frame.block),
    code: identify(frame.code),
    receiver: identify(frame.receiver),
    definingBehavior: identify(frame.definingBehavior),
    executionLane: closedValue(frame.executionLane, EXECUTION_LANES),
    ownsFrame: frame.ownsFrame === true,
    argumentCount: integerOrNull(frame.argumentCount),
    wasmState: closedValue(frame.wasmState, WASM_STATES),
    suspensionCount: integerOrNull(frame.suspensionCount),
    resumedCount: integerOrNull(frame.resumedCount),
  });
}

function authorizedStackReport(report, identify) {
  return Object.freeze({
    schema: AUTHORIZED_ACTIVATION_STACK_REPORT_V1,
    depth: report.frames.length,
    frames: Object.freeze(report.frames.map((frame) => authorizedFrame(frame, identify))),
    suspendedFrameCount: integerOrNull(report.suspendedFrameCount),
    totalSuspensions: integerOrNull(report.totalSuspensions),
    wasmResumptions: Object.freeze(report.wasmResumptions.map((entry) => Object.freeze({
      frameId: integerOrNull(entry.frameId),
      depth: integerOrNull(entry.depth),
      block: identify(entry.block),
      code: identify(entry.code),
      event: closedValue(entry.event, WASM_EVENTS),
      wasmState: closedValue(entry.wasmState, WASM_STATES),
      suspensionCount: integerOrNull(entry.suspensionCount),
      resumedCount: integerOrNull(entry.resumedCount),
    }))),
  });
}

// A restart read from the Image comes from records the caller was asked `object/read` for: its
// name and Block ref are content of those records and are returned. A restart the condition
// runtime registered comes from the run: its name is text code chose, and is withheld.
function authorizedRestart(entry, identify) {
  const fromDemandedRecords = entry.source === 'image-alist';
  return Object.freeze({
    restartId: integerOrNull(entry.restartId),
    name: fromDemandedRecords ? entry.name : null,
    block: fromDemandedRecords ? entry.block : identify(entry.block),
    source: fromDemandedRecords ? 'image-alist' : 'condition-runtime',
    active: entry.active === true,
  });
}

// For the condition: whether it was handled, the scope that handled it, and its identity under
// the identity rule. Not its class, not its description, not any of its state.
function authorizedConditionReport(report, identify) {
  return Object.freeze({
    schema: AUTHORIZED_CONDITION_INSPECTION_REPORT_V1,
    handled: report.handled === true,
    condition: identify(report.condition),
    handlerScopeId: integerOrNull(report.handlerScopeId),
    stackReport: authorizedStackReport(report.stackReport, identify),
    scopes: Object.freeze(report.scopes.map((scope) => Object.freeze({
      scopeId: integerOrNull(scope.scopeId),
      kind: scope.kind === SCOPE_KIND_HANDLER ? SCOPE_KIND_HANDLER : SCOPE_KIND_PROTECTION,
      conditionClass: identify(scope.conditionClass),
      block: identify(scope.block),
      active: scope.active === true,
    }))),
    occurrences: Object.freeze(report.occurrences.map((entry) => Object.freeze({
      occurrenceId: integerOrNull(entry.occurrenceId),
      condition: identify(entry.condition),
      handlerScopeId: integerOrNull(entry.handlerScopeId),
      active: entry.active === true,
    }))),
    restarts: Object.freeze(report.restarts.map((entry) => authorizedRestart(entry, identify))),
  });
}

// Run one prepared activation and report on it (ADR 0112).
//
//   admit    The request is validated once: a frozen activation-request, as the invocation service
//            prepares it. Then object/read on the entry Block and on `restartBindingRef`, in
//            canonical order, then block/execute on the entry Block. All of it before the
//            executor is entered: a caller without the execute grant runs nothing, and the
//            refusal is a plain AuthorityError.
//   run      once, under `authority`, the execution authority. It is REQUIRED: an
//            AuthorityContext (it may hold no grants). Absent, null or not an AuthorityContext,
//            the seam refuses with an AuthorityError before any demand, as ADR 0104 decision 4
//            does. Whether the context was issued and is not revoked is checked by the authority
//            owner at each use. The seam never substitutes the caller's authority, a read or
//            write grant, or a trusted default.
//   report   built from the allowlist above. Restarts are listed only after a condition. Every
//            record read to list them is demanded with object/read before it is read. The chain
//            is read after the run, because the run decides what the binding holds. A denial
//            there is an ExecutedInspectionRefusedError for the whole call: no value and no
//            report is returned, and the error says the run happened.
//
// This is execute-and-capture. It lists restarts and invokes none: nothing here resumes, restarts
// or re-enters the run. Neither `object/read` nor a listed restart is authority to run anything.
async function authorizedInspectExecutionCondition({
  images = null,
  executor,
  invocations = null,
  activation,
  authority,
  restartBindingRef = null,
  signal = null,
  require,
} = {}) {
  if (typeof require !== 'function') {
    throw new TypeError('authorizedInspectExecutionCondition requires a require(demand) function');
  }
  if (!executor || typeof executor.execute !== 'function') {
    throw new TypeError('authorizedInspectExecutionCondition requires an ActivationExecutor');
  }
  const entryBlock = admittedEntryBlock(activation);
  assertActivationRequest(activation);
  if (restartBindingRef !== null && !isObjectRef(restartBindingRef)) {
    throw new TypeError('restartBindingRef must be an unpinned ObjectRef or null');
  }
  // Required, with no default (ADR 0104 decision 4). Refused as the authority owner refuses a
  // missing context: an AuthorityError, before any demand, read or execution. Only the class is
  // checked here; the authority owner checks issue and revocation at each use.
  if (!(authority instanceof AuthorityContext)) {
    throw new AuthorityError(
      'authorizedInspectExecutionCondition requires an explicit execution authority: an issued authority context (it may hold no grants)',
    );
  }

  // Every identity the caller was asked `object/read` for, and allowed, in this call.
  const demanded = new TupleSet(2);
  let executed = false;
  const demandRead = (identities) => {
    try {
      requireObjectsInCanonicalOrder(require, OBJECT_READ_OPERATION, identities);
    } catch (refusal) {
      if (!executed) throw refusal;
      throw new ExecutedInspectionRefusedError(refusal);
    }
    for (const {imageId, objectId} of identities) demanded.add([imageId, objectId]);
  };
  demandRead([entryBlock, ...(restartBindingRef === null ? [] : [restartBindingRef])]);
  require({
    operation: BLOCK_EXECUTE_OPERATION,
    resource: objectResource(entryBlock.imageId, entryBlock.objectId),
  });

  // Run: exactly one entry into the executor.
  const conditionRuntime = new ConditionRuntime();
  let outcome = INSPECTION_OUTCOMES.completed;
  let value = null;
  let failure = null;
  executed = true;
  try {
    value = await executor.execute(activation, {
      authority,
      conditionRuntime,
      signal,
    });
  } catch (error) {
    if (error instanceof ActivationCancelledError) {
      outcome = INSPECTION_OUTCOMES.cancelled;
    } else if (error instanceof UnhandledConditionError || error?.conditionSnapshot) {
      outcome = INSPECTION_OUTCOMES.unhandled;
    } else {
      throw error;
    }
    failure = error;
  }

  // Report: the trusted report first, through the one shared implementation, then the allowlist.
  const restartReads = {images: images ?? executor.images, restartBindingRef, demandRead};
  let trustedStack;
  let trustedCondition = null;
  if (outcome === INSPECTION_OUTCOMES.cancelled) {
    trustedStack = captureActivationStackReport(failure.frames?.length ? failure.frames : conditionRuntime);
  } else if (outcome === INSPECTION_OUTCOMES.unhandled) {
    trustedCondition = await captureConditionAndStackReport({conditionRuntime, error: failure, ...restartReads});
    trustedStack = trustedCondition.stackReport;
  } else {
    if (conditionRuntime.lastSignalSnapshot()) {
      trustedCondition = await captureConditionAndStackReport({conditionRuntime, ...restartReads});
    }
    trustedStack = captureActivationStackReport(conditionRuntime);
  }

  const identify = createReportIdentities(demanded);
  return Object.freeze({
    status: outcome.status,
    value,
    errorName: outcome.errorName,
    description: outcome.description,
    stackReport: authorizedStackReport(trustedStack, identify),
    conditionReport: trustedCondition === null ? null : authorizedConditionReport(trustedCondition, identify),
    invocations,
  });
}

export {
  ACTIVATION_STACK_REPORT_V1,
  AUTHORIZED_ACTIVATION_STACK_REPORT_V1,
  AUTHORIZED_CONDITION_INSPECTION_REPORT_V1,
  BLOCK_EXECUTE_OPERATION,
  CONDITION_INSPECTION_REPORT_V1,
  ExecutedInspectionRefusedError,
  authorizedInspectExecutionCondition,
  captureActivationStackReport,
  captureConditionAndStackReport,
  invokeCapturedRestart,
  listAvailableRestarts,
};
