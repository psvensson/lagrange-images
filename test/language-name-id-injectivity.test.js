import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMON_LISP_NAMESPACE_ID,
  OBJECT_WRITE_OPERATION,
  authorizedInstallCommonLispProgram,
  commonLispClassArtifactId,
  commonLispClassBindingId,
  commonLispFunctionBindingId,
  commonLispFunctionBlockId,
  commonLispGenericArtifactId,
  commonLispGenericBindingId,
  commonLispMacroArtifactId,
  commonLispMacroBindingId,
  commonLispPackageArtifactId,
  commonLispPackageBindingId,
  commonLispPackageNamespaceId,
  commonLispReaderMacroArtifactId,
  commonLispReaderMacroBindingId,
  commonLispSetfArtifactId,
  commonLispSetfBindingId,
  commonLispStructArtifactId,
  commonLispStructBindingId,
  commonLispSystemArtifactId,
  commonLispSystemBindingId,
  commonLispSystemComponentArtifactId,
  commonLispVariableBindingId,
  compileSymmetricSmalltalkBlock,
  createAuthorityService,
  createRuntime,
  defineClass,
  defineMethods,
  ensureClassFromDeclaration,
  evaluateCommonLispSource,
  findSmalltalkKernel,
  installSmalltalkAllocationProtocol,
  installSmalltalkDictionaryProtocol,
  installSmalltalkEqualityProtocol,
  installSmalltalkInstanceVariableProtocol,
  installSmalltalkKernel,
  installSmalltalkSymbolProtocol,
  installSymmetricSmalltalkBlock,
  installWasmBlockTree,
  integerValue,
  methodBlockRef,
  methodDictionarySlots,
  objectRef,
  objectResource,
  readBehavior,
  symbolObjectId,
  textValue,
} from '../src/runtime.js';

// WITNESSES for bead lagrange-images-pi05. No fix is included.
//
// Invariant (owner direction 2026-12-11): resource identity must be collision-free over its
// admitted domain.
//
// Object ids derived from language names use the REPLACING encoder `base64url(utf8Encode(name))`.
// A JavaScript string may hold a lone UTF-16 surrogate, which has no UTF-8 encoding; the encoder
// silently substitutes U+FFFD for it. So the ill-formed name 'a\uD800' and the well-formed name
// 'a�' (which really contains U+FFFD) derive ONE object id. The derived id is itself
// well-formed text, so identifier admission (ADR 0108) cannot see the collision.
//
// Every witness accepts either repair: the ill-formed name is REFUSED where it enters (an input
// error, never a "record already exists and differs" conflict), or it is NAMED DISTINCTLY. A witness
// fails only when the ill-formed name is accepted AND collides with the well-formed one. The
// well-formed name must stay usable in every case.

const HIGH = '\uD800'; // a lone high surrogate: ill-formed on its own
const REPLACEMENT = '�'; // U+FFFD itself: well-formed
const show = (text) => JSON.stringify(text); // escapes a lone surrogate, so messages stay readable

function isInputRefusal(error) {
  return error instanceof Error && !/Conflict|Assertion/.test(error.name);
}

function assertInputRefusal(error, label) {
  assert.ok(
    isInputRefusal(error),
    `${label}: an ill-formed name must be refused as input, not by a collision; got ${error?.name}: ${error?.message}`,
  );
}

async function attempt(action) {
  try {
    return {value: await action()};
  } catch (error) {
    return {error};
  }
}

// --- 1. pure witnesses on the exported id-deriving functions -----------------------------------
//
// `methodId`, `methodRevisionId` and `declaredInstanceSlotId` (src/language/smalltalk-class-builder.js)
// and the two `blockKey` functions (src/wasm/tree-installer.js, src/wasm/tree-installer-v1.js) are
// not exported; they are witnessed through their public seams in section 2.

function derive(action) {
  try {
    return {id: action()};
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return {refused: error};
  }
}

// Returns null when the pair is safe, or a description of the collision.
function sharedId(label, deriveFor) {
  const wellFormed = derive(() => deriveFor(`a${REPLACEMENT}`));
  assert.equal(wellFormed.refused, undefined, `${label}: the well-formed name must stay derivable`);
  const illFormed = derive(() => deriveFor(`a${HIGH}`));
  if (illFormed.refused) return null;
  return illFormed.id === wellFormed.id
    ? `${label}: ${show(`a${HIGH}`)} and ${show(`a${REPLACEMENT}`)} both derive ${wellFormed.id}`
    : null;
}

