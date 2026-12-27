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
  authorizedInstallCommonLispSystemFromArtifact,
  authorizedReplaceCommonLispDefinition,
  commonLispDefinitionResource,
  commonLispProgramResource,
  createRuntime,
  ensureClassFromDeclaration,
  evaluateCommonLispSource,
  findSmalltalkKernel,
  installCommonLispProgram,
  installCommonLispSystem,
  integerValue,
  objectRef,
  objectResource,
  readCommonLispSource,
} from '../src/runtime.js';
import {
  GLOBAL_BINDING_CLASS_ID,
  GLOBAL_BINDING_SHAPE_ID,
  GLOBAL_BINDING_VALUE_SLOT,
  findNamespace,
  publishGlobal,
  removeGlobal,
} from '../src/language/smalltalk-globals.js';
import {commonLispFunctionBindingId, commonLispVariableBindingId} from '../src/language/common-lisp.js';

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
// A new struct or class gets a backing Smalltalk class; the seam demands the read of that id.
const classRead = (className) => ({
  operation: OBJECT_READ_OPERATION,
  resource: objectResource(IMAGE, `smalltalk/class/${className}`),
});
// The seams read the namespace to plan and write it to apply: they demand both, read first.
const namespaceAccess = () => [namespaceRead(), namespaceWrite()];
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
    appendAfter: counted(tx, 'appendAfter'),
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

    const writer = recordingRequire(runtime, [...namespaceAccess(), functionWrite('fee')]);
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
    const caller = recordingRequire(runtime, [...namespaceAccess()]);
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
    const caller = recordingRequire(runtime, [...namespaceAccess()]);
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
    const caller = recordingRequire(runtime, [...namespaceAccess(), functionWrite('fee')]);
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
    const caller = recordingRequire(runtime, [...namespaceAccess()]);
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
        demands: [...namespaceAccess()],
      },
    );
  });
});

test('(b) new definitions need the namespace grants and, for a struct, the read of its new backing class; every redefinition is demanded, in canonical order, before anything is written', async () => {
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
    const refused = await attempt(runtime, [...namespaceAccess(), functionWrite('fee')], install);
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
          demands: [...namespaceAccess(), functionWrite('fee'), variableWrite],
          writes: 0,
        },
        rootFee: 2,
        ledger: 10,
        planted: false,
        plantedMacro: false,
        plantedStruct: false,
      },
    );

    const structClass = classRead('PlantedStruct');
    const granted = await attempt(runtime, [...namespaceAccess(), functionWrite('fee'), variableWrite, structClass], install);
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
        demands: [...namespaceAccess(), functionWrite('fee'), variableWrite, structClass],
        wrote: true,
        rootFee: 1001,
        ledger: 11,
        planted: true,
        plantedMacro: true,
        plantedStruct: true,
      },
    );

    // Only new definitions: the namespace write is the whole demand set.
    const fresh = await attempt(runtime, [...namespaceAccess()], (require) => authorizedInstallCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(defun planted-again (x) x) (defparameter *planted* 1)',
      require,
    }));
    assert.deepEqual(
      {outcome: fresh.outcome, demands: fresh.demands},
      {outcome: 'completed', demands: [...namespaceAccess()]},
    );
  });
});

