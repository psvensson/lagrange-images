import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OBJECT_READ_OPERATION,
  OBJECT_WRITE_OPERATION,
  PROJECT_MATERIALIZE_OPERATION,
  PROJECT_MATERIALIZE_RECORD_KINDS,
  authorizedReadProjectDescriptor,
  authorizedRenameProject,
  authorizedReadProject,
  branchObjectId,
  createProject,
  createRuntime,
  imageResource,
  objectRef,
  objectResource,
  objectVersionToken,
  parseImageResource,
  parseObjectResource,
  parseProjectMaterializeResource,
  projectMaterializeResource,
  projectObjectId,
  projectTestEntryResource,
  smalltalkMethodPositionResource,
  textValue,
} from '../src/runtime.js';
import {foreignRuntimeCallResource, parseForeignRuntimeCallResource} from '../src/authority/object-resource.js';
import {collectionRecord, streamRoute} from '../src/backend/lagrange-schema.js';
import {pinnedRef} from '../src/value/scalars.js';
import {createObjectRecord, createShapeRecord} from '../src/object/model.js';
import {createBlockRecord, createCodeArtifactRecord, createLexicalEnvironmentRecord} from '../src/execution/model.js';
import {parseObjectVersionToken} from '../src/object/version-token.js';
import {requireObjectsInCanonicalOrder, requireProjectMaterializations} from '../src/project/object-demands.js';
import {parseSmalltalkMethodPositionToken, smalltalkMethodPositionToken} from '../src/language/smalltalk-method-position-token.js';
import {commonLispDefinitionResource, commonLispProgramResource} from '../src/language/common-lisp-definition-resource.js';

// An authority resource name must be injective over every identifier the system accepts (bead
// lagrange-images-d9ga). A lone UTF-16 surrogate has no UTF-8 encoding; an encoder that replaces
// it with U+FFFD gives the id holding the surrogate and the id holding U+FFFD one name, and a
// grant on one of two different objects then authorizes the other.

const LONE = '\uD800';
const REPLACEMENT = '�';
const IMG = 'img';

const grant = (operation, imageId, objectId) => ({operation, resource: objectResource(imageId, objectId)});

async function withRuntime(body) {
  const runtime = await createRuntime({backend: {mode: 'mock'}});
  try {
    return await body(runtime);
  } finally {
    await runtime.close();
  }
}

function requireWith(runtime, grants) {
  const context = runtime.authority.issue({principal: 'caller', grants});
  return (demand) => runtime.authority.require(context, demand);
}

// Either outcome is acceptable for an ill-formed id: it is refused where it enters, or it is
// named distinctly. What must never happen is that it is accepted AND shares a name.
function namesOrRefusal(build) {
  try {
    return {name: build()};
  } catch (error) {
    assert.ok(error instanceof TypeError, `${error.name}: ${error.message}`);
    return {refused: true};
  }
}

test('two different object ids never share an object resource name', () => {
  for (const [a, b] of [
    [`p${LONE}`, `p${REPLACEMENT}`],
    [`${LONE}`, `${REPLACEMENT}`],
    [`a\uDC00b`, `a${REPLACEMENT}b`],
    [`\uDBFF`, `${REPLACEMENT}`],
  ]) {
    assert.notEqual(a, b);
    const left = namesOrRefusal(() => objectResource(IMG, a));
    const right = namesOrRefusal(() => objectResource(IMG, b));
    if (left.name !== undefined && right.name !== undefined) {
      assert.notEqual(left.name, right.name, `object ids ${JSON.stringify(a)} and ${JSON.stringify(b)} share a resource name`);
    }
    const leftImage = namesOrRefusal(() => objectResource(a, 'x'));
    const rightImage = namesOrRefusal(() => objectResource(b, 'x'));
    if (leftImage.name !== undefined && rightImage.name !== undefined) {
      assert.notEqual(leftImage.name, rightImage.name, `image ids ${JSON.stringify(a)} and ${JSON.stringify(b)} share a resource name`);
    }
  }
});

