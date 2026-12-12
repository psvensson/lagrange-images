import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {
  COMMON_LISP_DEFINITION_KIND,
  COMMON_LISP_DEFINITION_WRITE_OPERATION,
  COMMON_LISP_NAMESPACE_ID,
  COMMON_LISP_PROGRAM_EXECUTE_OPERATION,
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  authorizedDescribeCommonLispDefinition,
  authorizedDescribeCommonLispNamespace,
  authorizedInstallCommonLispProgram,
  authorizedInstallCommonLispSystem,
  authorizedReplaceCommonLispDefinition,
  commonLispDefinitionResource,
  commonLispProgramResource,
  createRuntime,
  evaluateCommonLispSource,
  installCommonLispProgram,
  objectResource,
  readCommonLispSource,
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
// The execute grant names the exact program text, in the Common Lisp namespace of this Image.
const programExecute = (source) => ({
  operation: COMMON_LISP_PROGRAM_EXECUTE_OPERATION,
  resource: commonLispProgramResource(IMAGE, source),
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

test('(c) the execute grant admits the init form, which then runs once; it is demanded before anything is written', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const source = '(defparameter *probe* (progn (setf *ledger* (fee 665)) 42))';
    const install = (require) => authorizedInstallCommonLispProgram({runtime: spy.runtime, imageId: IMAGE, source, require});

    const refused = await attempt(runtime, [namespaceWrite()], install);
    const afterRefusal = {executions: spy.executions, ledger: await integerOf(runtime, '*ledger*')};
    const granted = await attempt(runtime, [namespaceWrite(), programExecute(source)], install);
    assert.deepEqual(
      {
        refused,
        afterRefusal,
        granted: {outcome: granted.outcome, demands: granted.demands},
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
        probe: await integerOf(runtime, '*probe*'),
      },
      {
        refused: {outcome: 'AuthorityError', demands: [namespaceWrite(), programExecute(source)], writes: 0},
        afterRefusal: {executions: 0, ledger: 10},
        granted: {outcome: 'completed', demands: [namespaceWrite(), programExecute(source)]},
        executions: 1,
        ledger: 666,
        probe: 42,
      },
    );
  });
});

test('(c) literal init forms run nothing and need no execute grant', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const result = await attempt(runtime, [namespaceWrite()], (require) => authorizedInstallCommonLispProgram({
      runtime: spy.runtime,
      imageId: IMAGE,
      source: `
        (defparameter *count* 42)
        (defparameter *label* "label")
        (defparameter *flag* t)
        (defvar *empty* nil)
        (defstruct literal-struct (a 0) (b "b") (c :kw) (d 'sym) (e nil) (f t))
        (defclass literal-class () ((a :initform 0) (b :initform :kw)))
      `,
      require,
    }));
    assert.deepEqual(
      {
        outcome: result.outcome,
        demands: result.demands,
        executions: spy.executions,
        count: await integerOf(runtime, '*count*'),
        structDefault: await integerOf(runtime, '(literal-struct-a (make-literal-struct))'),
      },
      {outcome: 'completed', demands: [namespaceWrite()], executions: 0, count: 42, structDefault: 0},
    );
  });
});

test('(c) a struct slot default or class initform that runs code needs the execute grant', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const cases = [
      ['defstruct slot default', '(defstruct probe-struct (slot (setf *ledger* 666)))'],
      ['defclass initform', '(defclass probe-class () ((slot :initform (setf *ledger* 666))))'],
    ];
    const observed = [];
    for (const [label, source] of cases) {
      observed.push([label, await attempt(runtime, [namespaceWrite()], (require) => authorizedInstallCommonLispProgram({
        runtime: spy.runtime,
        imageId: IMAGE,
        source,
        require,
      }))]);
    }
    assert.deepEqual(
      {
        observed,
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
        structs: (await rootNamespace(runtime)).structs,
      },
      {
        observed: cases.map(([label, source]) => [
          label,
          {outcome: 'AuthorityError', demands: [namespaceWrite(), programExecute(source)], writes: 0},
        ]),
        executions: 0,
        ledger: 10,
        structs: [],
      },
    );
  });
});

