import {TupleSet} from '../support/tuple-map.js';

// Transient execution authority, per ADR 0037.
//
// An authority context is execution state, never program data. It has no canonical Value
// representation, cannot enter the graph, and carries no readable grants: the context object
// itself is empty, and everything about it lives privately in the service that minted it.
// A context the service did not mint is therefore rejected rather than interpreted, because
// it is simply absent from the private table.
//
// The v0 grant algebra is deliberately the dullest one that works: exact-match
// {operation, resource} pairs. `require` matches exactly, `attenuate` selects a subset of
// grants already held. No wildcards, inheritance, resource trees, deny rules or precedence,
// because each of those is a place where "narrower" becomes arguable and none is needed until
// object capabilities create real pressure.
const AUTHORITY_GRANT_ALGEBRA_V0 = 'authority-grant/v0';

class AuthorityError extends Error {
  constructor(message, {operation = null, resource = null} = {}) {
    super(message);
    this.name = 'AuthorityError';
    this.operation = operation;
    this.resource = resource;
  }
}

function requiredText(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function normalizeGrant(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== 'operation' || keys[1] !== 'resource') {
    throw new TypeError(`${label} must contain exactly operation, resource`);
  }
  return Object.freeze({
    operation: requiredText(value.operation, `${label} operation`),
    resource: requiredText(value.resource, `${label} resource`),
  });
}

// A tuple set, not a set of joined strings. Operation and resource are both arbitrary non-empty
// text, so joining them is not injective: a grant of operation `object/read<NUL>x` on resource `y`
// produced the same key as `object/read` on `x<NUL>y`, and holding either would then satisfy a
// `require` for the other. A fail-open collision is exactly the defect ADR 0039 removed from
// resource names, and the grant table must not reintroduce it one layer up.
function normalizeGrants(values, label) {
  if (!Array.isArray(values)) throw new TypeError(`${label} must be an array`);
  const grants = new TupleSet(2);
  for (const [index, value] of values.entries()) {
    const {operation, resource} = normalizeGrant(value, `${label} ${index}`);
    grants.add([operation, resource]);
  }
  return grants;
}

// The context is intentionally an empty frozen object. There is nothing on it to read, stash,
// serialize or forge, and no field that could tempt a caller to branch on it.
class AuthorityContext {
  constructor() {
    Object.freeze(this);
  }
}

function createAuthorityService() {
  // WeakMap rather than a field on the context: the grant table cannot be reached from the
  // object handed out, and an object from anywhere else is not present here at all.
  const records = new WeakMap();

  function recordOf(context, label) {
    if (!(context instanceof AuthorityContext)) {
      throw new AuthorityError(`${label} must be an authority context issued by this service`);
    }
    const record = records.get(context);
    if (!record) throw new AuthorityError(`${label} was not issued by this service`);
    return record;
  }

  // Revocation walks upward rather than tracking descendants, so revoking a parent
  // invalidates everything derived from it without holding strong references to children.
  function revokedAncestor(record) {
    for (let current = record; current !== null; current = current.parent) {
      if (current.revoked) return true;
    }
    return false;
  }

  return Object.freeze({
    algebra: AUTHORITY_GRANT_ALGEBRA_V0,

    // Control-plane surface. Whoever may call this is by definition an authority root, which
    // is why the service is never placed in an executor context.
    issue({principal, grants = []} = {}) {
      const context = new AuthorityContext();
      records.set(context, {
        principal: requiredText(principal, 'authority principal'),
        grants: normalizeGrants(grants, 'authority grants'),
        parent: null,
        revoked: false,
      });
      return context;
    },

    // Narrowing only. There is no widening operation at all, so escalation is impossible by
    // construction rather than by check.
    attenuate(context, {grants = []} = {}) {
      const parent = recordOf(context, 'attenuated authority context');
      if (revokedAncestor(parent)) throw new AuthorityError('cannot attenuate a revoked authority context');
      const requested = normalizeGrants(grants, 'attenuated authority grants');
      for (const [operation, resource] of requested) {
        if (!parent.grants.has([operation, resource])) {
          throw new AuthorityError(
            `attenuation may only narrow: ${operation} on ${resource} is not held by the parent context`,
            {operation, resource},
          );
        }
      }
      const child = new AuthorityContext();
      records.set(child, {
        principal: parent.principal,
        grants: requested,
        parent,
        revoked: false,
      });
      return child;
    },

    revoke(context) {
      recordOf(context, 'revoked authority context').revoked = true;
    },

    // Host-side audit only. Deliberately not reachable from an executor context, so
    // `principal != capability` cannot degrade into branching on the principal.
    principalOf(context) {
      return recordOf(context, 'authority context').principal;
    },

    // Execution-time surface, and the only authority operation that ever crosses into an
    // executor. Check-only: it returns nothing, so there is no grant object to stash,
    // forward or outlive the check that produced it.
    require(context, demand) {
      const wanted = normalizeGrant(demand, 'authority demand');
      const record = recordOf(context, 'authority context');
      if (revokedAncestor(record)) {
        throw new AuthorityError(
          `authority revoked: ${wanted.operation} on ${wanted.resource}`,
          wanted,
        );
      }
      if (!record.grants.has([wanted.operation, wanted.resource])) {
        throw new AuthorityError(
          `not authorized: ${wanted.operation} on ${wanted.resource}`,
          wanted,
        );
      }
    },
  });
}

