import {
  AuthorityContext,
  AuthorityError,
  assertSynchronousRequire,
  invokeRequireSynchronously,
} from '../authority/authority-service.js';
import {OBJECT_READ_OPERATION, objectResource} from '../authority/object-resource.js';
import {preparedActivationOf} from '../dispatch/invocation-service.js';
import {requireObjectsInCanonicalOrder} from '../project/object-demands.js';
import {TupleMap, TupleSet} from '../support/tuple-map.js';
import {canonicalizeValue, isObjectRef, isReference} from '../value/index.js';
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

// ADR 0112 decision 8: the three ways the seam can fail, and what each tells the caller.
//
//   1. before execution     Nothing ran. The error leaves as it is: a TypeError for malformed input,
//                           a plain AuthorityError for a refused admission demand.
//   2. execution entered    The executor was entered and ended with an error that is neither a
//                           condition nor a cancellation. Whether the activation ran, how far, and
//                           what it wrote are not known.
//                             ExecutedInspectionFailedError, phase 'execution-entered',
//                             reason 'run-failed'
//   3. execution completed  The run returned: a value, a condition or a cancellation was captured,
//                           and its effects stand. Then the report was refused or could not be built.
//                             ExecutedInspectionRefusedError, phase 'execution-completed',
//                             reason 'authority-refused': the caller's `require` refused an
//                             `object/read` the report needs
//                             ExecutedInspectionFailedError, phase 'execution-completed',
//                             reason 'report-failed': a read, a name, a demand or the projection
//                             of the report failed
//
// In 2 and 3 the error carries `executed: true`, which says only that the executor was entered,
// the closed `phase` and `reason`, and fixed text. It never carries the underlying error, its
// class, message, fields or cause, or anything else derived from the Image. In neither case is
// calling again safe: it executes the activation again.
const INSPECTION_PHASE_ENTERED = 'execution-entered';
const INSPECTION_PHASE_COMPLETED = 'execution-completed';
const EXECUTED_REASON_AUTHORITY_REFUSED = 'authority-refused';
const EXECUTED_REASON_RUN_FAILED = 'run-failed';
const EXECUTED_REASON_REPORT_FAILED = 'report-failed';
const EXECUTED_FAILURES = Object.freeze({
  [EXECUTED_REASON_RUN_FAILED]: Object.freeze({
    phase: INSPECTION_PHASE_ENTERED,
    text: 'the executor was entered and the activation ended with an error that is not reported. '
      + 'Whether it ran, how far, and what it wrote are not known. Calling again executes the activation again',
  }),
  [EXECUTED_REASON_REPORT_FAILED]: Object.freeze({
    phase: INSPECTION_PHASE_COMPLETED,
    text: 'the activation was executed and its effects stand, but its inspection report could not be built. '
      + 'Calling again executes the activation again',
  }),
});

// Outcome 3, a refused demand of the seam's own. It is an AuthorityError, so a caller that treats
// every AuthorityError as "denied" still does. `operation` and `resource` are those of the demand
// the seam was making, never fields of the error the caller's `require` threw.
class ExecutedInspectionRefusedError extends AuthorityError {
  constructor(demand = null) {
    super(
      'the activation was executed and its effects stand, but its inspection report was refused: '
        + 'a record the report reads is not authorized. Calling again executes the activation again',
      {
        operation: typeof demand?.operation === 'string' ? demand.operation : null,
        resource: typeof demand?.resource === 'string' ? demand.resource : null,
      },
    );
    this.name = 'ExecutedInspectionRefusedError';
    this.executed = true;
    this.phase = INSPECTION_PHASE_COMPLETED;
    this.reason = EXECUTED_REASON_AUTHORITY_REFUSED;
  }
}

// Outcome 2 ('run-failed') and the rest of outcome 3 ('report-failed'). Deliberately not an
// AuthorityError: an AuthorityError raised inside the run names the run's demand, not the seam's,
// and is not reported.
class ExecutedInspectionFailedError extends Error {
  constructor(reason) {
    if (!Object.hasOwn(EXECUTED_FAILURES, reason)) throw new TypeError('unknown executed-inspection failure reason');
    super(EXECUTED_FAILURES[reason].text);
    this.name = 'ExecutedInspectionFailedError';
    this.executed = true;
    this.phase = EXECUTED_FAILURES[reason].phase;
    this.reason = reason;
  }
}

