import { describe, expect, test } from 'bun:test';
import { bisect, expit, hashSeed, logisticIrls, mean, mulberry32, normCdf, normInv, quantile, randn, variance } from './math.ts';

describe('normal cdf', () => {
  test('deep tails are accurate, not rounded to zero', () => {
    expect(normCdf(-6) / 9.865876450376946e-10).toBeCloseTo(1, 10);
    expect(normCdf(-10) / 7.619853024160527e-24).toBeCloseTo(1, 8);
    expect(normCdf(-4.5)).toBeGreaterThan(0);
    expect(normCdf(0)).toBe(0.5);
    expect(normCdf(1.959963984540054)).toBeCloseTo(0.975, 14);
  });

  test('normInv inverts normCdf across the range', () => {
    for (const p of [1e-12, 1e-6, 0.001, 0.02, 0.3, 0.5, 0.8, 0.975, 0.999999]) {
      expect(normCdf(normInv(p)) / p).toBeCloseTo(1, 10);
    }
    expect(normInv(0.975)).toBeCloseTo(1.959963984540054, 12);
  });
});

describe('PRNG and stats', () => {
  test('mulberry32 is deterministic and uniform', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const xs = Array.from({ length: 50_000 }, () => a());
    expect(xs.slice(0, 5)).toEqual(Array.from({ length: 5 }, () => b()));
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThan(1);
    expect(mean(xs)).toBeCloseTo(0.5, 2);
    expect(variance(xs)).toBeCloseTo(1 / 12, 2);
  });

  test('randn has unit variance', () => {
    const rng = mulberry32(7);
    const xs = Array.from({ length: 100_000 }, () => randn(rng));
    expect(Math.abs(mean(xs))).toBeLessThan(0.015);
    expect(variance(xs)).toBeCloseTo(1, 1);
  });

  test('hashSeed is stable', () => {
    expect(hashSeed('abc')).toBe(hashSeed('abc'));
    expect(hashSeed('abc')).not.toBe(hashSeed('abd'));
  });

  test('quantile type 7', () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(quantile([5, 1, 3], 0)).toBe(1);
    expect(quantile([5, 1, 3], 1)).toBe(5);
  });

  test('bisect finds sqrt(2)', () => {
    expect(bisect((x) => x * x - 2, 0, 2, 1e-12)).toBeCloseTo(Math.SQRT2, 10);
  });

  test('logistic IRLS recovers coefficients', () => {
    const rng = mulberry32(3);
    const X: number[][] = [];
    const y: number[] = [];
    for (let i = 0; i < 20_000; i++) {
      const x = randn(rng);
      X.push([x]);
      y.push(rng() < expit(-1 + 2 * x) ? 1 : 0);
    }
    const fit = logisticIrls(X, y);
    expect(fit.converged).toBe(true);
    expect(fit.coef[0]).toBeCloseTo(-1, 1);
    expect(fit.coef[1]).toBeCloseTo(2, 1);
  });
});
