import {getDefaultCryptoProvider} from '../support/default-crypto.js';
import {base64urlEncode, bytesToHex, utf8EncodeStrict} from '../support/portable-bytes.js';

// Public authority vocabulary for reading the CURRENT in-image Common Lisp definition at one
// logical namespace position. The position is stable while immutable Block/CodeArtifact revisions
// or variable bindings change, and is nameable from the public semantic locator alone: imageId,
// namespaceId, definition kind ('function' | 'macro' | 'struct' | 'variable'), and symbol name.
// Naming it reads no graph state and discloses no definition existence.
//
// Every input part is encoded independently with base64url (which excludes `.`), so the four-part
// resource string is injective by construction and cannot alias across images, namespaces, kinds,
// or symbol names (including Lisp-2 function vs variable bindings of the same symbol).
const COMMON_LISP_DEFINITION_RESOURCE_V0 = 'common-lisp-definition-resource/v0';
const COMMON_LISP_DEFINITION_READ_OPERATION = 'common-lisp-definition/read';
const COMMON_LISP_DEFINITION_WRITE_OPERATION = 'common-lisp-definition/write';
// Evaluating the code of ONE Common Lisp program while an authorized seam installs it or replaces a
// definition with it (ADR 0111): a reader-macro handler, a DEFMACRO or long-form DEFSETF body run to
// expand it, a DEFPARAMETER, DEFVAR, DEFSTRUCT or DEFCLASS init form that is not a literal, or a
// system component's top-level expression. Its resource is `commonLispProgramResource` below: the
// Image, the namespace installed into, and the identity of the exact program text. No
// `object/write`, `object/read` or `common-lisp-definition/write` grant implies it, and it implies
// none of them. It admits the evaluation; it does not confine what the evaluated code does, which
// runs with no authority context of its own.
const COMMON_LISP_PROGRAM_EXECUTE_OPERATION = 'common-lisp-program/execute';
const COMMON_LISP_PROGRAM_RESOURCE_V0 = 'common-lisp-program-resource/v0';
const PROGRAM_IDENTITY_PREFIX = 'sha256:';
const COMMON_LISP_NAMESPACE_ID = 'common-lisp/namespace/v1';
const PART_SEPARATOR = '.';

const COMMON_LISP_DEFINITION_KIND = Object.freeze({
  FUNCTION: 'function',
  MACRO: 'macro',
  STRUCT: 'struct',
  CLASS: 'class',
  GENERIC: 'generic',
  VARIABLE: 'variable',
  SYSTEM: 'system',
});

const VALID_DEFINITION_KINDS = new Set(Object.values(COMMON_LISP_DEFINITION_KIND));

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertCommonLispDefinitionKind(kind, label = 'Common Lisp definition kind') {
  if (!VALID_DEFINITION_KINDS.has(kind)) {
    throw new TypeError(
      `${label} must be one of function, macro, struct, class, generic, variable, system; got ${String(kind)}`,
    );
  }
  return kind;
}

// Ill-formed text is refused, never replaced by U+FFFD: the name stays injective (ADR 0108).
function encodePart(value, label) {
  return base64urlEncode(utf8EncodeStrict(value, label));
}

function commonLispDefinitionResource(
  imageId,
  kind,
  name,
  {namespaceId = COMMON_LISP_NAMESPACE_ID} = {},
) {
  const localImageId = requiredText(imageId, 'Common Lisp definition resource imageId');
  const localNamespaceId = requiredText(namespaceId, 'Common Lisp definition resource namespaceId');
  const validKind = assertCommonLispDefinitionKind(kind, 'Common Lisp definition resource kind');
  const canonicalName = requiredText(name, 'Common Lisp definition resource name').toUpperCase();
  return [
    encodePart(localImageId, 'Common Lisp definition resource imageId'),
    encodePart(localNamespaceId, 'Common Lisp definition resource namespaceId'),
    encodePart(validKind, 'Common Lisp definition resource kind'),
    encodePart(canonicalName, 'Common Lisp definition resource name'),
  ].join(PART_SEPARATOR);
}

// The identity of a program: the SHA-256 of the UTF-8 bytes of its exact source text. It is the
// text itself that is named, before reading: two texts that read to the same forms are two
// programs. The encoding is strict (ADR 0108): ill-formed text is refused, never replaced by
// U+FFFD, so two different texts never hash the same bytes.
function commonLispProgramIdentity(source) {
  const text = requiredText(source, 'Common Lisp program source');
  const bytes = utf8EncodeStrict(text, 'Common Lisp program source');
  return `${PROGRAM_IDENTITY_PREFIX}${bytesToHex(getDefaultCryptoProvider().sha256(bytes))}`;
}

// The canonical `common-lisp-program-resource/v0` name of one program in one namespace of one
// Image. Pure: naming it reads no graph state. Three parts, each encoded independently with the
// strict encoder above and base64url (which excludes `.`), so the parts cannot run into one
// another: a different Image, a different namespace or a different program identity is a different
// resource string.
function commonLispProgramResource(
  imageId,
  source,
  {namespaceId = COMMON_LISP_NAMESPACE_ID} = {},
) {
  const localImageId = requiredText(imageId, 'Common Lisp program resource imageId');
  const localNamespaceId = requiredText(namespaceId, 'Common Lisp program resource namespaceId');
  return [
    encodePart(localImageId, 'Common Lisp program resource imageId'),
    encodePart(localNamespaceId, 'Common Lisp program resource namespaceId'),
    encodePart(commonLispProgramIdentity(source), 'Common Lisp program resource identity'),
  ].join(PART_SEPARATOR);
}

export {
  COMMON_LISP_DEFINITION_KIND,
  COMMON_LISP_DEFINITION_READ_OPERATION,
  COMMON_LISP_DEFINITION_RESOURCE_V0,
  COMMON_LISP_DEFINITION_WRITE_OPERATION,
  COMMON_LISP_PROGRAM_EXECUTE_OPERATION,
  COMMON_LISP_PROGRAM_RESOURCE_V0,
  assertCommonLispDefinitionKind,
  commonLispDefinitionResource,
  commonLispProgramIdentity,
  commonLispProgramResource,
};
