// Test-only (proposed ADR 0119, bead lagrange-images-78l3). A backend that records, in order, every
// operation issued through it: outside a transaction as `{scope: 'backend', op, target, key}`, and
// inside one as `{scope: 'tx', tx, op, target, key}`, with `{scope: 'tx', tx, op: 'begin'}` and
// `'end'` (carrying `committed`) around it. `appendAfter` is recorded when it is called, before the
// work it runs, and again as `appendAfter:stored` once its event is stored, so what ran between
// the two ran under the head.
//
// `intercept(entry)` is asked before each operation inside a transaction and may answer
// `{fail: error}` (the operation rejects with it), `{answer: value}` (it answers that and the
// wrapped backend is not asked) or `{change: fn}` (the wrapped backend is asked and the operation
// answers `fn(itsAnswer)`). `failCompletion(tx)` may answer an error: the transaction's work
// returned and its completion then fails with it, so nothing of it is committed.
const SCOPED = ['get', 'put', 'scan', 'append', 'appendAtRevision', 'appendAfter', 'readStream', 'streamHead', 'scanPage'];
const WRITES = new Set(['put', 'append', 'appendAtRevision', 'appendAfter']);

function recordingBackend(inner, {intercept = null, failCompletion = null} = {}) {
  const log = [];
  let transactions = 0;
  const hooks = {intercept, failCompletion};

  function scoped(candidate, tx) {
    const view = {};
    for (const op of SCOPED) {
      if (typeof candidate[op] !== 'function') continue;
      view[op] = async (...args) => {
        const entry = {scope: 'tx', tx, op, target: args[0], key: typeof args[1] === 'string' ? args[1] : undefined};
        if (op === 'put') entry.expectedVersion = args[3]?.expectedVersion;
        if (op === 'scanPage') entry.after = args[1]?.after ?? null;
        log.push(entry);
        const decision = hooks.intercept?.(entry, args) ?? null;
        if (decision?.fail) throw decision.fail;
        if (decision && Object.hasOwn(decision, 'answer')) return decision.answer;
        const answer = await candidate[op](...args);
        if (typeof decision?.change === 'function') return decision.change(answer);
        if (op === 'appendAfter') log.push({scope: 'tx', tx, op: 'appendAfter:stored', target: args[0], revision: answer.revision});
        return answer;
      };
    }
    return Object.freeze(view);
  }

  async function transaction(work, options) {
    transactions += 1;
    const tx = transactions;
    log.push({scope: 'tx', tx, op: 'begin'});
    try {
      const result = await inner.transaction(async (candidate) => {
        const value = await work(scoped(candidate, tx));
        const failure = hooks.failCompletion?.(tx) ?? null;
        if (failure) throw failure;
        return value;
      }, options);
      log.push({scope: 'tx', tx, op: 'end', committed: true});
      return result;
    } catch (error) {
      log.push({scope: 'tx', tx, op: 'end', committed: false});
      throw error;
    }
  }

  return new Proxy(inner, {
    get(target, property) {
      if (property === 'transaction') return transaction;
      if (property === 'log') return log;
      if (property === 'hooks') return hooks;
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (!SCOPED.includes(property)) return value.bind(target);
      return (...args) => {
        log.push({scope: 'backend', op: property, target: args[0], key: typeof args[1] === 'string' ? args[1] : undefined});
        return value.apply(target, args);
      };
    },
  });
}

// The operations of one transaction, as `op target/key` lines, without its begin and end.
function operationsOf(log, tx) {
  return log
    .filter((entry) => entry.scope === 'tx' && entry.tx === tx && entry.op !== 'begin' && entry.op !== 'end')
    .map(({op, target, key}) => (key === undefined ? `${op} ${target}` : `${op} ${target}/${key}`));
}

// Every write issued through the backend since `from`: inside a transaction or outside one.
function writesSince(log, from = 0) {
  return log.slice(from).filter(({op}) => WRITES.has(op));
}

export {operationsOf, recordingBackend, writesSince};
