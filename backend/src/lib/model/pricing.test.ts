import { describe, expect, test } from 'bun:test';
import { DEFAULT_BEHAVIOUR, makeDefaultRule, ruthlessRule } from './behaviour.ts';
import { simulateTermReturns, simulateTermReturnsWithInfo } from './fhs.ts';
import { driftlessLogMean, gaussianClosedForm } from './gaussian.ts';
import { hashSeed, mean, mulberry32, randn, stdev } from './math.ts';
import { lossMoments, priceLoan, rateCard, recoveryFactor, shouldDecline, toGrowth } from './pricing.ts';

const gaussianReturns = (sigmaAnnual: number, days: number, n = 4000, seed = 1): Float64Array => {
  const tau = days / 365;
  const s = sigmaAnnual * Math.sqrt(tau);
  const m = driftlessLogMean(sigmaAnnual, tau);
  const rng = mulberry32(seed);
  return Float64Array.from({ length: n }, () => m + s * randn(rng));
};

const hourlyHistory = (dailyVol: number, hours: number, seed: number): Float64Array => {
  const rng = mulberry32(seed);
  const h = dailyVol / Math.sqrt(24);
  return Float64Array.from({ length: hours }, () => h * randn(rng) * (rng() < 0.01 ? 4 : 1));
};

const rule = makeDefaultRule(DEFAULT_BEHAVIOUR, { principalUsd: 1000, days: 7 });
const base = { apy: 0.3, haircut: 0.02, hurdleApy: 0.0387, behaviour: rule };

