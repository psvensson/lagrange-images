import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AuthorityError,
  FOREIGN_RUNTIME_CALL_OPERATION,
  createAuthorityService,
  createRuntime,
  foreignRuntimeCallResource,
  installCallableInterface,
  installForeignRuntimeBinding,
  installForeignRuntimeCallable,
  integerValue,
  objectRef,
  textValue,
} from '../src/runtime.js';

// WITNESSES for bead lagrange-images-mikv. No fix is included.
//
// Invariant (owner direction 2026-12-11): resource identity must be collision-free over its
// admitted domain; authority resource naming must be injective over the entire accepted identifier
// domain.
//
// `foreignRuntimeCallResource(imageId, definitionId, target)` admits a non-empty STRING target and a
// plain RECORD target. It names a record by the JSON text of its sorted keys and names a string by
// itself, so the string '{"a":"b"}' and the record {a: 'b'} share one name; and it copies a record's
// keys with `sorted[key] = ...` on an ordinary object, which silently drops an own `__proto__` key.
//
// Every witness accepts either repair: the ambiguous target is REFUSED where it is named (a
// TypeError), or it is NAMED DISTINCTLY. A witness fails only when both targets are accepted AND
// share one name. The plain record target must stay nameable in every case, since it is the only
// target either executor ever demands.

const IMAGE_ID = 'demo';
const DEFINITION_ID = 'foreign-def';
const RECORD_TARGET = Object.freeze({service: 'vault', operation: 'compute'});
// Exactly the text the encoder derives for RECORD_TARGET: keys sorted, JSON.stringify.
const RECORD_TARGET_AS_STRING = '{"operation":"compute","service":"vault"}';

// An own, enumerable `__proto__` key. An object literal cannot spell one (`{__proto__: x}` sets the
// prototype), but JSON.parse creates it, and stored descriptor JSON is where a target comes from.
function recordWithOwnProtoKey(protoValue, rest = {}) {
  const record = JSON.parse(JSON.stringify(rest));
  Object.defineProperty(record, '__proto__', {
    value: protoValue, enumerable: true, writable: true, configurable: true,
  });
  assert.ok(Object.hasOwn(record, '__proto__'), 'fixture: __proto__ is an own key');
  assert.equal(Object.getPrototypeOf(record), Object.prototype, 'fixture: the prototype is untouched');
  return record;
}

function nameOf(target) {
  try {
    return {name: foreignRuntimeCallResource(IMAGE_ID, DEFINITION_ID, target)};
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return {refused: error};
  }
}

function assertNamed(target, label) {
  const outcome = nameOf(target);
  assert.equal(outcome.refused, undefined, `${label} must stay nameable: ${outcome.refused?.message}`);
  return outcome.name;
}

// --- 1. pure naming witnesses -------------------------------------------------------------------

test('a string target and a record target never share one foreign-runtime call resource name', () => {
  const recordName = assertNamed({a: 'b'}, 'the record target {a: "b"}');
  const stringOutcome = nameOf('{"a":"b"}');
  if (stringOutcome.refused) return;
  assert.notEqual(
    stringOutcome.name,
    recordName,
    'the STRING target \'{"a":"b"}\' and the RECORD target {a: "b"} are both accepted and share one resource name',
  );
});

test('an own __proto__ key of a record target is never dropped from its resource name', () => {
  const plainName = assertNamed({a: 'b'}, 'the record target {a: "b"}');
  const withProtoKey = nameOf(recordWithOwnProtoKey('x', {a: 'b'}));
  if (withProtoKey.refused) return;
  assert.notEqual(
    withProtoKey.name,
    plainName,
    'the record targets {"__proto__":"x","a":"b"} and {"a":"b"} are both accepted and share one resource name',
  );
});

test('a record target whose only key is __proto__ is not named as the empty record', () => {
  // The empty record is refused ("must not be empty"); these two are non-empty and different.
  assert.ok(nameOf({}).refused instanceof TypeError, 'the empty record target is refused');
  const first = nameOf(recordWithOwnProtoKey('x'));
  const second = nameOf(recordWithOwnProtoKey('y'));
  if (first.refused || second.refused) return;
  assert.notEqual(
    first.name,
    second.name,
    'the record targets {"__proto__":"x"} and {"__proto__":"y"} are both accepted and share one resource name',
  );
});

// --- 2. the public seam ---------------------------------------------------------------------------
//
// Who chooses what (read from src/callable/foreign-runtime-binding.js and
// src/foreign-runtime/callable-executor.js on main 782c3a4):
//
//   - the TARGET of a demand is the stored artifact's own descriptor, after that artifact's parser
//     normalized it: `normalizeTarget` (binding) or `normalizeInterface` (legacy callable). Both
//     require a plain record, so NO executor ever demands a string target;
//   - the OPERATION is 'foreign-runtime/call' unless the stored artifact's
//     `metadata.requiredOperation` names another;
//   - the grant is whatever the host issued, and `foreignRuntimeCallResource` is the public way to
//     name it. A string target is accepted there.
//
// So the string/record collision reaches the seam in exactly one direction: a grant issued for the
// STRING target admits the call whose target is the RECORD. The reverse direction does not exist,
// because no call has a string target.