test('a read grant on one Project does not read a different Project whose id differs by a lone surrogate', async () => {
  await withRuntime(async (runtime) => {
    const {images} = runtime;
    await images.createImage({id: IMG});
    const granted = `p${REPLACEMENT}`;
    const victim = `p${LONE}`;
    await createProject({images, imageId: IMG, projectId: granted, name: 'granted'});
    // The victim Project: if its id is refused where it enters, there is nothing to protect.
    let victimExists = true;
    try {
      await createProject({images, imageId: IMG, projectId: victim, name: 'victim-secret'});
    } catch (error) {
      assert.ok(error instanceof TypeError, `${error.name}: ${error.message}`);
      victimExists = false;
    }
    const require = requireWith(runtime, [grant(OBJECT_READ_OPERATION, IMG, projectObjectId(granted))]);
    // The caller holds read on `granted` only and asks for `victim`.
    let leaked = null;
    try {
      leaked = await authorizedReadProjectDescriptor({images, imageId: IMG, projectId: victim, require});
    } catch (error) {
      assert.ok(['AuthorityError', 'TypeError'].includes(error.name), `${error.name}: ${error.message}`);
    }
    assert.equal(leaked, null, `the caller read Project ${JSON.stringify(leaked?.name)} (victim stored: ${victimExists}) with a grant on a different Project`);
  });
});

test('a write grant on one Project does not rename a different Project whose id differs by a lone surrogate', async () => {
  await withRuntime(async (runtime) => {
    const {images} = runtime;
    await images.createImage({id: IMG});
    const granted = `p${REPLACEMENT}`;
    const victim = `p${LONE}`;
    await createProject({images, imageId: IMG, projectId: granted, name: 'granted'});
    try {
      await createProject({images, imageId: IMG, projectId: victim, name: 'victim'});
    } catch (error) {
      assert.ok(error instanceof TypeError, `${error.name}: ${error.message}`);
      return; // refused where it enters: nothing to protect
    }
    // The owner of the victim reads its version token under its own, legitimate authority.
    const {versionToken} = await authorizedReadProject({images, imageId: IMG, projectId: victim, require: () => {}});
    const require = requireWith(runtime, [grant(OBJECT_WRITE_OPERATION, IMG, projectObjectId(granted))]);
    let renamed = false;
    try {
      await authorizedRenameProject({images, imageId: IMG, projectId: victim, name: 'taken-over', expectedVersionToken: versionToken, require});
      renamed = true;
    } catch (error) {
      assert.ok(['AuthorityError', 'TypeError', 'ObjectVersionTokenError'].includes(error.name), `${error.name}: ${error.message}`);
    }
    const after = await authorizedReadProjectDescriptor({images, imageId: IMG, projectId: victim, require: () => {}});
    assert.equal(renamed, false, 'the rename was accepted with a grant on a different Project');
    assert.equal(after.name, 'victim');
  });
});

test('a grant on an object in one Image does not reach the same object id in an Image whose id differs by a lone surrogate', async () => {
  await withRuntime(async (runtime) => {
    const {images} = runtime;
    const grantedImage = `i${REPLACEMENT}`;
    const victimImage = `i${LONE}`;
    await images.createImage({id: grantedImage});
    await createProject({images, imageId: grantedImage, projectId: 'p', name: 'granted'});
    try {
      await images.createImage({id: victimImage});
      await createProject({images, imageId: victimImage, projectId: 'p', name: 'victim-secret'});
    } catch (error) {
      assert.ok(error instanceof TypeError, `${error.name}: ${error.message}`);
      return; // refused where it enters: nothing to protect
    }
    const require = requireWith(runtime, [grant(OBJECT_READ_OPERATION, grantedImage, projectObjectId('p'))]);
    let leaked = null;
    try {
      leaked = await authorizedReadProjectDescriptor({images, imageId: victimImage, projectId: 'p', require});
    } catch (error) {
      assert.ok(['AuthorityError', 'TypeError'].includes(error.name), `${error.name}: ${error.message}`);
    }
    assert.equal(leaked, null, `the caller read Project ${JSON.stringify(leaked?.name)} in another Image`);
  });
});

