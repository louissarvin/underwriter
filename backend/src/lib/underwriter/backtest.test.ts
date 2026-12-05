import { describe, expect, test } from 'bun:test';
import type { Candle } from '../market/history.ts';
import { categorize, closeBefore, closedCount, isObservable, jsonSafe, rationalDefaultMask, relatedPartyFlags, verdict, type CategorizeInput } from './backtest.ts';

const H = 3600;
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const base: CategorizeInput = { collateralKind: 'Token', loanType: 'Classic', principalMint: USDC, extensionCount: 0, repaidPrincipal: 0, outcome: 'repaid', expiredAt: 1_000_000 };

describe('observability filter', () => {
  test('expiredAt + 72h must be strictly before the snapshot', () => {
    expect(isObservable(1_000_000, 1_000_000 + 72 * H)).toBe(false);
    expect(isObservable(1_000_000, 1_000_000 + 72 * H + 1)).toBe(true);
    expect(isObservable(1_000_000, 1_000_000 + 71 * H)).toBe(false);
  });

  test('categorize applies the headline filters in order', () => {
    const snap = base.expiredAt + 100 * H;
    expect(categorize(base, snap)).toBe('headline');
    expect(categorize({ ...base, outcome: 'overdue_unclaimed' }, snap)).toBe('headline');
    expect(categorize(base, base.expiredAt + 10 * H)).toBe('unobservable');
    expect(categorize({ ...base, outcome: 'active' }, snap)).toBe('unresolved');
    expect(categorize({ ...base, extensionCount: 1 }, snap)).toBe('extended');
    expect(categorize({ ...base, repaidPrincipal: 5 }, snap)).toBe('partialRepay');
    expect(categorize({ ...base, loanType: 'Leverage' }, snap)).toBe('leverage');
    expect(categorize({ ...base, collateralKind: 'CoreNft' }, snap)).toBe('nft');
    expect(categorize({ ...base, principalMint: 'So11111111111111111111111111111111111111112' }, snap)).toBe('nonStablePrincipal');
  });
});

describe('point-in-time prices', () => {
  const candles: Candle[] = [0, 1, 2, 3].map((i) => ({ t: 1_000_000 + i * H, o: 1, h: 1, l: 1, c: 10 + i, v: 1 }));

  test('only candles closed at ts count', () => {
    expect(closedCount(candles, 1_000_000 + H)).toBe(1);
    expect(closedCount(candles, 1_000_000 + H - 1)).toBe(0);
    expect(closeBefore(candles, 1_000_000 + 2 * H + 1800)?.price).toBe(11);
  });

  test('stale prices are rejected', () => {
    expect(closeBefore(candles, 1_000_000 + 4 * H + 8 * 86_400)).toBeNull();
  });
});

describe('related-party flags', () => {
  test('repeat pair with 5 defaults flags all its loans; lone deep ITM default is kept', () => {
    const rows = [
      ...Array.from({ length: 5 }, () => ({ lender: 'L1', borrower: 'B1', defaulted: true, coverAtClaim: 0.5 })),
      { lender: 'L1', borrower: 'B1', defaulted: false, coverAtClaim: null },
      { lender: 'L2', borrower: 'B2', defaulted: true, coverAtClaim: 3 },
      { lender: 'L3', borrower: 'B3', defaulted: true, coverAtClaim: 3 },
      { lender: 'L3', borrower: 'B3', defaulted: false, coverAtClaim: null },
    ];
    const f = relatedPartyFlags(rows);
    expect(f.flags).toEqual([true, true, true, true, true, true, false, true, false]);
    expect(f.repeatPair).toBe(6);
    expect(f.deepItmRepeat).toBe(1);
  });
});

describe('rational-default set', () => {
  test('drops dust, all loans of 5+ default pairs and all loans with cover >= 3, regardless of outcome', () => {
    const rows = [
      { lender: 'A', borrower: 'B', defaulted: true, cover: 0.7, principalUsd: 500 },
      { lender: 'A', borrower: 'C', defaulted: true, cover: 2.0, principalUsd: 500 },
      { lender: 'A', borrower: 'D', defaulted: false, cover: 1.2, principalUsd: 0.01 },
      ...Array.from({ length: 5 }, () => ({ lender: 'E', borrower: 'F', defaulted: true, cover: 0.9, principalUsd: 100 })),
      { lender: 'E', borrower: 'F', defaulted: false, cover: 1.4, principalUsd: 100 },
      { lender: 'G', borrower: 'H', defaulted: false, cover: 3.0, principalUsd: 100 },
      { lender: 'G', borrower: 'I', defaulted: true, cover: 4.0, principalUsd: 100 },
      { lender: 'G', borrower: 'J', defaulted: false, cover: null, principalUsd: 100 },
    ];
    const m = rationalDefaultMask(rows);
    expect(m.keep).toEqual([true, true, false, false, false, false, false, false, false, false, false, true]);
    expect([m.dust, m.repeatPair, m.highCover]).toEqual([1, 6, 2]);
  });
});

test('jsonSafe nulls non-finite numbers', () => {
  expect(jsonSafe({ a: NaN, b: [1, Infinity], c: Float64Array.from([2, NaN]), d: undefined })).toEqual({ a: null, b: [1, null], c: [2, null] });
});

test('hypothesis verdict needs the CI to exclude 0 in the stated direction', () => {
  expect(verdict({ lo: 0.01, hi: 0.2 }, 'lo > 0')).toBe('holds');
  expect(verdict({ lo: -0.01, hi: 0.2 }, 'lo > 0')).toBe('not supported');
  expect(verdict({ lo: -0.2, hi: -0.01 }, 'lo > 0')).toBe('contradicted');
  expect(verdict({ lo: -0.2, hi: -0.01 }, 'hi < 0')).toBe('holds');
  expect(verdict({ lo: 0.01, hi: 0.2 }, 'hi < 0')).toBe('contradicted');
});

test('backtest prices the weighted FHS scenarios (uw-v1.1), never the legacy sampled returns', async () => {
  const src = await Bun.file(new URL('./backtest.ts', import.meta.url)).text();
  expect(src).toContain('termReturns: sim.scenarios');
  expect(src).toContain('toGrowth(sim.scenarios)');
  // hw.returns are the historical bar returns fed into FHS, not simulated term returns
  expect(src.replace(/hw\.returns/g, '')).not.toMatch(/\b(sim|sm)\.returns\b/);
});