// Synchronous, void-returning `require(demand)` admission contract (bead lagrange-images-kgip).
//
// Every authorized seam invokes `require` synchronously:
//   - normal return of `undefined` (`result === undefined`) means admitted;
//   - a synchronous throw means refused;
//   - ANY other return value (`result !== undefined`) is invalid and refused synchronously with
//     `ErrorClass` (`TypeError` by default).
//
// This single rule closes async functions, sync/async generator functions, and functions returning
// a Promise, generator, iterator, custom thenable, or any other non-`undefined` value:
//   - `assertSynchronousRequire` rejects non-functions and `AsyncFunction`, `GeneratorFunction`,
//     and `AsyncGeneratorFunction` upfront (catching them immediately even on zero-demand inputs).
//   - `assertSynchronousRequireResult` accepts ONLY `result === undefined`. If `result` is an
//     unmodified genuine native `Promise` (`Object.getPrototypeOf(result) === Promise.prototype`
//     with no own `then` or `constructor`), it attaches a no-op rejection handler via
//     `Promise.prototype.then.call` so Node does not terminate with `UnhandledPromiseRejection`,
//     without ever invoking arbitrary user-defined `.then` methods, then throws synchronously.
//   - `invokeRequireSynchronously` composes both around a single `require(demand)` call and always
//     returns `undefined`.
const ASYNC_OR_GENERATOR_FUNCTION_TAGS = new Set([
  '[object AsyncFunction]',
  '[object GeneratorFunction]',
  '[object AsyncGeneratorFunction]',
]);

function assertSynchronousRequire(require, label = 'authority check', {ErrorClass = TypeError} = {}) {
  if (typeof require !== 'function') {
    throw new ErrorClass(`${label} requires a require(demand) authority-check function`);
  }
  const tag = Object.prototype.toString.call(require);
  if (ASYNC_OR_GENERATOR_FUNCTION_TAGS.has(tag)) {
    throw new ErrorClass(
      `${label} require(demand) must be a synchronous non-generator function`,
    );
  }
  return require;
}

function assertSynchronousRequireResult(result, label = 'authority check', {ErrorClass = TypeError} = {}) {
  if (result === undefined) return;
  // Safely mark ONLY an unmodified genuine native Promise handled so refusing synchronously does
  // not leak an UnhandledPromiseRejection, without ever executing arbitrary thenable `.then` code.
  if (
    result !== null
    && typeof result === 'object'
    && Object.getPrototypeOf(result) === Promise.prototype
    && !Object.hasOwn(result, 'then')
    && !Object.hasOwn(result, 'constructor')
  ) {
    try {
      Promise.prototype.then.call(result, () => {}, () => {});
    } catch {
      // Refused unconditionally below.
    }
  }
  throw new ErrorClass(
    `${label} require(demand) must be synchronous and return undefined`,
  );
}

function invokeRequireSynchronously(require, demand, label = 'authority check', options = undefined) {
  assertSynchronousRequire(require, label, options);
  const result = require(demand);
  assertSynchronousRequireResult(result, label, options);
}

export {
  AUTHORITY_GRANT_ALGEBRA_V0,
  AuthorityContext,
  AuthorityError,
  assertSynchronousRequire,
  assertSynchronousRequireResult,
  createAuthorityService,
  invokeRequireSynchronously,
};
