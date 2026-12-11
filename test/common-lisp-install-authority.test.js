import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMON_LISP_DEFINITION_KIND,
  COMMON_LISP_DEFINITION_WRITE_OPERATION,
  COMMON_LISP_NAMESPACE_ID,
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  authorizedDescribeCommonLispNamespace,
  authorizedInstallCommonLispProgram,
  authorizedReplaceCommonLispDefinition,
  commonLispDefinitionResource,
  createRuntime,
  evaluateCommonLispSource,
  installCommonLispProgram,
  objectResource,
} from '../src/runtime.js';

// Red witnesses for bead lagrange-images-s0jj: the authorized Common Lisp install/replace seams.
//
// Rule under test: a grant on one object is authority over that object only; write authority never
// implicitly becomes execution authority; all required mutation authority is established before
// effects begin. Each test states the CORRECT behaviour and compares a small record of observed
// facts, so one failure message shows everything that happened.

const IMAGE = 'app';
// An object id that names nothing Common Lisp owns. Grants are exact-match {operation, resource}
// pairs, so a write grant on it is authority over it alone.
const UNRELATED_OBJECT = 'unrelated-note';

const namespaceWrite = (objectId = COMMON_LISP_NAMESPACE_ID) => ({
  operation: OBJECT_WRITE_OPERATION,
  resource: objectResource(IMAGE, objectId),
});
const namespaceRead = () => ({
  operation: OBJECT_READ_OPERATION,
  resource: objectResource(IMAGE, COMMON_LISP_NAMESPACE_ID),
});
const functionWrite = (name) => ({
  operation: COMMON_LISP_DEFINITION_WRITE_OPERATION,
  resource: commonLispDefinitionResource(IMAGE, COMMON_LISP_DEFINITION_KIND.FUNCTION, name),
});

async function withImage(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: IMAGE});
    // Trusted setup: root FEE adds 1, VAULT::FEE adds 7, *LEDGER* is 10.
    await installCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: `
        (defparameter *ledger* 10)
        (defun fee (x) (+ x 1))
        (defpackage :vault (:use :cl) (:export #:fee))
        (in-package :vault)
        (defun fee (x) (+ x 7))
        (in-package :cl-user)
      `,
    });
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

// A real, issued authority context; every demand the seam makes is recorded and really checked.
function recordingRequire(runtime, grants) {
  const context = runtime.authority.issue({principal: 'installer', grants});
  const demands = [];
  const require = (demand) => {
    demands.push(demand);
    runtime.authority.require(context, demand);
  };
  return {require, demands};
}

// The runtime the caller forwards to the seam, with a counting executor in front of the real one.
function spiedRuntime(runtime) {
  const spy = {executions: 0};
  spy.runtime = {
    images: runtime.images,
    compilation: runtime.compilation,
    invocations: runtime.invocations,
    executor: {
      execute: async (...args) => {
        spy.executions += 1;
        return await runtime.executor.execute(...args);
      },
    },
  };
  return spy;
}

// Outcome of a seam call: 'completed', or the name of the error that refused it.
async function outcomeOf(promise) {
  try {
    await promise;
    return 'completed';
  } catch (error) {
    return error?.name ?? 'Error';
  }
}

// Trusted observation, outside the seam under test.
async function integerOf(runtime, source) {
  const value = await evaluateCommonLispSource({runtime, imageId: IMAGE, source});
  assert.equal(value?.kind, 'integer', `${source} must evaluate to an integer`);
  return Number(value.value);
}

async function rootNamespace(runtime) {
  return await authorizedDescribeCommonLispNamespace({
    images: runtime.images,
    imageId: IMAGE,
    require: () => {},
  });
}

