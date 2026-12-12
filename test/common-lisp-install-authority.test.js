import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMON_LISP_DEFINITION_KIND,
  COMMON_LISP_DEFINITION_WRITE_OPERATION,
  COMMON_LISP_NAMESPACE_ID,
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  authorizedDescribeCommonLispDefinition,
  authorizedDescribeCommonLispNamespace,
  authorizedInstallCommonLispProgram,
  authorizedInstallCommonLispSystem,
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
const definitionWrite = (kind, name) => ({
  operation: COMMON_LISP_DEFINITION_WRITE_OPERATION,
  resource: commonLispDefinitionResource(IMAGE, kind, name),
});
const functionWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.FUNCTION, name);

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

// Runs one seam call under a real issued context and records what it did: how it ended, every
// demand it made in order, and how many backend writes happened while it ran.
async function attempt(runtime, grants, call) {
  const caller = recordingRequire(runtime, grants);
  const backend = runtime.backend;
  let writes = 0;
  const counted = (target, method) => async (...args) => {
    writes += 1;
    return await target[method](...args);
  };
  const original = {put: backend.put.bind(backend), append: backend.append.bind(backend)};
  const transaction = backend.transaction.bind(backend);
  backend.put = counted(original, 'put');
  backend.append = counted(original, 'append');
  backend.transaction = async (work) => await transaction(async (tx) => await work({
    ...tx,
    put: counted(tx, 'put'),
    append: counted(tx, 'append'),
    appendAtRevision: counted(tx, 'appendAtRevision'),
  }));
  try {
    const outcome = await outcomeOf(call(caller.require));
    return {outcome, demands: caller.demands, writes};
  } finally {
    delete backend.put;
    delete backend.append;
    delete backend.transaction;
  }
}

async function systemDefined(runtime, name) {
  return (await outcomeOf(authorizedDescribeCommonLispDefinition({
    images: runtime.images,
    imageId: IMAGE,
    kind: COMMON_LISP_DEFINITION_KIND.SYSTEM,
    name,
    require: () => {},
  }))) === 'completed';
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

// ---------------------------------------------------------------------------------------------
// Witnesses added with the repair (ADR 0111).

test('(a) replace and system install refuse a namespace id that is not the namespace they write, before any demand', async () => {
  await withImage(async (runtime) => {
    // A package namespace is a view of the Common Lisp namespace's VAULT::NAME entries.
    const vaultNamespace = `common-lisp/package-namespace/${Buffer.from('VAULT').toString('base64url')}`;
    const replaced = await attempt(
      runtime,
      [
        namespaceWrite(vaultNamespace),
        {
          operation: COMMON_LISP_DEFINITION_WRITE_OPERATION,
          resource: commonLispDefinitionResource(IMAGE, COMMON_LISP_DEFINITION_KIND.FUNCTION, 'fee', {
            namespaceId: vaultNamespace,
          }),
        },
      ],
      (require) => authorizedReplaceCommonLispDefinition({
        runtime,
        imageId: IMAGE,
        namespaceId: vaultNamespace,
        kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
        name: 'fee',
        source: '(defun fee (x) (+ x 1000))',
        require,
      }),
    );
    const system = await attempt(
      runtime,
      [namespaceWrite(UNRELATED_OBJECT), definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, 'intruder')],
      (require) => authorizedInstallCommonLispSystem({
        runtime,
        imageId: IMAGE,
        namespaceId: UNRELATED_OBJECT,
        asdSource: '(defsystem :intruder :components ((:file "a")))',
        files: {'a.lisp': '(defun planted (x) x)'},
        require,
      }),
    );
    assert.deepEqual(
      {
        replaced,
        system,
        rootFee: await integerOf(runtime, '(fee 1)'),
        vaultFee: await integerOf(runtime, '(vault::fee 1)'),
        plantedDefined: (await rootNamespace(runtime)).functions.includes('PLANTED'),
      },
      {
        replaced: {outcome: 'TypeError', demands: [], writes: 0},
        system: {outcome: 'TypeError', demands: [], writes: 0},
        rootFee: 2,
        vaultFee: 8,
        plantedDefined: false,
      },
    );
  });
});

