import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { buildApp } from '../../app.ts';
import { LENDER_RETURNS_FILE } from './lenderReturns.ts';
import { buildSimilar, SIMILAR_RULE } from './similarLoans.ts';

const src = { file: 'reports/lender-returns.json', sha256: 'x', generatedAt: null, backtestReport: { file: 'reports/b.json', sha256: 'y', verified: true } };
let i = 0;
const loan = (over: Record<string, unknown>) => ({
  pubkey: `L${i++}`, borrower: `B${i % 7}`, mint: 'MINT', cohort: 'launchpad/high', createdAt: '2026-10-01T00:00:00Z', expiredAt: '2026-10-08T00:00:00Z',
  days: 7, ltvAtOpen: 0.5, principalUsd: 1000, offeredApy: 0.3, realizedApyCapped: 0.25, pnlUsd: 5, outcome: 'repaid', priceVerdictAtOrigin: 'generous', ...over,
});
const many = (k: number, over: Record<string, unknown>) => Array.from({ length: k }, () => loan(over));

describe('scope widening and filters', () => {
  test('same mint when it has 30 or more similar loans', () => {
    const r = buildSimilar({ loans: [...many(30, {}), ...many(50, { mint: 'OTHER' })] }, src, { mint: 'MINT', ltv: 0.5, days: 7 });
    expect(r).toMatchObject({ scope: 'mint', n: 30, candidates: { mint: 30, cohort: 80, all: 80 } });
  });

  test('widens to the cohort, then to all token loans', () => {
    const cohort = buildSimilar({ loans: [...many(10, {}), ...many(25, { mint: 'SIB' })] }, src, { mint: 'MINT', ltv: 0.5, days: 7 });
    expect(cohort).toMatchObject({ scope: 'cohort', n: 35, cohort: 'launchpad/high' });
    const all = buildSimilar({ loans: [...many(5, {}), ...many(10, { mint: 'SIB' }), ...many(20, { mint: 'X', cohort: 'core/high' })] }, src, { mint: 'MINT', ltv: 0.5, days: 7 });
    expect(all).toMatchObject({ scope: 'all', n: 35 });
  });

  test('unknown mint widens through the cohort hint', () => {
    const r = buildSimilar({ loans: many(40, { mint: 'SIB' }) }, src, { mint: 'NEW', ltv: 0.5, days: 7, cohortHint: 'launchpad/high' });
    expect(r).toMatchObject({ scope: 'cohort', cohort: 'launchpad/high', candidates: { mint: 0, cohort: 40 } });
  });

  test('LTV within 10 points (inclusive) and the same term bucket only', () => {
    const loans = [...many(30, {}), loan({ ltvAtOpen: 0.6 }), loan({ ltvAtOpen: 0.4 }), loan({ ltvAtOpen: 0.61 }), loan({ days: 3 }), loan({ days: 14 })];
    const r = buildSimilar({ loans }, src, { mint: 'MINT', ltv: 0.5, days: 5 });
    expect(r.query.termBucket).toBe('3-7d');
    expect(r.n).toBe(32);
    expect(r.rule.ltvWindow).toBe(SIMILAR_RULE.ltvWindow);
  });
});