async function withForeignRuntime(body) {
  const calls = [];
  const provider = Object.freeze({
    identity: 'resource-injectivity-witness/v1',
    async start(request) {
      return {handle: {runtimeId: request.runtimeId}, metadata: {}};
    },
    async call(handle, request) {
      calls.push(request.interface);
      return integerValue(BigInt(request.arguments[0].value) * 10n);
    },
    async stop() {},
  });
  const authority = createAuthorityService();
  const runtime = await createRuntime({
    backend: {mode: 'mock'},
    authority,
    foreignRuntimeProviders: [['test/resource-injectivity', provider]],
    foreignRuntimeDefinitionBindings: [['example/runtime-definition-v1', 'test/resource-injectivity']],
  });
  try {
    await runtime.images.createImage({id: IMAGE_ID});
    const definition = await runtime.images.putCodeArtifact(IMAGE_ID, {
      id: DEFINITION_ID,
      representation: 'example/runtime-definition-v1',
      content: textValue('definition/v0'),
    });
    const callableInterface = await installCallableInterface({
      images: runtime.images,
      imageId: IMAGE_ID,
      interfaceId: 'compute-iface',
      functionName: 'compute',
      parameters: ['s64'],
      result: 's64',
    });
    const binding = await installForeignRuntimeBinding({
      images: runtime.images,
      callableInterface: objectRef(IMAGE_ID, callableInterface.id),
      runtimeDefinition: objectRef(IMAGE_ID, definition.id),
      target: RECORD_TARGET,
      bindingId: 'vault-binding',
      blockId: 'vault-block',
      bindingMetadata: {requireCallAuthority: true},
    });
    const legacy = await installForeignRuntimeCallable({
      images: runtime.images,
      runtimeDefinition: objectRef(IMAGE_ID, definition.id),
      interface: RECORD_TARGET,
      argumentCount: 1,
      interfaceId: 'legacy-vault-iface',
      blockId: 'legacy-vault-block',
      interfaceMetadata: {requireCallAuthority: true},
    });
    const call = async (blockId, context) => {
      const activation = await runtime.invocations.invokeBlock(objectRef(IMAGE_ID, blockId), [integerValue(4)]);
      return await runtime.executor.execute(activation, {authority: context});
    };
    const attempt = async (blockId, context) => {
      try {
        return {value: await call(blockId, context)};
      } catch (error) {
        return {error};
      }
    };
    return await body({runtime, authority, calls, binding, legacy, call, attempt});
  } finally {
    await runtime.close();
  }
}

function grantFor(name) {
  return {operation: FOREIGN_RUNTIME_CALL_OPERATION, resource: name};
}

for (const [executor, blockId] of [
  ['foreign-runtime-binding/v1', 'vault-block'],
  ['foreign-runtime-callable-interface/v1', 'legacy-vault-block'],
]) {
  test(`a grant issued for a string target does not admit a ${executor} call whose target is a record`, async () => {
    assertNamed(RECORD_TARGET, 'the record target the executor demands');
    const stringOutcome = nameOf(RECORD_TARGET_AS_STRING);
    // Repair by refusal: a string target cannot be named, so this grant cannot be issued at all.
    if (stringOutcome.refused) return;

    await withForeignRuntime(async ({authority, calls, attempt}) => {
      const context = authority.issue({principal: 'mallory', grants: [grantFor(stringOutcome.name)]});
      const outcome = await attempt(blockId, context);
      assert.equal(
        outcome.value,
        undefined,
        `a grant for the STRING target ${RECORD_TARGET_AS_STRING} admitted the ${executor} call to the RECORD target `
        + `${JSON.stringify(RECORD_TARGET)}; the provider was called ${calls.length} time(s)`,
      );
      assert.ok(outcome.error instanceof AuthorityError, `expected an authority denial, got ${outcome.error}`);
      assert.equal(calls.length, 0, 'a denied call never reaches the provider');
    });
  });
}

// --- 3. positive controls (pass today) ------------------------------------------------------------

test('control: record targets are named by content, independent of key order, and distinct records are distinct', () => {
  const name = assertNamed(RECORD_TARGET, 'the record target');
  assert.equal(assertNamed({operation: 'compute', service: 'vault'}, 'the reordered record target'), name);
  assert.notEqual(assertNamed({service: 'vault', operation: 'other'}, 'another record target'), name);
  assert.notEqual(assertNamed({service: 'vault'}, 'a smaller record target'), name);
  assert.notEqual(
    foreignRuntimeCallResource('img.a/b', 'def.c', RECORD_TARGET),
    foreignRuntimeCallResource('img.a', 'b/def.c', RECORD_TARGET),
    'the image and definition parts stay separated',
  );
});

