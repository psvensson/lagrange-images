// A long run of awaited reads must not hold back the timers of the process it shares with Core
// (bead lagrange-images-9z7p). The session below answers like Core's own leader replica: every query
// resolves in microtasks. The clock is the test's, so nothing here depends on the machine's load.
import test from 'node:test';
import assert from 'node:assert/strict';
import {LagrangeBackend} from '../src/backend/index.js';

const READS = {
  get: (backend) => backend.get('things', 'one'),
  scan: (backend) => backend.scan('things'),
  readStream: (backend) => backend.readStream('stream'),
  streamHead: (backend) => backend.streamHead('stream'),
};

// `msPerQuery` is what one query adds to the clock.
async function startedBackend(t, {msPerQuery}) {
  const clock = {now: 1_000, queries: 0, turns: 0};
  t.mock.method(performance, 'now', () => clock.now);
  const database = {
    async query() {
      clock.queries++;
      clock.now += msPerQuery;
      return {rows: []};
    },
    async transaction(work) { return await work(database); },
  };
  const backend = new LagrangeBackend({runtime: {openApplicationDatabase: () => database}, ownsRuntime: false});
  await backend.start();
  let counting = true;
  const count = () => { clock.turns++; if (counting) setImmediate(count); };
  setImmediate(count);
  t.after(async () => { counting = false; await backend.stop(); });
  // This read is due a turn and takes it, so each test begins with none due.
  clock.now += 10;
  await backend.get('things', 'one');
  Object.assign(clock, {queries: 0, turns: 0});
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

test('a read that waits for a turn is refused if the backend stopped meanwhile', async (t) => {
  const {backend, clock} = await startedBackend(t, {msPerQuery: 0});
  clock.now += 10;
  const read = backend.get('things', 'one');
  const stopped = backend.stop();
  await assert.rejects(read, /not started/);
  await stopped;
  assert.equal(clock.queries, 0);
});