const COMMON_LISP_DERIVATIONS = Object.freeze([
  ['commonLispFunctionBindingId', (name) => commonLispFunctionBindingId(name)],
  ['commonLispFunctionBlockId', (name) => commonLispFunctionBlockId(name)],
  ['commonLispVariableBindingId', (name) => commonLispVariableBindingId(name)],
  ['commonLispMacroBindingId', (name) => commonLispMacroBindingId(name)],
  ['commonLispMacroArtifactId', (name) => commonLispMacroArtifactId(name)],
  ['commonLispStructBindingId', (name) => commonLispStructBindingId(name)],
  ['commonLispStructArtifactId', (name) => commonLispStructArtifactId(name)],
  ['commonLispClassBindingId', (name) => commonLispClassBindingId(name)],
  ['commonLispClassArtifactId', (name) => commonLispClassArtifactId(name)],
  ['commonLispGenericBindingId', (name) => commonLispGenericBindingId(name)],
  ['commonLispGenericArtifactId', (name) => commonLispGenericArtifactId(name)],
  ['commonLispPackageBindingId', (name) => commonLispPackageBindingId(name)],
  ['commonLispPackageArtifactId', (name) => commonLispPackageArtifactId(name)],
  ['commonLispPackageNamespaceId', (name) => commonLispPackageNamespaceId(name)],
  ['commonLispSystemBindingId', (name) => commonLispSystemBindingId(name)],
  ['commonLispSystemArtifactId', (name) => commonLispSystemArtifactId(name)],
  ['commonLispSystemComponentArtifactId (system name)', (name) => commonLispSystemComponentArtifactId(name, 'src/main')],
  ['commonLispSystemComponentArtifactId (component path)', (name) => commonLispSystemComponentArtifactId('app', name)],
  ['commonLispSetfBindingId', (name) => commonLispSetfBindingId(name)],
  ['commonLispSetfArtifactId', (name) => commonLispSetfArtifactId(name)],
  ['commonLispReaderMacroBindingId', (name) => commonLispReaderMacroBindingId(name)],
  ['commonLispReaderMacroArtifactId', (name) => commonLispReaderMacroArtifactId(name)],
]);

const SMALLTALK_DERIVATIONS = Object.freeze([
  ['symbolObjectId', (name) => symbolObjectId(name)],
  ['methodDictionarySlots (selector slot id)', (name) => methodDictionarySlots([name])[0].id],
]);

test('a Smalltalk symbol spelling with a lone surrogate never shares the symbol id of the U+FFFD spelling', () => {
  assert.equal(sharedId('symbolObjectId', SMALLTALK_DERIVATIONS[0][1]), null);
});

test('a Smalltalk selector with a lone surrogate never shares the method-dictionary slot id of the U+FFFD selector', () => {
  assert.equal(sharedId('methodDictionarySlots', SMALLTALK_DERIVATIONS[1][1]), null);
});

test('a Common Lisp name with a lone surrogate never shares a derived object id with the U+FFFD name', () => {
  const collisions = COMMON_LISP_DERIVATIONS
    .map(([label, deriveFor]) => sharedId(label, deriveFor))
    .filter((collision) => collision !== null);
  assert.deepEqual(collisions, [], `${collisions.length} of ${COMMON_LISP_DERIVATIONS.length} derivations collide`);
});

test('control: every derivation separates well-formed names, including U+FFFD itself and a surrogate pair', () => {
  const names = ['a', 'b', `a${REPLACEMENT}`, `a${REPLACEMENT}${REPLACEMENT}`, 'a￾', 'a\u{1D11E}', 'a b', 'a/b', 'é', 'é'];
  for (const [label, deriveFor] of [...SMALLTALK_DERIVATIONS, ...COMMON_LISP_DERIVATIONS]) {
    const ids = names.map((name) => deriveFor(name));
    assert.equal(new Set(ids).size, names.length, `${label}: distinct well-formed names derive distinct ids`);
    assert.deepEqual(names.map((name) => deriveFor(name)), ids, `${label}: derivation is deterministic`);
  }
});

// --- 2. public seams ----------------------------------------------------------------------------

