import test from 'node:test';
import assert from 'node:assert/strict';

async function withBackend(createBackend, work) {
  const backend = await createBackend();
  await backend.start();
  try {
    await work(backend);
  } finally {
    await backend.stop();
  }
}

function registerBackendConformanceTests({
  name,
  createBackend,
  VersionConflictError,
}) {
  test(`${name} backend provides optimistic versioned records and streams`, async () => {
    await withBackend(createBackend, async (backend) => {
      const first = await backend.put('things', 'one', {value: 1}, {expectedVersion: 0});
      assert.deepEqual(first, {value: 1, _version: 1});

      await assert.rejects(
        backend.put('things', 'one', {value: 2}, {expectedVersion: 0}),
        VersionConflictError,
      );

      const second = await backend.put('things', 'one', {value: 2}, {expectedVersion: 1});
      const event = await backend.append('events', {type: 'thing.updated', version: second._version});
      assert.deepEqual(second, {value: 2, _version: 2});
      assert.deepEqual(event, {type: 'thing.updated', version: 2, revision: 1});
      assert.deepEqual(await backend.get('things', 'one'), second);
      assert.deepEqual(await backend.scan('things'), [{key: 'one', value: second}]);
      assert.deepEqual(await backend.readStream('events'), [event]);
    });
  });

  test(`${name} backend commits transaction state and history together`, async () => {
    await withBackend(createBackend, async (backend) => {
      const result = await backend.transaction(async (transaction) => {
        const stored = await transaction.put(
          'things',
          'one',
          {value: 1},
          {expectedVersion: 0},
        );
        assert.deepEqual(await transaction.get('things', 'one'), stored);
        const event = await transaction.append('events', {
          type: 'thing.created',
          version: stored._version,
        });
        assert.deepEqual(await transaction.readStream('events'), [event]);
        return {stored, event};
      });

      assert.deepEqual(await backend.get('things', 'one'), result.stored);
      assert.deepEqual(await backend.readStream('events'), [result.event]);
    });
  });

  test(`${name} backend rolls back every transaction operation after failure`, async () => {
    await withBackend(createBackend, async (backend) => {
      await assert.rejects(
        backend.transaction(async (transaction) => {
          await transaction.put('things', 'one', {value: 1}, {expectedVersion: 0});
          await transaction.append('events', {type: 'thing.created'});
          throw new Error('abort transaction');
        }),
        /abort transaction/,
      );

      assert.equal(await backend.get('things', 'one'), undefined);
      assert.deepEqual(await backend.readStream('events'), []);
    });
  });

  test(`${name} backend runs a callback that fails by itself exactly once`, async () => {
    await withBackend(createBackend, async (backend) => {
      let runs = 0;
      await assert.rejects(backend.transaction(async (transaction) => {
        runs += 1;
        await transaction.append('events', {type: 'must-not-commit'});
        throw new Error('abort transaction');
      }), /abort transaction/);
      await assert.rejects(backend.transaction(async (transaction) => {
        runs += 1;
        await transaction.put('things', 'absent', {value: 1}, {expectedVersion: 3});
      }), VersionConflictError);
      assert.equal(runs, 2);
      assert.deepEqual(await backend.readStream('events'), []);
    });
  });

  test(`${name} backend rolls back earlier operations when a version check fails`, async () => {
    await withBackend(createBackend, async (backend) => {
      const original = await backend.put('things', 'one', {value: 1}, {expectedVersion: 0});

      await assert.rejects(
        backend.transaction(async (transaction) => {
          await transaction.append('events', {type: 'must-not-commit'});
          await transaction.put('things', 'one', {value: 2}, {expectedVersion: 0});
        }),
        VersionConflictError,
      );

      assert.deepEqual(await backend.get('things', 'one'), original);
      assert.deepEqual(await backend.readStream('events'), []);
    });
  });

  // The two optional transaction operations of proposed ADR 0119. A backend that offers neither
  // is still a backend; one that offers them meets this.
  test(`${name} backend takes a stream's next revision before the work whose event it stores`, async () => {
    await withBackend(createBackend, async (backend) => {
      await backend.append('events', {type: 'first'});
      const order = [];
      const stored = await backend.transaction(async (transaction) => {
        const one = await transaction.appendAfter('events', async () => {
          order.push('work');
          const record = await transaction.put('things', 'one', {value: 1}, {expectedVersion: 0});
          return {type: 'thing.created', version: record._version};
        });
        order.push('stored');
        const two = await transaction.appendAfter('events', async () => ({type: 'again'}));
        const fresh = await transaction.appendAfter('other', async () => ({type: 'new stream'}));
        return [one, two, fresh];
      });
      assert.deepEqual(order, ['work', 'stored']);
      assert.deepEqual(stored, [
        {type: 'thing.created', version: 1, revision: 2}, {type: 'again', revision: 3}, {type: 'new stream', revision: 1},
      ]);
      assert.deepEqual(await backend.readStream('events'), [{type: 'first', revision: 1}, ...stored.slice(0, 2)]);
      assert.deepEqual([await backend.streamHead('events'), await backend.streamHead('other')], [3, 1]);
      assert.deepEqual(await backend.get('things', 'one'), {value: 1, _version: 1});
      await assert.rejects(backend.transaction((transaction) => transaction.appendAfter('events', null)), TypeError);
    });
  });

  test(`${name} backend commits nothing once a revision was taken and its event was not stored`, async () => {
    await withBackend(createBackend, async (backend) => {
      await backend.append('events', {type: 'first'});
      const failure = new Error('the work failed');
      for (const swallow of [false, true]) {
        const outcome = backend.transaction(async (transaction) => {
          await transaction.put('things', 'kept-out', {value: 1}, {expectedVersion: 0});
          const taken = transaction.appendAfter('events', async () => { throw failure; });
          if (!swallow) return await taken;
          await taken.catch(() => {});
          // The callback goes on, and returns as if it had succeeded.
          await transaction.put('things', 'also-kept-out', {value: 2}, {expectedVersion: 0});
          return 'done';
        });
        await assert.rejects(outcome, (error) => (swallow
          ? error.name === 'BackendContractError' && /revision was taken and its event was not stored/.test(error.message)
          : error === failure || /the work failed/.test(error.message)));
        assert.deepEqual(await backend.readStream('events'), [{type: 'first', revision: 1}], `swallowed: ${swallow}`);
        assert.equal(await backend.streamHead('events'), 1, `swallowed: ${swallow}`);
        assert.deepEqual(await backend.scan('things'), [], `swallowed: ${swallow}`);
      }
      // The stream is whole: the next event takes the next revision.
      assert.equal((await backend.append('events', {type: 'second'})).revision, 2);
    });
  });

  // Bead lagrange-images-101a. A stream's head and its events are a pair for EVERY append
  // operation, and both backends agree on what a transaction sees and leaves. After any of these,
  // the stream's head is the revision of its last event and its revisions are 1..head.
  const whole = async (backend, stream) => {
    const events = await backend.readStream(stream);
    assert.deepEqual(events.map(({revision}) => revision), events.map((_, index) => index + 1), `${stream}: revisions`);
    assert.equal(await backend.streamHead(stream), events.length, `${stream}: head`);
    return events.map(({revision, ...event}) => event);
  };
  const refusedAsHeld = (error) => error?.name === 'BackendContractError' && /next revision of stream \S+ is taken/.test(error.message);
  // What a call was rejected with, or null; and an error that says so when it has not settled in
  // time. A call to a held stream must be REFUSED, not left waiting behind the append that holds
  // it: without the bound, a backend that queues it would hang the test and not fail it.
  const SETTLE_MS = 2_000;
  const settled = (promise, label) => {
    let timer;
    return Promise.race([
      promise.then(() => null, (error) => error),
      new Promise((resolve) => { timer = setTimeout(() => resolve(new Error(`${label} did not settle within ${SETTLE_MS} ms`)), SETTLE_MS); }),
    ]).finally(() => clearTimeout(timer));
  };

  test(`${name} backend stores no head without its event when an append fails and the work goes on`, async () => {
    await withBackend(createBackend, async (backend) => {
      // The review's witness, outside any other operation: an event that cannot be encoded.
      const caught = await backend.transaction(async (transaction) => {
        const first = await transaction.append('events', {unencodable: 1n}).then(() => null, (error) => error);
        const guarded = await transaction.appendAtRevision('events', 0, {unencodable: 1n}).then(() => null, (error) => error);
        const stored = await transaction.append('events', {type: 'valid'});
        return [first?.name, guarded?.name, stored.revision];
      });
      assert.deepEqual(caught, ['TypeError', 'TypeError', 1]);
      assert.deepEqual(await whole(backend, 'events'), [{type: 'valid'}]);
      // An event that cannot be encoded fails as itself before a stale revision is looked at.
      await assert.rejects(backend.transaction((transaction) => transaction.appendAtRevision('events', 7, {unencodable: 1n})), TypeError);
      assert.deepEqual(await whole(backend, 'events'), [{type: 'valid'}]);
    });
  });

  test(`${name} backend refuses an append to a stream whose revision is taken, and then commits nothing`, async () => {
    const reentries = {
      'append': (transaction) => transaction.append('events', {type: 'nested'}),
      'append of an event that cannot be encoded': (transaction) => transaction.append('events', {unencodable: 1n}),
      'appendAtRevision': (transaction) => transaction.appendAtRevision('events', 1, {type: 'nested'}),
      'appendAfter': (transaction) => transaction.appendAfter('events', async () => ({type: 'nested'})),
    };
    for (const [label, reenter] of Object.entries(reentries)) {
      for (const swallow of [true, false]) {
        await withBackend(createBackend, async (backend) => {
          await backend.append('events', {type: 'first'});
          let nested = null;
          const outcome = await backend.transaction(async (transaction) => {
            await transaction.put('things', 'kept-out', {value: 1}, {expectedVersion: 0});
            return await transaction.appendAfter('events', async () => {
              nested = await settled(reenter(transaction), `the nested ${label}`);
              if (!swallow) throw nested;
              // The work catches the refusal and answers a valid event.
              return {type: 'outer'};
            });
          }).then(() => null, (error) => error);
          assert.ok(refusedAsHeld(nested), `${label}: nested call got ${nested?.name}: ${nested?.message}`);
          assert.ok(refusedAsHeld(outcome), `${label}, swallowed ${swallow}: the transaction got ${outcome?.name}: ${outcome?.message}`);
          assert.deepEqual(await whole(backend, 'events'), [{type: 'first'}], label);
          assert.deepEqual(await backend.scan('things'), [], label);
        });
      }
    }
  });

  // Bead lagrange-images-octh. The stream stays held until the event is STORED, so through its
  // encoding too. Tells apart: a backend that lets go of the stream once the work has answered,
  // so that an append issued while the event is encoded is stored before it.
  test(`${name} backend holds the stream while the event of its work is encoded and stored`, async () => {
    await withBackend(createBackend, async (backend) => {
      await backend.append('events', {type: 'first'});
      let nested = null;
      const outcome = await backend.transaction((transaction) => transaction.appendAfter('events', async () => ({
        // Read when the event is encoded, after the work has answered.
        get type() {
          nested ??= settled(transaction.append('events', {type: 'inner'}), 'the append issued while encoding');
          return 'outer';
        },
      }))).then(() => null, (error) => error);
      assert.ok(nested, 'the event was not encoded');
      assert.ok(refusedAsHeld(await nested), `the append issued while encoding got ${(await nested)?.name}: ${(await nested)?.message}`);
      assert.ok(refusedAsHeld(outcome), `the transaction got ${outcome?.name}: ${outcome?.message}`);
      assert.deepEqual(await whole(backend, 'events'), [{type: 'first'}]);
    });
  });

  test(`${name} backend lets the work of an append use other streams, and shows it the head as taken`, async () => {
    await withBackend(createBackend, async (backend) => {
      await backend.append('events', {type: 'first'});
      const seen = await backend.transaction(async (transaction) => {
        let inside = null;
        const outer = await transaction.appendAfter('events', async () => {
          const other = await transaction.append('other', {type: 'plain'});
          const nested = await transaction.appendAfter('other', async () => {
            // Two revisions are taken, of two streams; each stream shows its own.
            inside = [await transaction.streamHead('events'), await transaction.streamHead('other'),
              (await transaction.readStream('events')).length, (await transaction.readStream('other')).length];
            return {type: 'nested'};
          });
          const guarded = await transaction.appendAtRevision('other', 2, {type: 'guarded'});
          return {type: 'outer', others: [other.revision, nested.revision, guarded.revision]};
        });
        // Sequential events of one stream, after the first was stored, as a multi-record write does.
        const next = await transaction.appendAfter('events', async () => ({type: 'next'}));
        const plain = await transaction.append('events', {type: 'plain'});
        return {inside, revisions: [outer.revision, next.revision, plain.revision],
          after: [await transaction.streamHead('events'), await transaction.streamHead('other')]};
      });
      assert.deepEqual(seen, {inside: [2, 2, 1, 1], revisions: [2, 3, 4], after: [4, 3]});
      assert.deepEqual(await whole(backend, 'events'),
        [{type: 'first'}, {type: 'outer', others: [1, 2, 3]}, {type: 'next'}, {type: 'plain'}]);
      assert.deepEqual(await whole(backend, 'other'), [{type: 'plain'}, {type: 'nested'}, {type: 'guarded'}]);
    });
  });

  test(`${name} backend keeps head and event paired when calls on one stream are issued together`, async () => {
    await withBackend(createBackend, async (backend) => {
      // Plain appends issued together are stored one after the other, in the order issued.
      const together = await backend.transaction((transaction) => Promise.all([
        transaction.append('events', {n: 1}), transaction.append('events', {n: 2}),
        transaction.append('other', {n: 3}), transaction.append('events', {n: 4}),
      ]));
      assert.deepEqual(together.map(({revision}) => revision), [1, 2, 1, 3]);
      assert.deepEqual(await whole(backend, 'events'), [{n: 1}, {n: 2}, {n: 4}]);
      // A plain append issued first is stored first; the append that takes the head follows it.
      const mixed = await backend.transaction((transaction) => Promise.all([
        transaction.append('events', {n: 5}), transaction.appendAfter('events', async () => ({n: 6})),
      ]));
      assert.deepEqual(mixed.map(({revision}) => revision), [4, 5]);
      assert.deepEqual(await whole(backend, 'events'), [{n: 1}, {n: 2}, {n: 4}, {n: 5}, {n: 6}]);
      // While a revision is taken, a second call on that stream is refused, whoever issued it.
      for (const second of [
        (transaction) => transaction.appendAfter('events', async () => ({n: 8})),
        (transaction) => transaction.append('events', {n: 8}),
      ]) {
        let release;
        const held = new Promise((resolve) => { release = resolve; });
        const outcome = await backend.transaction(async (transaction) => {
          const first = transaction.appendAfter('events', async () => { await held; return {n: 7}; });
          const refused = await settled(second(transaction), 'the second call');
          release();
          await first;
          return refused;
        }).then((refused) => ({committed: true, refused}), (error) => ({committed: false, error}));
        assert.equal(outcome.committed, false, 'the transaction committed');
        assert.ok(refusedAsHeld(outcome.error), `got ${outcome.error?.name}: ${outcome.error?.message}`);
        assert.deepEqual(await whole(backend, 'events'), [{n: 1}, {n: 2}, {n: 4}, {n: 5}, {n: 6}]);
      }
    });
  });

  test(`${name} backend commits nothing when its work returns before an append that took the head has stored its event`, async () => {
    await withBackend(createBackend, async (backend) => {
      await backend.append('events', {type: 'first'});
      let release;
      const held = new Promise((resolve) => { release = resolve; });
      let pending = null;
      let captured = null;
      const outcome = await backend.transaction(async (transaction) => {
        captured = transaction;
        pending = transaction.appendAfter('events', async () => { await held; return {type: 'late'}; });
        pending.catch(() => {});
        return 'returned';
      }).then(() => null, (error) => error);
      assert.equal(outcome?.name, 'BackendContractError', `got ${outcome?.name}: ${outcome?.message}`);
      release();
      await pending.then(() => assert.fail('the late event was stored'), () => {});
      // A handle kept after the transaction ended does nothing.
      await assert.rejects(captured.appendAfter('events', async () => ({type: 'detached'})), /no longer active/);
      await assert.rejects(captured.append('events', {type: 'detached'}), /no longer active/);
      await assert.rejects(captured.scanPage('things', {limit: 1}), /no longer active/);
      assert.deepEqual(await whole(backend, 'events'), [{type: 'first'}]);
    });
  });

  test(`${name} backend answers a collection in pages, each stored entry once, continuing from its own cursor`, async () => {
    await withBackend(createBackend, async (backend) => {
      const keys = ['b', 'a', 'B', 'c/1', 'ö', 'a0', 'z'];
      for (const [index, key] of keys.entries()) await backend.put('things', key, {index}, {expectedVersion: 0});
      await backend.put('neighbours', 'n', {index: -1}, {expectedVersion: 0});
      const whole = await backend.transaction((transaction) => transaction.scanPage('things', {limit: keys.length}));
      assert.equal(whole.next, null, 'a page that holds the last entry says that nothing follows');
      assert.deepEqual(whole.entries.map(({key}) => key).sort(), [...keys].sort());
      assert.deepEqual(whole.entries.find(({key}) => key === 'ö').value, {index: 4, _version: 1});
      for (const limit of [1, 2, 3, keys.length - 1, keys.length + 5]) {
        const read = await backend.transaction(async (transaction) => {
          const pages = [];
          let after = null;
          do {
            const page = await transaction.scanPage('things', {after, limit});
            pages.push(page.entries.map(({key}) => key));
            after = page.next;
          } while (after !== null);
          return pages;
        });
        assert.deepEqual(read.flat(), whole.entries.map(({key}) => key), `pages of ${limit}: the order of one page read`);
        assert.equal(read.length, Math.ceil(keys.length / limit), `pages of ${limit}`);
      }
      assert.deepEqual(await backend.transaction((transaction) => transaction.scanPage('absent', {limit: 3})), {entries: [], next: null});
      for (const limit of [0, -1, 1.5, undefined, '2']) {
        await assert.rejects(backend.transaction((transaction) => transaction.scanPage('things', {limit})), RangeError);
      }
      await assert.rejects(backend.transaction((transaction) => transaction.scanPage('things', {after: 7, limit: 2})), TypeError);
    });
  });
}

export {registerBackendConformanceTests};
