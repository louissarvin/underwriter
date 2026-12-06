import { expect, test } from 'bun:test';
import { refreshKey, snapshotState, summarize, type LoanHealth, type WatchSnapshot } from './watch.ts';

const row = (loan: string, collateralUsd: number | null, owedUsd: number | null): LoanHealth =>
  ({ loan, collateralUsd, owedUsd, health: collateralUsd !== null && owedUsd ? collateralUsd / owedUsd : null, pdToExpiry: null, likelyDefault: false, overdue: false, live: null, feeProfile: null }) as unknown as LoanHealth;

test('summary sums collateral and owed over the same loans', () => {
  const loans = [row('a', 150, 100), row('b', null, 80), row('c', 40, null)];
  const s: WatchSnapshot = { at: 0, asOf: 1_796_748_428_000, loans: new Map(loans.map((l) => [l.loan, l])), stats: { active: 3, priced: 1, withPd: 0, coldMints: 0, ms: 0 } };
  const out = summarize(s);
  expect(out.collateralUsd).toBe(150);
  expect(out.owedUsd).toBe(100);
  expect(out.valuedLoans).toBe(1);
  expect(out.asOf).toBe('2026-12-08T16:47:08.000Z');
  // stats.withPd 0 of 3: the expected-default sum is a lower bound and says so
  expect(out.pdCoverage).toBe(0);
  expect(out.partial).toBe(true);
});

test('snapshot state: fresh under 3 min, stale under 15 min, then treated as missing', () => {
  const s = { at: 1_000_000 } as WatchSnapshot;
  expect(snapshotState(null, 1_000_000)).toBe('none');
  expect(snapshotState(s, 1_000_000 + 2 * 60_000)).toBe('fresh');
  expect(snapshotState(s, 1_000_000 + 10 * 60_000)).toBe('stale');
  expect(snapshotState(s, 1_000_000 + 16 * 60_000)).toBe('none');
});

test('the worker never shares a refresh with a request-driven run (audit LOW 4)', () => {
  const worker = refreshKey({});
  const request = refreshKey({ maxCold: 0, floor: 50_000 });
  expect(worker).not.toBe(request);
  expect(refreshKey({ maxCold: 0, floor: 50_000 })).toBe(request);
  expect(refreshKey({ maxCold: 8 })).toBe(worker);
});