// ── The repair (ADR 0108): ill-formed text is refused wherever an identity is derived or admitted ──

const ILL_FORMED = [
  '\uD800', 'a\uD800', '\uD800a', 'a\uDC00b', '\uDBFF', '\uDC00\uD800', '\uD83D', '\uD83D😀',
];
// Well-formed neighbours, including the replacement character itself and a leading U+FEFF: all
// accepted, all named distinctly.
const WELL_FORMED = ['a', '�', 'a�', '�a', 'a�b', '\u{1F600}', 'a\u{1F600}b', '﻿', '﻿a', 'a/b', 'a.b', 'ß'];

const handRef = (imageId, objectId) => Object.freeze({kind: 'ref', imageId, objectId});

// Every function that derives a name, an object id or a storage key from identifier text.
const ENCODERS = {
  'imageResource (imageId)': (text) => imageResource(text),
  'objectResource (imageId)': (text) => objectResource(text, 'o'),
  'objectResource (objectId)': (text) => objectResource('i', text),
  'projectMaterializeResource (imageId)': (text) => projectMaterializeResource(text, 'p', 'object'),
  'projectMaterializeResource (projectId)': (text) => projectMaterializeResource('i', text, 'object'),
  'projectMaterializeResource (code-artifact representation)': (text) => projectMaterializeResource('i', 'p', 'code-artifact', {representation: text}),
  'foreignRuntimeCallResource (imageId)': (text) => foreignRuntimeCallResource(text, 'd'),
  'foreignRuntimeCallResource (definitionId)': (text) => foreignRuntimeCallResource('i', text),
  'foreignRuntimeCallResource (string target)': (text) => foreignRuntimeCallResource('i', 'd', `t${text}`),
  'smalltalkMethodPositionResource (class id)': (text) => smalltalkMethodPositionResource('i', handRef('i', text), 'sel'),
  'smalltalkMethodPositionResource (selector)': (text) => smalltalkMethodPositionResource('i', handRef('i', 'c'), text),
  'commonLispDefinitionResource (namespaceId)': (text) => commonLispDefinitionResource('i', 'function', 'F', {namespaceId: text}),
  'commonLispProgramResource (imageId)': (text) => commonLispProgramResource(text, '(defun f () 1)'),
  'commonLispProgramResource (namespaceId)': (text) => commonLispProgramResource('i', '(defun f () 1)', {namespaceId: text}),
  'commonLispProgramResource (program text)': (text) => commonLispProgramResource('i', `(defun f () "${text}")`),
  'projectTestEntryResource (block id)': (text) => projectTestEntryResource({kind: 'block', block: handRef('i', text)}),
  'projectTestEntryResource (selector)': (text) => projectTestEntryResource({
    kind: 'send', receiver: handRef('i', 'r'), languageId: 'symmetric-smalltalk', selector: text,
  }),
  'branchObjectId (branch name)': (text) => branchObjectId(text),
  'smalltalkMethodPositionToken (selector)': (text) => smalltalkMethodPositionToken({
    imageId: 'i', classRef: handRef('i', 'c'), selector: text, method: handRef('i', 'm'),
  }),
  'smalltalkMethodPositionToken (method id)': (text) => smalltalkMethodPositionToken({
    imageId: 'i', classRef: handRef('i', 'c'), selector: 'sel', method: handRef('i', text),
  }),
  'objectVersionToken (objectId)': (text) => objectVersionToken('i', text, 1),
  'Lagrange record key': (text) => collectionRecord('c', text).id,
  'Lagrange collection name': (text) => collectionRecord(text, 'k').id,
  'Lagrange stream name': (text) => streamRoute(text).id,
  'Lagrange Image history stream': (text) => streamRoute(`image:${text}:history`).id,
};