async function withRuntime(body, options = {}) {
  const runtime = await createRuntime({backend: {mode: 'mock'}, ...options});
  try {
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

async function seedSmalltalk(runtime, imageId, {symbols = false} = {}) {
  await runtime.images.createImage({id: imageId});
  await installSmalltalkKernel({images: runtime.images, imageId});
  if (symbols) {
    const options = {images: runtime.images, compilation: runtime.compilation, imageId, lane: 'neutral'};
    await installSmalltalkAllocationProtocol(options);
    await installSmalltalkEqualityProtocol(options);
    await installSmalltalkDictionaryProtocol(options);
    await installSmalltalkInstanceVariableProtocol({images: runtime.images, imageId});
    await installSmalltalkSymbolProtocol(options);
  }
  return await findSmalltalkKernel({images: runtime.images, imageId});
}

// The shared judgement of a "first the ill-formed name, then the well-formed one" sequence.
function assertSeparated({label, illFormed, wellFormed, identityOf}) {
  if (illFormed.error) assertInputRefusal(illFormed.error, label);
  assert.equal(
    wellFormed.error,
    undefined,
    `${label}: the well-formed name is refused once the ill-formed name was accepted: `
    + `${wellFormed.error?.name}: ${wellFormed.error?.message}`,
  );
  if (illFormed.error) return;
  assert.notDeepEqual(
    identityOf(illFormed.value),
    identityOf(wellFormed.value),
    `${label}: the ill-formed and the well-formed name share one object`,
  );
}

// 2a. Symmetric Smalltalk: Symbol interning.
//
// ADR 0090 says Text operations refuse a lone surrogate. `text-size`, `text-at-character`
// (src/language/smalltalk-primitives-character.js `textCodePoints`) and `text-utf8-bytes`
// (src/language/smalltalk-primitives-bytes.js `assertWellFormedText`) do. `symbol-intern`
// (src/language/smalltalk-primitives-symbol.js `symbolIntern`) does not: it derives the id straight
// from the spelling. Both entries below reach it.

test('Text asSymbol: an ill-formed Text Value never takes the Symbol identity of the U+FFFD spelling', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'symbols';
    await seedSmalltalk(runtime, imageId, {symbols: true});
    const send = async (receiver, selector) => runtime.executor.execute(await runtime.invocations.sendMessage({
      languageId: 'symmetric-smalltalk', receiver, message: textValue(selector), arguments: [],
    }, {dispatchImage: imageId}));

    const illFormed = await attempt(() => send(textValue(`a${HIGH}`), 'asSymbol'));
    const wellFormed = await attempt(() => send(textValue(`a${REPLACEMENT}`), 'asSymbol'));
    assertSeparated({
      label: `${show(`a${HIGH}`)} asSymbol then ${show(`a${REPLACEMENT}`)} asSymbol`,
      illFormed,
      wellFormed,
      identityOf: (symbol) => symbol,
    });
    assert.deepEqual(await send(wellFormed.value, 'asString'), textValue(`a${REPLACEMENT}`), 'exact spelling');
  });
});

test('Smalltalk source: an ill-formed string literal sent asSymbol never takes the Symbol identity of the U+FFFD spelling', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'symbols';
    await seedSmalltalk(runtime, imageId, {symbols: true});
    const evaluate = async (id, source) => {
      const {block} = await installSymmetricSmalltalkBlock({images: runtime.images, imageId, id, source});
      return await runtime.executor.execute(await runtime.invocations.invokeBlock(objectRef(imageId, block.id), []));
    };

    const illFormed = await attempt(() => evaluate('ill-formed', `[ 'a${HIGH}' asSymbol ]`));
    const wellFormed = await attempt(() => evaluate('well-formed', `[ 'a${REPLACEMENT}' asSymbol ]`));
    assertSeparated({
      label: `[ ${show(`a${HIGH}`)} asSymbol ] then [ ${show(`a${REPLACEMENT}`)} asSymbol ]`,
      illFormed,
      wellFormed,
      identityOf: (symbol) => symbol,
    });
  });
});

