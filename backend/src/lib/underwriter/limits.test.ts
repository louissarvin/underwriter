import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { createSingleFlight, TtlCache } from './limits.ts';

afterEach(() => setSystemTime());

const counter = () => {
  let n = 0;
  return { load: async () => ++n, calls: () => n };
};

test('get shares one in-flight load between concurrent callers', async () => {
  const c = new TtlCache<number>(1_000, 10);
  const { load, calls } = counter();
  expect(await Promise.all([c.get('k', load), c.get('k', load), c.get('k', load)])).toEqual([1, 1, 1]);
  expect(calls()).toBe(1);
});

test('getStale serves the old value past TTL while one background load refreshes it', async () => {
  const t0 = new Date('2026-12-10T00:00:00Z');
  setSystemTime(t0);
  const c = new TtlCache<number>(1_000, 10);
  const { load, calls } = counter();
  expect(await c.getStale('k', load, 5_000)).toBe(1);
  setSystemTime(new Date(t0.getTime() + 2_000));
  expect(await Promise.all([c.getStale('k', load, 5_000), c.getStale('k', load, 5_000)])).toEqual([1, 1]);
  await Bun.sleep(0);
  expect(calls()).toBe(2);
  expect(await c.getStale('k', load, 5_000)).toBe(2);
});

test('getStale waits for a fresh load once the value is past TTL plus the stale window', async () => {
  const t0 = new Date('2026-12-10T00:00:00Z');
  setSystemTime(t0);
  const c = new TtlCache<number>(1_000, 10);
  const { load } = counter();
  await c.getStale('k', load, 5_000);
  setSystemTime(new Date(t0.getTime() + 7_000));
  expect(await c.getStale('k', load, 5_000)).toBe(2);
});

test('a failed background refresh keeps the old value and reports the error', async () => {
  const t0 = new Date('2026-12-10T00:00:00Z');
  setSystemTime(t0);
  const c = new TtlCache<number | null>(1_000, 10);
  await c.getStale('k', async () => null, 5_000);
  setSystemTime(new Date(t0.getTime() + 2_000));
  const errors: unknown[] = [];
  const v = await c.getStale('k', async () => Promise.reject(new Error('upstream down')), 5_000, (e) => errors.push(e));
  await Bun.sleep(0);
  expect(v).toBeNull();
  expect(errors.length).toBe(1);
  expect(c.peek('k', Infinity)).toBeNull();
});

test('createSingleFlight shares runs per key only', async () => {
  const flight = createSingleFlight<string>();
  let runs = 0;
  const slow = (v: string) => async () => (runs++, await Bun.sleep(5), v);
  const [a, b, c] = await Promise.all([flight('k1', slow('x')), flight('k1', slow('y')), flight('k2', slow('z'))]);
  expect([a, b, c]).toEqual(['x', 'x', 'z']);
  expect(runs).toBe(2);
  expect(await flight('k1', slow('w'))).toBe('w');
});