for (const [label, encode] of Object.entries(ENCODERS)) {
  test(`${label}: ill-formed text is refused and well-formed text is named distinctly`, () => {
    for (const text of ILL_FORMED) {
      assert.throws(() => encode(text), TypeError, `${label} accepted ${JSON.stringify(text)}`);
    }
    const names = new Map();
    for (const text of WELL_FORMED) {
      const name = encode(text);
      assert.equal(names.has(name), false, `${label}: ${JSON.stringify(text)} and ${JSON.stringify(names.get(name))} share ${name}`);
      names.set(name, text);
    }
  });
}

test('the Common Lisp definition name is refused when ill-formed; its case folding is the language rule, not a collision', () => {
  for (const text of ILL_FORMED) {
    assert.throws(() => commonLispDefinitionResource('i', 'function', `f${text}`), TypeError, JSON.stringify(text));
  }
  assert.equal(commonLispDefinitionResource('i', 'function', 'fee'), commonLispDefinitionResource('i', 'function', 'FEE'));
  assert.notEqual(commonLispDefinitionResource('i', 'function', 'fee'), commonLispDefinitionResource('i', 'function', 'f�'));
});

test('parseImageResource is the exact inverse of imageResource', () => {
  for (const imageId of WELL_FORMED) {
    assert.deepEqual(parseImageResource(imageResource(imageId)), {imageId});
  }
  // Not a name imageResource returns: bytes that are not UTF-8, non-canonical base64, an empty
  // name, a padded name, a separator, an overlong encoding.
  for (const name of ['_w', 'YR', '', 'YQ==', 'YQ.YQ', 'wIA']) {
    assert.throws(() => parseImageResource(name), TypeError, name);
  }
});

test('parseObjectResource is the exact inverse of objectResource', () => {
  for (const imageId of WELL_FORMED) {
    for (const objectId of WELL_FORMED) {
      assert.deepEqual(parseObjectResource(objectResource(imageId, objectId)), {imageId, objectId});
    }
  }
  // Not a name objectResource returns: bytes that are not UTF-8, non-canonical base64, an empty
  // part, a padded part, a missing or extra separator.
  for (const name of ['_w.YQ', 'YQ._w', 'YR.YQ', 'YQ.YR', '.YQ', 'YQ.', 'YQ', 'YQ.YQ.YQ', 'YQ==.YQ', 'wIA.YQ']) {
    assert.throws(() => parseObjectResource(name), TypeError, name);
  }
});

test('parseForeignRuntimeCallResource refuses a name the encoder does not return and keeps a leading U+FEFF', () => {
  for (const name of ['_w.YQ', 'YQ._w', 'YQ.YQ._w', 'YR.YQ', '.YQ', 'YQ.']) {
    assert.throws(() => parseForeignRuntimeCallResource(name), TypeError, name);
  }
  assert.deepEqual(
    parseForeignRuntimeCallResource(foreignRuntimeCallResource('﻿i', '﻿d', '﻿t')),
    {imageId: '﻿i', definitionId: '﻿d', target: '﻿t'},
  );
});

// The constructors are the admission point for a record's id and Image id. They are asserted
// directly: through the Image service an ill-formed id is also stopped by the reference the
// service builds to look the record up, which would hide a constructor that had lost its check.
const RECORD_CONSTRUCTORS = {
  createShapeRecord: (id, imageId) => createShapeRecord({id, imageId, slots: []}),
  createObjectRecord: (id, imageId) => createObjectRecord({id, imageId, shape: objectRef('i', 'shape'), slots: {}}),
  createCodeArtifactRecord: (id, imageId) => createCodeArtifactRecord({
    id, imageId, representation: 'source', content: textValue('x'),
  }),
  createLexicalEnvironmentRecord: (id, imageId) => createLexicalEnvironmentRecord({id, imageId}),
  createBlockRecord: (id, imageId) => createBlockRecord({id, imageId, code: objectRef('i', 'code')}),
};

