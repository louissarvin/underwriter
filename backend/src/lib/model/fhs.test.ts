import { describe, expect, test } from 'bun:test';
import { scenarioMean, shrinkSigma, simulateTermReturns, simulateTermReturnsWithInfo, simulateTermScenarios } from './fhs.ts';
import { mean, mulberry32, randn, stdev } from './math.ts';

const history = (hourlySd: number, n: number, seed: number): Float64Array => {
  const rng = mulberry32(seed);
  return Float64Array.from({ length: n }, () => hourlySd * randn(rng));
};

describe('filtered historical simulation', () => {
  const hist = history(0.01, 24 * 60, 3);

  test('same seed gives identical output, different seed does not', () => {
    const a = simulateTermReturns({ hourlyLogReturns: hist, termHours: 168, seed: 123 });
    const b = simulateTermReturns({ hourlyLogReturns: hist, termHours: 168, seed: 123 });
    const c = simulateTermReturns({ hourlyLogReturns: hist, termHours: 168, seed: 124 });
    expect(a.length).toBe(4000);
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(Array.from(a)).not.toEqual(Array.from(c));
  });

  test('term vol scales with sqrt(term) for iid returns', () => {
    const { returns, info } = simulateTermReturnsWithInfo({ hourlyLogReturns: hist, termHours: 24 * 7, seed: 9, M: 20_000 });
    expect(info.method).toBe('fhs');
    const expected = info.sigmaPost * Math.sqrt((24 * 7) / 8760) * (info.residualSd as number);
    expect(stdev(returns) / expected).toBeGreaterThan(0.95);
    expect(stdev(returns) / expected).toBeLessThan(1.05);
    expect(info.sigmaToken as number).toBeGreaterThan(0.01 * Math.sqrt(8760) * 0.8);
    expect(info.sigmaToken as number).toBeLessThan(0.01 * Math.sqrt(8760) * 1.2);
  });

  test('rescales to the current regime', () => {
    const calmThenWild = Float64Array.from([...history(0.005, 24 * 50, 1), ...history(0.03, 24 * 10, 2)]);
    const { info } = simulateTermReturnsWithInfo({ hourlyLogReturns: calmThenWild, termHours: 24, seed: 1 });
    const fullSampleSigma = stdev(calmThenWild) * Math.sqrt(8760);
    expect(info.sigmaToken as number).toBeGreaterThan(fullSampleSigma);
  });

  test('shrinks short histories toward the cohort prior', () => {
    const { info } = simulateTermReturnsWithInfo({ hourlyLogReturns: history(0.01, 24 * 10, 4), termHours: 24, seed: 1, cohortSigmaPrior: 3 });
    expect(info.shrinkWeight).toBeCloseTo(10 / 40, 10);
    expect(info.sigmaPost).toBeGreaterThan(info.sigmaToken as number);
    expect(info.sigmaPost).toBeLessThan(3);
    const s = shrinkSigma(1, 4, 30);
    expect(s.w).toBe(0.5);
    expect(s.sigma).toBeCloseTo(2, 12);
  });

  test('falls back to Gaussian with the cohort sigma on short history', () => {
    const { returns, info } = simulateTermReturnsWithInfo({ hourlyLogReturns: [0.01, -0.02], termHours: 24 * 30, seed: 5, cohortSigmaPrior: 1.5, M: 20_000 });
    expect(info.method).toBe('gaussian-fallback');
    const s = info.sigmaPost * Math.sqrt(30 / 365);
    expect(stdev(returns) / s).toBeCloseTo(1, 1);
    expect(mean(returns)).toBeCloseTo(-0.5 * s * s, 1);
    expect(() => simulateTermReturns({ hourlyLogReturns: [], termHours: 24, seed: 1 })).toThrow();
  });

  test('rug overlay adds a jump-to-near-zero mass', () => {
    const R = simulateTermReturns({ hourlyLogReturns: hist, termHours: 24 * 30, seed: 8, rugIntensityPerYear: 2, M: 20_000 });
    const rugged = Array.from(R).filter((r) => r < Math.log(0.1)).length / R.length;
    const expected = 1 - Math.exp(-2 * (30 / 365));
    expect(Math.abs(rugged - expected)).toBeLessThan(0.01);
  });

  test('martingale drift removes the sample mean; historical keeps it', () => {
    const trending = Float64Array.from(history(0.01, 24 * 60, 6), (x) => x + 0.002);
    const mart = simulateTermReturns({ hourlyLogReturns: trending, termHours: 24 * 30, seed: 2 });
    const hist = simulateTermReturns({ hourlyLogReturns: trending, termHours: 24 * 30, seed: 2, drift: 'historical' });
    expect(mean(Array.from(mart, Math.exp))).toBeCloseTo(1, 10);
    expect(mean(hist)).toBeGreaterThan(0.5);
  });

  test('conditional rug scenarios: exact Poisson weights over the same diffusion paths', () => {
    const base = { hourlyLogReturns: hist, termHours: 24 * 30, seed: 4, rugIntensityPerYear: 2, M: 1000 };
    const cond = simulateTermReturnsWithInfo({ ...base, rugMode: 'conditional' });
    const samp = simulateTermReturnsWithInfo({ ...base, rugMode: 'sampled' });
    expect(Array.from(cond.returns)).toEqual(Array.from(samp.returns));
    expect(samp.scenarios.returns).toBe(samp.returns);
    expect(samp.scenarios.weights).toBeNull();
    const { returns, weights } = cond.scenarios;
    const K = cond.info.rugMaxJumpCount;
    expect(K).toBeGreaterThanOrEqual(1);
    expect(returns.length).toBe(1000 * (K + 1));
    const w = weights as Float64Array;
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
    const lt = 2 * (30 / 365);
    expect(w[0] * 1000).toBeCloseTo(Math.exp(-lt), 12);
    expect(w[1000] * 1000).toBeCloseTo(lt * Math.exp(-lt), 12);
    expect(scenarioMean(cond.scenarios, (r) => (r < Math.log(0.2) ? 1 : 0))).toBeCloseTo(1 - Math.exp(-lt), 3);
  });

  test('conditional mode without rug equals the diffusion paths with equal weights', () => {
    const s = simulateTermScenarios({ hourlyLogReturns: hist, termHours: 168, seed: 3 });
    expect(s.weights).toBeNull();
    expect(Array.from(s.returns)).toEqual(Array.from(simulateTermReturns({ hourlyLogReturns: hist, termHours: 168, seed: 3 })));
  });

  test('ignores non-finite returns', () => {
    const withGaps = Float64Array.from([...hist.slice(0, 100), NaN, ...hist.slice(100)]);
    const { info } = simulateTermReturnsWithInfo({ hourlyLogReturns: withGaps, termHours: 24, seed: 1 });
    expect(info.nDropped).toBe(1);
  });
});