test('(c) a system component\'s top-level expression needs the execute grant, demanded before the component is installed', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const systemWrite = definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, 'probe-system');
    // The program admitted is the component: its own text, not the system definition.
    const component = '(defun planted (x) x) (setf *ledger* (fee 665))';
    const install = (require) => authorizedInstallCommonLispSystem({
      runtime: spy.runtime,
      imageId: IMAGE,
      asdSource: '(defsystem :probe-system :components ((:file "a")))',
      files: {'a.lisp': component},
      require,
    });

    const refused = await attempt(runtime, [namespaceWrite(), systemWrite], install);
    const afterRefusal = {
      executions: spy.executions,
      ledger: await integerOf(runtime, '*ledger*'),
      plantedDefined: (await rootNamespace(runtime)).functions.includes('PLANTED'),
      systemDefined: await systemDefined(runtime, 'probe-system'),
    };
    const granted = await attempt(runtime, [namespaceWrite(), systemWrite, programExecute(component)], install);
    assert.deepEqual(
      {
        refused,
        afterRefusal,
        granted: {outcome: granted.outcome, demands: granted.demands},
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
        systemDefined: await systemDefined(runtime, 'probe-system'),
      },
      {
        refused: {
          outcome: 'AuthorityError',
          demands: [namespaceWrite(), systemWrite, programExecute(component)],
          writes: 0,
        },
        afterRefusal: {executions: 0, ledger: 10, plantedDefined: false, systemDefined: false},
        granted: {outcome: 'completed', demands: [namespaceWrite(), systemWrite, programExecute(component)]},
        executions: 1,
        ledger: 666,
        systemDefined: true,
      },
    );
  });
});

test('(c) replacing a variable with an init form that runs code needs the execute grant as well as the definition grant', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const variableWrite = definitionWrite(COMMON_LISP_DEFINITION_KIND.VARIABLE, '*ledger*');
    const source = '(defparameter *ledger* (fee 665))';
    const replace = (require) => authorizedReplaceCommonLispDefinition({
      runtime: spy.runtime,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.VARIABLE,
      name: '*ledger*',
      source,
      require,
    });

    const refused = await attempt(runtime, [namespaceWrite(), variableWrite], replace);
    const afterRefusal = {executions: spy.executions, ledger: await integerOf(runtime, '*ledger*')};
    const granted = await attempt(runtime, [namespaceWrite(), variableWrite, programExecute(source)], replace);
    assert.deepEqual(
      {
        refused,
        afterRefusal,
        granted: {outcome: granted.outcome, demands: granted.demands},
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
      },
      {
        refused: {
          outcome: 'AuthorityError',
          demands: [namespaceWrite(), variableWrite, programExecute(source)],
          writes: 0,
        },
        afterRefusal: {executions: 0, ledger: 10},
        granted: {outcome: 'completed', demands: [namespaceWrite(), variableWrite, programExecute(source)]},
        executions: 1,
        ledger: 666,
      },
    );
  });
});