test('(b) a definition that lands on another definition\'s namespace entry needs that definition\'s grant', async () => {
  await withImage(async (runtime) => {
    // Each program defines something new by name and kind, yet rebinds the entry an existing
    // function holds. Every one is refused, so one image serves them all.
    const cases = [
      ['a variable over a function', '(defparameter fee 5)', functionWrite('fee')],
      ['a struct accessor over a function', '(defstruct (holder (:conc-name nil)) fee)', functionWrite('fee')],
      ['a generic function over a function', '(defgeneric fee (x))', functionWrite('fee')],
      ['a class accessor over a function', '(defclass holder-class () ((x :accessor fee)))', functionWrite('fee')],
      ['a package DEFVAR over a function', '(in-package :vault) (defvar fee)', functionWrite('vault::fee')],
    ];
    const observed = [];
    for (const [label, source] of cases) {
      const result = await attempt(runtime, [...namespaceAccess()], (require) => authorizedInstallCommonLispProgram({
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
          {outcome: 'AuthorityError', demands: [...namespaceAccess(), demand], writes: 0},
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
    const grants = [...namespaceAccess(), structWrite];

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
        reinstalled: {outcome: 'completed', demands: [...namespaceAccess(), structWrite]},
        colliding: {
          outcome: 'AuthorityError',
          demands: [...namespaceAccess(), functionWrite('fee')],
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
    const result = await attempt(runtime, [...namespaceAccess(), systemWrite], (require) => authorizedInstallCommonLispSystem({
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
          demands: [...namespaceAccess(), systemWrite, functionWrite('fee')],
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
    const vaultGrants = [...namespaceAccess(), functionWrite('vault::fee')];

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
      [...namespaceAccess(), functionWrite('fee')],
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
          demands: [...namespaceAccess(), functionWrite('vault::fee')],
          writes: 0,
        },
        afterReversed: {rootFee: 2, vaultFee: 8},
        qualified: {
          outcome: 'completed',
          demands: [...namespaceAccess(), functionWrite('vault::fee')],
        },
        afterQualified: {rootFee: 2, vaultFee: 1001},
        resolved: {
          outcome: 'completed',
          demands: [...namespaceAccess(), functionWrite('fee')],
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
    const bothGrants = [...namespaceAccess(), functionWrite('fee'), functionWrite('vault::fee')];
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
        rootNamed: {outcome: 'SyntaxError', demands: [...namespaceAccess(), functionWrite('fee')], writes: 0},
        vaultNamed: {outcome: 'SyntaxError', demands: [...namespaceAccess(), functionWrite('vault::fee')], writes: 0},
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

    const refused = await attempt(runtime, [...namespaceAccess()], install);
    const afterRefusal = {executions: spy.executions, ledger: await integerOf(runtime, '*ledger*')};
    const granted = await attempt(runtime, [...namespaceAccess(), programExecute(source)], install);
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
        refused: {outcome: 'AuthorityError', demands: [...namespaceAccess(), programExecute(source)], writes: 0},
        afterRefusal: {executions: 0, ledger: 10},
        granted: {outcome: 'completed', demands: [...namespaceAccess(), programExecute(source)]},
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
    const classReads = [classRead('LiteralClass'), classRead('LiteralStruct')];
    const result = await attempt(runtime, [...namespaceAccess(), ...classReads], (require) => authorizedInstallCommonLispProgram({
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
      {outcome: 'completed', demands: [...namespaceAccess(), ...classReads], executions: 0, count: 42, structDefault: 0},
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
      observed.push([label, await attempt(runtime, [...namespaceAccess()], (require) => authorizedInstallCommonLispProgram({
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
          {outcome: 'AuthorityError', demands: [...namespaceAccess(), programExecute(source)], writes: 0},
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

    const refused = await attempt(runtime, [...namespaceAccess(), systemWrite], install);
    const afterRefusal = {
      executions: spy.executions,
      ledger: await integerOf(runtime, '*ledger*'),
      plantedDefined: (await rootNamespace(runtime)).functions.includes('PLANTED'),
      systemDefined: await systemDefined(runtime, 'probe-system'),
    };
    const granted = await attempt(runtime, [...namespaceAccess(), systemWrite, programExecute(component)], install);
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
          demands: [...namespaceAccess(), systemWrite, programExecute(component)],
          writes: 0,
        },
        afterRefusal: {executions: 0, ledger: 10, plantedDefined: false, systemDefined: false},
        granted: {outcome: 'completed', demands: [...namespaceAccess(), systemWrite, programExecute(component)]},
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

    const refused = await attempt(runtime, [...namespaceAccess(), variableWrite], replace);
    const afterRefusal = {executions: spy.executions, ledger: await integerOf(runtime, '*ledger*')};
    const granted = await attempt(runtime, [...namespaceAccess(), variableWrite, programExecute(source)], replace);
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
          demands: [...namespaceAccess(), variableWrite, programExecute(source)],
          writes: 0,
        },
        afterRefusal: {executions: 0, ledger: 10},
        granted: {outcome: 'completed', demands: [...namespaceAccess(), variableWrite, programExecute(source)]},
        executions: 1,
        ledger: 666,
      },
    );
  });
});

test('(c) without a runtime that can execute, an install runs nothing and demands no execute grant', async () => {
  await withImage(async (runtime) => {
    const result = await attempt(runtime, [...namespaceAccess()], (require) => authorizedInstallCommonLispProgram({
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
      {outcome: 'completed', demands: [...namespaceAccess()], ledger: 10, probeDefined: true},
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
      observed.push([label, await attempt(runtime, [...namespaceAccess(), grant], install)]);
    }
    assert.deepEqual(
      {observed, executions: spy.executions, ledger: await integerOf(runtime, '*ledger*')},
      {
        observed: strangers.map(([label]) => [
          label,
          {outcome: 'AuthorityError', demands: [...namespaceAccess(), programExecute(source)], writes: 0},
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
      ...namespaceAccess(),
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
        result: {outcome: 'AuthorityError', demands: [...namespaceAccess(), programExecute(source)], writes: 0},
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

    const executeOnly = await attempt(runtime, [...namespaceAccess(), programExecute(source)], install);
    const afterExecuteOnly = await untouched();
    const writeOnly = await attempt(runtime, [...namespaceAccess(), functionWrite('fee')], install);
    const afterWriteOnly = await untouched();
    const both = await attempt(runtime, [...namespaceAccess(), programExecute(source), functionWrite('fee')], install);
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
          demands: [...namespaceAccess(), programExecute(source), functionWrite('fee')],
          writes: 0,
        },
        afterExecuteOnly: {executions: 0, ledger: 10, rootFee: 2},
        writeOnly: {outcome: 'AuthorityError', demands: [...namespaceAccess(), programExecute(source)], writes: 0},
        afterWriteOnly: {executions: 0, ledger: 10, rootFee: 2},
        both: {outcome: 'completed', demands: [...namespaceAccess(), programExecute(source), functionWrite('fee')]},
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
    // [what is evaluated, source, demands made before the execute demand, outcome once it is granted,
    //  what else the granted install needs]
    const cases = [
      // The host-side expander cannot reach the image, so what a macro body can show is that it ran:
      // this one fails, which is visible only once the body is evaluated.
      [
        'a macro body, called at top level',
        '(defmacro boom () (no-such-expansion-function)) (boom)',
        [...namespaceAccess()],
        'SyntaxError',
      ],
      [
        'a macro body, called in a function body',
        `${twice('twice-a')} (defun in-function (y) (twice-a y))`,
        [...namespaceAccess()],
        'completed',
      ],
      [
        'a macro body, called in a method body',
        `${twice('twice-b')} (defstruct shape (side 0)) (defgeneric area (s)) (defmethod area ((s shape)) (twice-b 3))`,
        [...namespaceAccess()],
        'completed',
        [classRead('Shape')],
      ],
      [
        'a macro body, called in a variable init form',
        `${twice('twice-c')} (defparameter *twice* (twice-c 2))`,
        [...namespaceAccess()],
        'completed',
      ],
      [
        'a macro body, called in a slot default',
        `${twice('twice-d')} (defstruct slotted (x (twice-d 2)))`,
        [...namespaceAccess()],
        'completed',
        [classRead('Slotted')],
      ],
      [
        'the body of a macro already in the image',
        '(defun in-installed (y) (installed-twice y))',
        [...namespaceAccess()],
        'completed',
      ],
      [
        'a long-form defsetf body',
        '(defun cell-value (c) (car c)) (defun set-cell-value (c v) (rplaca c v)) '
        + '(defsetf cell-value (c) (v) (list (quote set-cell-value) c v)) (defun store (c) (setf (cell-value c) 5))',
        [...namespaceAccess()],
        'completed',
      ],
      [
        'a long-form defsetf body, in a top-level form',
        '(defun slot-value-of (c) (car c)) (defun set-slot-value-of (c v) (rplaca c v)) '
        + '(defsetf slot-value-of (c) (v) (list (quote set-slot-value-of) c v)) (setf (slot-value-of *ledger*) 5)',
        [...namespaceAccess()],
        'completed',
      ],
      [
        'a long-form defsetf body that fails',
        '(defun failing-place (c) (car c)) (defsetf failing-place (c) (v) (no-such-expansion-function c v)) '
        + '(defun store-failing (c) (setf (failing-place c) 5))',
        [...namespaceAccess()],
        'SyntaxError',
      ],
      ['a reader-macro handler that fails', FAILING_READER_MACRO, [], 'SyntaxError'],
      // The handler runs while the source is read, which is before the seam's first demand.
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
        [...namespaceAccess()],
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
      refused.push([label, await attempt(runtime, [...namespaceAccess()], install(source))]);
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
    for (const [label, source, , , others = []] of cases) {
      const result = await attempt(runtime, [...namespaceAccess(), programExecute(source), ...others], install(source));
      granted.push([label, result.outcome, result.demands.slice(0, 3)]);
    }
    assert.deepEqual(
      {granted, ledger: await integerOf(runtime, '*ledger*'), doubled: await integerOf(runtime, '(in-function 21)')},
      {
        granted: cases.map(([label, source, before, outcome]) => [
          label,
          outcome,
          before.length === 0
            // A handler that fails ends the read: the seam's own demands are never reached.
            ? [programExecute(source), ...(outcome === 'completed' ? namespaceAccess() : [])]
            : [...namespaceAccess(), programExecute(source)],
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
      [...namespaceAccess(), programExecute(text)],
      install(readCommonLispSource(text)),
    );
    const plain = await attempt(runtime, [...namespaceAccess()], install(readCommonLispSource('(defun planted (x) x)')));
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
        evaluating: {outcome: 'TypeError', demands: [...namespaceAccess()], writes: 0},
        plain: {outcome: 'completed', demands: [...namespaceAccess()]},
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
      [...namespaceAccess(), systemWrite, programExecute(first)],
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
        demands: [...namespaceAccess(), systemWrite, programExecute(first), programExecute(second)],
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
    const result = await attempt(runtime, [...namespaceAccess()], (require) => authorizedInstallCommonLispProgram({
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
      {outcome: 'completed', demands: [...namespaceAccess()], executions: 0, ledger: 10},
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

    const refused = await attempt(runtime, [...namespaceAccess(), systemWrite], install);
    const negateDefinedAfterRefusal = (await rootNamespace(runtime)).functions.includes('NEGATE');
    const granted = await attempt(runtime, [...namespaceAccess(), systemWrite, programExecute(component)], install);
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
          demands: [...namespaceAccess(), systemWrite, programExecute(component)],
          writes: 0,
        },
        negateDefinedAfterRefusal: false,
        granted: {outcome: 'completed', demands: [...namespaceAccess(), systemWrite, programExecute(component)]},
        systemDefined: true,
      },
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Review of PR #418 (ADR 0111 decisions 5 to 7). Every refusal below has a control in the same
// test that shows the call otherwise reaches what the refusal protects.

// A reader macro whose handler fails when it is evaluated: the failure names the handler, so it is
// visible only once the handler body has run.
const FAILING_READER_MACRO = '(set-macro-character #\\! (lambda (s c) (zzz-handler-ran)))\n!';
const handlerRan = (error) => /ZZZ-HANDLER-RAN/.test(String(error?.message));

// Like `attempt`, keeping the error itself.
async function attemptKeepingError(runtime, grants, call) {
  let error = null;
  const result = await attempt(runtime, grants, async (require) => {
    try {
      return await call(require);
    } catch (thrown) {
      error = thrown;
      throw thrown;
    }
  });
  return {...result, error};
}

test('(c) a reader-macro handler in replacement text or in a system definition is not evaluated without admission', async () => {
  await withImage(async (runtime) => {
    const replaceSource = `${FAILING_READER_MACRO} (defun fee (x) x)`;
    const replace = (require) => authorizedReplaceCommonLispDefinition({
      runtime,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
      name: 'fee',
      source: replaceSource,
      require,
    });
    const systemWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, name);
    const asd = `${FAILING_READER_MACRO} (defsystem :s :components ((:file "a")))`;
    const system = (require) => authorizedInstallCommonLispSystem({
      runtime,
      imageId: IMAGE,
      asdSource: asd,
      files: {a: '(defun a1 () 1)'},
      require,
    });
    const dependencyAsd = `${FAILING_READER_MACRO} (defsystem :d :components ((:file "b")))`;
    const dependent = {
      asdSource: '(defsystem :s :depends-on (:d) :components ((:file "a")))',
      files: {a: '(defun a1 () 1)'},
      systems: {d: {asdSource: dependencyAsd, files: {b: '(defun b1 () 1)'}}},
    };
    const withDependency = (require) => authorizedInstallCommonLispSystem({runtime, imageId: IMAGE, ...dependent, require});

    const everyWrite = [...namespaceAccess(), functionWrite('fee'), systemWrite('s'), systemWrite('d')];
    const replaced = await attemptKeepingError(runtime, everyWrite, replace);
    // Control: with the execute grant the read reaches the handler, which then fails.
    const replacedWithExecute = await attemptKeepingError(runtime, [...everyWrite, programExecute(replaceSource)], replace);
    const systemRefused = await attemptKeepingError(
      runtime,
      [...everyWrite, programExecute(asd), programExecute(dependencyAsd)],
      system,
    );
    const dependencyRefused = await attemptKeepingError(
      runtime,
      [...everyWrite, programExecute(asd), programExecute(dependencyAsd)],
      withDependency,
    );
    // Control: the trusted installer reads the same texts and does evaluate the handler.
    const trusted = [];
    for (const call of [
      () => installCommonLispSystem({runtime, imageId: IMAGE, asdSource: asd, files: {a: '(defun a1 () 1)'}}),
      () => installCommonLispSystem({runtime, imageId: IMAGE, ...dependent}),
    ]) {
      trusted.push(await call().then(() => false, handlerRan));
    }
    assert.deepEqual(
      {
        replaced: {outcome: replaced.outcome, demands: replaced.demands, writes: replaced.writes, ran: handlerRan(replaced.error)},
        replacedWithExecute: {outcome: replacedWithExecute.outcome, ran: handlerRan(replacedWithExecute.error)},
        system: {outcome: systemRefused.outcome, demands: systemRefused.demands, writes: systemRefused.writes, ran: handlerRan(systemRefused.error)},
        dependency: {outcome: dependencyRefused.outcome, demands: dependencyRefused.demands, writes: dependencyRefused.writes, ran: handlerRan(dependencyRefused.error)},
        trustedInstallerRanTheHandler: trusted,
        rootFee: await integerOf(runtime, '(fee 1)'),
      },
      {
        replaced: {outcome: 'AuthorityError', demands: [programExecute(replaceSource)], writes: 0, ran: false},
        replacedWithExecute: {outcome: 'SyntaxError', ran: true},
        // A system definition is data under authority: the reader macro is refused, not admitted.
        system: {outcome: 'SyntaxError', demands: [], writes: 0, ran: false},
        dependency: {outcome: 'SyntaxError', demands: [...namespaceAccess(), systemWrite('s')], writes: 0, ran: false},
        trustedInstallerRanTheHandler: [true, true],
        rootFee: 2,
      },
    );
  });
});

test('(b) a dependency system supplied with the call needs its own system grant, before anything is written', async () => {
  await withImage(async (runtime) => {
    const systemWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, name);
    const install = (require) => authorizedInstallCommonLispSystem({
      runtime,
      imageId: IMAGE,
      asdSource: '(defsystem :top :depends-on (:dep) :components ((:file "a")))',
      files: {a: '(defun top-fn () 1)'},
      systems: {dep: {asdSource: '(defsystem :dep :components ((:file "b")))', files: {b: '(defun dep-fn () 1)'}}},
      require,
    });
    const refused = await attempt(runtime, [...namespaceAccess(), systemWrite('top')], install);
    const depDefinedAfterRefusal = await systemDefined(runtime, 'dep');
    const granted = await attempt(runtime, [...namespaceAccess(), systemWrite('top'), systemWrite('dep')], install);
    assert.deepEqual(
      {
        refused,
        depDefinedAfterRefusal,
        granted: {outcome: granted.outcome, demands: granted.demands},
        depDefined: await systemDefined(runtime, 'dep'),
      },
      {
        refused: {outcome: 'AuthorityError', demands: [...namespaceAccess(), systemWrite('top'), systemWrite('dep')], writes: 0},
        depDefinedAfterRefusal: false,
        granted: {outcome: 'completed', demands: [...namespaceAccess(), systemWrite('top'), systemWrite('dep')]},
        depDefined: true,
      },
    );
  });
});

test('(a) the namespace is read under object/read: a caller with the write grant alone is refused before it is read', async () => {
  await withImage(async (runtime) => {
    // *LEDGER* is a variable. Before this rule the caller's own require was handed
    // `variable *LEDGER*`, which told a caller with no read grant that it exists and what it is.
    const install = (require) => authorizedInstallCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(defun *ledger* () 1) (defun nothing-here () 1)',
      require,
    });
    const writeOnly = await attempt(runtime, [namespaceWrite()], install);
    const readOnly = await attempt(runtime, [namespaceRead()], install);
    // Control: with both, the plan is reached and names what the install would overwrite.
    const both = await attempt(runtime, namespaceAccess(), install);
    assert.deepEqual(
      {writeOnly, readOnly, both},
      {
        writeOnly: {outcome: 'AuthorityError', demands: [namespaceRead()], writes: 0},
        readOnly: {outcome: 'AuthorityError', demands: namespaceAccess(), writes: 0},
        both: {
          outcome: 'AuthorityError',
          demands: [...namespaceAccess(), definitionWrite(COMMON_LISP_DEFINITION_KIND.VARIABLE, '*ledger*')],
          writes: 0,
        },
      },
    );
  });
});

test('(c) a body that reaches a macro without naming it is admitted before the first write', async () => {
  const cases = [
    // The struct's slot default calls an Image macro; the program only calls the constructor.
    ['a constructor whose slot default calls a macro', "(defmacro m (x) (list '+ x 1)) (defstruct point (x (m 1)))", '(defun first-fn () 1) (defun g () (make-point))'],
    // PUSH expands to a call of CONS, which this Image defines as a macro.
    ['a built-in expansion that emits a macro name', "(defmacro cons (a b) (list 'list a b))", '(defun first-fn () 1) (defun g (l) (push 1 l) l)'],
  ];
  const observed = [];
  for (const [label, setup, source] of cases) {
    await withImage(async (runtime) => {
      await installCommonLispProgram({runtime, imageId: IMAGE, source: setup});
      const install = (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require});
      const refused = await attempt(runtime, namespaceAccess(), install);
      const functionsAfterRefusal = (await rootNamespace(runtime)).functions.filter((name) => ['FIRST-FN', 'G'].includes(name));
      // Control: the same program with the execute grant is installed.
      const granted = await attempt(runtime, [...namespaceAccess(), programExecute(source)], install);
      observed.push([label, refused, functionsAfterRefusal, granted.outcome, granted.demands]);
    });
  }
  assert.deepEqual(observed, cases.map(([label, , source]) => [
    label,
    {outcome: 'AuthorityError', demands: [...namespaceAccess(), programExecute(source)], writes: 0},
    [],
    'completed',
    [...namespaceAccess(), programExecute(source)],
  ]));
});

// Wraps the backend so that, once `armed()` is true, the n-th backend call first lets another
// writer run. Returns how many backend calls were made while armed.
function interleaveAt(runtime, armed, n, otherWriter) {
  const backend = runtime.backend;
  const state = {calls: 0, busy: false, other: null};
  const methods = ['get', 'put', 'scan', 'append', 'readStream', 'streamHead', 'transaction'];
  for (const method of methods) {
    const original = backend[method].bind(backend);
    backend[method] = async (...args) => {
      if (armed() && !state.busy) {
        state.calls += 1;
        if (state.calls === n) {
          state.busy = true;
          try {
            await otherWriter();
            state.other = 'completed';
          } catch (error) {
            // The other writer lost: this install had already written what it then found.
            state.other = error?.name ?? 'Error';
          } finally {
            state.busy = false;
          }
        }
      }
      return await original(...args);
    };
  }
  state.stop = () => {
    for (const method of methods) delete backend[method];
  };
  return state;
}

test('(b) a definition another writer makes after the plan was admitted is never overwritten: the install conflicts instead', async (t) => {
  // The plan sees VICTIM unbound, so no demand names it. Another writer then defines VICTIM, as a
  // function or as a variable, before one of the installer's backend calls.
  const source = '(defun fee (x) (+ x 2)) (defun victim (x) (+ x 1000))';
  // [what the other writer defines, its source, the probe, what must survive, the step between calls]
  const others = [
    ['a function', '(defun victim (x) (+ x 500))', '(victim 1)', 501, 1],
    ['a variable', '(defparameter victim 500)', 'victim', 500, 1],
  ];
  // One prepared Image, forked for every interleaving (the mock backend's `fork`).
  const base = await createRuntime({backend: {mode: 'mock'}});
  t.after(() => base.close());
  await base.images.createImage({id: IMAGE});
  await installCommonLispProgram({
    runtime: base,
    imageId: IMAGE,
    source: '(defparameter *ledger* 10) (defun fee (x) (+ x 1))',
  });
  const withFork = async (body) => {
    const runtime = await createRuntime({backend: {instance: base.backend.fork()}});
    try {
      return await body(runtime);
    } finally {
      await runtime.close();
    }
  };
  const run = async (n, [, otherSource, probe]) => await withFork(async (runtime) => {
    const caller = recordingRequire(runtime, [...namespaceAccess(), functionWrite('fee')]);
    let admitted = false;
    const require = (demand) => {
      caller.require(demand);
      if (demand.operation === COMMON_LISP_DEFINITION_WRITE_OPERATION) admitted = true;
    };
    const interleaved = interleaveAt(runtime, () => admitted, n, async () => {
      await installCommonLispProgram({runtime, imageId: IMAGE, source: otherSource});
    });
    let outcome;
    try {
      outcome = await outcomeOf(authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require}));
    } finally {
      interleaved.stop();
    }
    const victim = await evaluateCommonLispSource({runtime, imageId: IMAGE, source: probe});
    return {
      outcome,
      other: interleaved.other,
      calls: interleaved.calls,
      victim: victim?.kind === 'integer' ? Number(victim.value) : victim?.kind,
    };
  });

  // Control: with no other writer the install completes and VICTIM is the installer's.
  const alone = await run(0, others[0]);
  assert.deepEqual({outcome: alone.outcome, victim: alone.victim}, {outcome: 'completed', victim: 1001});
  assert.ok(alone.calls > 10, `the install makes ${alone.calls} backend calls after admission`);

  for (const other of others) {
    const [label, , , survives, step] = other;
    const overwritten = [];
    const outcomes = new Set();
    let otherCompleted = 0;
    let tried = 0;
    for (let n = 1; n <= alone.calls; n += step) {
      tried += 1;
      const result = await run(n, other);
      if (result.other === 'completed') {
        // The other writer's definition stands and this install did not complete over it.
        otherCompleted += 1;
        outcomes.add(result.outcome);
        if (result.victim !== survives || result.outcome === 'completed') overwritten.push({n, ...result});
      } else if (result.other !== 'RecordConflictError' || result.victim !== 1001 || result.outcome !== 'completed') {
        // Otherwise the other writer was refused on a record this install had already created,
        // defined nothing, and this install finished its own definition.
        overwritten.push({n, ...result});
      }
    }
    assert.deepEqual(overwritten, [], `${label} VICTIM defined by another writer was overwritten`);
    assert.ok(otherCompleted > tried / 2, `${label}: the other writer completed at ${otherCompleted} of ${tried} points`);
    assert.ok(
      outcomes.has('SmalltalkGlobalConflictError') && !outcomes.has('completed'),
      `${label}: every interleaved install must conflict; saw ${[...outcomes].join(', ')}`,
    );
  }
});

test('(b) an identical re-definition of a position no resource names writes nothing, so another writer\'s change to it stands', async () => {
  const readerMacro = (form) => `(set-macro-character #\\! (lambda (stream ch) (declare (ignore ch)) (list (quote ${form}) (read stream t nil t))))`;
  const source = `${readerMacro('not')} (defun fee (x) (+ x 2))`;
  const run = async (interleave) => await withImage(async (runtime) => {
    await installCommonLispProgram({runtime, imageId: IMAGE, source: readerMacro('not')});
    const caller = recordingRequire(runtime, [...namespaceAccess(), functionWrite('fee'), programExecute(source)]);
    let admitted = false;
    const require = (demand) => {
      caller.require(demand);
      if (demand.operation === COMMON_LISP_DEFINITION_WRITE_OPERATION) admitted = true;
    };
    // The plan saw the reader macro the program re-declares. Before the first backend call after
    // admission, another writer changes it.
    const interleaved = interleaveAt(runtime, () => admitted, interleave ? 1 : 0, async () => {
      await installCommonLispProgram({runtime, imageId: IMAGE, source: readerMacro('null')});
    });
    let outcome;
    try {
      outcome = await outcomeOf(authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require}));
    } finally {
      interleaved.stop();
    }
    // What `!x` reads as now: the handler's form names the function it calls.
    await installCommonLispProgram({runtime, imageId: IMAGE, source: '(defun probe-reader (x) !x)'});
    const probe = await authorizedDescribeCommonLispDefinition({
      images: runtime.images,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
      name: 'probe-reader',
      require: () => {},
    });
    return {outcome, other: interleaved.other, reads: /\(NULL X\)/i.test(probe.source) ? 'null' : /\(NOT X\)/i.test(probe.source) ? 'not' : probe.source};
  });
  assert.deepEqual(
    {alone: await run(false), interleaved: await run(true)},
    {
      // Control: alone, the install completes and the reader macro is the one it re-declared.
      alone: {outcome: 'completed', other: null, reads: 'not'},
      interleaved: {outcome: 'completed', other: 'completed', reads: 'null'},
    },
  );
});

test('(b) a binding record that exists unmapped under a new definition\'s id is not adopted', async () => {
  await withImage(async (runtime) => {
    // Trusted setup: ORPHAN was a function and was then unmapped; its binding record remains, and
    // code compiled while it was mapped still holds it.
    await installCommonLispProgram({runtime, imageId: IMAGE, source: '(defun orphan (x) (+ x 500))'});
    const bindingId = commonLispFunctionBindingId('ORPHAN');
    await removeGlobal({images: runtime.images, imageId: IMAGE, name: 'ORPHAN', bindingId, namespaceId: COMMON_LISP_NAMESPACE_ID});
    const valueOf = async () => JSON.stringify((await runtime.images.getObject(IMAGE, bindingId)).slots);
    const before = await valueOf();
    const install = (source) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require});

    const refused = await attemptKeepingError(runtime, namespaceAccess(), install('(defun orphan (x) (+ x 1000))'));
    // Control: a name with no record behind it is created under the same grants.
    const created = await attempt(runtime, namespaceAccess(), install('(defun never-seen (x) (+ x 1000))'));
    assert.deepEqual(
      {
        refused: refused.outcome !== 'completed',
        demands: refused.demands,
        orphanUnchanged: (await valueOf()) === before,
        orphanMapped: (await rootNamespace(runtime)).functions.includes('ORPHAN'),
        created: created.outcome,
        neverSeen: await integerOf(runtime, '(never-seen 1)'),
      },
      {refused: true, demands: namespaceAccess(), orphanUnchanged: true, orphanMapped: false, created: 'completed', neverSeen: 1001},
    );
  });
});

test('(b) a package entry that names another binding is never written through', async () => {
  await withImage(async (runtime) => {
    // Trusted setup: the VAULT package's FEE entry is re-pointed at the root FEE's binding.
    const vaultNamespace = `common-lisp/package-namespace/${Buffer.from('VAULT').toString('base64url')}`;
    const images = runtime.images;
    await removeGlobal({images, imageId: IMAGE, name: 'FEE', bindingId: commonLispFunctionBindingId('VAULT::FEE'), namespaceId: vaultNamespace});
    await publishGlobal({images, imageId: IMAGE, name: 'FEE', bindingId: commonLispFunctionBindingId('FEE'), value: null, namespaceId: vaultNamespace});
    const replace = (require) => authorizedReplaceCommonLispDefinition({
      runtime,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
      name: 'vault::fee',
      source: '(defun vault::fee (x) (+ x 1000))',
      require,
    });
    const result = await attempt(runtime, [...namespaceAccess(), functionWrite('vault::fee')], replace);
    assert.deepEqual(
      {outcome: result.outcome, rootFee: await integerOf(runtime, '(fee 1)')},
      {outcome: 'SmalltalkGlobalConflictError', rootFee: 2},
    );
  });
  // Control: with the package entry as the owner left it, the same replace completes.
  await withImage(async (runtime) => {
    const result = await attempt(runtime, [...namespaceAccess(), functionWrite('vault::fee')], (require) => authorizedReplaceCommonLispDefinition({
      runtime,
      imageId: IMAGE,
      kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
      name: 'vault::fee',
      source: '(defun vault::fee (x) (+ x 1000))',
      require,
    }));
    assert.deepEqual(
      {outcome: result.outcome, vaultFee: await integerOf(runtime, '(vault::fee 1)'), rootFee: await integerOf(runtime, '(fee 1)')},
      {outcome: 'completed', vaultFee: 1001, rootFee: 2},
    );
  });
});

test('(b) a method added to an existing generic function needs that generic\'s grant', async () => {
  await withImage(async (runtime) => {
    await installCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(defstruct shape (side 0)) (defgeneric area (s)) (defmethod area ((s shape)) 1)',
    });
    const source = '(defmethod area ((s shape)) 2)';
    const install = (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require});
    const genericWrite = definitionWrite(COMMON_LISP_DEFINITION_KIND.GENERIC, 'area');
    const refused = await attempt(runtime, namespaceAccess(), install);
    const areaAfterRefusal = await integerOf(runtime, '(area (make-shape))');
    // Control: with the generic's grant the method is replaced.
    const granted = await attempt(runtime, [...namespaceAccess(), genericWrite], install);
    assert.deepEqual(
      {refused, areaAfterRefusal, granted: granted.outcome, area: await integerOf(runtime, '(area (make-shape))')},
      {
        refused: {outcome: 'AuthorityError', demands: [...namespaceAccess(), genericWrite], writes: 0},
        areaAfterRefusal: 1,
        granted: 'completed',
        area: 2,
      },
    );
  });
});

test('(b) a macro and a function of one name answer the same calls: defining either over the other needs the other\'s grant', async () => {
  await withImage(async (runtime) => {
    await installCommonLispProgram({runtime, imageId: IMAGE, source: "(defmacro twice (x) (list '+ x x))"});
    const install = (source) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require});
    const macroWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.MACRO, name);
    const macroOverFunction = "(defmacro fee (x) (list '+ x 1000))";
    const functionOverMacro = '(defun twice (x) (+ x 1))';

    const macroRefused = await attempt(runtime, namespaceAccess(), install(macroOverFunction));
    const feeAfterRefusal = await integerOf(runtime, '(fee 1)');
    const functionRefused = await attempt(runtime, namespaceAccess(), install(functionOverMacro));
    // Controls: with the other definition's grant each is installed, and the macro takes the calls.
    const macroGranted = await attempt(runtime, [...namespaceAccess(), functionWrite('fee')], install(macroOverFunction));
    const functionGranted = await attempt(runtime, [...namespaceAccess(), macroWrite('twice')], install(functionOverMacro));
    assert.deepEqual(
      {
        macroRefused,
        feeAfterRefusal,
        functionRefused,
        macroGranted: macroGranted.outcome,
        functionGranted: functionGranted.outcome,
        fee: await integerOf(runtime, '(fee 1)'),
      },
      {
        macroRefused: {outcome: 'AuthorityError', demands: [...namespaceAccess(), functionWrite('fee')], writes: 0},
        feeAfterRefusal: 2,
        functionRefused: {outcome: 'AuthorityError', demands: [...namespaceAccess(), macroWrite('twice')], writes: 0},
        macroGranted: 'completed',
        functionGranted: 'completed',
        fee: 1001,
      },
    );
  });
});

test('(b) an existing reader macro, setf expander or package, which no definition resource names, is not changed under authority', async () => {
  await withImage(async (runtime) => {
    const readerMacro = (form) => `(set-macro-character #\\! (lambda (stream ch) (declare (ignore ch)) (list (quote ${form}) (read stream t nil t))))`;
    const expander = (writer) => `(defsetf cell-value (c) (v) (list (quote ${writer}) c v))`;
    await installCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: `${readerMacro('not')} (defun cell-value (c) (car c)) (defun set-cell-value (c v) (rplaca c v)) ${expander('set-cell-value')}`,
    });
    const install = (source) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require});
    // [what, a change to the existing one, the existing one again, a new one]
    const cases = [
      ['reader macro', readerMacro('null'), readerMacro('not'), '(set-macro-character #\\~ (lambda (stream ch) (declare (ignore ch)) (list (quote not) (read stream t nil t))))'],
      ['setf expander', expander('rplacd'), expander('set-cell-value'), '(defsetf other-value (c) (v) (list (quote set-cell-value) c v))'],
      ['package', '(defpackage :vault (:use :cl) (:export #:fee #:extra))', '(defpackage :vault (:use :cl) (:export #:fee))', '(defpackage :annex (:use :cl))'],
    ];
    const observed = [];
    for (const [label, change, same, fresh] of cases) {
      // Every grant there is to hold: nothing names the position, so nothing admits the change.
      const changed = await attemptKeepingError(runtime, [...namespaceAccess(), programExecute(change)], install(change));
      observed.push([
        label,
        {outcome: changed.outcome, writes: changed.writes, named: /no definition resource names it/.test(String(changed.error?.message))},
        (await attempt(runtime, [...namespaceAccess(), programExecute(same)], install(same))).outcome,
        (await attempt(runtime, [...namespaceAccess(), programExecute(fresh)], install(fresh))).outcome,
      ]);
    }
    assert.deepEqual(observed, cases.map(([label]) => [
      label,
      {outcome: 'TypeError', writes: 0, named: true},
      'completed',
      'completed',
    ]));
  });
});

test('(b) a name spelled in another case shares the binding of the definition it shadows: it is refused before anything is written', async () => {
  await withImage(async (runtime) => {
    await installCommonLispProgram({runtime, imageId: IMAGE, source: "(defmacro twice (x) (list '+ x x)) (defstruct point (x 1))"});
    const install = (source) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require});
    const cases = [
      ['a function', '(defun |fee| (x) (+ x 1000))'],
      ['a variable', '(defparameter |*ledger*| 99)'],
      ['a macro', "(defmacro |twice| (x) (list '* x x))"],
      ['a struct', '(defstruct |point| (y 2))'],
    ];
    const refused = [];
    for (const [label, source] of cases) {
      const result = await attemptKeepingError(runtime, [...namespaceAccess(), programExecute(source)], install(source));
      refused.push([label, result.outcome, result.demands, result.writes, /another spelling/.test(String(result.error?.message))]);
    }
    // Control: the same definitions under names of their own are installed.
    const own = "(defun fee-2 (x) (+ x 1000)) (defparameter *ledger-2* 99) (defmacro thrice (x) (list '* x 3))";
    const control = await attempt(runtime, namespaceAccess(), install(own));
    assert.deepEqual(
      {
        refused,
        control: control.outcome,
        fee: await integerOf(runtime, '(fee 1)'),
        ledger: await integerOf(runtime, '*ledger*'),
        twice: await integerOf(runtime, '(twice 4)'),
        point: await integerOf(runtime, '(point-x (make-point))'),
      },
      {
        refused: cases.map(([label]) => [label, 'TypeError', namespaceAccess(), 0, true]),
        control: 'completed',
        fee: 2,
        ledger: 10,
        twice: 8,
        point: 1,
      },
    );
  });
});

test('(b) a name spelled like one of the owner\'s internal namespace keys does not reach that key', async () => {
  await withImage(async (runtime) => {
    await installCommonLispProgram({runtime, imageId: IMAGE, source: "(defmacro twice (x) (list '+ x x))"});
    const install = (source) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require});
    const entryOf = async (name) => (await findNamespace({
      images: runtime.images,
      imageId: IMAGE,
      namespaceId: COMMON_LISP_NAMESPACE_ID,
    })).entries.get(name)?.objectId ?? null;
    const macroEntry = await entryOf('%MACRO:TWICE');
    const onExisting = await attempt(runtime, namespaceAccess(), install('(defun |%MACRO:TWICE| () 1)'));
    const onNew = await attempt(runtime, namespaceAccess(), install('(defun |%MACRO:NEWM| () 1)'));
    assert.deepEqual(
      {
        onExisting,
        onNew,
        macroEntryUnchanged: (await entryOf('%MACRO:TWICE')) === macroEntry,
        planted: await entryOf('%MACRO:NEWM'),
        // What planting an entry there used to break: the next install's read of its macros.
        laterTrustedInstall: await outcomeOf(installCommonLispProgram({runtime, imageId: IMAGE, source: '(defun later () (twice 2))'})),
        twice: await integerOf(runtime, '(later)'),
      },
      {
        onExisting: {outcome: 'SyntaxError', demands: namespaceAccess(), writes: 0},
        onNew: {outcome: 'SyntaxError', demands: namespaceAccess(), writes: 0},
        macroEntryUnchanged: true,
        planted: null,
        laterTrustedInstall: 'completed',
        twice: 4,
      },
    );
  });
});

test('(b) a struct or class does not reshape a Smalltalk class that another definition, or no definition, owns', async () => {
  await withImage(async (runtime) => {
    await installCommonLispProgram({
      runtime,
      imageId: IMAGE,
      source: '(defstruct my-point (x 1)) (defclass shape () ((side :initform 2 :accessor side)))',
    });
    const install = (source) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source, require});
    const versions = async () => Object.fromEntries(await Promise.all(
      ['MyPoint', 'Shape', 'Object'].map(async (name) => [name, (await runtime.images.getRecord(IMAGE, `smalltalk/class/${name}`))._version]),
    ));
    const before = await versions();
    const classOverStruct = '(defclass my-point () ((z :initform 5)))';
    const structOverClass = '(defstruct shape (other 3))';
    const overKernelClass = '(defstruct object (x 0))';
    const fresh = '(defstruct brand-new (x 4))';

    const refused = {
      classOverStruct: await attempt(runtime, namespaceAccess(), install(classOverStruct)),
      structOverClass: await attempt(runtime, namespaceAccess(), install(structOverClass)),
      // No definition owns Object: the read of it is demanded, and with it granted the install is
      // refused, because nothing names the class it would reshape.
      kernelClassUnread: await attempt(runtime, namespaceAccess(), install(overKernelClass)),
      kernelClass: await attempt(runtime, [...namespaceAccess(), classRead('Object')], install(overKernelClass)),
      freshUnread: await attempt(runtime, namespaceAccess(), install(fresh)),
    };
    const afterRefusals = {
      versions: await versions(),
      myPoint: await integerOf(runtime, '(my-point-x (make-my-point))'),
      side: await integerOf(runtime, "(side (make-instance 'shape))"),
    };
    // Controls: a new struct is created under the read of its class; the owner's grant admits the
    // reshaping of that owner's class.
    const created = await attempt(runtime, [...namespaceAccess(), classRead('BrandNew')], install(fresh));
    const granted = await attempt(
      runtime,
      [...namespaceAccess(), definitionWrite(COMMON_LISP_DEFINITION_KIND.STRUCT, 'my-point')],
      install(classOverStruct),
    );
    assert.deepEqual(
      {
        refused,
        afterRefusals,
        created: created.outcome,
        brandNew: await integerOf(runtime, '(brand-new-x (make-brand-new))'),
        granted: granted.outcome,
        reshaped: (await versions()).MyPoint > before.MyPoint,
      },
      {
        refused: {
          classOverStruct: {
            outcome: 'AuthorityError',
            demands: [...namespaceAccess(), definitionWrite(COMMON_LISP_DEFINITION_KIND.STRUCT, 'my-point')],
            writes: 0,
          },
          structOverClass: {
            outcome: 'AuthorityError',
            demands: [...namespaceAccess(), definitionWrite(COMMON_LISP_DEFINITION_KIND.CLASS, 'shape')],
            writes: 0,
          },
          kernelClassUnread: {outcome: 'AuthorityError', demands: [...namespaceAccess(), classRead('Object')], writes: 0},
          kernelClass: {outcome: 'TypeError', demands: [...namespaceAccess(), classRead('Object')], writes: 0},
          freshUnread: {outcome: 'AuthorityError', demands: [...namespaceAccess(), classRead('BrandNew')], writes: 0},
        },
        afterRefusals: {versions: before, myPoint: 1, side: 2},
        created: 'completed',
        brandNew: 4,
        granted: 'completed',
        reshaped: true,
      },
    );
  });
});

