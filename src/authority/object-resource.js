import {base64urlDecode, base64urlEncode, utf8DecodeLossy, utf8Encode} from '../support/portable-bytes.js';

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
const IMAGE_RESOURCE_V0 = 'image-resource/v0';
// ADR 0107: reading an Image's head revision and its event history, and so every record the
// Image holds or has ever held, at any revision. It is the only authority under which a seam may
// reconstruct an Image at a frontier.
const IMAGE_HISTORY_READ_OPERATION = 'image-history/read';
const FOREIGN_RUNTIME_RESOURCE_V0 = 'foreign-runtime-resource/v0';
const FOREIGN_RUNTIME_CALL_OPERATION = 'foreign-runtime/call';

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function encodePart(value) {
  return base64urlEncode(utf8Encode(value));
}

function objectResource(imageId, objectId) {
  return encodePart(requiredText(imageId, 'object resource imageId'))
    + OBJECT_RESOURCE_SEPARATOR
    + encodePart(requiredText(objectId, 'object resource objectId'));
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
  const decode = (part, label) => {
    const decoded = base64urlDecode(part);
    if (base64urlEncode(decoded) !== part) throw new TypeError(`invalid ${OBJECT_RESOURCE_V0} ${label}`);
    return utf8DecodeLossy(decoded);
  };
  return Object.freeze({
    imageId: decode(text.slice(0, index), 'imageId'),
    objectId: decode(text.slice(index + 1), 'objectId'),
  });
}

// ADR 0107: the Image as a whole is a resource of its own. A grant on one object, a branch head
// included, names that object only; nothing about an Image follows from it. The name is a single
// base64url part with no separator, so it can never equal an object resource (exactly one
// separator) or a foreign-runtime resource (one or two).
//
// The name must be injective over every id it accepts. A lone surrogate has no UTF-8 encoding:
// encoding it replaces it with U+FFFD, so an id holding one and the id holding U+FFFD in its
// place would share a name, and a grant on one would authorize the other. Such an id is refused
// here, never repaired (the older resource names above do not refuse yet, bead
// `lagrange-images-d9ga`).
function imageResource(imageId) {
  const text = requiredText(imageId, 'image resource imageId');
  if (!isWellFormedText(text)) {
    throw new TypeError('image resource imageId must be well-formed Unicode text');
  }
  return encodePart(text);
}

function isWellFormedText(text) {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

// The exact inverse: a name is accepted only if it is what `imageResource` returns for the id
// it decodes to.
function parseImageResource(resource) {
  const text = requiredText(resource, 'image resource');
  if (text.includes(OBJECT_RESOURCE_SEPARATOR)) throw new TypeError(`invalid ${IMAGE_RESOURCE_V0}: ${resource}`);
  // `ignoreBOM` keeps a leading U+FEFF: it is part of the id, not a byte order mark to strip.
  const imageId = new TextDecoder('utf-8', {fatal: false, ignoreBOM: true}).decode(base64urlDecode(text));
  if (imageId.length === 0 || encodePart(imageId) !== text) {
    throw new TypeError(`invalid ${IMAGE_RESOURCE_V0} imageId`);
  }
  return Object.freeze({imageId});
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
    sorted[key] = requiredText(target[key], `foreign runtime call resource target ${key}`);
  }
  return JSON.stringify(sorted);
}

function foreignRuntimeCallResource(imageId, definitionId, target = null) {
  const base = encodePart(requiredText(imageId, 'foreign runtime resource imageId'))
    + OBJECT_RESOURCE_SEPARATOR
    + encodePart(requiredText(definitionId, 'foreign runtime resource definitionId'));
  if (target === null || target === undefined) return base;
  return base + OBJECT_RESOURCE_SEPARATOR + encodePart(canonicalForeignTargetText(target));
}

function parseForeignRuntimeCallResource(resource) {
  const text = requiredText(resource, 'foreign runtime call resource');
  const parts = text.split(OBJECT_RESOURCE_SEPARATOR);
  if (parts.length !== 2 && parts.length !== 3) {
    throw new TypeError(`invalid ${FOREIGN_RUNTIME_RESOURCE_V0}: ${resource}`);
  }
  const decode = (part, label) => {
    if (part.length === 0) throw new TypeError(`invalid ${FOREIGN_RUNTIME_RESOURCE_V0} ${label}`);
    const decoded = base64urlDecode(part);
    if (base64urlEncode(decoded) !== part) throw new TypeError(`invalid ${FOREIGN_RUNTIME_RESOURCE_V0} ${label}`);
    return utf8DecodeLossy(decoded);
  };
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
  IMAGE_HISTORY_READ_OPERATION,
  IMAGE_RESOURCE_V0,
  OBJECT_READ_OPERATION,
  OBJECT_RESOURCE_V0,
  OBJECT_WRITE_OPERATION,
  foreignRuntimeCallResource,
  imageResource,
  objectResource,
  parseForeignRuntimeCallResource,
  parseImageResource,
  parseObjectResource,
};