describe('statistics', () => {
  const loans = [
    ...many(27, {}),
    loan({ outcome: 'defaulted_claimed', priceVerdictAtOrigin: 'underpriced', realizedApyCapped: -20, pnlUsd: -400, offeredApy: 0.1 }),
    loan({ outcome: 'overdue_unclaimed', priceVerdictAtOrigin: 'underpriced', realizedApyCapped: -5, pnlUsd: -100, offeredApy: 0.1 }),
    loan({ outcome: 'defaulted_claimed', priceVerdictAtOrigin: 'generous', realizedApyCapped: -10, pnlUsd: -200 }),
  ];

  test('default rate with Wilson interval, verdict groups, median APY and percentile', () => {
    const r = buildSimilar({ loans }, src, { mint: 'MINT', ltv: 0.5, days: 7, apy: 0.2 });
    expect(r).toMatchObject({ n: 30, defaults: 3, defaultRate: 0.1 });
    expect(r.defaultRate95?.low).toBeGreaterThan(0);
    expect(r.defaultRate95?.high).toBeLessThan(0.3);
    expect(r.byPriceVerdictAtOrigin.underpriced).toEqual({ n: 2, defaults: 2, defaultRate: 1 });
    expect(r.byPriceVerdictAtOrigin.generous).toMatchObject({ n: 28, defaults: 1 });
    expect(r.medianOfferedApy).toBe(0.3);
    expect(r.offerApyPercentile).toBeCloseTo(2 / 30, 9);
    expect(r).toMatchObject({ exploratory: true, preRegistered: false });
    expect(r.label).toContain('post hoc');
  });

  test('principal-weighted capped APY with a deterministic borrower-cluster bootstrap', () => {
    const a = buildSimilar({ loans }, src, { mint: 'MINT', ltv: 0.5, days: 7 });
    const b = buildSimilar({ loans }, src, { mint: 'MINT', ltv: 0.5, days: 7 });
    const pw = (27 * 0.25 - 20 - 5 - 10) / 30;
    expect(a.realizedApyCappedPrincipalWeighted?.estimate).toBeCloseTo(pw, 9);
    expect(a.realizedApyCappedPrincipalWeighted).toEqual(b.realizedApyCappedPrincipalWeighted);
    expect(a.realizedApyCappedPrincipalWeighted?.lo as number).toBeLessThanOrEqual(pw);
  });

  test('up to three examples, worst loss first, linking to case files only for underpriced defaults', () => {
    const r = buildSimilar({ loans }, src, { mint: 'MINT', ltv: 0.5, days: 7 });
    // Capped convention: loss = -realizedApyCapped x principal x days / 365
    const capped = (apy: number) => Math.round(-apy * 1000 * (7 / 365) * 100) / 100;
    expect(r.examples.map((e) => e.lossUsd)).toEqual([capped(-20), capped(-10), capped(-5)]);
    expect(r.examples[0]).toMatchObject({ isCase: true, casePath: `/backtest/cases/${r.examples[0].pubkey}` });
    expect(r.examples[1]).toMatchObject({ isCase: false, casePath: null });
    expect(r.examples[2]).toMatchObject({ isCase: true });
  });
});

describe.if(existsSync(LENDER_RETURNS_FILE))('GET /backtest/similar on the real report', () => {
  const app = buildApp();
  beforeAll(() => app.ready());
  afterAll(() => app.close());
  const SOL = 'So11111111111111111111111111111111111111112';

  test('SOL at 50% LTV for 7 days: a mint-scoped base rate from resolved loans', async () => {
    const res = await app.inject({ method: 'GET', url: `/backtest/similar?mint=${SOL}&ltv=0.5&days=7&apy=0.2`, remoteAddress: '10.40.0.1' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toContain('max-age=3600');
    const d = res.json().data;
    expect(['mint', 'cohort', 'all']).toContain(d.scope);
    expect(d.n).toBeGreaterThanOrEqual(30);
    expect(d.defaultRate95.low).toBeLessThanOrEqual(d.defaultRate + 1e-12);
    expect(d.defaultRate95.high).toBeGreaterThan(d.defaultRate);
    expect(d.source.backtestReport.verified).toBe(true);
  });

  test('validation', async () => {
    for (const q of ['mint=abc&ltv=0.5&days=7', `mint=${SOL}&ltv=3&days=7`, `mint=${SOL}&ltv=0.5`, `mint=${SOL}&ltv=0.5&days=7&x=1`]) {
      expect((await app.inject({ method: 'GET', url: `/backtest/similar?${q}`, remoteAddress: '10.40.0.2' })).statusCode).toBe(400);
    }
  });
});
