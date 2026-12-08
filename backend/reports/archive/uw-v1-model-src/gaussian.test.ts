import { describe, expect, test } from 'bun:test';
import { driftlessLogMean, gaussianClosedForm, mertonMixture } from './gaussian.ts';
import { mulberry32, randn, randPoisson } from './math.ts';

const MC_N = 400_000;

const mc = (draw: () => number, ltv: number, D: number, k: number) => {
  let pd = 0;
  let el = 0;
  let rec = 0;
  for (let i = 0; i < MC_N; i++) {
    const X = Math.exp(draw()) / ltv;
    if (X < D) {
      pd++;
      rec += k * X;
      el += Math.max(0, 1 - k * X);
    }
  }
  return { pd: pd / MC_N, el: el / MC_N, rec: rec / MC_N };
};

describe('closed form A', () => {
  test('matches Monte Carlo for a memecoin 30-day loan', () => {
    const tau = 30 / 365;
    const sigma = 0.08 * Math.sqrt(365);
    const s = sigma * Math.sqrt(tau);
    const m = driftlessLogMean(sigma, tau);
    const ltv = 0.5;
    const D = 1 + 0.4 * tau;
    const k = 0.999 * 0.97;
    const cf = gaussianClosedForm({ ltv, owed: D, k, m, s });
    const rng = mulberry32(11);
    const sim = mc(() => m + s * randn(rng), ltv, D, k);
    expect(Math.abs(cf.pd - sim.pd)).toBeLessThan(0.003);
    expect(Math.abs(cf.el - sim.el)).toBeLessThan(0.002);
    expect(Math.abs(cf.recoveryInDefault - sim.rec)).toBeLessThan(0.003);
  });

  test('zero volatility is deterministic', () => {
    expect(gaussianClosedForm({ ltv: 0.5, owed: 1.01, k: 0.999, m: 0, s: 0 }).pd).toBe(0);
    expect(gaussianClosedForm({ ltv: 1.2, owed: 1.01, k: 0.999, m: 0, s: 0 }).pd).toBe(1);
  });
});

describe('Merton mixture B', () => {
  test('reduces to A without jumps', () => {
    const base = { ltv: 0.6, owed: 1.02, k: 0.99, tau: 7 / 365, mu: 0, sigma: 1.2 };
    const b = mertonMixture({ ...base, lambda: 0, a: 0, d: 0 });
    const a = gaussianClosedForm({ ltv: 0.6, owed: 1.02, k: 0.99, m: driftlessLogMean(1.2, 7 / 365), s: 1.2 * Math.sqrt(7 / 365) });
    expect(b.pd).toBeCloseTo(a.pd, 12);
    expect(b.el).toBeCloseTo(a.el, 12);
  });

  test('matches Monte Carlo with rug-sized jumps', () => {
    const tau = 14 / 365;
    const p = { ltv: 0.4, owed: 1 + 0.3 * tau, k: 0.98, tau, mu: 0, sigma: 1.0, lambda: 2, a: Math.log(0.05), d: 0.1 };
    const cf = mertonMixture(p);
    const kbar = Math.exp(p.a + 0.5 * p.d * p.d) - 1;
    const rng = mulberry32(5);
    const sim = mc(
      () => {
        const n = randPoisson(rng, p.lambda * tau);
        return (p.mu - p.lambda * kbar - 0.5 * p.sigma ** 2) * tau + n * p.a + Math.sqrt(p.sigma ** 2 * tau + n * p.d ** 2) * randn(rng);
      },
      p.ltv,
      p.owed,
      p.k,
    );
    expect(cf.truncatedMass).toBeLessThan(1e-12);
    expect(Math.abs(cf.pd - sim.pd)).toBeLessThan(0.002);
    expect(Math.abs(cf.el - sim.el)).toBeLessThan(0.002);
  });
});
