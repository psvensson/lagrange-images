import {referencesOfRecord, resolvedReferencesOfRecord} from '../../src/graph/references.js';
import {IMAGE_COLLECTION, history, records} from '../../src/image/storage-layout.js';

// Test-only (beads lagrange-images-ft9p, lagrange-images-inkr). A backend that holds the next
// `transaction()` call until the test releases it, so a test can commit another writer exactly
// between a writer's checks, which it makes before its transaction, and its commit. With `skip`
// it lets that many transaction() calls through first: the collector's first transaction is its
// capture, which writes nothing, and its second is its publication. Nothing else
// changes: every other member is the wrapped backend's own, bound to it. It counts the
// `transaction()` calls it sees, so a test can tell that no writer ran its transaction again.
function heldTransactionBackend(inner) {
  let pending = null;
  let calls = 0;
  let attempts = 0;
  async function transaction(work, options) {
    calls += 1;
    let hold = pending;
    if (hold && hold.skip > 0) {
      hold.skip -= 1;
      hold = null;
    } else {
      pending = null;
    }
    if (hold) {
      hold.reached();
      await hold.released;
    }
    // Count every run of the work as well as every call: a backend that ran the same
    // transaction again would show here even where the call count does not.
    return await inner.transaction((candidate) => {
      attempts += 1;
      return work(candidate);
    }, options);
  }
  function holdNextTransaction({skip = 0} = {}) {
    let reached;
    let release;
    const reachedPromise = new Promise((resolve) => { reached = resolve; });
    const released = new Promise((resolve) => { release = resolve; });
    pending = {reached, released, skip};
    return {reached: reachedPromise, release};
  }
  return new Proxy(inner, {
    get(target, property) {
      if (property === 'transaction') return transaction;
      if (property === 'holdNextTransaction') return holdNextTransaction;
      if (property === 'transactionCalls') return calls;
      if (property === 'transactionAttempts') return attempts;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const settle = (promise) => promise.then((value) => ({ok: true, value}), (error) => ({ok: false, error}));

// Everything stored for one Image, from the backend itself: every record with its version, the
// Image record, every history event and the stream head.
async function rawState(backend, imageId) {
  return {
    records: (await backend.scan(records(imageId))).map(({key, value}) => [key, value]),
    image: await backend.get(IMAGE_COLLECTION, imageId),
    events: await backend.readStream(history(imageId)),
    head: await backend.streamHead(history(imageId)),
  };
}

// One interleaving: `held` runs until its first transaction() and waits there; `other` then runs
// to completion; then `held` goes on. Answers both outcomes, never throws for a writer's refusal.
// A `held` writer that settles before reaching a transaction is reported, not waited for.
// With `imageId`, it also answers `afterOther`: that Image's raw state once `other` has finished
// and before `held` goes on, so a test can require that a refused `held` changed nothing.
async function interleave(backend, {held, other, imageId = null, skip = 0}) {
  const callsBefore = backend.transactionCalls;
  const attemptsBefore = backend.transactionAttempts;
  const hold = backend.holdNextTransaction({skip});
  const heldOutcome = settle(Promise.resolve().then(held));
  const first = await Promise.race([hold.reached.then(() => 'reached'), heldOutcome.then(() => 'settled')]);
  if (first === 'settled') {
    hold.release();
    return {heldReachedTransaction: false, held: await heldOutcome, other: null, transactionCalls: backend.transactionCalls - callsBefore,
      transactionAttempts: backend.transactionAttempts - attemptsBefore};
  }
  const otherOutcome = await settle(Promise.resolve().then(other));
  const afterOther = imageId === null ? null : await rawState(backend, imageId);
  hold.release();
  return {heldReachedTransaction: true, held: await heldOutcome, other: otherOutcome, afterOther,
    transactionCalls: backend.transactionCalls - callsBefore, transactionAttempts: backend.transactionAttempts - attemptsBefore};
}

const isLive = (entry) => Boolean(entry) && entry.kind !== 'swept' && entry.kind !== 'relocated';

// The kind a checked position requires of the record it names (validateCandidateRecord's positions,
// as resolvedReferencesOfRecord lists them).
function requiredKinds(record) {
  switch (record.kind) {
    case 'object': return record.shape ? [[record.shape, 'shape']] : [];
    case 'code-artifact': return resolvedReferencesOfRecord(record).map((reference) => [reference, 'code-artifact']);
    case 'lexical-environment': return record.parent ? [[record.parent, 'lexical-environment']] : [];
    case 'block': return [[record.code, 'code-artifact'], [record.environment, 'lexical-environment']].filter(([reference]) => reference);
    default: return [];
  }
}

// The referential invariant of one Image, read from the raw backend: the root names a live Object;
// every reference a live record holds to a record of the same Image names a live record; and at a
// checked position, a record of the kind that position requires. Answers the violations, empty
// when it holds.
async function danglingReferences(backend, imageId) {
  const stored = new Map((await backend.scan(records(imageId))).map(({key, value}) => [key, value]));
  const image = await backend.get(IMAGE_COLLECTION, imageId);
  const violations = [];
  const root = image?.rootObjectId ? stored.get(image.rootObjectId) : null;
  if (image?.rootObjectId && !isLive(root)) {
    violations.push(`root -> ${image.rootObjectId} (${root?.kind ?? 'absent'})`);
  } else if (root && root.kind !== 'object') {
    violations.push(`root -> ${image.rootObjectId} (${root.kind}, expected object)`);
  }
  for (const [id, record] of stored) {
    if (!isLive(record)) continue;
    for (const reference of referencesOfRecord(record)) {
      if (reference.imageId !== imageId) continue;
      const target = stored.get(reference.objectId);
      if (!isLive(target)) violations.push(`${id} -> ${reference.objectId} (${target?.kind ?? 'absent'})`);
    }
    for (const [reference, kind] of requiredKinds(record)) {
      if (reference.imageId !== imageId) continue;
      const target = stored.get(reference.objectId);
      if (isLive(target) && target.kind !== kind) {
        violations.push(`${id} -> ${reference.objectId} (${target.kind}, expected ${kind})`);
      }
    }
  }
  return violations;
}

const TIMESTAMPS = new Set(['updatedAt', 'createdAt', 'sweptAt', 'at']);
const plain = (value) => JSON.parse(JSON.stringify(value, (key, item) => (TIMESTAMPS.has(key) ? undefined : item)));

// Record and history consistency: replaying the Image's history gives exactly what is stored, the
// Image record and every record with its kind and version, and the stream head counts the events.
// Answers the differences, empty when consistent.
async function historyDifferences(backend, imageId) {
  const events = await backend.readStream(history(imageId));
  const replayed = new Map();
  let image = null;
  const differences = [];
  for (const event of events) {
    switch (event.type) {
      case 'image.created': image = {...event.image}; break;
      case 'image.root-set': image = {...image, rootObjectId: event.rootObjectId, _version: event.imageVersion}; break;
      case 'shape.put': replayed.set(event.shapeId, event.shape); break;
      case 'object.put': replayed.set(event.objectId, event.object); break;
      case 'code-artifact.put': replayed.set(event.artifactId, event.artifact); break;
      case 'lexical-environment.put': replayed.set(event.environmentId, event.environment); break;
      case 'block.put': replayed.set(event.blockId, event.block); break;
      case 'record.swept': replayed.set(event.recordId, {kind: 'swept', id: event.recordId, _version: event.sweepVersion}); break;
      default: differences.push(`unknown event ${event.type} at ${event.revision}`);
    }
  }
  const head = await backend.streamHead(history(imageId));
  if (head !== events.length) differences.push(`stream head ${head}, ${events.length} events`);
  const storedImage = await backend.get(IMAGE_COLLECTION, imageId);
  if ((storedImage?.rootObjectId ?? null) !== (image?.rootObjectId ?? null) || storedImage?._version !== image?._version) {
    differences.push(`image: stored root ${storedImage?.rootObjectId} v${storedImage?._version}, history root ${image?.rootObjectId} v${image?._version}`);
  }
  const stored = new Map((await backend.scan(records(imageId))).map(({key, value}) => [key, value]));
  for (const id of new Set([...stored.keys(), ...replayed.keys()])) {
    const have = stored.get(id);
    const want = replayed.get(id);
    if (have?.kind === 'relocated') continue;
    if (!have || !want || have.kind !== want.kind || have._version !== want._version) {
      differences.push(`${id}: stored ${have?.kind} v${have?._version}, history ${want?.kind} v${want?._version}`);
    } else if (isLive(have) && JSON.stringify(plain(have)) !== JSON.stringify(plain(want))) {
      differences.push(`${id}: stored content differs from its last event`);
    }
  }
  return differences;
}

export {danglingReferences, heldTransactionBackend, historyDifferences, interleave, rawState};