describe('priceLoan', () => {
  test('ruthless rule gives PD = P(X < D) and matches the closed form', () => {
    const sigma = 1.5;
    const days = 30;
    const R = gaussianReturns(sigma, days, 200_000, 9);
    const res = priceLoan({ ...base, termReturns: R, ltv: 0.6, days, behaviour: ruthlessRule });
    expect(res.pd).toBe(res.pdRuthless);
    const cf = gaussianClosedForm({ ltv: 0.6, owed: res.owedMultiple, k: res.recoveryFactor, m: driftlessLogMean(sigma, days / 365), s: sigma * Math.sqrt(days / 365) });
    expect(Math.abs(res.pd - cf.pd)).toBeLessThan(0.003);
    expect(Math.abs(res.el - cf.el)).toBeLessThan(0.002);
    expect(Math.abs(res.gaussian.pd - cf.pd)).toBeLessThan(0.003);
  });

  test('PD increases with LTV and with term at fixed vol', () => {
    const hist = hourlyHistory(0.06, 24 * 90, 4);
    const pdAt = (ltv: number, days: number): number =>
      priceLoan({
        ...base,
        behaviour: makeDefaultRule(DEFAULT_BEHAVIOUR, { principalUsd: 1000, days }),
        termReturns: simulateTermReturns({ hourlyLogReturns: hist, termHours: days * 24, seed: 77 }),
        ltv,
        days,
      }).pd;
    const ltvs = [0.2, 0.35, 0.5, 0.65, 0.8, 0.95];
    const byLtv = ltvs.map((l) => pdAt(l, 14));
    for (let i = 1; i < byLtv.length; i++) expect(byLtv[i]).toBeGreaterThan(byLtv[i - 1]);
    const terms = [4, 7, 14, 30, 60];
    const byTerm = terms.map((d) => pdAt(0.5, d));
    for (let i = 1; i < byTerm.length; i++) expect(byTerm[i]).toBeGreaterThan(byTerm[i - 1]);
  });

  test('break-even APY satisfies G(r) = 1 + y tau', () => {
    const days = 14;
    const R = gaussianReturns(1.5, days);
    const g = toGrowth(R);
    const k = recoveryFactor(base.haircut);
    const target = 1 + base.hurdleApy * (days / 365);
    for (const credit of [true, false]) {
      const res = priceLoan({ ...base, termReturns: R, ltv: 0.7, days, creditItmSurplus: credit });
      const r = res.breakEvenApy as number;
      expect(r).toBeGreaterThan(0);
      const G = (x: number) => lossMoments(g, 0.7, x, days, k, rule, credit).expectedPayoff;
      expect(G(r)).toBeGreaterThanOrEqual(target);
      expect(G(r - 1e-5)).toBeLessThan(target);
      expect(Math.abs(G(r) - target)).toBeLessThan(1e-6);
    }
  });

  test('in-the-money inattention surplus can push break-even APY to 0 unless capped', () => {
    const R = gaussianReturns(0.6, 7);
    const credited = priceLoan({ ...base, termReturns: R, ltv: 0.4, days: 7, creditItmSurplus: true });
    const capped = priceLoan({ ...base, termReturns: R, ltv: 0.4, days: 7, creditItmSurplus: false });
    expect(credited.breakEvenApy).toBe(0);
    expect(capped.breakEvenApy as number).toBeGreaterThan(base.hurdleApy);
  });

  test('break-even APY is null when no rate up to 500% pays', () => {
    const R = gaussianReturns(0.5, 7).map(() => Math.log(0.01));
    expect(priceLoan({ ...base, termReturns: R, ltv: 0.9, days: 7 }).breakEvenApy).toBeNull();
  });

  test('max LTV satisfies EL = epsAnnual * tau', () => {
    const days = 30;
    const R = gaussianReturns(2.0, days);
    const res = priceLoan({ ...base, termReturns: R, ltv: 0.5, days, epsAnnual: 0.05 });
    expect(res.maxLtv).not.toBeNull();
    const L = res.maxLtv as number;
    expect(L).toBeGreaterThan(0.01);
    expect(L).toBeLessThan(1);
    const el = lossMoments(toGrowth(R), L, base.apy, days, recoveryFactor(base.haircut), rule).el;
    expect(Math.abs(el - 0.05 * (days / 365)) / (0.05 * (days / 365))).toBeLessThan(1e-3);
    expect(res.lossTarget).toBeCloseTo(0.05 * (days / 365), 12);
  });

  test('payoff identities hold', () => {
    const R = gaussianReturns(1.0, 7);
    const res = priceLoan({ ...base, termReturns: R, ltv: 0.7, days: 7, creditItmSurplus: true });
    const repaid = 1 + 0.9 * base.apy * (7 / 365);
    // G = repaid - ES by definition (2.4).
    expect(res.expectedPayoff).toBeCloseTo(repaid - res.expectedShortfall, 12);
    expect(res.owedMultiple).toBeCloseTo(1 + 0.3 * (7 / 365), 14);
    expect(res.recoveryFactor).toBeCloseTo(0.999 * 0.98, 14);
    expect(shouldDecline(res, 0.7, 0.3)).toBe(res.maxLtv === null || 0.7 > res.maxLtv || res.breakEvenApy === null || 0.3 < res.breakEvenApy);
  });

  test('priceLoan with M = 4000 runs well under 20 ms', () => {
    const R = simulateTermReturns({ hourlyLogReturns: hourlyHistory(0.08, 24 * 120, 2), termHours: 30 * 24, seed: 1 });
    priceLoan({ ...base, termReturns: R, ltv: 0.5, days: 30 });
    const t0 = performance.now();
    const n = 20;
    for (let i = 0; i < n; i++) priceLoan({ ...base, termReturns: R, ltv: 0.3 + i * 0.02, days: 30 });
    expect((performance.now() - t0) / n).toBeLessThan(20);
  });

  test('rejects invalid input', () => {
    const R = gaussianReturns(1, 7);
    expect(() => priceLoan({ ...base, termReturns: R, ltv: 0, days: 7 })).toThrow();
    expect(() => priceLoan({ ...base, termReturns: R, ltv: 0.5, days: 7, apy: 6 })).toThrow();
    expect(() => priceLoan({ ...base, termReturns: R, ltv: 0.5, days: 7, haircut: 1 })).toThrow();
  });
});

