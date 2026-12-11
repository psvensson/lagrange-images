import {
  base64urlDecode, base64urlEncode, requireWellFormedText, utf8DecodeStrict, utf8EncodeStrict,
} from '../support/portable-bytes.js';

// Canonical authority resource names for image objects, per ADR 0039 decision 5.
//
// Concatenating identifiers is unsafe. Neither imageId nor objectId forbids a separator, so
// `imageId + '/' + objectId` is not injective — both of these are accepted today and collide:
//
//   imageId "a/b", objectId "c"    ->  "a/b/c"
//   imageId "a",   objectId "b/c"  ->  "a/b/c"
//
// Two distinct objects in two distinct images would share one authority resource, so a grant
// for one would authorize the other. base64url is used because its alphabet excludes the
// separator, which makes the encoding injective by construction rather than by convention.
//
// This is the only permitted way to name an object resource. A hand-built string is exactly
// how the collision returns.
const OBJECT_RESOURCE_V0 = 'object-resource/v0';
const OBJECT_READ_OPERATION = 'object/read';
// ADR 0042: the object-scoped write operation (the read's mutation counterpart).
const OBJECT_WRITE_OPERATION = 'object/write';
const OBJECT_RESOURCE_SEPARATOR = '.';
const FOREIGN_RUNTIME_RESOURCE_V0 = 'foreign-runtime-resource/v0';
const FOREIGN_RUNTIME_CALL_OPERATION = 'foreign-runtime/call';

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

// The encoding must be injective over everything it accepts, not only over the separator: a
// lone UTF-16 surrogate has no UTF-8 encoding, and an encoder that replaces it with U+FFFD gives
// the id holding the surrogate and the id holding U+FFFD one name. Ill-formed text is therefore
// refused (ADR 0108), never replaced: a grant names exactly one identity.
function encodePart(value, label) {
  return base64urlEncode(utf8EncodeStrict(requiredText(value, label), label));
}

// The exact inverse of `encodePart`: a part is accepted only if it is what `encodePart` returns
// for the text it decodes to.
function decodePart(part, label) {
  let text = null;
  try {
    const decoded = base64urlDecode(part);
    if (base64urlEncode(decoded) === part) text = utf8DecodeStrict(decoded);
  } catch {
    text = null;
  }
  if (text === null || text.length === 0) throw new TypeError(`invalid ${label}`);
  return text;
}

function objectResource(imageId, objectId) {
  return encodePart(imageId, 'object resource imageId')
    + OBJECT_RESOURCE_SEPARATOR
    + encodePart(objectId, 'object resource objectId');
}

// Provided so a host or test can confirm what a resource names, never so a caller can build
// one from parts. Decoding is the inverse of an injective function, which is what makes the
// round trip meaningful.
function parseObjectResource(resource) {
  const text = requiredText(resource, 'object resource');
  const index = text.indexOf(OBJECT_RESOURCE_SEPARATOR);
  if (index < 0 || text.indexOf(OBJECT_RESOURCE_SEPARATOR, index + 1) >= 0) {
    throw new TypeError(`invalid ${OBJECT_RESOURCE_V0}: ${resource}`);
  }
  return Object.freeze({
    imageId: decodePart(text.slice(0, index), `${OBJECT_RESOURCE_V0} imageId`),
    objectId: decodePart(text.slice(index + 1), `${OBJECT_RESOURCE_V0} objectId`),
  });
}

function canonicalForeignTargetText(target) {
  if (typeof target === 'string' && target.length > 0) return target;
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    throw new TypeError('foreign runtime call resource target must be a non-empty string or plain record');
  }
  const keys = Object.keys(target).sort();
  if (keys.length === 0) throw new TypeError('foreign runtime call resource target must not be empty');
  const sorted = {};
  for (const key of keys) {
    // JSON.stringify would escape a lone surrogate instead of refusing it (ADR 0108: never escaped).
    requireWellFormedText(key, 'foreign runtime call resource target key');
    sorted[key] = requireWellFormedText(
      requiredText(target[key], `foreign runtime call resource target ${key}`),
      `foreign runtime call resource target ${key}`,
    );
  }
  return JSON.stringify(sorted);
}

function foreignRuntimeCallResource(imageId, definitionId, target = null) {
  const base = encodePart(imageId, 'foreign runtime resource imageId')
    + OBJECT_RESOURCE_SEPARATOR
    + encodePart(definitionId, 'foreign runtime resource definitionId');
  if (target === null || target === undefined) return base;
  return base + OBJECT_RESOURCE_SEPARATOR
    + encodePart(canonicalForeignTargetText(target), 'foreign runtime call resource target');
}

function parseForeignRuntimeCallResource(resource) {
  const text = requiredText(resource, 'foreign runtime call resource');
  const parts = text.split(OBJECT_RESOURCE_SEPARATOR);
  if (parts.length !== 2 && parts.length !== 3) {
    throw new TypeError(`invalid ${FOREIGN_RUNTIME_RESOURCE_V0}: ${resource}`);
  }
  const decode = (part, label) => decodePart(part, `${FOREIGN_RUNTIME_RESOURCE_V0} ${label}`);
  const imageId = decode(parts[0], 'imageId');
  const definitionId = decode(parts[1], 'definitionId');
  const targetText = parts.length === 3 ? decode(parts[2], 'target') : null;
  let target = targetText;
  if (targetText !== null && targetText.startsWith('{')) {
    try {
      target = Object.freeze(JSON.parse(targetText));
    } catch {
      target = targetText;
    }
  }
  return Object.freeze({imageId, definitionId, target});
}

export {
  FOREIGN_RUNTIME_CALL_OPERATION,
  FOREIGN_RUNTIME_RESOURCE_V0,
  OBJECT_READ_OPERATION,
  OBJECT_RESOURCE_V0,
  OBJECT_WRITE_OPERATION,
  foreignRuntimeCallResource,
  objectResource,
  parseForeignRuntimeCallResource,
  parseObjectResource,
};
