// A long run of awaited reads must not hold back the timers of the process it shares with Core
// (bead lagrange-images-9z7p). The session below answers like Core's own leader replica: every query
// resolves in microtasks. The backend's clock is the test's. Only "a due timer fires" uses a real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import {LagrangeBackend} from '../src/backend/index.js';

const READS = {
  get: (backend) => backend.get('things', 'one'),
  scan: (backend) => backend.scan('things'),
  readStream: (backend) => backend.readStream('stream'),
  streamHead: (backend) => backend.streamHead('stream'),
};

// Not a TypeError, which callers take for a verdict about what they asked for.
const STOPPING = {name: 'Error', message: 'Lagrange backend is stopping'};

// `msPerQuery` is what one query adds to the clock. With `stopRuntime` the backend owns its runtime,
// whose stop is that function's promise.
async function startedBackend(t, {msPerQuery, stopRuntime = null}) {
  const clock = {now: 1_000, queries: 0, turns: 0, params: [], onQuery: null};
  t.mock.method(performance, 'now', () => clock.now);
  const database = {
    async query(sql, params) {
      clock.queries++;
      clock.params.push(params);
      clock.now += msPerQuery;
      clock.onQuery?.();
      return {rows: []};
    },
    async transaction(work) { return await work(database); },
  };
  const runtime = {async start() {}, openApplicationDatabase: () => database, stop: stopRuntime};
  const backend = new LagrangeBackend({runtime, ownsRuntime: stopRuntime !== null});
  await backend.start();
  let counting = true;
  const count = () => { clock.turns++; if (counting) setImmediate(count); };
  setImmediate(count);
  t.after(async () => { counting = false; await backend.stop(); });
  // This read is due a turn and takes it, so each test begins with none due.
  clock.now += 10;
  await backend.get('things', 'one');
  Object.assign(clock, {queries: 0, turns: 0, params: []});
  return {backend, clock};
}

for (const [name, read] of Object.entries(READS)) {
  test(`a run of ${name} reads lets the event loop turn at least every 10 ms`, async (t) => {
    const {backend, clock} = await startedBackend(t, {msPerQuery: 1});
    let lastTurnAt = clock.now;
    let turns = 0;
    let longest = 0;
    for (let index = 0; index < 200; index++) {
      await read(backend);
      if (clock.turns !== turns) { turns = clock.turns; lastTurnAt = clock.now - 1; }
      longest = Math.max(longest, clock.now - lastTurnAt);
    }
    assert.equal(clock.queries, 200);
    assert.ok(turns >= 18, `the loop turned ${turns} times in 200 ms of reads`);
    assert.ok(longest <= 10, `the longest stretch without a turn was ${longest} ms`);
  });
}

test('a due timer fires during a run of reads', async (t) => {
  const {backend, clock} = await startedBackend(t, {msPerQuery: 1});
  let fired = false;
  setTimeout(() => { fired = true; }, 1);
  for (let index = 0; index < 5_000 && !fired; index++) await backend.get('things', 'one');
  assert.equal(fired, true);
  assert.ok(clock.queries > 0);
});

test('a short run of reads does not wait for the event loop', async (t) => {
  const {backend, clock} = await startedBackend(t, {msPerQuery: 1});
  for (let index = 0; index < 8; index++) await backend.get('things', 'one');
  assert.equal(clock.turns, 0);
});

// The loop runs all waiting immediates before it looks at its timers again. If every chain waited for
// an immediate of its own, each would be released for a full interval within the same turn.
test('concurrent runs of reads share one interval', async (t) => {
  const CHAINS = 20;
  const {backend, clock} = await startedBackend(t, {msPerQuery: 1});
  let longest = 0;
  let last = clock.now;
  let measuring = true;
  const measure = () => {
    longest = Math.max(longest, clock.now - last);
    last = clock.now;
    if (measuring) setImmediate(measure);
  };
  setImmediate(measure);
  await Promise.all(Array.from({length: CHAINS}, async () => {
    for (let index = 0; index < 30; index++) await backend.get('things', 'one');
  }));
  measuring = false;
  assert.equal(clock.queries, CHAINS * 30);
  // One interval, and the read each chain had already begun when it ended.
  assert.ok(longest <= 10 + CHAINS, `the longest stretch without a turn was ${longest} ms`);
});

test('no turn is taken inside a transaction', async (t) => {
  const {backend, clock} = await startedBackend(t, {msPerQuery: 20});
  await backend.transaction(async (transaction) => {
    for (let index = 0; index < 20; index++) {
      await transaction.get('things', 'one');
      await transaction.scan('things');
      await transaction.readStream('stream');
      await transaction.streamHead('stream');
    }
  });
  assert.equal(clock.queries, 80);
  assert.equal(clock.turns, 0);
});