// ADR 0112 decision 7: admission is bound to the exact execution material consumed.
//
// The seam does not inspect the caller's object. It asks the invocation service, the only
// producer of an activation request, whether it prepared this exact object, and from then on
// uses what the service answers: its own immutable request. The demands are made from that
// request and the executor is handed that request, so the material admitted is the material the
// executor reads. An object the service did not prepare is malformed caller input, refused
// before any demand: a host-built object, a copy, an object with accessors, a Proxy over a
// prepared activation.
//
// What this proves: the request was built by the invocation owner's code and cannot change. What
// it does not prove: that the request agrees with what is stored now. A request prepared by
// another InvocationService, in another runtime, or through a caller-supplied `images` resolver
// is admitted too. Agreement with the stored Block record is the executor's own comparison,
// made after the executor is entered: a mismatch runs nothing and leaves as outcome 2.
function admittedActivation(activation) {
  const prepared = preparedActivationOf(activation);
  if (prepared === null) {
    throw new TypeError(
      'authorizedInspectExecutionCondition requires an activation the invocation service prepared',
    );
  }
  return prepared;
}

// ADR 0112 decision 7, the other caller-supplied values. Each is taken once, at admission, and
// nothing after admission reads the caller's objects again.
//
// The restart binding ref is copied in one pass into a canonical frozen ref. Checking the caller's
// object and then using it again let a frozen ref with an accessor name one record for every demand
// and another for the read.
function canonicalRestartBinding(restartBindingRef) {
  if (restartBindingRef === null) return null;
  let canonical = null;
  try {
    canonical = canonicalizeValue(restartBindingRef);
  } catch {
    canonical = null;
  }
  if (canonical === null || !isObjectRef(canonical)) {
    throw new TypeError('restartBindingRef must be an unpinned ObjectRef or null');
  }
  return canonical;
}

// The caller's signal is a live host object. It cannot be copied, and handing it to the executor
// would let the executor read the caller's object for as long as the activation runs. So the seam
// reads it once, here, and gives the executor a signal of its own that follows it: the caller's
// signal calls the seam when it aborts, and the seam never reads it again. `release` removes the
// seam's listener without touching the caller's object. The abort reason is not carried over; it
// is not reported either (decision 5).
function followedSignal(signal) {
  if (signal === null) return {signal: null, release: () => {}};
  let aborted = null;
  let listen = null;
  try {
    aborted = signal.aborted;
    listen = signal.addEventListener;
  } catch {
    aborted = null;
  }
  if (typeof aborted !== 'boolean' || typeof listen !== 'function') {
    throw new TypeError('signal must be an AbortSignal or null');
  }
  const own = new AbortController();
  const listening = new AbortController();
  if (aborted) {
    own.abort();
  } else {
    try {
      listen.call(signal, 'abort', () => own.abort(), {once: true, signal: listening.signal});
    } catch {
      throw new TypeError('signal must be an AbortSignal or null');
    }
  }
  return {signal: own.signal, release: () => listening.abort()};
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
//               appearance. A pinned ref is a ref. In the report, a value that is not a ref (an
//               immediate receiver, say) becomes null. The value the run answered follows
//               decision 10: an immediate is returned, a ref goes through this same rule.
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
    // A pinned ref is a ref: it names the same object, and gets that object's token.
    if (!isReference(value)) return null;
    const identity = [value.imageId, value.objectId];
    if (demanded.has(identity)) return canonicalizeValue(value);
    if (!tokens.has(identity)) tokens.set(identity, Object.freeze({opaqueId: tokens.size + 1}));
    return tokens.get(identity);
  };
}

