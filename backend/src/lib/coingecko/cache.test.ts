import { expect, test } from 'bun:test';
import { pruneNegative } from './cache.ts';

test('negative cache stays bounded: expired entries go first, then the oldest', () => {
  const m = new Map<string, { until: number }>();
  for (let i = 0; i < 6; i++) m.set(`k${i}`, { until: i < 2 ? 50 : 1_000 });
  pruneNegative(m, 100, 3);
  // k0, k1 expired; then the oldest live entry (k2) is dropped to fit
  expect([...m.keys()]).toEqual(['k3', 'k4', 'k5']);
});

test('under the cap nothing is touched, even expired entries', () => {
  const m = new Map([['a', { until: 0 }]]);
  pruneNegative(m, 100, 3);
  expect(m.size).toBe(1);
});

test('all live and over the cap: trims to the cap', () => {
  const m = new Map<string, { until: number }>();
  for (let i = 0; i < 10; i++) m.set(`k${i}`, { until: 1e12 });
  pruneNegative(m, 0, 4);
  expect(m.size).toBe(4);
  expect(m.has('k9')).toBe(true);
});