test('control: well-formed spellings intern distinct Symbols at their derived ids', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'symbols';
    await seedSmalltalk(runtime, imageId, {symbols: true});
    const send = async (receiver, selector) => runtime.executor.execute(await runtime.invocations.sendMessage({
      languageId: 'symmetric-smalltalk', receiver, message: textValue(selector), arguments: [],
    }, {dispatchImage: imageId}));
    const spellings = [`a${REPLACEMENT}`, 'a￾', 'a\u{1D11E}'];
    const symbols = [];
    for (const spelling of spellings) {
      const symbol = await send(textValue(spelling), 'asSymbol');
      assert.deepEqual(symbol, objectRef(imageId, symbolObjectId(spelling)));
      assert.deepEqual(await send(symbol, 'asString'), textValue(spelling));
      symbols.push(symbol.objectId);
    }
    assert.equal(new Set(symbols).size, spellings.length);
  });
});

// 2b. Symmetric Smalltalk: selectors and instance-variable names.
//
// Language SOURCE cannot spell either: the tokenizer admits only [A-Za-z_][A-Za-z0-9_]* identifiers
// and refuses any other character (src/language/symmetric-smalltalk-tokenizer.js `isIdentifierStart`,
// `isIdentifierPart`, "unexpected character"). The programmatic owners take the name as an
// argument and have no such guard: `defineMethods` / `defineMethodsFromSource` / `reconcileMethods`
// (selector) and `ensureClassFromDeclaration` (instance-variable names).

test('defineMethods: a selector with a lone surrogate never takes the method id of the U+FFFD selector', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'methods';
    const kernel = await seedSmalltalk(runtime, imageId);
    const {classRef} = await defineClass({
      images: runtime.images, imageId, name: 'Subject', superclassRef: kernel.objectClass,
    });
    const define = async (selector, answer) => {
      await defineMethods({
        images: runtime.images,
        compilation: runtime.compilation,
        imageId,
        classRef,
        methods: [{selector, program: {parameters: [], captures: [], body: {op: 'literal', value: integerValue(answer)}}}],
      });
      const block = await methodBlockRef({images: runtime.images, imageId, classRef, selector});
      assert.notEqual(block, null, `${show(selector)} is bound after it was defined`);
      return block;
    };

    const illFormed = await attempt(() => define(`a${HIGH}`, 1));
    const wellFormed = await attempt(() => define(`a${REPLACEMENT}`, 2));
    assertSeparated({
      label: `defineMethods ${show(`a${HIGH}`)} then ${show(`a${REPLACEMENT}`)} on one class`,
      illFormed,
      wellFormed,
      identityOf: (block) => block,
    });
  });
});

test('ensureClassFromDeclaration: an instance-variable name with a lone surrogate never takes the slot id of the U+FFFD name', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'layouts';
    const kernel = await seedSmalltalk(runtime, imageId);
    const declare = async (name, instanceVariables) => {
      const {classRef} = await ensureClassFromDeclaration({
        images: runtime.images, imageId, name, superclassRef: kernel.objectClass, instanceVariables,
      });
      const behavior = await readBehavior(runtime.images, classRef);
      const shape = await runtime.images.getShape(imageId, behavior.instanceShape.objectId);
      return shape.slots.map((slot) => slot.id);
    };

    const illFormedAlone = await attempt(() => declare('IllFormedAlone', [`a${HIGH}`]));
    if (illFormedAlone.error) {
      assertInputRefusal(illFormedAlone.error, `instanceVariables [${show(`a${HIGH}`)}]`);
      assert.equal((await declare('WellFormedAlone', [`a${REPLACEMENT}`])).length, 1, 'the well-formed name stays usable');
      return;
    }
    // The ill-formed name is accepted on its own, so the two DIFFERENT names must be declarable together.
    const both = await attempt(() => declare('Both', [`a${REPLACEMENT}`, `a${HIGH}`]));
    assert.equal(
      both.error,
      undefined,
      `instanceVariables [${show(`a${REPLACEMENT}`)}, ${show(`a${HIGH}`)}]: each name is accepted on its own, `
      + `but the two distinct names cannot be declared together: ${both.error?.name}: ${both.error?.message}`,
    );
    assert.equal(new Set(both.value).size, 2, 'two names, two slot ids');
  });
});

// 2c. Common Lisp: definition names and symbols. Reachable from language SOURCE: the reader takes
// any non-delimiter character into a symbol token.