test('(a)(b)(c) the stored-system seam is under the same rules: namespace, redefinitions and evaluation of the stored text', async () => {
  await withImage(async (runtime) => {
    const spy = spiedRuntime(runtime);
    // Trusted setup: a stored system whose component redefines FEE and whose top-level expression
    // writes *LEDGER*; FEE and *LEDGER* are then put back.
    const component = '(defun fee (x) (+ x 5000)) (setf *ledger* 77)';
    const stored = await installCommonLispSystem({
      runtime,
      imageId: IMAGE,
      asdSource: '(defsystem :old :components ((:file "a")))',
      files: {a: component},
    });
    await installCommonLispProgram({runtime, imageId: IMAGE, source: '(defun fee (x) (+ x 1)) (defparameter *ledger* 10)'});
    const artifactReads = [stored.artifact, ...Object.values(stored.componentArtifacts)].map((ref) => ({
      operation: OBJECT_READ_OPERATION,
      resource: objectResource(IMAGE, ref.objectId),
    }));
    const systemWrite = definitionWrite(COMMON_LISP_DEFINITION_KIND.SYSTEM, 'old');
    const install = (namespaceId) => (require) => authorizedInstallCommonLispSystemFromArtifact({
      runtime: spy.runtime,
      imageId: IMAGE,
      ...(namespaceId ? {namespaceId} : {}),
      systemArtifact: stored.artifact,
      require,
    });
    const state = async () => ({
      executions: spy.executions,
      rootFee: await integerOf(runtime, '(fee 1)'),
      ledger: await integerOf(runtime, '*ledger*'),
    });

    const elsewhere = await attempt(
      runtime,
      [
        namespaceWrite(UNRELATED_OBJECT),
        ...artifactReads,
        {
          operation: COMMON_LISP_DEFINITION_WRITE_OPERATION,
          resource: commonLispDefinitionResource(IMAGE, COMMON_LISP_DEFINITION_KIND.SYSTEM, 'old', {namespaceId: UNRELATED_OBJECT}),
        },
      ],
      install(UNRELATED_OBJECT),
    );
    const writesOnly = await attempt(runtime, [...namespaceAccess(), ...artifactReads, systemWrite, functionWrite('fee')], install());
    const afterWritesOnly = await state();
    const noRedefinition = await attempt(runtime, [...namespaceAccess(), ...artifactReads, systemWrite, programExecute(component)], install());
    const afterNoRedefinition = await state();
    // Control: with every demand granted the stored system is installed and its code runs.
    const granted = await attempt(
      runtime,
      [...namespaceAccess(), ...artifactReads, systemWrite, programExecute(component), functionWrite('fee')],
      install(),
    );
    assert.deepEqual(
      {
        elsewhere,
        writesOnly: {outcome: writesOnly.outcome, last: writesOnly.demands.at(-1), writes: writesOnly.writes},
        afterWritesOnly,
        noRedefinition: {outcome: noRedefinition.outcome, last: noRedefinition.demands.at(-1), writes: noRedefinition.writes},
        afterNoRedefinition,
        granted: {outcome: granted.outcome, demands: granted.demands},
        after: await state(),
      },
      {
        elsewhere: {outcome: 'TypeError', demands: [], writes: 0},
        writesOnly: {outcome: 'AuthorityError', last: programExecute(component), writes: 0},
        afterWritesOnly: {executions: 0, rootFee: 2, ledger: 10},
        noRedefinition: {outcome: 'AuthorityError', last: functionWrite('fee'), writes: 0},
        afterNoRedefinition: {executions: 0, rootFee: 2, ledger: 10},
        granted: {
          outcome: 'completed',
          demands: [...namespaceAccess(), ...artifactReads.slice(0, 1), systemWrite, ...artifactReads.slice(1), programExecute(component), functionWrite('fee')],
        },
        after: {executions: 1, rootFee: 5001, ledger: 77},
      },
    );
  });
});