for (const [label, construct] of Object.entries(RECORD_CONSTRUCTORS)) {
  test(`${label} refuses an ill-formed id and an ill-formed Image id`, () => {
    assert.equal(construct('r', 'i').id, 'r');
    for (const text of ILL_FORMED) {
      assert.throws(() => construct(`r${text}`, 'i'), /id must be well-formed Unicode text/, `${label} id ${JSON.stringify(text)}`);
      assert.throws(() => construct('r', `i${text}`), /imageId must be well-formed Unicode text/, `${label} imageId ${JSON.stringify(text)}`);
    }
    for (const text of WELL_FORMED) {
      const record = construct(`r${text}`, `i${text}`);
      assert.deepEqual([record.id, record.imageId], [`r${text}`, `i${text}`]);
    }
  });
}

test('a reference-shaped object with an ill-formed id is still kept out of record and Image metadata', async () => {
  await withRuntime(async (runtime) => {
    const {images} = runtime;
    await images.createImage({id: IMG});
    await images.putShape(IMG, {id: 'shape', slots: []});
    for (const hidden of [
      {kind: 'ref', imageId: IMG, objectId: `x${LONE}`},
      {kind: 'ref', imageId: `i${LONE}`, objectId: 'x'},
      {kind: 'pinned-ref', imageId: IMG, objectId: `x${LONE}`, revision: '1'},
      {kind: 'ref', imageId: IMG, objectId: 'x'},
    ]) {
      await assert.rejects(
        images.putObject(IMG, {id: 'holder', shape: objectRef(IMG, 'shape'), slots: {}, metadata: {hidden}}),
        /must not contain object references/,
      );
      await assert.rejects(images.createImage({id: 'other', metadata: {hidden}}), /must not contain object references/);
    }
    assert.equal(await images.getObject(IMG, 'holder'), null);
  });
});

test('a foreign runtime record target is refused when a key or a value is ill-formed, never escaped', () => {
  for (const text of ILL_FORMED) {
    assert.throws(() => foreignRuntimeCallResource('i', 'd', {a: `v${text}`}), TypeError);
    assert.throws(() => foreignRuntimeCallResource('i', 'd', {[`k${text}`]: 'v'}), TypeError);
  }
  assert.notEqual(foreignRuntimeCallResource('i', 'd', {a: 'v\uFFFD'}), foreignRuntimeCallResource('i', 'd', {a: 'v'}));
});

test('a list of demands with one identity that cannot be named demands nothing', () => {
  const demands = [];
  assert.throws(() => requireObjectsInCanonicalOrder((demand) => { demands.push(demand); }, OBJECT_READ_OPERATION, [
    {imageId: IMG, objectId: 'a'},
    {imageId: IMG, objectId: `z${LONE}`},
  ]), TypeError);
  assert.deepEqual(demands, []);
});

test('the token owners refuse an ill-formed id as their own input error', () => {
  for (const text of ILL_FORMED) {
    assert.throws(() => objectVersionToken('i', `o${text}`, 1), {name: 'ObjectVersionTokenError'});
    assert.throws(() => objectVersionToken(`i${text}`, 'o', 1), {name: 'ObjectVersionTokenError'});
    assert.throws(
      () => parseObjectVersionToken(objectVersionToken('i', 'o', 1), 'i', `o${text}`),
      {name: 'ObjectVersionTokenError'},
    );
    const position = {imageId: 'i', classRef: handRef('i', 'c'), selector: `s${text}`};
    assert.throws(() => smalltalkMethodPositionToken({...position, method: handRef('i', 'm')}), {name: 'SmalltalkMethodPositionTokenError'});
    assert.throws(
      () => parseSmalltalkMethodPositionToken(
        smalltalkMethodPositionToken({...position, selector: 's', method: handRef('i', 'm')}), position,
      ),
      {name: 'SmalltalkMethodPositionTokenError'},
    );
  }
});

test('a method position token parses for an id that begins with U+FEFF', () => {
  const position = {imageId: 'i', classRef: handRef('i', 'c'), selector: '\uFEFFsel'};
  const method = handRef('i', '\uFEFFm');
  const token = smalltalkMethodPositionToken({...position, method});
  assert.deepEqual({...parseSmalltalkMethodPositionToken(token, position)}, {imageId: 'i', objectId: '\uFEFFm'});
});