test('(c) without a runtime that can execute, an install runs nothing and demands no execute grant', async () => {
  await withImage(async (runtime) => {
    const result = await attempt(runtime, [namespaceWrite()], (require) => authorizedInstallCommonLispProgram({
      images: runtime.images,
      compilation: runtime.compilation,
      imageId: IMAGE,
      source: '(defparameter *probe* (progn (setf *ledger* (fee 665)) 42))',
      require,
    }));
    assert.deepEqual(
      {
        outcome: result.outcome,
        demands: result.demands,
        ledger: await integerOf(runtime, '*ledger*'),
        probeDefined: (await rootNamespace(runtime)).variables.includes('*PROBE*'),
      },
      {outcome: 'completed', demands: [namespaceWrite()], ledger: 10, probeDefined: true},
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Execution authority (ADR 0111 decision 5): the resource, who supplies it, and when it is asked.

test('(c) the execute resource names one program text in one namespace of one Image', async () => {
  const source = '(defparameter *probe* (progn (setf *ledger* (fee 665)) 42))';
  const decode = (resource) => resource.split('.').map((part) => Buffer.from(part, 'base64url').toString('utf8'));
  assert.deepEqual(
    {
      parts: decode(commonLispProgramResource(IMAGE, source)),
      distinct: new Set([
        commonLispProgramResource(IMAGE, source),
        // A different text is a different program, even when it reads to the same forms.
        commonLispProgramResource(IMAGE, `${source} `),
        commonLispProgramResource(IMAGE, source.toUpperCase()),
        commonLispProgramResource('other', source),
        commonLispProgramResource(IMAGE, source, {namespaceId: UNRELATED_OBJECT}),
        // Parts that a plain concatenation would run together.
        commonLispProgramResource('a.b', source, {namespaceId: 'c'}),
        commonLispProgramResource('a', source, {namespaceId: 'b.c'}),
      ]).size,
    },
    {
      parts: [
        IMAGE,
        COMMON_LISP_NAMESPACE_ID,
        `sha256:${createHash('sha256').update(source, 'utf8').digest('hex')}`,
      ],
      distinct: 7,
    },
  );

  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const install = (require) => authorizedInstallCommonLispProgram({runtime: spy.runtime, imageId: IMAGE, source, require});
    const execute = (resource) => ({operation: COMMON_LISP_PROGRAM_EXECUTE_OPERATION, resource});
    // Each of these is an execute grant; none of them names this program in this namespace.
    const strangers = [
      ['another program text', execute(commonLispProgramResource(IMAGE, `${source} `))],
      ['another Image', execute(commonLispProgramResource('other', source))],
      ['another namespace', execute(commonLispProgramResource(IMAGE, source, {namespaceId: UNRELATED_OBJECT}))],
      ['the namespace object', execute(objectResource(IMAGE, COMMON_LISP_NAMESPACE_ID))],
    ];
    const observed = [];
    for (const [label, grant] of strangers) {
      observed.push([label, await attempt(runtime, [namespaceWrite(), grant], install)]);
    }
    assert.deepEqual(
      {observed, executions: spy.executions, ledger: await integerOf(runtime, '*ledger*')},
      {
        observed: strangers.map(([label]) => [
          label,
          {outcome: 'AuthorityError', demands: [namespaceWrite(), programExecute(source)], writes: 0},
        ]),
        executions: 0,
        ledger: 10,
      },
    );
  });
});

test('(c) only the execute grant supplies execution authority: every read and write grant together is refused before anything is evaluated', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const source = '(defparameter *probe* (progn (setf *ledger* (fee 665)) 42))';
    // Read and write on the namespace, and a write grant of every kind on every name in sight.
    const everythingButExecute = [
      namespaceWrite(),
      namespaceRead(),
      namespaceWrite(UNRELATED_OBJECT),
      ...Object.values(COMMON_LISP_DEFINITION_KIND).flatMap(
        (kind) => ['*probe*', '*ledger*', 'fee', 'vault::fee'].map((name) => definitionWrite(kind, name)),
      ),
    ];
    const result = await attempt(runtime, everythingButExecute, (require) => authorizedInstallCommonLispProgram({
      runtime: spy.runtime,
      imageId: IMAGE,
      source,
      require,
    }));
    assert.deepEqual(
      {
        result,
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
        probeDefined: (await rootNamespace(runtime)).variables.includes('*PROBE*'),
      },
      {
        result: {outcome: 'AuthorityError', demands: [namespaceWrite(), programExecute(source)], writes: 0},
        executions: 0,
        ledger: 10,
        probeDefined: false,
      },
    );
  });
});

test('(c) execution and definition write are separate requirements: neither grant admits the other', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    // Redefines FEE, and runs an init form.
    const source = '(defun fee (x) (+ x 1000)) (defparameter *probe* (progn (setf *ledger* (fee 665)) 42))';
    const install = (require) => authorizedInstallCommonLispProgram({runtime: spy.runtime, imageId: IMAGE, source, require});
    const untouched = async () => ({
      executions: spy.executions,
      ledger: await integerOf(runtime, '*ledger*'),
      rootFee: await integerOf(runtime, '(fee 1)'),
    });

    const executeOnly = await attempt(runtime, [namespaceWrite(), programExecute(source)], install);
    const afterExecuteOnly = await untouched();
    const writeOnly = await attempt(runtime, [namespaceWrite(), functionWrite('fee')], install);
    const afterWriteOnly = await untouched();
    const both = await attempt(runtime, [namespaceWrite(), programExecute(source), functionWrite('fee')], install);
    assert.deepEqual(
      {
        executeOnly,
        afterExecuteOnly,
        writeOnly,
        afterWriteOnly,
        both: {outcome: both.outcome, demands: both.demands},
        after: await untouched(),
      },
      {
        executeOnly: {
          outcome: 'AuthorityError',
          demands: [namespaceWrite(), programExecute(source), functionWrite('fee')],
          writes: 0,
        },
        afterExecuteOnly: {executions: 0, ledger: 10, rootFee: 2},
        writeOnly: {outcome: 'AuthorityError', demands: [namespaceWrite(), programExecute(source)], writes: 0},
        afterWriteOnly: {executions: 0, ledger: 10, rootFee: 2},
        both: {outcome: 'completed', demands: [namespaceWrite(), programExecute(source), functionWrite('fee')]},
        after: {executions: 1, ledger: 1665, rootFee: 1001},
      },
    );
  });
});