async function withCommonLispAuthor(body) {
  const authority = createAuthorityService();
  await withRuntime(async (runtime) => {
    const imageId = 'lisp';
    await runtime.images.createImage({id: imageId});
    const context = authority.issue({
      principal: 'author',
      grants: [{operation: OBJECT_WRITE_OPERATION, resource: objectResource(imageId, COMMON_LISP_NAMESPACE_ID)}],
    });
    const install = async (source) => await authorizedInstallCommonLispProgram({
      runtime, imageId, source, require: (demand) => authority.require(context, demand),
    });
    const evaluate = async (source) => await evaluateCommonLispSource({runtime, imageId, source});
    await body({runtime, imageId, install, evaluate});
  }, {authority});
}

test('authorizedInstallCommonLispProgram: defining a function whose name holds a lone surrogate never replaces the function of the U+FFFD name', async () => {
  await withCommonLispAuthor(async ({install, evaluate}) => {
    await install(`(defun f${REPLACEMENT} () 1)`);
    assert.deepEqual(await evaluate(`(f${REPLACEMENT})`), integerValue(1), 'fixture: the well-formed function answers 1');

    const illFormed = await attempt(() => install(`(defun f${HIGH} () 2)`));
    if (illFormed.error) assertInputRefusal(illFormed.error, `(defun ${show(`f${HIGH}`)} () 2)`);
    assert.deepEqual(
      await evaluate(`(f${REPLACEMENT})`),
      integerValue(1),
      `(defun ${show(`f${HIGH}`)} () 2) was ${illFormed.error ? 'refused' : 'accepted'} and the DIFFERENT function `
      + `${show(`f${REPLACEMENT}`)} no longer answers 1`,
    );
    if (!illFormed.error) assert.deepEqual(await evaluate(`(f${HIGH})`), integerValue(2), 'the accepted definition answers its own value');
  });
});

test('authorizedInstallCommonLispProgram: defining a variable whose name holds a lone surrogate never rebinds the variable of the U+FFFD name', async () => {
  await withCommonLispAuthor(async ({install, evaluate}) => {
    await install(`(defvar *v${REPLACEMENT}* 1)`);
    assert.deepEqual(await evaluate(`*v${REPLACEMENT}*`), integerValue(1), 'fixture: the well-formed variable holds 1');

    const illFormed = await attempt(() => install(`(defvar *v${HIGH}* 2)`));
    if (illFormed.error) assertInputRefusal(illFormed.error, `(defvar ${show(`*v${HIGH}*`)} 2)`);
    assert.deepEqual(
      await evaluate(`*v${REPLACEMENT}*`),
      integerValue(1),
      `(defvar ${show(`*v${HIGH}*`)} 2) was ${illFormed.error ? 'refused' : 'accepted'} and the DIFFERENT variable `
      + `${show(`*v${REPLACEMENT}*`)} no longer holds 1`,
    );
  });
});

test('Common Lisp source: a quoted symbol with a lone surrogate never takes the Symbol identity of the U+FFFD symbol', async () => {
  await withCommonLispAuthor(async ({runtime, imageId, evaluate}) => {
    const illFormed = await attempt(() => evaluate(`'q${HIGH}`));
    const wellFormed = await attempt(() => evaluate(`'q${REPLACEMENT}`));
    assertSeparated({
      label: `(quote ${show(`q${HIGH}`)}) then (quote ${show(`q${REPLACEMENT}`)})`,
      illFormed,
      wellFormed,
      identityOf: (symbol) => symbol,
    });
    const record = await runtime.images.getObject(imageId, wellFormed.value.objectId);
    assert.ok(
      Object.values(record.slots).some((slot) => slot.kind === 'text' && slot.value === `Q${REPLACEMENT}`),
      'the well-formed symbol keeps its own spelling',
    );
  });
});

test('control: two well-formed Common Lisp names that differ in one character keep separate functions and variables', async () => {
  await withCommonLispAuthor(async ({install, evaluate}) => {
    await install(`(defun f${REPLACEMENT} () 1) (defvar *v${REPLACEMENT}* 1)`);
    await install('(defun f￾ () 2) (defvar *v￾* 2)');
    assert.deepEqual(await evaluate(`(f${REPLACEMENT})`), integerValue(1));
    assert.deepEqual(await evaluate('(f￾)'), integerValue(2));
    assert.deepEqual(await evaluate(`*v${REPLACEMENT}*`), integerValue(1));
    assert.deepEqual(await evaluate('*v￾*'), integerValue(2));
  });
});