test('a reference cannot name an ill-formed Image id or object id', () => {
  for (const text of ILL_FORMED) {
    assert.throws(() => objectRef(text, 'o'), TypeError);
    assert.throws(() => objectRef('i', text), TypeError);
    assert.throws(() => pinnedRef(text, 'o', 1), TypeError);
    assert.throws(() => pinnedRef('i', text, 1), TypeError);
  }
  for (const text of WELL_FORMED) {
    assert.deepEqual(objectRef(text, text), {kind: 'ref', imageId: text, objectId: text});
  }
});

// Records every call that reaches the backend. The methods are replaced ON the backend object,
// because the Image service, its locator and its remote resolution each hold their own reference
// to it: a wrapper installed on the service alone would not see a record read.
const BACKEND_METHODS = ['get', 'put', 'scan', 'append', 'appendAtRevision', 'readStream', 'streamHead', 'transaction'];
function recordingBackend(runtime) {
  const calls = [];
  const backend = runtime.images.backend;
  const patched = [];
  for (const method of BACKEND_METHODS) {
    const original = backend[method];
    if (typeof original !== 'function') continue;
    const hadOwn = Object.hasOwn(backend, method);
    backend[method] = function recorded(...args) {
      calls.push(method);
      return original.apply(this, args);
    };
    patched.push({method, original, hadOwn});
  }
  return {
    calls,
    restore() {
      for (const {method, original, hadOwn} of patched) {
        if (hadOwn) backend[method] = original;
        else delete backend[method];
      }
    },
  };
}

test('the backend recorder sees the reads of an authorized seam', async () => {
  await withRuntime(async (runtime) => {
    const {images} = runtime;
    await images.createImage({id: IMG});
    await createProject({images, imageId: IMG, projectId: 'p', name: 'p'});
    const recording = recordingBackend(runtime);
    try {
      await authorizedReadProjectDescriptor({images, imageId: IMG, projectId: 'p', require: () => {}});
    } finally {
      recording.restore();
    }
    assert.ok(recording.calls.length > 0, 'no backend call was recorded for a successful read');
    await authorizedReadProjectDescriptor({images, imageId: IMG, projectId: 'p', require: () => {}});
  });
});

test('an Image is never created under an ill-formed id, and the refusal precedes every backend access', async () => {
  await withRuntime(async (runtime) => {
    const recording = recordingBackend(runtime);
    try {
      for (const text of ILL_FORMED) {
        await assert.rejects(runtime.images.createImage({id: `i${text}`}), TypeError);
      }
      assert.deepEqual(recording.calls, []);
    } finally {
      recording.restore();
    }
    for (const text of WELL_FORMED) {
      assert.equal((await runtime.images.createImage({id: `i${text}`})).id, `i${text}`);
    }
  });
});

test('no record of any kind is stored under an ill-formed id, and nothing is written when one is refused', async () => {
  await withRuntime(async (runtime) => {
    const {images} = runtime;
    await images.createImage({id: IMG});
    await images.putShape(IMG, {id: 'shape', slots: []});
    const code = await images.putCodeArtifact(IMG, {id: 'code', representation: 'source', content: textValue('x')});
    const before = await images.frontier(IMG);
    for (const text of ILL_FORMED) {
      const id = `r${text}`;
      const shapeRef = objectRef(IMG, 'shape');
      await assert.rejects(images.putShape(IMG, {id, slots: []}), TypeError);
      await assert.rejects(images.putObject(IMG, {id, shape: shapeRef, slots: {}}), TypeError);
      await assert.rejects(images.putCodeArtifact(IMG, {id, representation: 'source', content: textValue('x')}), TypeError);
      await assert.rejects(images.putLexicalEnvironment(IMG, {id}), TypeError);
      await assert.rejects(images.putBlock(IMG, {id, code: objectRef(IMG, code.id)}), TypeError);
      await assert.rejects(images.createRecords(IMG, [
        {kind: 'object', id: 'fine', shape: shapeRef, slots: {}},
        {kind: 'object', id, shape: shapeRef, slots: {}},
      ]), TypeError);
      await assert.rejects(images.snapshot(IMG, {id}), TypeError);
    }
    assert.equal(await images.frontier(IMG), before, 'a refused record moved the Image');
    assert.equal(await images.getObject(IMG, 'fine'), null);
    for (const text of WELL_FORMED) {
      const stored = await images.putObject(IMG, {id: `r${text}`, shape: objectRef(IMG, 'shape'), slots: {}});
      assert.equal(stored.id, `r${text}`);
    }
  });
});