describe('rateCard', () => {
  test('produces a grid per term', () => {
    const card = rateCard({
      termReturnsByDays: { 7: gaussianReturns(1.5, 7), 30: gaussianReturns(1.5, 30) },
      ltvGrid: [0.5, 0.8],
      apyGrid: [0.2, 0.5],
      haircut: 0.02,
      hurdleApy: 0.04,
      behaviour: DEFAULT_BEHAVIOUR,
      principalUsd: 1000,
      creditItmSurplus: false,
    });
    expect(card.map((c) => c.days)).toEqual([7, 30]);
    expect(card[0].cells).toHaveLength(4);
    const be = card[1].breakEvenApyByLtv;
    expect((be[1].breakEvenApy as number) > (be[0].breakEvenApy as number)).toBe(true);
  });
});

describe('uw-v1.1 conditional rug', () => {
  const hist = (() => {
    const rng = mulberry32(17);
    return Float64Array.from({ length: 24 * 90 }, () => (0.046 / Math.sqrt(24)) * randn(rng));
  })();

  test('sampled and conditional modes agree in expectation', () => {
    const days = 30;
    const rule = makeDefaultRule(DEFAULT_BEHAVIOUR, { principalUsd: 1000, days });
    const diffs = { el: [] as number[], pd: [] as number[] };
    let elCond = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const sim = { hourlyLogReturns: hist, termHours: days * 24, seed, rugIntensityPerYear: 2, M: 2000 };
      const price = (mode: 'sampled' | 'conditional') =>
        lossMoments(toGrowth(simulateTermReturnsWithInfo({ ...sim, rugMode: mode }).scenarios), 0.5, 0.2, days, recoveryFactor(0.02), rule);
      const s = price('sampled');
      const c = price('conditional');
      diffs.el.push(s.el - c.el);
      diffs.pd.push(s.pd - c.pd);
      elCond += c.el / 60;
    }
    for (const d of [diffs.el, diffs.pd]) {
      const se = stdev(d) / Math.sqrt(d.length);
      expect(Math.abs(mean(d))).toBeLessThan(4 * se);
    }
    expect(Math.abs(mean(diffs.el)) / elCond).toBeLessThan(0.03);
  });

  test('conditional break-even, EL and ruthless PD are monotone in term at fixed vol, LTV and APY', () => {
    for (const ltv of [0.2, 0.5]) {
      const rows = [1, 3, 7, 14, 30, 60].map((days) => {
        const sim = simulateTermReturnsWithInfo({ hourlyLogReturns: hist, termHours: days * 24, seed: hashSeed(`BONK:${days}`), rugIntensityPerYear: 0.009 });
        return priceLoan({ termReturns: sim.scenarios, ltv, apy: 0.12, days, haircut: 0.01, hurdleApy: 0.0387, behaviour: makeDefaultRule(DEFAULT_BEHAVIOUR, { principalUsd: 1000, days }) });
      });
      for (let i = 1; i < rows.length; i++) {
        expect(rows[i].breakEvenApy as number).toBeGreaterThanOrEqual((rows[i - 1].breakEvenApy as number) - 1e-6);
        expect(rows[i].el).toBeGreaterThan(rows[i - 1].el);
        expect(rows[i].pdRuthless).toBeGreaterThanOrEqual(rows[i - 1].pdRuthless);
      }
    }
  });

  test('rejects malformed weights', () => {
    const returns = Float64Array.from([0, 0.1]);
    expect(() => toGrowth({ returns, weights: Float64Array.from([0.5]) })).toThrow();
    expect(() => toGrowth({ returns, weights: Float64Array.from([0.7, 0.7]) })).toThrow();
    expect(() => toGrowth({ returns, weights: Float64Array.from([1.5, -0.5]) })).toThrow();
    expect(toGrowth({ returns, weights: null })).toBeInstanceOf(Float64Array);
  });
});