test('control: no write grant refuses the install before anything runs; the granted replace lane redefines exactly its target', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const reader = recordingRequire(runtime, [namespaceRead()]);
    const refused = await outcomeOf(authorizedInstallCommonLispProgram({
      runtime: spy.runtime,
      imageId: IMAGE,
      source: '(defparameter *probe* (progn (setf *ledger* (fee 665)) 42))',
      require: reader.require,
    }));
    assert.deepEqual(
      {
        outcome: refused,
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
        probeDefined: (await rootNamespace(runtime)).variables.includes('*PROBE*'),
      },
      {outcome: 'AuthorityError', executions: 0, ledger: 10, probeDefined: false},
    );

    const writer = recordingRequire(runtime, [namespaceWrite(), functionWrite('fee')]);
    const replaced = await outcomeOf(authorizedReplaceCommonLispDefinition({
      runtime,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
      name: 'fee',
      source: '(defun fee (x) (+ x 1000))',
      require: writer.require,
    }));
    assert.deepEqual(
      {
        outcome: replaced,
        rootFee: await integerOf(runtime, '(fee 1)'),
        vaultFee: await integerOf(runtime, '(vault::fee 1)'),
      },
      {outcome: 'completed', rootFee: 1001, vaultFee: 8},
    );
  });
});

test('(c) a namespace write grant alone does not execute a defparameter init form', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const caller = recordingRequire(runtime, [namespaceWrite()]);
    // The init form calls existing code and writes a variable the program does not define.
    const outcome = await outcomeOf(authorizedInstallCommonLispProgram({
      runtime: spy.runtime,
      imageId: IMAGE,
      source: '(defparameter *probe* (progn (setf *ledger* (fee 665)) 42))',
      require: caller.require,
    }));
    assert.deepEqual(
      {
        outcome,
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
        probeDefined: (await rootNamespace(runtime)).variables.includes('*PROBE*'),
      },
      {outcome: 'AuthorityError', executions: 0, ledger: 10, probeDefined: false},
    );
  });
});

test('(a) a write grant on an unrelated object does not install into the real Common Lisp namespace', async () => {
  await withImage(async (runtime) => {
    const caller = recordingRequire(runtime, [namespaceWrite(UNRELATED_OBJECT)]);
    const outcome = await outcomeOf(authorizedInstallCommonLispProgram({
      runtime,
      imageId: IMAGE,
      namespaceId: UNRELATED_OBJECT,
      source: '(defun planted (x) (+ x 1000)) (defun fee (x) (+ x 1000))',
      require: caller.require,
    }));
    assert.deepEqual(
      {
        refused: outcome !== 'completed',
        rootFee: await integerOf(runtime, '(fee 1)'),
        plantedDefined: (await rootNamespace(runtime)).functions.includes('PLANTED'),
      },
      {refused: true, rootFee: 2, plantedDefined: false},
    );
  });
});

test('(b) install does not redefine an existing function that replace refuses under the same grants', async () => {
  await withImage(async (runtime) => {
    const caller = recordingRequire(runtime, [namespaceWrite()]);
    const source = '(defun fee (x) (+ x 1000))';
    const replaceOutcome = await outcomeOf(authorizedReplaceCommonLispDefinition({
      runtime,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
      name: 'fee',
      source,
      require: caller.require,
    }));
    const feeAfterReplace = await integerOf(runtime, '(fee 1)');
    const installOutcome = await outcomeOf(authorizedInstallCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source,
      require: caller.require,
    }));
    assert.deepEqual(
      {replaceOutcome, feeAfterReplace, installOutcome, feeAfterInstall: await integerOf(runtime, '(fee 1)')},
      {replaceOutcome: 'AuthorityError', feeAfterReplace: 2, installOutcome: 'AuthorityError', feeAfterInstall: 2},
    );
  });
});

test('(d) a definition write grant on FEE does not replace VAULT::FEE', async () => {
  await withImage(async (runtime) => {
    const caller = recordingRequire(runtime, [namespaceWrite(), functionWrite('fee')]);
    const outcome = await outcomeOf(authorizedReplaceCommonLispDefinition({
      runtime,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
      name: 'fee',
      source: '(defun vault::fee (x) (+ x 1000))',
      require: caller.require,
    }));
    assert.deepEqual(
      {
        refused: outcome !== 'completed',
        rootFee: await integerOf(runtime, '(fee 1)'),
        vaultFee: await integerOf(runtime, '(vault::fee 1)'),
      },
      {refused: true, rootFee: 2, vaultFee: 8},
    );
  });
});