test('(c) on an Image without the Common Lisp runtime, the bootstrap an authorized install triggers evaluates nothing of the caller\'s before admission', async () => {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    await runtime.images.createImage({id: IMAGE});
    const spy = spiedRuntime(runtime);
    const install = (source) => (require) => authorizedInstallCommonLispProgram({runtime: spy.runtime, imageId: IMAGE, source, require});
    const cases = [
      ['an init form', '(defparameter *probe* (+ 1 2))'],
      ['a slot default', '(defstruct probe-struct (slot (+ 1 2)))'],
      ['a class initform', '(defclass probe-class () ((slot :initform (+ 1 2))))'],
      ['a macro body', '(defmacro boom () (no-such-expansion-function)) (boom)'],
    ];
    const refused = [];
    const refusedWrites = [];
    for (const [label, source] of cases) {
      const result = await attempt(runtime, namespaceAccess(), install(source));
      refused.push([label, result.outcome, result.demands]);
      refusedWrites.push(result.writes);
    }
    const afterRefusals = {
      // The first install found no runtime and installed it, before its plan. That is what the
      // refusal left behind; the later refusals wrote nothing.
      runtimeInstalledByTheFirst: refusedWrites[0] > 0,
      writesOfTheLater: refusedWrites.slice(1),
      executions: spy.executions,
      definitions: Object.fromEntries(
        Object.entries(await rootNamespace(runtime)).filter(([key]) => ['variables', 'structs', 'macros'].includes(key)),
      ),
      classDefined: (await findNamespace({images: runtime.images, imageId: IMAGE, namespaceId: COMMON_LISP_NAMESPACE_ID}))
        .entries.has('%CLASS:PROBE-CLASS'),
    };
    // Control: with the execute grant the init form runs.
    const [, source] = cases[0];
    const granted = await attempt(runtime, [...namespaceAccess(), programExecute(source)], install(source));
    assert.deepEqual(
      {refused, afterRefusals, granted: granted.outcome, executions: spy.executions, probe: await integerOf(runtime, '*probe*')},
      {
        refused: cases.map(([label, text]) => [label, 'AuthorityError', [...namespaceAccess(), programExecute(text)]]),
        afterRefusals: {
          runtimeInstalledByTheFirst: true,
          writesOfTheLater: [0, 0, 0],
          executions: 0,
          definitions: {variables: [], structs: [], macros: []},
          classDefined: false,
        },
        granted: 'completed',
        executions: 1,
        probe: 3,
      },
    );
  } finally {
    await runtime.close();
  }
});

