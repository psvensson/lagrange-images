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
