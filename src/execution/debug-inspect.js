import {AuthorityContext, AuthorityError} from '../authority/authority-service.js';
import {OBJECT_READ_OPERATION, objectResource} from '../authority/object-resource.js';
import {requireObjectsInCanonicalOrder} from '../project/object-demands.js';
import {canonicalizeValue, isObjectRef} from '../value/index.js';
import {assertActivationRequest} from './activation-executor.js';
import {ActivationCancelledError, ConditionRuntime, UnhandledConditionError} from './conditions.js';

const ACTIVATION_STACK_REPORT_V1 = 'lagrange-activation-stack-report/v1';
const CONDITION_INSPECTION_REPORT_V1 = 'lagrange-condition-inspection-report/v1';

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

// `receiverIdentityOnly` (ADR 0112): a receiver that is a ref is returned, as an identity. A
// receiver that is an immediate Value is object state the run computed, so it is reported as null.
function normalizeFrameEntry(entry, index, {receiverIdentityOnly = false} = {}) {
  const representation = entry?.representation ?? null;
  const receiver = entry?.receiver ?? null;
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
    receiver: receiverIdentityOnly && !isObjectRef(receiver) ? null : receiver,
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

function captureActivationStackReport(source = null, {receiverIdentityOnly = false} = {}) {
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

  const frames = Object.freeze(
    rawFrames.map((entry, idx) => normalizeFrameEntry(entry, idx, {receiverIdentityOnly})),
  );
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
  receiverIdentityOnly = false,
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
    ? captureActivationStackReport(snapshot.frames, {receiverIdentityOnly})
    : captureActivationStackReport(runtime, {receiverIdentityOnly});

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

// Run one prepared activation and report its condition, stack and restarts (ADR 0112).
//
//   admit    object/read on the entry Block and on `restartBindingRef`, in canonical order, then
//            block/execute on the entry Block. All of it before the executor is entered: a caller
//            without the execute grant runs nothing.
//   run      under `authority`, the execution authority. It is REQUIRED: an issued authority
//            context (it may hold no grants). Absent, null or not a context, the seam refuses with
//            an AuthorityError before any demand, as ADR 0104 decision 4 does. The seam never
//            substitutes the caller's authority or a trusted default.
//   report   only after a condition or a cancellation. Every record read to list restarts is
//            demanded with object/read before it is read. The chain is read after the run, because
//            the run decides what the binding holds. A denial there is an AuthorityError for the
//            whole call: no value and no report is returned. The run's effects stand.
//
// A frame names its Block, code, defining Behavior and a ref receiver by ref. A ref is an
// identity; the seam reads none of those records. An immediate receiver Value is not returned.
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
  assertActivationRequest(activation);
  if (restartBindingRef !== null && !isObjectRef(restartBindingRef)) {
    throw new TypeError('restartBindingRef must be an unpinned ObjectRef or null');
  }
  // Required, with no default (ADR 0104 decision 4). Refused as the authority owner refuses a
  // missing context: an AuthorityError, before any demand, read or execution.
  if (!(authority instanceof AuthorityContext)) {
    throw new AuthorityError(
      'authorizedInspectExecutionCondition requires an explicit execution authority: an issued authority context (it may hold no grants)',
    );
  }

  const demandRead = (identities) => requireObjectsInCanonicalOrder(require, OBJECT_READ_OPERATION, identities);
  demandRead([activation.block, ...(restartBindingRef === null ? [] : [restartBindingRef])]);
  require({
    operation: BLOCK_EXECUTE_OPERATION,
    resource: objectResource(activation.block.imageId, activation.block.objectId),
  });

  const frameOptions = {receiverIdentityOnly: true};
  const conditionRuntime = new ConditionRuntime();
  try {
    const value = await executor.execute(activation, {
      authority,
      conditionRuntime,
      signal,
    });
    const lastSnapshot = conditionRuntime.lastSignalSnapshot();
    const conditionReport = lastSnapshot
      ? await captureConditionAndStackReport({
        conditionRuntime,
        images: images ?? executor.images,
        restartBindingRef,
        demandRead,
        ...frameOptions,
      })
      : null;
    return Object.freeze({
      status: 'completed',
      value,
      errorName: null,
      description: null,
      stackReport: captureActivationStackReport(conditionRuntime, frameOptions),
      conditionReport,
      invocations,
    });
  } catch (error) {
    if (error instanceof ActivationCancelledError) {
      return Object.freeze({
        status: 'cancelled',
        value: null,
        errorName: 'ActivationCancelledError',
        description: error.message,
        stackReport: captureActivationStackReport(
          error.frames?.length ? error.frames : conditionRuntime,
          frameOptions,
        ),
        conditionReport: null,
        invocations,
      });
    }
    if (error instanceof UnhandledConditionError || error?.conditionSnapshot) {
      const conditionReport = await captureConditionAndStackReport({
        conditionRuntime,
        error,
        images: images ?? executor.images,
        restartBindingRef,
        demandRead,
        ...frameOptions,
      });
      return Object.freeze({
        status: 'unhandled-condition',
        value: null,
        errorName: error.name ?? 'UnhandledConditionError',
        description: conditionReport.description,
        stackReport: conditionReport.stackReport,
        conditionReport,
        invocations,
      });
    }
    throw error;
  }
}

export {
  ACTIVATION_STACK_REPORT_V1,
  BLOCK_EXECUTE_OPERATION,
  CONDITION_INSPECTION_REPORT_V1,
  authorizedInspectExecutionCondition,
  captureActivationStackReport,
  captureConditionAndStackReport,
  invokeCapturedRestart,
  listAvailableRestarts,
};