test('(a) an install of only new definitions under another namespace id is refused before any demand', async () => {
  await withImage(async (runtime) => {
    // Nothing here is a redefinition, so only the namespace check can refuse it.
    const result = await attempt(
      runtime,
      [namespaceWrite(UNRELATED_OBJECT)],
      (require) => authorizedInstallCommonLispProgram({
        runtime,
        imageId: IMAGE,
        namespaceId: UNRELATED_OBJECT,
        source: '(defun planted (x) x)',
        require,
      }),
    );
    assert.deepEqual(
      {result, plantedDefined: (await rootNamespace(runtime)).functions.includes('PLANTED')},
      {result: {outcome: 'TypeError', demands: [], writes: 0}, plantedDefined: false},
    );
  });
});

test('(a) the install receipt names the namespace that was written', async () => {
  await withImage(async (runtime) => {
    const caller = recordingRequire(runtime, [namespaceWrite()]);
    const receipt = await authorizedInstallCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(defun planted (x) x)',
      require: caller.require,
    });
    assert.deepEqual(
      {namespace: receipt.namespace, functions: receipt.functions, demands: caller.demands},
      {
        namespace: {kind: 'ref', imageId: IMAGE, objectId: COMMON_LISP_NAMESPACE_ID},
        functions: ['PLANTED'],
        demands: [namespaceWrite()],
      },
    );
  });
});

test('(b) new definitions need the namespace write alone; every redefinition is demanded, in canonical order, before anything is written', async () => {
  await withImage(async (runtime) => {
    const source = `
      (defmacro planted-macro (x) x)
      (defstruct planted-struct a)
      (defun planted (x) x)
      (defparameter *ledger* 11)
      (defun fee (x) (+ x 1000))
    `;
    const install = (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require});
    const variableWrite = definitionWrite(COMMON_LISP_DEFINITION_KIND.VARIABLE, '*ledger*');

    // The function grant is held and demanded first; the variable grant is missing.
    const refused = await attempt(runtime, [namespaceWrite(), functionWrite('fee')], install);
    const afterRefusal = await rootNamespace(runtime);
    assert.deepEqual(
      {
        refused,
        rootFee: await integerOf(runtime, '(fee 1)'),
        ledger: await integerOf(runtime, '*ledger*'),
        planted: afterRefusal.functions.includes('PLANTED'),
        plantedMacro: afterRefusal.macros.includes('PLANTED-MACRO'),
        plantedStruct: afterRefusal.structs.includes('PLANTED-STRUCT'),
      },
      {
        refused: {
          outcome: 'AuthorityError',
          demands: [namespaceWrite(), functionWrite('fee'), variableWrite],
          writes: 0,
        },
        rootFee: 2,
        ledger: 10,
        planted: false,
        plantedMacro: false,
        plantedStruct: false,
      },
    );

    const granted = await attempt(runtime, [namespaceWrite(), functionWrite('fee'), variableWrite], install);
    const afterInstall = await rootNamespace(runtime);
    assert.deepEqual(
      {
        outcome: granted.outcome,
        demands: granted.demands,
        wrote: granted.writes > 0,
        rootFee: await integerOf(runtime, '(fee 1)'),
        ledger: await integerOf(runtime, '*ledger*'),
        planted: afterInstall.functions.includes('PLANTED'),
        plantedMacro: afterInstall.macros.includes('PLANTED-MACRO'),
        plantedStruct: afterInstall.structs.includes('PLANTED-STRUCT'),
      },
      {
        outcome: 'completed',
        demands: [namespaceWrite(), functionWrite('fee'), variableWrite],
        wrote: true,
        rootFee: 1001,
        ledger: 11,
        planted: true,
        plantedMacro: true,
        plantedStruct: true,
      },
    );

    // Only new definitions: the namespace write is the whole demand set.
    const fresh = await attempt(runtime, [namespaceWrite()], (require) => authorizedInstallCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(defun planted-again (x) x) (defparameter *planted* 1)',
      require,
    }));
    assert.deepEqual(
      {outcome: fresh.outcome, demands: fresh.demands},
      {outcome: 'completed', demands: [namespaceWrite()]},
    );
  });
});