test('(b) reinstalling a class or struct waives its generated helper only while that owner still owns the binding, never over a defun, variable, defgeneric or defmacro', async () => {
  const classWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.CLASS, name);
  const structWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.STRUCT, name);
  const genericWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.GENERIC, name);
  const macroWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.MACRO, name);
  const variableWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.VARIABLE, name);

  // 1. DEFCLASS BOX with :reader GET-X, replaced by each of: defun, defparameter (after/before), defgeneric, defmacro
  const classSrc = '(defclass box () ((x :initarg :x :reader get-x)))';
  const classCases = [
    {
      label: 'defclass over user defun (via install)',
      setup: [classSrc, '(defun get-x (obj) 999)'],
      call: (runtime) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: classSrc, require}),
      extraGrants: [functionWrite('get-x')],
      checkSurvives: async (runtime) => await integerOf(runtime, '(get-x (make-instance (quote box) :x 1))'),
      beforeVal: 999,
      afterVal: 1,
    },
    {
      label: 'defclass over user defun (via replace)',
      setup: [classSrc, '(defun get-x (obj) 999)'],
      call: (runtime) => (require) => authorizedReplaceCommonLispDefinition({
        runtime, imageId: IMAGE, kind: COMMON_LISP_DEFINITION_KIND.CLASS, name: 'box', source: classSrc, require,
      }),
      extraGrants: [functionWrite('get-x')],
      checkSurvives: async (runtime) => await integerOf(runtime, '(get-x (make-instance (quote box) :x 1))'),
      beforeVal: 999,
      afterVal: 1,
    },
    {
      label: 'defclass over defparameter installed after class',
      setup: [classSrc, '(defparameter get-x 777)'],
      call: (runtime) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: classSrc, require}),
      extraGrants: [functionWrite('get-x')],
      checkSurvives: async (runtime) => await integerOf(runtime, 'get-x'),
      beforeVal: 777,
      afterVal: null,
    },
    {
      label: 'defclass over defparameter installed before class',
      setup: ['(defparameter get-x 777)', classSrc, '(defparameter get-x 777)'],
      call: (runtime) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: classSrc, require}),
      extraGrants: [variableWrite('get-x')],
      checkSurvives: async (runtime) => await integerOf(runtime, 'get-x'),
      beforeVal: 777,
      afterVal: null,
    },
    {
      label: 'defclass over defgeneric (demands both function and generic)',
      setup: [classSrc, '(defgeneric get-x (obj)) (defmethod get-x ((obj box)) 888)'],
      call: (runtime) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: classSrc, require}),
      extraGrants: [functionWrite('get-x'), genericWrite('get-x')],
      partialGrants: [[functionWrite('get-x')], [genericWrite('get-x')]],
      checkSurvives: async (runtime) => await integerOf(runtime, '(get-x (make-instance (quote box) :x 1))'),
      beforeVal: 888,
      afterVal: 1,
    },
    {
      label: 'defclass over defmacro (demands macro)',
      setup: [classSrc, '(defmacro get-x (obj) 666)'],
      call: (runtime) => (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: classSrc, require}),
      extraGrants: [macroWrite('get-x')],
      checkSurvives: async (runtime) => await integerOf(runtime, '(get-x (make-instance (quote box) :x 1))'),
      beforeVal: 666,
      afterVal: 666,
    },
  ];
  for (const c of classCases) {
    await withImage(async (runtime) => {
      for (const s of c.setup) await installCommonLispProgram({runtime, imageId: IMAGE, source: s});
      const baseGrants = [...namespaceAccess(), classWrite('box')];
      const refused = await attempt(runtime, baseGrants, c.call(runtime));
      assert.deepEqual(
        {outcome: refused.outcome, writes: refused.writes, survived: await c.checkSurvives(runtime)},
        {outcome: 'AuthorityError', writes: 0, survived: c.beforeVal},
        `${c.label}: refused with class grant alone`,
      );
      for (const partial of c.partialGrants ?? []) {
        const part = await attempt(runtime, [...baseGrants, ...partial], c.call(runtime));
        assert.deepEqual(
          {outcome: part.outcome, writes: part.writes, survived: await c.checkSurvives(runtime)},
          {outcome: 'AuthorityError', writes: 0, survived: c.beforeVal},
          `${c.label}: refused with partial grants`,
        );
      }
      const granted = await attempt(runtime, [...baseGrants, ...c.extraGrants], c.call(runtime));
      assert.equal(granted.outcome, 'completed', `${c.label}: succeeds with full grants`);
      if (c.afterVal !== null) {
        assert.equal(await c.checkSurvives(runtime), c.afterVal, `${c.label}: updated after granted reinstall`);
      }
    });
  }

  // 2. DEFSTRUCT BOX with slot VAL (accessor BOX-VAL), replaced by defun, defparameter, defgeneric, defmacro
  const structSrc = '(defstruct box val)';
  const structCases = [
    {
      label: 'defstruct over user defun',
      setup: [structSrc, '(defun box-val (b) 555)'],
      extraGrants: [functionWrite('box-val')],
      checkSurvives: async (runtime) => await integerOf(runtime, '(box-val (make-box :val 1))'),
      beforeVal: 555,
      afterVal: 1,
    },
    {
      label: 'defstruct over defparameter',
      setup: [structSrc, '(defparameter box-val 444)'],
      extraGrants: [functionWrite('box-val')],
      checkSurvives: async (runtime) => await integerOf(runtime, 'box-val'),
      beforeVal: 444,
      afterVal: null,
    },
    {
      label: 'defstruct over defgeneric',
      setup: [structSrc, '(defclass dummy () ()) (defgeneric box-val (b)) (defmethod box-val ((b box)) 333)'],
      extraGrants: [functionWrite('box-val'), genericWrite('box-val')],
      partialGrants: [[functionWrite('box-val')], [genericWrite('box-val')]],
      checkSurvives: async (runtime) => await integerOf(runtime, '(box-val (make-box :val 1))'),
      beforeVal: 333,
      afterVal: 1,
    },
    {
      label: 'defstruct over defmacro',
      setup: [structSrc, '(defmacro box-val (b) 222)'],
      extraGrants: [macroWrite('box-val')],
      checkSurvives: async (runtime) => await integerOf(runtime, '(box-val (make-box :val 1))'),
      beforeVal: 222,
      afterVal: 222,
    },
  ];
  for (const c of structCases) {
    await withImage(async (runtime) => {
      for (const s of c.setup) await installCommonLispProgram({runtime, imageId: IMAGE, source: s});
      const baseGrants = [...namespaceAccess(), structWrite('box')];
      const call = (require) => authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: structSrc, require});
      const refused = await attempt(runtime, baseGrants, call);
      assert.deepEqual(
        {outcome: refused.outcome, writes: refused.writes, survived: await c.checkSurvives(runtime)},
        {outcome: 'AuthorityError', writes: 0, survived: c.beforeVal},
        `${c.label}: refused with struct grant alone`,
      );
      for (const partial of c.partialGrants ?? []) {
        const part = await attempt(runtime, [...baseGrants, ...partial], call);
        assert.deepEqual(
          {outcome: part.outcome, writes: part.writes, survived: await c.checkSurvives(runtime)},
          {outcome: 'AuthorityError', writes: 0, survived: c.beforeVal},
          `${c.label}: refused with partial grants`,
        );
      }
      const granted = await attempt(runtime, [...baseGrants, ...c.extraGrants], call);
      assert.equal(granted.outcome, 'completed', `${c.label}: succeeds with full grants`);
      if (c.afterVal !== null) {
        assert.equal(await c.checkSurvives(runtime), c.afterVal, `${c.label}: updated after granted reinstall`);
      }
    });
  }

  // Positive control: untouched defclass / defstruct reinstall needs only class / struct grant.
  await withImage(async (runtime) => {
    await installCommonLispProgram({runtime, imageId: IMAGE, source: `${classSrc} (defstruct sbox sval)`});
    const cls = await attempt(runtime, [...namespaceAccess(), classWrite('box')], (require) =>
      authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: classSrc, require}));
    const str = await attempt(runtime, [...namespaceAccess(), structWrite('sbox')], (require) =>
      authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: '(defstruct sbox sval)', require}));
    assert.deepEqual({cls: cls.outcome, str: str.outcome}, {cls: 'completed', str: 'completed'});
  });
});