for (const [name, read] of Object.entries(READS)) {
  // As before this rule: a read that need not wait is with Core when the call returns, so a stop that
  // follows in the same turn cannot come between the check of the state and the query.
  test(`${name} issues its query at once when no turn is due, also when a stop follows`, async (t) => {
    const {backend, clock} = await startedBackend(t, {msPerQuery: 0});
    const pending = read(backend);
    assert.equal(clock.queries, 1);
    const stopped = backend.stop();
    await pending;
    await stopped;
    assert.equal(clock.queries, 1);
  });

  test(`${name} that waits for a turn issues nothing once an attached backend stopped`, async (t) => {
    const {backend, clock} = await startedBackend(t, {msPerQuery: 0});
    clock.now += 10;
    const pending = read(backend);
    assert.equal(clock.queries, 0);
    const stopped = backend.stop();
    await assert.rejects(pending, STOPPING);
    await stopped;
    assert.equal(clock.queries, 0);
  });

  test(`${name} that waits for a turn issues nothing while an owned runtime is stopping`, async (t) => {
    let finishStop;
    const runtimeStopped = new Promise((resolve) => { finishStop = resolve; });
    t.after(finishStop); // also when an assertion below fails
    const {backend, clock} = await startedBackend(t, {msPerQuery: 0, stopRuntime: () => runtimeStopped});
    clock.now += 10;
    const pending = read(backend);
    const stopped = backend.stop();
    // Core has not finished stopping when the read is refused.
    await assert.rejects(pending, STOPPING);
    assert.equal(backend.state, 'started');
    assert.equal(clock.queries, 0);
    finishStop();
    await stopped;
  });
}

// Both reads wait for the same turn and pass it. The query of the first one stops the backend.
for (const owned of [false, true]) {
  test(`a read is checked and sent in one step after its turn (${owned ? 'owned' : 'attached'} runtime)`, async (t) => {
    let finishStop;
    const runtimeStopped = new Promise((resolve) => { finishStop = resolve; });
    t.after(finishStop);
    const {backend, clock} = await startedBackend(t, {msPerQuery: 0, stopRuntime: owned ? () => runtimeStopped : null});
    clock.now += 10;
    let stopped;
    clock.onQuery = () => { stopped ??= backend.stop(); };
    const first = backend.get('things', 'one');
    const second = backend.get('things', 'two');
    assert.equal(clock.queries, 0);
    await first;
    await assert.rejects(second, STOPPING);
    assert.equal(clock.queries, 1);
    finishStop();
    await stopped;
  });
}

test('a read called after the stop is refused as before, without waiting for a turn', async (t) => {
  const {backend, clock} = await startedBackend(t, {msPerQuery: 0});
  await backend.stop();
  clock.now += 10;
  for (const read of Object.values(READS)) {
    await assert.rejects(read(backend), {name: 'TypeError', message: 'Lagrange backend is not started'});
  }
  assert.equal(clock.queries, 0);
  assert.equal(clock.turns, 0);
});

test('a read that need not wait is refused as well once the backend began to stop', async (t) => {
  let finishStop;
  const runtimeStopped = new Promise((resolve) => { finishStop = resolve; });
  t.after(finishStop);
  const {backend, clock} = await startedBackend(t, {msPerQuery: 0, stopRuntime: () => runtimeStopped});
  const stopped = backend.stop();
  for (const read of Object.values(READS)) {
    await assert.rejects(read(backend), STOPPING);
  }
  assert.equal(clock.queries, 0);
  assert.equal(clock.turns, 0);
  finishStop();
  await stopped;
});

test('a read uses the options it was called with, also when it waits for a turn', async (t) => {
  const {backend, clock} = await startedBackend(t, {msPerQuery: 0});
  const calls = [
    [(options) => backend.scan('things', options), {prefix: 'a/'}, {prefix: 'b/'}],
    [(options) => backend.readStream('stream', options), {afterRevision: 3}, {afterRevision: 7}],
  ];
  for (const [call, given, changed] of calls) {
    clock.params = [];
    await call({...given});
    const [expected] = clock.params;
    clock.params = [];
    await call({...changed});
    assert.notDeepEqual(clock.params, [expected], 'the option reaches the query');
    clock.params = [];
    clock.now += 10;
    const options = {...given};
    const pending = call(options);
    assert.equal(clock.params.length, 0, 'the read waits');
    Object.assign(options, changed);
    await pending;
    assert.deepEqual(clock.params, [expected]);
  }
});