test('an authorized seam given an ill-formed id refuses before any demand and any Image access', async () => {
  await withRuntime(async (runtime) => {
    const {images} = runtime;
    await images.createImage({id: IMG});
    await createProject({images, imageId: IMG, projectId: `p${REPLACEMENT}`, name: 'granted'});
    const recording = recordingBackend(runtime);
    const demands = [];
    try {
      await assert.rejects(authorizedReadProjectDescriptor({
        images, imageId: IMG, projectId: `p${LONE}`, require: (demand) => { demands.push(demand); },
      }), TypeError);
      await assert.rejects(authorizedReadProjectDescriptor({
        images, imageId: `i${LONE}`, projectId: 'p', require: (demand) => { demands.push(demand); },
      }), TypeError);
      assert.deepEqual(demands, []);
      assert.deepEqual(recording.calls, []);
    } finally {
      recording.restore();
    }
  });
});

test('projectMaterializeResource and parseProjectMaterializeResource are strict injective inverses over the closed kind vocabulary', () => {
  assert.equal(PROJECT_MATERIALIZE_OPERATION, 'project/materialize');
  assert.deepEqual(PROJECT_MATERIALIZE_RECORD_KINDS, ['shape', 'object', 'code-artifact', 'lexical-environment', 'block']);
  assert.ok(Object.isFrozen(PROJECT_MATERIALIZE_RECORD_KINDS));

  const seen = new Set();
  for (const imageId of ['img', 'a.b', 'a/b', 'i', '\uFEFFimg']) {
    for (const projectId of ['app', 'a.b', 'org/app', 'p', '\uFEFFapp']) {
      for (const kind of PROJECT_MATERIALIZE_RECORD_KINDS) {
        if (kind === 'code-artifact') {
          for (const representation of ['neutral-expression/v0', 'wasm-module/v2', 'rep.dot', 'rep']) {
            const resource = projectMaterializeResource(imageId, projectId, kind, {representation});
            assert.equal(resource.split('.').length, 4, `code-artifact resource must have 4 parts: ${resource}`);
            assert.equal(seen.has(resource), false, `duplicate resource ${resource}`);
            seen.add(resource);
            assert.deepEqual(parseProjectMaterializeResource(resource), {imageId, projectId, kind, representation});
            // Disjoint from imageResource (1 part) and objectResource (2 parts).
            assert.throws(() => parseImageResource(resource), TypeError);
            assert.throws(() => parseObjectResource(resource), TypeError);
          }
        } else {
          const resource = projectMaterializeResource(imageId, projectId, kind);
          assert.equal(resource.split('.').length, 3, `${kind} resource must have 3 parts: ${resource}`);
          assert.equal(seen.has(resource), false, `duplicate resource ${resource}`);
          seen.add(resource);
          assert.deepEqual(parseProjectMaterializeResource(resource), {imageId, projectId, kind, representation: null});
          assert.throws(() => parseImageResource(resource), TypeError);
          assert.throws(() => parseObjectResource(resource), TypeError);
        }
      }
    }
  }

  // Closed vocabulary, representation enforcement, `/member/` rejection, and unknown options.
  assert.throws(() => projectMaterializeResource('i', 'p', 'unknown-kind'), TypeError);
  assert.throws(() => projectMaterializeResource('i', 'p', ''), TypeError);
  assert.throws(() => projectMaterializeResource('i', 'p', 'code-artifact'), TypeError);
  assert.throws(() => projectMaterializeResource('i', 'p', 'code-artifact', {representation: ''}), TypeError);
  assert.throws(() => projectMaterializeResource('i', 'p', 'object', {representation: 'unexpected'}), TypeError);
  assert.throws(() => projectMaterializeResource('i', 'p', 'block', {representation: 'unexpected'}), TypeError);
  assert.throws(() => projectMaterializeResource('i', 'p', 'shape', {extra: 'x'}), TypeError);
  assert.throws(() => projectMaterializeResource('i', 'app/member/sub', 'object'), TypeError);
  assert.throws(() => projectMaterializeResource('i', 'p', 'object', null), TypeError);

  // parseProjectMaterializeResource rejects malformed, non-canonical, wrong-arity, or `/member/` encodings.
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
  for (const invalid of [
    '',
    'YQ',
    'YQ.YQ',
    'YQ.YQ.YQ.YQ.YQ',
    `${b64('i')}.${b64('p')}.${b64('code-artifact')}`,
    `${b64('i')}.${b64('p')}.${b64('object')}.${b64('extra')}`,
    `${b64('i')}.${b64('p')}.${b64('unknown')}`,
    `${b64('i')}.${b64('a/member/b')}.${b64('object')}`,
    `_w.${b64('p')}.${b64('object')}`,
    `${b64('i')}._w.${b64('object')}`,
    `YR.${b64('p')}.${b64('object')}`,
    `${b64('i')}.${b64('p')}.${b64('object')}==`,
  ]) {
    assert.throws(() => parseProjectMaterializeResource(invalid), TypeError, `should reject ${invalid}`);
  }
});