test('control: a grant for the exact record target admits both executors and a grant for another record target does not', async () => {
  await withForeignRuntime(async ({authority, calls, attempt}) => {
    const exact = authority.issue({principal: 'alice', grants: [grantFor(assertNamed(RECORD_TARGET, 'target'))]});
    const other = authority.issue({
      principal: 'bob',
      grants: [grantFor(assertNamed({service: 'vault', operation: 'other'}, 'other target'))],
    });
    for (const blockId of ['vault-block', 'legacy-vault-block']) {
      const denied = await attempt(blockId, other);
      assert.ok(denied.error instanceof AuthorityError, `${blockId}: another target's grant is denied`);
      assert.equal(calls.length, 0, `${blockId}: a denied call never reaches the provider`);
      assert.deepEqual((await attempt(blockId, exact)).value, integerValue(40), `${blockId}: the exact grant is admitted`);
      assert.deepEqual(calls.splice(0), [RECORD_TARGET], `${blockId}: the provider is called with the named target`);
    }
  });
});

// Why the `__proto__` collision is NOT an authority bypass through either executor today: the stored
// descriptor is normalized by its own parser BEFORE it is named and BEFORE it is called
// (src/callable/foreign-runtime-binding.js `normalizeTarget`, src/foreign-runtime/callable-artifacts.js
// `normalizeJsonData`), and both copy keys the same lossy way. The dropped key is therefore dropped
// from the call as well: what is named is what is called. A legacy interface whose `__proto__` holds a
// RECORD becomes an object with a foreign prototype, which `ForeignRuntimeService.call` refuses
// ("objects must be plain records", src/foreign-runtime/service.js `validatePlainData`) before the
// provider runs. This control pins that, and stays green if a repair refuses such descriptors.
test('control: a stored descriptor with an own __proto__ key never calls a target other than the one it names', async () => {
  await withForeignRuntime(async ({runtime, authority, calls, binding, legacy, attempt}) => {
    const stored = [
      {
        label: 'binding, __proto__ holds a string',
        id: 'proto-binding',
        representation: 'foreign-runtime-binding/v1',
        content: '{"abi":"foreign-runtime-binding/v1","target":'
          + '{"__proto__":"admin","operation":"compute","service":"vault"}}',
        dependencies: binding.bindingArtifact.dependencies,
      },
      {
        label: 'legacy callable, __proto__ holds a string',
        id: 'proto-legacy-text',
        representation: 'foreign-runtime-callable-interface/v1',
        content: '{"abi":"foreign-runtime-value-call/v0","argumentCount":1,"interface":'
          + '{"__proto__":"admin","operation":"compute","service":"vault"}}',
        dependencies: legacy.interfaceArtifact.dependencies,
      },
      {
        label: 'legacy callable, __proto__ holds a record',
        id: 'proto-legacy-record',
        representation: 'foreign-runtime-callable-interface/v1',
        content: '{"abi":"foreign-runtime-value-call/v0","argumentCount":1,"interface":'
          + '{"__proto__":{"export":"admin"},"operation":"compute","service":"vault"}}',
        dependencies: legacy.interfaceArtifact.dependencies,
      },
    ];
    const grantedName = assertNamed(RECORD_TARGET, 'the record target');
    const context = authority.issue({principal: 'alice', grants: [grantFor(grantedName)]});
    for (const artifact of stored) {
      await runtime.images.putCodeArtifact(IMAGE_ID, {
        id: artifact.id,
        representation: artifact.representation,
        content: textValue(artifact.content),
        dependencies: artifact.dependencies,
        metadata: {requireCallAuthority: true},
      });
      await runtime.images.putBlock(IMAGE_ID, {
        id: `${artifact.id}-block`,
        code: objectRef(IMAGE_ID, artifact.id),
        environment: null,
      });
      calls.length = 0;
      const outcome = await attempt(`${artifact.id}-block`, context);
      if (outcome.error) {
        assert.ok(
          outcome.error instanceof TypeError || outcome.error instanceof AuthorityError,
          `${artifact.label}: refused with ${outcome.error}`,
        );
        assert.equal(calls.length, 0, `${artifact.label}: a refused call never reaches the provider`);
        continue;
      }
      assert.equal(calls.length, 1, `${artifact.label}: one provider call`);
      const [observed] = calls;
      assert.equal(Object.hasOwn(observed, '__proto__'), false, `${artifact.label}: no own __proto__ key reaches the provider`);
      assert.equal(observed.export, undefined, `${artifact.label}: nothing is inherited by the called target`);
      assert.equal(
        assertNamed(observed, `${artifact.label}: the called target`),
        grantedName,
        `${artifact.label}: the target the provider was called with is the target that was named`,
      );
    }
  });
});