test('(b) a definition that lands on another definition\'s namespace entry needs that definition\'s grant', async () => {
  await withImage(async (runtime) => {
    // Each program defines something new by name and kind, yet rebinds the entry an existing
    // function holds. Every one is refused, so one image serves all four.
    const cases = [
      ['a variable over a function', '(defparameter fee 5)', functionWrite('fee')],
      ['a struct accessor over a function', '(defstruct (holder (:conc-name nil)) fee)', functionWrite('fee')],
      ['a generic function over a function', '(defgeneric fee (x))', functionWrite('fee')],
      ['a package DEFVAR over a function', '(in-package :vault) (defvar fee)', functionWrite('vault::fee')],
    ];
    const observed = [];
    for (const [label, source] of cases) {
      const result = await attempt(runtime, [namespaceWrite()], (require) => authorizedInstallCommonLispProgram({
        runtime,
        imageId: IMAGE,
        source,
        require,
      }));
      observed.push([label, result]);
    }
    assert.deepEqual(
      {
        observed,
        rootFee: await integerOf(runtime, '(fee 1)'),
        vaultFee: await integerOf(runtime, '(vault::fee 1)'),
      },
      {
        observed: cases.map(([label, , demand]) => [
          label,
          {outcome: 'AuthorityError', demands: [namespaceWrite(), demand], writes: 0},
        ]),
        rootFee: 2,
        vaultFee: 8,
      },
    );
  });
});

test('(b) reinstalling a struct needs its own grant, not one per accessor it already generates; a new colliding accessor needs the other definition\'s grant', async () => {
  await withImage(async (runtime) => {
    await installCommonLispProgram({runtime, imageId: IMAGE, source: '(defstruct point x y)'});
    const structWrite = definitionWrite(COMMON_LISP_DEFINITION_KIND.STRUCT, 'point');
    const grants = [namespaceWrite(), structWrite];

    const reinstalled = await attempt(runtime, grants, (require) => authorizedInstallCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(defstruct point x y z)',
      require,
    }));
    const colliding = await attempt(runtime, grants, (require) => authorizedInstallCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(defstruct (point (:conc-name nil)) fee)',
      require,
    }));
    assert.deepEqual(
      {
        reinstalled: {outcome: reinstalled.outcome, demands: reinstalled.demands},
        colliding,
        pointZ: await integerOf(runtime, '(point-z (make-point :x 1 :y 2 :z 3))'),
        rootFee: await integerOf(runtime, '(fee 1)'),
      },
      {
        reinstalled: {outcome: 'completed', demands: [namespaceWrite(), structWrite]},
        colliding: {
          outcome: 'AuthorityError',
          demands: [namespaceWrite(), functionWrite('fee')],
          writes: 0,
        },
        pointZ: 3,
        rootFee: 2,
      },
    );
  });
});

test('(b) a system component does not redefine an existing function under the namespace and system grants', async () => {
  await withImage(async (runtime) => {
    const systemWrite = definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, 'intruder');
    const result = await attempt(runtime, [namespaceWrite(), systemWrite], (require) => authorizedInstallCommonLispSystem({
      runtime,
      imageId: IMAGE,
      asdSource: '(defsystem :intruder :components ((:file "a")))',
      files: {'a.lisp': '(defun planted (x) x) (defun fee (x) (+ x 1000))'},
      require,
    }));
    assert.deepEqual(
      {
        result,
        rootFee: await integerOf(runtime, '(fee 1)'),
        plantedDefined: (await rootNamespace(runtime)).functions.includes('PLANTED'),
        systemDefined: await systemDefined(runtime, 'intruder'),
      },
      {
        result: {
          outcome: 'AuthorityError',
          demands: [namespaceWrite(), systemWrite, functionWrite('fee')],
          writes: 0,
        },
        rootFee: 2,
        plantedDefined: false,
        systemDefined: false,
      },
    );
  });
});