test('requireProjectMaterializations deduplicates, sorts canonically, builds all resources upfront, and enforces synchronous require', () => {
  const demands = [];
  requireProjectMaterializations((demand) => { demands.push(demand); }, {
    imageId: 'img',
    projectId: 'app',
    entries: [
      {kind: 'shape'},
      {kind: 'code-artifact', representation: 'zeta/v1'},
      {kind: 'object'},
      {kind: 'code-artifact', representation: 'alpha/v1'},
      {kind: 'shape'},
      {kind: 'code-artifact', representation: 'zeta/v1'},
      {kind: 'block'},
    ],
  });
  assert.deepEqual(demands, [
    {operation: PROJECT_MATERIALIZE_OPERATION, resource: projectMaterializeResource('img', 'app', 'block')},
    {operation: PROJECT_MATERIALIZE_OPERATION, resource: projectMaterializeResource('img', 'app', 'code-artifact', {representation: 'alpha/v1'})},
    {operation: PROJECT_MATERIALIZE_OPERATION, resource: projectMaterializeResource('img', 'app', 'code-artifact', {representation: 'zeta/v1'})},
    {operation: PROJECT_MATERIALIZE_OPERATION, resource: projectMaterializeResource('img', 'app', 'object')},
    {operation: PROJECT_MATERIALIZE_OPERATION, resource: projectMaterializeResource('img', 'app', 'shape')},
  ]);

  // One invalid entry refuses the entire list with zero demands.
  const badDemands = [];
  assert.throws(() => requireProjectMaterializations((demand) => { badDemands.push(demand); }, {
    imageId: 'img',
    projectId: 'app',
    entries: [{kind: 'object'}, {kind: 'code-artifact', representation: `bad${LONE}`}],
  }), TypeError);
  assert.deepEqual(badDemands, []);

  // Async or non-undefined-returning require is refused synchronously.
  assert.throws(() => requireProjectMaterializations(async () => {}, {
    imageId: 'img', projectId: 'app', entries: [{kind: 'object'}],
  }), TypeError);
  assert.throws(() => requireProjectMaterializations(() => true, {
    imageId: 'img', projectId: 'app', entries: [{kind: 'object'}],
  }), TypeError);
});