// 2d. WASM Block-tree installers: nested semantic block ids.
//
// The Smalltalk compiler derives nested block ids from structure (`root/block:0`, ...), so no
// language source reaches these. A stored `lagrange-code` semantic artifact is caller data, though,
// and its JSON text is well-formed even when a block id is not (JSON.stringify escapes a lone
// surrogate), so a hand-built or imported program does.

function renameNestedBlocks(program, mapping) {
  return JSON.parse(JSON.stringify(program), (key, value) => (
    key === 'blockId' && typeof value === 'string' && Object.hasOwn(mapping, value) ? mapping[value] : value
  ));
}

for (const [lane, source] of [
  ['lagrange-code/v0 (src/wasm/tree-installer.js)', '[ :x | [ :y | [ :z | x ] ] ]'],
  ['lagrange-code/v1 (src/wasm/tree-installer-v1.js)', '[ :x | | t | t := x. [ :y | | u | u := y. [ :z | x ] ] ]'],
]) {
  test(`installWasmBlockTree ${lane}: a nested block id with a lone surrogate never takes the derived ids of the U+FFFD block id`, async () => {
    await withRuntime(async (runtime) => {
      const imageId = 'trees';
      await runtime.images.createImage({id: imageId});
      const {semanticProgram, representation} = compileSymmetricSmalltalkBlock(source);
      assert.ok(lane.startsWith(representation), `fixture: ${source} compiles to ${representation}`);
      const nestedIds = [...JSON.stringify(semanticProgram).matchAll(/"blockId":"([^"]+)"/g)].map((match) => match[1]);
      assert.deepEqual(nestedIds, ['root/block:0', 'root/block:0/block:0'], 'fixture: one child and one grandchild Block');
      const install = async (id, mapping) => {
        const artifact = await runtime.images.putCodeArtifact(imageId, {
          id: `${id}:semantic`,
          languageId: 'symmetric-smalltalk',
          representation,
          content: textValue(JSON.stringify(renameNestedBlocks(semanticProgram, mapping))),
        });
        const installed = await installWasmBlockTree({
          images: runtime.images,
          compilation: runtime.compilation,
          semanticRef: objectRef(imageId, artifact.id),
          id,
        });
        return installed.nodes.filter((node) => node.semanticBlockId !== null).map((node) => node.block.id);
      };

      const illFormedAlone = await attempt(() => install('ill-formed-alone', {[nestedIds[0]]: `b${HIGH}`}));
      if (illFormedAlone.error) {
        assertInputRefusal(illFormedAlone.error, `nested block id ${show(`b${HIGH}`)}`);
        assert.equal((await install('well-formed-alone', {[nestedIds[0]]: `b${REPLACEMENT}`})).length, 2, 'the well-formed id stays usable');
        return;
      }
      // The ill-formed id is accepted on its own, so a tree holding the two DIFFERENT ids must install.
      const both = await attempt(() => install('both', {[nestedIds[0]]: `b${HIGH}`, [nestedIds[1]]: `b${REPLACEMENT}`}));
      assert.equal(
        both.error,
        undefined,
        `nested block ids ${show(`b${HIGH}`)} and ${show(`b${REPLACEMENT}`)}: each is accepted on its own, but a tree `
        + `holding both distinct ids cannot be installed: ${both.error?.name}: ${both.error?.message}`,
      );
      assert.equal(new Set(both.value).size, 2, 'two nested blocks, two prototype Block ids');
    });
  });
}

test('control: installWasmBlockTree installs a tree whose nested block ids are distinct well-formed text', async () => {
  await withRuntime(async (runtime) => {
    const imageId = 'trees';
    await runtime.images.createImage({id: imageId});
    const {semanticProgram, representation} = compileSymmetricSmalltalkBlock('[ :x | [ :y | [ :z | x ] ] ]');
    const artifact = await runtime.images.putCodeArtifact(imageId, {
      id: 'control:semantic',
      languageId: 'symmetric-smalltalk',
      representation,
      content: textValue(JSON.stringify(renameNestedBlocks(semanticProgram, {
        'root/block:0': `b${REPLACEMENT}`,
        'root/block:0/block:0': 'b￾',
      }))),
    });
    const installed = await installWasmBlockTree({
      images: runtime.images, compilation: runtime.compilation, semanticRef: objectRef(imageId, artifact.id), id: 'control',
    });
    const prototypes = installed.nodes.filter((node) => node.semanticBlockId !== null).map((node) => node.block.id);
    assert.equal(new Set(prototypes).size, 2);
  });
});
