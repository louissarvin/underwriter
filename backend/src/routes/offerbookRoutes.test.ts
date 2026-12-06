import { expect, test } from 'bun:test';
import { TtlCache } from '../lib/underwriter/limits.ts';
import { walletPage } from './offerbookRoutes.ts';

type Page = Awaited<ReturnType<Parameters<typeof walletPage>[2] & {}>>;

const fakeLoader = () => {
  const calls: { limit: number; offset: number }[] = [];
  const load = (async (_wallet: string, q: { limit: number; offset: number }) => {
    calls.push(q);
    const loans = Array.from({ length: Math.min(q.limit, 450 - q.offset) }, (_, i) => ({ pubkey: `L${q.offset + i}` }));
    return { total: 450, asLender: 450, asBorrower: 0, loans } as unknown as Page;
  }) as Parameters<typeof walletPage>[2] & {};
  return { load, calls };
};

test('wallet pages inside the first 200 share one cache entry per wallet (audit LOW 3)', async () => {
  const cache = new TtlCache<Page>(30_000, 10);
  const { load, calls } = fakeLoader();
  const pages = [
    { limit: 50, offset: 0 },
    { limit: 20, offset: 0 },
    { limit: 50, offset: 50 },
    { limit: 200, offset: 0 },
    { limit: 7, offset: 193 },
  ];
  const out = [];
  for (const q of pages) out.push(await walletPage('W1', q, load, cache));
  expect(calls).toEqual([{ limit: 200, offset: 0 }]);
  expect(out[2].loans.map((l) => l.pubkey)[0]).toBe('L50');
  expect(out[2].loans.length).toBe(50);
  expect(out[4].loans.map((l) => l.pubkey)).toEqual(['L193', 'L194', 'L195', 'L196', 'L197', 'L198', 'L199']);
  expect(out[0].total).toBe(450);
  expect(cache.stale('W1')).toBeDefined();
  expect(cache.stale('W1:50:0')).toBeUndefined();
});

test('pages past the window go to the loader directly and are not cached', async () => {
  const cache = new TtlCache<Page>(30_000, 10);
  const { load, calls } = fakeLoader();
  const r = await walletPage('W2', { limit: 50, offset: 180 }, load, cache);
  await walletPage('W2', { limit: 50, offset: 180 }, load, cache);
  expect(calls).toEqual([
    { limit: 50, offset: 180 },
    { limit: 50, offset: 180 },
  ]);
  expect(r.loans[0].pubkey).toBe('L180');
  expect(cache.stale('W2')).toBeUndefined();
});