test('(b) overwriting or shadowing an existing defgeneric via defun, defmacro, defparameter or function replace demands generic NAME', async () => {
  const genericWrite = (name) => definitionWrite(COMMON_LISP_DEFINITION_KIND.GENERIC, name);
  const setup = '(defclass dog () ()) (defgeneric speak (x)) (defmethod speak ((x dog)) 7)';
  const cases = [
    {
      label: 'defun over defgeneric',
      call: (runtime) => (require) => authorizedInstallCommonLispProgram({
        runtime, imageId: IMAGE, source: '(defun speak (x) 666)', require,
      }),
      afterVal: 666,
    },
    {
      label: 'defmacro over defgeneric',
      call: (runtime) => (require) => authorizedInstallCommonLispProgram({
        runtime, imageId: IMAGE, source: '(defmacro speak (x) 666)', require,
      }),
      afterVal: 666,
    },
    {
      label: 'defparameter over defgeneric',
      call: (runtime) => (require) => authorizedInstallCommonLispProgram({
        runtime, imageId: IMAGE, source: '(defparameter speak 666)', require,
      }),
      afterVal: null,
    },
    {
      label: 'replace(function, speak) over defgeneric',
      call: (runtime) => (require) => authorizedReplaceCommonLispDefinition({
        runtime, imageId: IMAGE, kind: COMMON_LISP_DEFINITION_KIND.FUNCTION, name: 'speak',
        source: '(defun speak (x) 666)', require,
      }),
      afterVal: 666,
    },
  ];
  for (const c of cases) {
    await withImage(async (runtime) => {
      await installCommonLispProgram({runtime, imageId: IMAGE, source: setup});
      // Function grant alone (without generic SPEAK) must be refused before any write.
      const fnOnly = await attempt(runtime, [...namespaceAccess(), functionWrite('speak')], c.call(runtime));
      assert.deepEqual(
        {
          outcome: fnOnly.outcome,
          last: fnOnly.demands.at(-1),
          writes: fnOnly.writes,
          speak: await integerOf(runtime, '(speak (make-instance (quote dog)))'),
        },
        {
          outcome: 'AuthorityError',
          last: genericWrite('speak'),
          writes: 0,
          speak: 7,
        },
        `${c.label}: refused without generic SPEAK grant`,
      );
      // Control: with both function SPEAK and generic SPEAK, the operation succeeds.
      const granted = await attempt(
        runtime,
        [...namespaceAccess(), functionWrite('speak'), genericWrite('speak')],
        c.call(runtime),
      );
      assert.equal(granted.outcome, 'completed', `${c.label}: succeeds with generic SPEAK grant`);
      if (c.afterVal !== null) {
        assert.equal(await integerOf(runtime, '(speak (make-instance (quote dog)))'), c.afterVal);
      } else {
        assert.equal(await integerOf(runtime, 'speak'), 666);
      }
    });
  }
});

