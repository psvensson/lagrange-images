import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// A standalone test oracle, not the Images implementation, a service, or a Core benchmark.
// Expected rows are hand-calculated and frozen separately from the executable reference.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/decision-allocation-v1.json', import.meta.url), 'utf8'));
const asciiOrder = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const integerIn = (n, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= min && n <= max;
const identifier = (s) => typeof s === 'string' && /^[a-z][a-z0-9-]*$/.test(s);

function referenceAllocation(capacity, requests, minimumScore) {
  assert.ok(integerIn(minimumScore, 0, 100));
  const remaining = new Map(Object.entries(capacity));
  for (const [group, units] of remaining) {
    assert.ok(identifier(group) && integerIn(units, 0));
  }
  const seen = new Set();
  for (const row of requests) {
    assert.ok(identifier(row.id) && !seen.has(row.id), 'request IDs must be unique ASCII identifiers');
    assert.ok(remaining.has(row.group), 'unknown capacity group');
    assert.ok(integerIn(row.priority, 0, 100) && integerIn(row.score, 0, 100) && integerIn(row.units, 1));
    seen.add(row.id);
  }
  // Groups are independent. Inside a group higher priority wins; equal priority uses ASCII ID.
  const ordered = [...requests].sort((a, b) => asciiOrder(a.group, b.group) ||
    b.priority - a.priority || asciiOrder(a.id, b.id));
  const decisions = ordered.map(({id, group, units, score}) => {
    let left = remaining.get(group);
    let verdict;
    if (score < minimumScore) verdict = 'ineligible';
    else if (units > left) verdict = 'capacity';
    else {
      verdict = 'accepted';
      left -= units;
      remaining.set(group, left);
    }
    return [id, verdict, left];
  });
  return {decisions, remaining: Object.fromEntries(remaining)};
}

for (const revision of fixture.revisions) {
  test(`${revision.id} matches the frozen independent decision and capacity oracle`, () => {
    assert.deepEqual(referenceAllocation(fixture.capacity, fixture.requests, revision.minimumScore), revision.expected);
  });
}

test('input order cannot change decisions, including an equal-priority tie', () => {
  for (const revision of fixture.revisions) {
    for (let offset = 0; offset < fixture.requests.length; offset++) {
      const permuted = [...fixture.requests.slice(offset), ...fixture.requests.slice(0, offset)].reverse();
      assert.deepEqual(referenceAllocation(fixture.capacity, permuted, revision.minimumScore), revision.expected);
    }
  }
});

test('candidate revision changes allocations for other requests without mutating historical inputs', () => {
  const capacity = Object.freeze({...fixture.capacity});
  const requests = Object.freeze(fixture.requests.map((row) => Object.freeze({...row})));
  const [v1, v2] = fixture.revisions;
  const old = referenceAllocation(capacity, requests, v1.minimumScore);
  const candidate = referenceAllocation(capacity, requests, v2.minimumScore);
  const changedVerdicts = old.decisions.filter(([id, verdict], i) => {
    assert.equal(candidate.decisions[i][0], id);
    return verdict !== candidate.decisions[i][1];
  }).map(([id]) => id);
  assert.deepEqual(changedVerdicts, ['e1', 'e2', 'w3', 'w4', 'w5', 'z2']);
  assert.deepEqual(referenceAllocation(capacity, requests, v1.minimumScore), v1.expected);
  assert.deepEqual(candidate, v2.expected);
  assert.deepEqual(capacity, fixture.capacity);
  assert.deepEqual(requests, fixture.requests);
});

test('capacity is conserved per group, including empty and zero-capacity groups', () => {
  for (const revision of fixture.revisions) {
    const result = referenceAllocation(fixture.capacity, fixture.requests, revision.minimumScore);
    const requests = new Map(fixture.requests.map((row) => [row.id, row]));
    const accepted = new Map(Object.keys(fixture.capacity).map((group) => [group, 0]));
    for (const [id, verdict, left] of result.decisions) {
      assert.ok(integerIn(left, 0));
      const row = requests.get(id);
      if (verdict === 'accepted') accepted.set(row.group, accepted.get(row.group) + row.units);
    }
    for (const [group, units] of accepted) {
      assert.equal(units + result.remaining[group], fixture.capacity[group]);
    }
  }
});

test('invalid inputs refuse rather than silently inventing or reallocating capacity', () => {
  const {capacity, requests} = fixture;
  const row = requests[0];
  for (const invalid of [{...row, units: 0}, {...row, units: -1}, {...row, units: 1.5},
    {...row, group: 'missing'}, {...row, score: 101}, {...row, priority: NaN}]) {
    assert.throws(() => referenceAllocation(capacity, [invalid], 70));
  }
  assert.throws(() => referenceAllocation(capacity, [row, row], 70));
  assert.throws(() => referenceAllocation({...capacity, east: -1}, requests, 70));
  assert.throws(() => referenceAllocation(capacity, requests, 101));
});