test('(c) the execute demand precedes every evaluation of the program\'s code: reading, expansion and init forms', async () => {
  await withImage(async (runtime) => {
    // Trusted setup: a macro that is already in the image.
    await installCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(defmacro installed-twice (x) (list (quote +) x x))',
    });
    const spy = spiedRuntime(runtime);
    const twice = (name) => `(defmacro ${name} (x) (list (quote +) x x))`;
    // [what is evaluated, source, demands made before the execute demand, outcome once it is granted]
    const cases = [
      // The host-side expander cannot reach the image, so what a macro body can show is that it ran:
      // this one fails, which is visible only once the body is evaluated.
      [
        'a macro body, called at top level',
        '(defmacro boom () (no-such-expansion-function)) (boom)',
        [namespaceWrite()],
        'SyntaxError',
      ],
      [
        'a macro body, called in a function body',
        `${twice('twice-a')} (defun in-function (y) (twice-a y))`,
        [namespaceWrite()],
        'completed',
      ],
      [
        'a macro body, called in a method body',
        `${twice('twice-b')} (defstruct shape (side 0)) (defgeneric area (s)) (defmethod area ((s shape)) (twice-b 3))`,
        [namespaceWrite()],
        'completed',
      ],
      [
        'a macro body, called in a variable init form',
        `${twice('twice-c')} (defparameter *twice* (twice-c 2))`,
        [namespaceWrite()],
        'completed',
      ],
      [
        'a macro body, called in a slot default',
        `${twice('twice-d')} (defstruct slotted (x (twice-d 2)))`,
        [namespaceWrite()],
        'completed',
      ],
      [
        'the body of a macro already in the image',
        '(defun in-installed (y) (installed-twice y))',
        [namespaceWrite()],
        'completed',
      ],
      [
        'a long-form defsetf body',
        '(defun cell-value (c) (car c)) (defun set-cell-value (c v) (rplaca c v)) '
        + '(defsetf cell-value (c) (v) (list (quote set-cell-value) c v)) (defun store (c) (setf (cell-value c) 5))',
        [namespaceWrite()],
        'completed',
      ],
      [
        'a long-form defsetf body, in a top-level form',
        '(defun slot-value-of (c) (car c)) (defun set-slot-value-of (c v) (rplaca c v)) '
        + '(defsetf slot-value-of (c) (v) (list (quote set-slot-value-of) c v)) (setf (slot-value-of *ledger*) 5)',
        [namespaceWrite()],
        'completed',
      ],
      // The handler runs while the source is read, which is before the seam's first write demand.
      [
        'a reader-macro handler',
        '(set-macro-character #\\! (lambda (stream ch) (declare (ignore ch)) (list (quote not) (read stream t nil t)))) '
        + '(defun negate (x) !x)',
        [],
        'completed',
      ],
      [
        'an init form',
        '(defparameter *bumped* (setf *ledger* (+ *ledger* 1)))',
        [namespaceWrite()],
        'completed',
      ],
    ];
    const install = (source) => (require) => authorizedInstallCommonLispProgram({
      runtime: spy.runtime,
      imageId: IMAGE,
      source,
      require,
    });

    const namespaceBefore = await rootNamespace(runtime);
    const refused = [];
    for (const [label, source] of cases) {
      refused.push([label, await attempt(runtime, [namespaceWrite()], install(source))]);
    }
    assert.deepEqual(
      {
        refused,
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
        namespace: await rootNamespace(runtime),
      },
      {
        refused: cases.map(([label, source, before]) => [
          label,
          {outcome: 'AuthorityError', demands: [...before, programExecute(source)], writes: 0},
        ]),
        executions: 0,
        ledger: 10,
        namespace: namespaceBefore,
      },
    );

    // The same programs with the execute grant: the evaluation happens, after the demand.
    const granted = [];
    for (const [label, source] of cases) {
      const result = await attempt(runtime, [namespaceWrite(), programExecute(source)], install(source));
      granted.push([label, result.outcome, result.demands.slice(0, 2)]);
    }
    assert.deepEqual(
      {granted, ledger: await integerOf(runtime, '*ledger*'), doubled: await integerOf(runtime, '(in-function 21)')},
      {
        granted: cases.map(([label, source, before, outcome]) => [
          label,
          outcome,
          before.length === 0
            ? [programExecute(source), namespaceWrite()]
            : [namespaceWrite(), programExecute(source)],
        ]),
        ledger: 11,
        doubled: 42,
      },
    );
  });
});