test('(b) a backing Smalltalk class created concurrently after plan.reads saw it absent conflicts and is never reshaped or adopted', async () => {
  const cases = [
    ['defstruct vs divergent concurrent class', '(defstruct race-box a)', 'RaceBox', ['secretSlot']],
    ['defstruct vs identical concurrent class', '(defstruct race-box a)', 'RaceBox', ['a']],
    ['defclass vs divergent concurrent class', '(defclass race-cls () (a))', 'RaceCls', ['secretSlot']],
    ['defclass vs identical concurrent class', '(defclass race-cls () (a))', 'RaceCls', ['a']],
  ];
  for (const [label, source, className, concurrentSlots] of cases) {
    await withImage(async (runtime) => {
      const classId = `smalltalk/class/${className}`;
      const realGetRecord = runtime.images.getRecord.bind(runtime.images);
      let raced = false;
      const proxiedImages = new Proxy(runtime.images, {
        get(target, prop) {
          if (prop === 'getRecord') {
            return async (imgId, id) => {
              const res = await realGetRecord(imgId, id);
              if (!raced && imgId === IMAGE && id === classId && !res) {
                raced = true;
                const kernel = await findSmalltalkKernel({images: target, imageId: IMAGE});
                await ensureClassFromDeclaration({
                  images: target,
                  imageId: IMAGE,
                  name: className,
                  superclassRef: kernel.objectClass,
                  instanceVariables: concurrentSlots,
                });
              }
              return res;
            };
          }
          const value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const caller = recordingRequire(runtime, [...namespaceAccess(), classRead(className)]);
      const outcome = await outcomeOf(authorizedInstallCommonLispProgram({
        images: proxiedImages,
        compilation: runtime.compilation,
        imageId: IMAGE,
        source,
        require: caller.require,
      }));
      const clsRec = await runtime.images.getObject(IMAGE, classId);
      const shapeRec = await runtime.images.getShape(IMAGE, clsRec.slots['behavior-instance-shape'].objectId);
      assert.deepEqual(
        {
          raced,
          outcome,
          classVersion: clsRec._version,
          slotNames: shapeRec.slots.map((s) => s.name),
        },
        {
          raced: true,
          outcome: 'SmalltalkKernelConflictError',
          classVersion: 1,
          slotNames: concurrentSlots,
        },
        `${label}: concurrent class must conflict and stay at version 1 untouched`,
      );
    });
  }

  // Positive control: without a concurrent creator, both defstruct and defclass create their backing class.
  await withImage(async (runtime) => {
    const sRes = await attempt(runtime, [...namespaceAccess(), classRead('FreshBox')], (require) =>
      authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: '(defstruct fresh-box a)', require}));
    const cRes = await attempt(runtime, [...namespaceAccess(), classRead('FreshCls')], (require) =>
      authorizedInstallCommonLispProgram({runtime, imageId: IMAGE, source: '(defclass fresh-cls () (a))', require}));
    assert.deepEqual({s: sRes.outcome, c: cRes.outcome}, {s: 'completed', c: 'completed'});
  });
});

test('(b) (declare (special ...)) does not create a new global during replace and never adopts an unmapped binding record', async () => {
  // 1. Replace refuses a replacement form that declares a new (unbound) special variable, before any write.
  await withImage(async (runtime) => {
    const refused = await attempt(runtime, [...namespaceAccess(), functionWrite('fee')], (require) =>
      authorizedReplaceCommonLispDefinition({
        runtime,
        imageId: IMAGE,
        kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
        name: 'fee',
        source: '(defun fee (x) (declare (special *sneaky*)) *sneaky*)',
        require,
      }));
    const ns = await findNamespace({images: runtime.images, imageId: IMAGE, namespaceId: COMMON_LISP_NAMESPACE_ID});
    assert.deepEqual(
      {
        outcome: refused.outcome,
        writes: refused.writes,
        hasSneaky: ns.entries.has('*SNEAKY*'),
        fee: await integerOf(runtime, '(fee 1)'),
      },
      {outcome: 'SyntaxError', writes: 0, hasSneaky: false, fee: 2},
    );

    // Control: replacing FEE with a (declare (special *ledger*)) for an already-bound variable succeeds.
    const allowed = await attempt(runtime, [...namespaceAccess(), functionWrite('fee')], (require) =>
      authorizedReplaceCommonLispDefinition({
        runtime,
        imageId: IMAGE,
        kind: COMMON_LISP_DEFINITION_KIND.FUNCTION,
        name: 'fee',
        source: '(defun fee (x) (declare (special *ledger*)) (+ x *ledger*))',
        require,
      }));
    assert.deepEqual(
      {outcome: allowed.outcome, fee: await integerOf(runtime, '(fee 5)')},
      {outcome: 'completed', fee: 15},
    );
  });

  // 2. An unmapped binding record under a declared special variable's id conflicts instead of being adopted.
  await withImage(async (runtime) => {
    const bindingId = commonLispVariableBindingId('*SNEAKY*');
    await runtime.images.putObject(IMAGE, {
      id: bindingId,
      shape: objectRef(IMAGE, GLOBAL_BINDING_SHAPE_ID),
      behavior: objectRef(IMAGE, GLOBAL_BINDING_CLASS_ID),
      slots: {[GLOBAL_BINDING_VALUE_SLOT]: integerValue(42n)},
      metadata: {},
    }, {expectedVersion: 0});
    const refused = await attempt(runtime, namespaceAccess(), (require) =>
      authorizedInstallCommonLispProgram({
        runtime,
        imageId: IMAGE,
        source: '(defun reader () (declare (special *sneaky*)) *sneaky*)',
        require,
      }));
    const ns = await findNamespace({images: runtime.images, imageId: IMAGE, namespaceId: COMMON_LISP_NAMESPACE_ID});
    const unmapped = await runtime.images.getObject(IMAGE, bindingId);
    assert.deepEqual(
      {
        outcome: refused.outcome,
        mapped: ns.entries.has('*SNEAKY*'),
        unmappedValue: Number(unmapped.slots[GLOBAL_BINDING_VALUE_SLOT].value),
      },
      {outcome: 'SmalltalkGlobalConflictError', mapped: false, unmappedValue: 42},
    );

    // Control: a fresh special variable with no pre-existing unmapped binding record installs cleanly.
    const fresh = await attempt(runtime, namespaceAccess(), (require) =>
      authorizedInstallCommonLispProgram({
        runtime,
        imageId: IMAGE,
        source: '(defun fresh-reader () (declare (special *fresh-spec*)) *fresh-spec*)',
        require,
      }));
    const freshVal = await evaluateCommonLispSource({runtime, imageId: IMAGE, source: '(fresh-reader)'});
    assert.deepEqual({outcome: fresh.outcome, valueKind: freshVal.kind}, {outcome: 'completed', valueKind: 'ref'});
  });
});