// ADR 0112 decision 10: what the run answered. One Value of the Value grammar, which has no
// composite: an immediate is returned as it is, and a ref or pinned ref goes through the same
// identity rule, and the same token table, as every ref in the report. Anything that is not a
// Value is not returned: canonicalizing it throws, and the report fails.
function authorizedValue(value, identify) {
  const canonical = canonicalizeValue(value);
  return isReference(canonical) ? identify(canonical) : canonical;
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
//   inputs   Every caller-supplied value is taken once, before any demand: the activation from
//            the invocation service's own record, `restartBindingRef` as a canonical frozen copy,
//            `signal` read once and followed by a signal of the seam's own, which is what the
//            executor gets. `require`, the executor's `execute` and the images service are host
//            services, called and never copied. `invocations` is not read. `require` must
//            be synchronous: it refuses by throwing. What it returns is ignored, so a `require`
//            that returns a rejected promise has allowed the demand (bead lagrange-images-kgip).
//   admit    Only an activation the invocation service itself prepared, taken from the service's
//            own record. Then object/read on the entry Block and on `restartBindingRef`, in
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
//            The value the run answered goes through the same identity rule as the report.
//   failure  once the executor has been entered, an error of the run that is neither a condition
//            nor a cancellation, and any failure to build the report, leaves as an
//            ExecutedInspectionFailedError: fixed text, `executed: true`, a closed `phase` and
//            `reason`, and nothing of the underlying error (decision 8).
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
  assertSynchronousRequire(require, 'authorizedInspectExecutionCondition');
  // The executor's entry point and the images service are host services: they are called, not
  // copied. Each is taken from the caller's objects once, here.
  const execute = executor ? executor.execute : null;
  if (typeof execute !== 'function') {
    throw new TypeError('authorizedInspectExecutionCondition requires an ActivationExecutor');
  }
  const reportImages = images ?? executor.images ?? null;
  const prepared = admittedActivation(activation);
  const entryBlock = prepared.block;
  const binding = canonicalRestartBinding(restartBindingRef);
  // Required, with no default (ADR 0104 decision 4). Refused as the authority owner refuses a
  // missing context: an AuthorityError, before any demand, read or execution. Only the class is
  // checked here; the authority owner checks issue and revocation at each use.
  if (!(authority instanceof AuthorityContext)) {
    throw new AuthorityError(
      'authorizedInspectExecutionCondition requires an explicit execution authority: an AuthorityContext (it may hold no grants)',
    );
  }

  // Last of the inputs, because it leaves a listener on the caller's signal: released on every
  // way out, below.
  const followed = followedSignal(signal);

  // Every identity the caller was asked `object/read` for, and allowed, in this call.
  const demanded = new TupleSet(2);
  let executed = false;
  // The error this seam itself raised after the run, so the report phase can tell it from a
  // failure of anything it called.
  let raisedAfterRun = null;
  const demandRead = (identities) => {
    // The demand being made when `require` throws: the seam's own, not a field of what was thrown.
    let current = null;
    const requireOwn = (demand) => {
      current = demand;
      invokeRequireSynchronously(require, demand, 'authorizedInspectExecutionCondition');
    };
    try {
      requireObjectsInCanonicalOrder(requireOwn, OBJECT_READ_OPERATION, identities);
    } catch (failure) {
      if (!executed) throw failure;
      raisedAfterRun = failure instanceof AuthorityError && current !== null
        ? new ExecutedInspectionRefusedError(current)
        : new ExecutedInspectionFailedError(EXECUTED_REASON_REPORT_FAILED);
      throw raisedAfterRun;
    }
    for (const {imageId, objectId} of identities) demanded.add([imageId, objectId]);
  };
  try {
    demandRead([entryBlock, ...(binding === null ? [] : [binding])]);
    invokeRequireSynchronously(
      require,
      {
        operation: BLOCK_EXECUTE_OPERATION,
        resource: objectResource(entryBlock.imageId, entryBlock.objectId),
      },
      'authorizedInspectExecutionCondition',
    );
  } catch (refusal) {
    followed.release();
    throw refusal;
  }

  // Run: exactly one entry into the executor. From here on nothing leaves this function except
  // the result or an executed-inspection error (decision 8), whatever throws and wherever.
  const conditionRuntime = new ConditionRuntime();
  let phase = INSPECTION_PHASE_ENTERED;
  executed = true;
  try {
    let outcome = INSPECTION_OUTCOMES.completed;
    let value = null;
    let failure = null;
    try {
      value = await execute.call(executor, prepared, {
        authority,
        conditionRuntime,
        signal: followed.signal,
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
    } finally {
      followed.release();
    }
    // The run returned: a value, a condition or a cancellation was captured.
    phase = INSPECTION_PHASE_COMPLETED;

    // Report: the trusted report first, through the one shared implementation, then the allowlist.
    const restartReads = {images: reportImages, restartBindingRef: binding, demandRead};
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

    // One token table for the reports and the value, so an object has one token in the result.
    const identify = createReportIdentities(demanded);
    const stackReport = authorizedStackReport(trustedStack, identify);
    const conditionReport = trustedCondition === null ? null : authorizedConditionReport(trustedCondition, identify);
    return Object.freeze({
      status: outcome.status,
      value: outcome === INSPECTION_OUTCOMES.completed ? authorizedValue(value, identify) : null,
      errorName: outcome.errorName,
      description: outcome.description,
      stackReport,
      conditionReport,
      // The caller's own argument, the identical object. It is not produced by the run.
      invocations,
    });
  } catch (error) {
    // The seam's own refusal or failure, raised by `demandRead`, leaves as it is. Everything else
    // is replaced: not attached as a cause, because its class, message and fields are the run's
    // or a record's, and are not reported.
    if (raisedAfterRun !== null && error === raisedAfterRun) throw error;
    throw new ExecutedInspectionFailedError(
      phase === INSPECTION_PHASE_ENTERED ? EXECUTED_REASON_RUN_FAILED : EXECUTED_REASON_REPORT_FAILED,
    );
  }
}

export {
  ACTIVATION_STACK_REPORT_V1,
  AUTHORIZED_ACTIVATION_STACK_REPORT_V1,
  AUTHORIZED_CONDITION_INSPECTION_REPORT_V1,
  BLOCK_EXECUTE_OPERATION,
  CONDITION_INSPECTION_REPORT_V1,
  ExecutedInspectionFailedError,
  ExecutedInspectionRefusedError,
  authorizedInspectExecutionCondition,
  captureActivationStackReport,
  captureConditionAndStackReport,
  invokeCapturedRestart,
  listAvailableRestarts,
};