test('(d) replace names the definition the source defines after package resolution, in both directions', async () => {
  await withImage(async (runtime) => {
    const replace = (name, source) => (require) => authorizedReplaceCommonLispDefinition({
      runtime,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
      name,
      source,
      require,
    });
    const vaultGrants = [namespaceWrite(), functionWrite('vault::fee')];

    // The grant is on VAULT::FEE; the source defines the root FEE.
    const reversed = await attempt(runtime, vaultGrants, replace('vault::fee', '(defun fee (x) (+ x 1000))'));
    const afterReversed = {
      rootFee: await integerOf(runtime, '(fee 1)'),
      vaultFee: await integerOf(runtime, '(vault::fee 1)'),
    };
    // The same grant replaces exactly VAULT::FEE.
    const qualified = await attempt(runtime, vaultGrants, replace('vault::fee', '(defun vault::fee (x) (+ x 1000))'));
    const afterQualified = {
      rootFee: await integerOf(runtime, '(fee 1)'),
      vaultFee: await integerOf(runtime, '(vault::fee 1)'),
    };
    // CL-USER::FEE resolves to the root FEE, so a grant on FEE covers it.
    const resolved = await attempt(
      runtime,
      [namespaceWrite(), functionWrite('fee')],
      replace('fee', '(defun cl-user::fee (x) (+ x 500))'),
    );
    assert.deepEqual(
      {
        reversed,
        afterReversed,
        qualified: {outcome: qualified.outcome, demands: qualified.demands},
        afterQualified,
        resolved: {outcome: resolved.outcome, demands: resolved.demands},
        rootFee: await integerOf(runtime, '(fee 1)'),
      },
      {
        reversed: {
          outcome: 'SyntaxError',
          demands: [namespaceWrite(), functionWrite('vault::fee')],
          writes: 0,
        },
        afterReversed: {rootFee: 2, vaultFee: 8},
        qualified: {
          outcome: 'completed',
          demands: [namespaceWrite(), functionWrite('vault::fee')],
        },
        afterQualified: {rootFee: 2, vaultFee: 1001},
        resolved: {
          outcome: 'completed',
          demands: [namespaceWrite(), functionWrite('fee')],
        },
        rootFee: 501,
      },
    );
  });
});

test('(d) holding both grants does not let a replace of one definition redefine the other', async () => {
  await withImage(async (runtime) => {
    // Every demand the mismatched replace could make is granted, so only the comparison of the
    // named definition with the one the source defines can refuse it.
    const bothGrants = [namespaceWrite(), functionWrite('fee'), functionWrite('vault::fee')];
    const replace = (name, source) => (require) => authorizedReplaceCommonLispDefinition({
      runtime,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
      name,
      source,
      require,
    });
    const rootNamed = await attempt(runtime, bothGrants, replace('fee', '(defun vault::fee (x) (+ x 1000))'));
    const vaultNamed = await attempt(runtime, bothGrants, replace('vault::fee', '(defun fee (x) (+ x 1000))'));
    assert.deepEqual(
      {
        rootNamed,
        vaultNamed,
        rootFee: await integerOf(runtime, '(fee 1)'),
        vaultFee: await integerOf(runtime, '(vault::fee 1)'),
      },
      {
        rootNamed: {outcome: 'SyntaxError', demands: [namespaceWrite(), functionWrite('fee')], writes: 0},
        vaultNamed: {outcome: 'SyntaxError', demands: [namespaceWrite(), functionWrite('vault::fee')], writes: 0},
        rootFee: 2,
        vaultFee: 8,
      },
    );
  });
});
