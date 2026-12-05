import { expect, test } from 'bun:test';
import type { RatingV2IndexRow } from './attest.ts';
import { syncAttestationIndex, withRetry, type AttestationIndexDeps, type IndexedRow } from './attestationIndex.ts';

const row = (address: string, over: Partial<RatingV2IndexRow> = {}): RatingV2IndexRow =>
  ({ address, mint: `M${address}`, signer: 'S', expiry: 2_000, asofUnix: 1_000, data: { mint: `M${address}`, expiry: 2_000, asof_unix: 1_000 }, signerAuthorized: true, ...over }) as RatingV2IndexRow;

const harness = (chain: RatingV2IndexRow[], have: Record<string, IndexedRow> = {}, maxLookups?: number) => {
  const writes: { address: string; signature: string }[] = [];
  const lookups: string[] = [];
  const deps: AttestationIndexDeps = {
    read: async () => chain,
    existing: async (addrs) => new Map(addrs.filter((a) => have[a]).map((a) => [a, have[a]])),
    signatureOf: async (a) => (lookups.push(a), `sig-${a}`),
    upsert: async (r, signature) => void writes.push({ address: r.address, signature }),
    maxLookups,
  };
  return { deps, writes, lookups };
};

test('a fresh index gets every authorized rating with its creation signature', async () => {
  const h = harness([row('A'), row('B'), row('C', { signerAuthorized: false })]);
  const r = await syncAttestationIndex(h.deps);
  expect(r).toMatchObject({ onChain: 3, skippedUnauthorized: 1, created: 2, updated: 0, unchanged: 0, signaturesFetched: 2 });
  expect(h.writes).toEqual([
    { address: 'A', signature: 'sig-A' },
    { address: 'B', signature: 'sig-B' },
  ]);
});

test('unchanged ratings cost no RPC; a refreshed one (new expiry) is re-read', async () => {
  const h = harness([row('A'), row('B', { expiry: 3_000 })], {
    A: { signature: 'old-A', expiry: 2_000, asofUnix: 1_000 },
    B: { signature: 'old-B', expiry: 2_000, asofUnix: 1_000 },
  });
  const r = await syncAttestationIndex(h.deps);
  expect(r).toMatchObject({ unchanged: 1, updated: 1, signaturesFetched: 1 });
  expect(h.lookups).toEqual(['B']);
  expect(h.writes).toEqual([{ address: 'B', signature: 'sig-B' }]);
});

test('signature lookups are capped per run; the rest are indexed without one and filled next run', async () => {
  const chain = ['A', 'B', 'C', 'D'].map((a) => row(a));
  const h = harness(chain, {}, 2);
  const r = await syncAttestationIndex(h.deps);
  expect(r.signaturesFetched).toBe(2);
  expect(h.writes.length).toBe(4);
  expect(h.writes.filter((w) => w.signature === '').length).toBe(2);
});

test('rate-limited lookups are retried with backoff; other errors and exhausted retries count as failures', async () => {
  let n = 0;
  const waits: number[] = [];
  const v = await withRetry(async () => (++n < 3 ? Promise.reject(new Error('HTTP 429 Too Many Requests')) : 'ok'), async (ms) => void waits.push(ms), [10, 20, 40]);
  expect(v).toBe('ok');
  expect(waits).toEqual([10, 20]);
  await expect(withRetry(async () => Promise.reject(new Error('boom')), async () => undefined, [10])).rejects.toThrow('boom');
  await expect(withRetry(async () => Promise.reject(new Error('429')), async () => undefined, [10])).rejects.toThrow('429');

  const h = harness([row('A'), row('B')]);
  h.deps.signatureOf = async (a) => (a === 'B' ? Promise.reject(new Error('down')) : `sig-${a}`);
  const r = await syncAttestationIndex(h.deps);
  expect(r).toMatchObject({ signaturesFetched: 1, signatureFailures: 1, created: 2 });
});