test('(c) forms that reach the seam already read cannot be admitted for evaluation; forms that evaluate nothing install', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const text = '(defparameter *probe* (progn (setf *ledger* (fee 665)) 42))';
    const install = (source) => (require) => authorizedInstallCommonLispProgram({
      runtime: spy.runtime,
      imageId: IMAGE,
      source,
      require,
    });
    // The grant names the text; what arrives is forms, which have no text to name.
    const evaluating = await attempt(
      runtime,
      [namespaceWrite(), programExecute(text)],
      install(readCommonLispSource(text)),
    );
    const plain = await attempt(runtime, [namespaceWrite()], install(readCommonLispSource('(defun planted (x) x)')));
    assert.deepEqual(
      {
        evaluating,
        plain: {outcome: plain.outcome, demands: plain.demands},
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
        probeDefined: (await rootNamespace(runtime)).variables.includes('*PROBE*'),
        plantedDefined: (await rootNamespace(runtime)).functions.includes('PLANTED'),
      },
      {
        evaluating: {outcome: 'TypeError', demands: [namespaceWrite()], writes: 0},
        plain: {outcome: 'completed', demands: [namespaceWrite()]},
        executions: 0,
        ledger: 10,
        probeDefined: false,
        plantedDefined: true,
      },
    );
  });
});

test('(c) each system component is admitted on its own text', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const systemWrite = definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, 'two-files');
    const first = '(defun planted-first (x) x) (setf *ledger* (+ *ledger* 1))';
    const second = '(defun planted-second (x) x) (setf *ledger* (+ *ledger* 100))';
    // The grant for the first component's text does not admit the second.
    const result = await attempt(
      runtime,
      [namespaceWrite(), systemWrite, programExecute(first)],
      (require) => authorizedInstallCommonLispSystem({
        runtime: spy.runtime,
        imageId: IMAGE,
        asdSource: '(defsystem :two-files :serial t :components ((:file "first") (:file "second")))',
        files: {'first.lisp': first, 'second.lisp': second},
        require,
      }),
    );
    assert.deepEqual(
      {
        outcome: result.outcome,
        demands: result.demands,
        secondRan: (await integerOf(runtime, '*ledger*')) >= 100,
        secondDefined: (await rootNamespace(runtime)).functions.includes('PLANTED-SECOND'),
        systemDefined: await systemDefined(runtime, 'two-files'),
      },
      {
        outcome: 'AuthorityError',
        demands: [namespaceWrite(), systemWrite, programExecute(first), programExecute(second)],
        secondRan: false,
        secondDefined: false,
        systemDefined: false,
      },
    );
  });
});

test('(c) a program install does not run the program\'s top-level expressions and demands nothing for them', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    const result = await attempt(runtime, [namespaceWrite()], (require) => authorizedInstallCommonLispProgram({
      runtime: spy.runtime,
      imageId: IMAGE,
      source: '(setf *ledger* 666) (defun planted (x) x)',
      require,
    }));
    assert.deepEqual(
      {
        outcome: result.outcome,
        demands: result.demands,
        executions: spy.executions,
        ledger: await integerOf(runtime, '*ledger*'),
      },
      {outcome: 'completed', demands: [namespaceWrite()], executions: 0, ledger: 10},
    );
  });
});

test('(c) a system component read with a reader macro already in the image needs the execute grant before anything is written', async () => {
  await withImage(async (runtime) => {
    // Trusted setup: the image reads `!form` as `(not form)`. The owner reads a component's text
    // with the image's readtable, so reading this component runs that handler.
    await installCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(set-macro-character #\\! (lambda (stream ch) (declare (ignore ch)) (list (quote not) (read stream t nil t))))',
    });
    const systemWrite = definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, 'reads-bang');
    const component = '(defun negate (x) !x)';
    const install = (require) => authorizedInstallCommonLispSystem({
      runtime,
      imageId: IMAGE,
      asdSource: '(defsystem :reads-bang :components ((:file "a")))',
      files: {'a.lisp': component},
      require,
    });

    const refused = await attempt(runtime, [namespaceWrite(), systemWrite], install);
    const negateDefinedAfterRefusal = (await rootNamespace(runtime)).functions.includes('NEGATE');
    const granted = await attempt(runtime, [namespaceWrite(), systemWrite, programExecute(component)], install);
    assert.deepEqual(
      {
        refused,
        negateDefinedAfterRefusal,
        granted: {outcome: granted.outcome, demands: granted.demands},
        systemDefined: await systemDefined(runtime, 'reads-bang'),
      },
      {
        refused: {
          outcome: 'AuthorityError',
          demands: [namespaceWrite(), systemWrite, programExecute(component)],
          writes: 0,
        },
        negateDefinedAfterRefusal: false,
        granted: {outcome: 'completed', demands: [namespaceWrite(), systemWrite, programExecute(component)]},
        systemDefined: true,
      },
    );
  });
});
