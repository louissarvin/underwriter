import { describe, expect, test } from 'bun:test';
import { annualizedVol, fitLtvOnly, offerbookDeclines, offerbookLoanPd, offerbookQuote, offerbookRecommendation } from './baseline.ts';
import { expit, mulberry32 } from './math.ts';

// Live Offerbook recommendations, DEEP_RESEARCH 2.9 (2026-12-03). The reconstruction is a fit, not their code:
// EL premiums match within 4%, and APY within one 0.5 rounding step (ANSEM 30d gives 48.5 vs live 47.5).
const LIVE = [
  { token: 'SOL', tier: 'Tier1', days: 7, sigma: 0.622, liq: 0.038, el: 0.679, apy: 4.5 },
  { token: 'JUP', tier: 'Tier2', days: 7, sigma: 1.133, liq: 3.02, el: 0.013, apy: 7.0 },
  { token: 'ANSEM', tier: 'Tier3', days: 30, sigma: 2.762, liq: 8.84, el: 34.6, apy: 47.5 },
  { token: 'ANSEM', tier: 'Tier3', days: 1, sigma: 2.762, liq: 8.85, el: 0.0, apy: 12.5 },
  { token: 'neet', tier: 'Tier3', days: 30, sigma: 1.634, liq: 8.54, el: 2.34, apy: 15.0 },
  { token: 'Bonk', tier: 'Tier3', days: 30, sigma: 0.886, liq: 8.25, el: 0.0014, apy: 12.0 },
] as const;

describe('Offerbook reconstruction', () => {
  for (const c of LIVE) {
    test(`${c.token} ${c.days}d reproduces APY and EL premium`, () => {
      const q = offerbookQuote({ sigma: c.sigma, tier: c.tier, days: c.days, riskFreePct: 3.89, liqPremPct: c.liq });
      expect(Math.abs(q.apyPct - c.apy)).toBeLessThanOrEqual(1);
      if (c.el >= 0.01) expect(Math.abs(q.elPremPct / c.el - 1)).toBeLessThan(0.04);
      else expect(q.elPremPct).toBeLessThan(0.02);
    });
  }

  test('sigma = max(vol30, vol90) from daily returns', () => {
    const calm = Array.from({ length: 60 }, (_, i) => (i % 2 ? 0.01 : -0.01));
    const wild = Array.from({ length: 30 }, (_, i) => (i % 2 ? 0.05 : -0.05));
    const rec = offerbookRecommendation({ dailyLogReturns: [...calm, ...wild], tier: 'Tier3', days: 7 });
    expect(rec.sigma).toBe(rec.vol30 as number);
    expect(rec.vol30 as number).toBeCloseTo(annualizedVol(wild, 30) as number, 12);
    expect(rec.ltv).toBe(0.35);
  });

  test('optional ltv overrides the tier cap and lowers the APY when lower', () => {
    const tierCap = offerbookQuote({ sigma: 0.62, tier: 'Tier1', days: 30 });
    const live = offerbookQuote({ sigma: 0.62, tier: 'Tier1', days: 30, ltv: 0.7 });
    expect(tierCap.ltv).toBe(0.8);
    expect(live.ltv).toBe(0.7);
    expect(live.elPremPct).toBeLessThan(tierCap.elPremPct);
    expect(live.apyPct).toBeLessThanOrEqual(tierCap.apyPct);
    expect(offerbookRecommendation({ dailyLogReturns: [0.01, -0.02, 0.03], tier: 'Tier1', days: 7, ltv: 0.6 }).ltv).toBe(0.6);
    expect(() => offerbookQuote({ sigma: 0.62, tier: 'Tier1', days: 30, ltv: 0 })).toThrow();
    expect(() => offerbookQuote({ sigma: 0.62, tier: 'Tier1', days: 30, ltv: 1.2 })).toThrow();
  });

  test('loan PD and decline rule', () => {
    expect(offerbookLoanPd(1, 0.3, 0.2, 7)).toBeLessThan(offerbookLoanPd(1, 0.6, 0.2, 7));
    expect(offerbookDeclines({ ltv: 0.35, apy: 0.12 }, 0.4, 0.2)).toBe(true);
    expect(offerbookDeclines({ ltv: 0.35, apy: 0.12 }, 0.3, 0.1)).toBe(true);
    expect(offerbookDeclines({ ltv: 0.35, apy: 0.12 }, 0.3, 0.2)).toBe(false);
  });
});

describe('LTV-only baseline', () => {
  test('recovers a logistic LTV effect', () => {
    const rng = mulberry32(2);
    const rows = Array.from({ length: 20_000 }, () => {
      const ltv = 0.2 + 0.7 * rng();
      return { ltv, defaulted: rng() < expit(-5 + 3 * ltv) };
    });
    const m = fitLtvOnly(rows);
    expect(m.slope).toBeCloseTo(3, 0);
    expect(m.predict(0.8)).toBeGreaterThan(m.predict(0.3));
  });
});
