import { describe, expect, test } from 'bun:test';
import { DEFAULT_BEHAVIOUR, defaultProb, fitBehaviour, inattentionFloor, makeDefaultRule, ruthlessRule, type BehaviourSample } from './behaviour.ts';
import { MODEL_CONFIG } from './config.ts';
import { mulberry32 } from './math.ts';

const E_CAP = MODEL_CONFIG.behaviourFit.bounds.e[1];

// Loans per cover bucket [lo, hi, loans, defaults]; ITM rows are DEEP_RESEARCH 2.5.
const ITM_ROWS = [[0.95, 1.0, 24, 12], [1.0, 1.1, 189, 18], [1.1, 1.5, 1617, 68], [1.5, 4, 3760, 94]];
const fromBuckets = (buckets: number[][], seed: number, groups = { smallShare: 0.2, shortShare: 0.25 }): BehaviourSample[] => {
  const rng = mulberry32(seed);
  const out: BehaviourSample[] = [];
  for (const [lo, hi, n, d] of buckets) {
    for (let i = 0; i < n; i++) {
      out.push({
        coverRatio: lo + (hi - lo) * rng(),
        defaulted: i < d,
        principalUsd: rng() < groups.smallShare ? 50 : 1000,
        days: rng() < groups.shortShare ? 2 : 10,
      });
    }
  }
  return out;
};

// Optimizer runs take seconds and exceed the 5 s default when the machine is loaded
const FIT_TIMEOUT_MS = 60_000;

describe('default rule', () => {
  test('limits: 1 - e deep under water, q deep in the money, about half at x0', () => {
    const rule = makeDefaultRule(DEFAULT_BEHAVIOUR, { principalUsd: 1000, days: 7 });
    expect(rule(0.2)).toBeCloseTo(1 - DEFAULT_BEHAVIOUR.e, 6);
    expect(rule(3)).toBeCloseTo(DEFAULT_BEHAVIOUR.qBase, 6);
    expect(rule(DEFAULT_BEHAVIOUR.x0)).toBeCloseTo(DEFAULT_BEHAVIOUR.qBase + (1 - DEFAULT_BEHAVIOUR.qBase - DEFAULT_BEHAVIOUR.e) / 2, 10);
    expect(ruthlessRule(0.999)).toBe(1);
    expect(ruthlessRule(1)).toBe(0);
  });

  test('floor is higher for small and short loans', () => {
    expect(inattentionFloor(DEFAULT_BEHAVIOUR, { principalUsd: 1000, days: 7 })).toBeCloseTo(0.025, 10);
    expect(inattentionFloor(DEFAULT_BEHAVIOUR, { principalUsd: 50, days: 7 })).toBeCloseTo(0.063, 3);
    expect(inattentionFloor(DEFAULT_BEHAVIOUR, { principalUsd: 1000, days: 2 })).toBeGreaterThan(0.045);
  });
});

describe('fitBehaviour', () => {
  test('recovers parameters from synthetic outcomes', () => {
    const truth = { ...DEFAULT_BEHAVIOUR, x0: 0.95, s: 0.04, e: 0.04, qBase: 0.03, qSmallLogOdds: 0.9, qShortLogOdds: 0.5 };
    const rng = mulberry32(21);
    const samples: BehaviourSample[] = [];
    for (let i = 0; i < 40_000; i++) {
      const coverRatio = Math.exp(0.35 + 0.45 * (rng() + rng() + rng() - 1.5) * 2);
      const principalUsd = rng() < 0.25 ? 50 : 1000;
      const days = rng() < 0.3 ? 2 : 14;
      const q = inattentionFloor(truth, { principalUsd, days });
      samples.push({ coverRatio, principalUsd, days, defaulted: rng() < defaultProb(coverRatio, truth.x0, truth.s, q, truth.e) });
    }
    const fit = fitBehaviour(samples);
    expect(fit.fittedSmall && fit.fittedShort).toBe(true);
    expect(fit.params.x0).toBeCloseTo(0.95, 1);
    expect(Math.abs(fit.params.qBase - 0.03)).toBeLessThan(0.006);
    expect(Math.abs(fit.params.e - 0.04)).toBeLessThan(0.03);
    expect(Math.abs(fit.params.qSmallLogOdds - 0.9)).toBeLessThan(0.25);
    expect(Math.abs(fit.params.qShortLogOdds - 0.5)).toBeLessThan(0.25);
  }, 60_000);

  test('a sparse deep-underwater tail does not push e to the bound', () => {
    // 3 defaults in 15 loans below 0.5x owed, as in the backtest's training windows.
    const fit = fitBehaviour(fromBuckets([[0.05, 0.5, 15, 3], [0.5, 0.8, 80, 78], [0.8, 0.95, 34, 25], ...ITM_ROWS], 1));
    expect(fit.params.e).toBeLessThan(E_CAP - 0.01);
    expect(fit.params.x0).toBeGreaterThan(0.9);
    expect(fit.params.x0).toBeLessThan(1.05);
  }, FIT_TIMEOUT_MS);

  test('e never exceeds the configured cap', () => {
    const fit = fitBehaviour(fromBuckets([[0.05, 0.5, 15, 3], [0.5, 0.8, 91, 69], [0.8, 0.95, 34, 25], ...ITM_ROWS], 2));
    expect(fit.params.e).toBeLessThanOrEqual(E_CAP + 1e-9);
  }, FIT_TIMEOUT_MS);

  test('keeps the prior shift when a group has 30+ loans but under 10 defaults', () => {
    const fit = fitBehaviour(fromBuckets([[0.5, 0.8, 8, 7], [1.0, 1.5, 40, 2], [1.5, 4, 56, 1]], 3, { smallShare: 0.1, shortShare: 0.4 }));
    expect(fit.n).toBe(104);
    expect(fit.fittedShort).toBe(false);
    expect(fit.fittedSmall).toBe(false);
    expect(fit.params.qShortLogOdds).toBe(DEFAULT_BEHAVIOUR.qShortLogOdds);
    expect(fit.params.qSmallLogOdds).toBe(DEFAULT_BEHAVIOUR.qSmallLogOdds);
  }, FIT_TIMEOUT_MS);

  test('keeps the prior shift when a group is too small', () => {
    const samples: BehaviourSample[] = Array.from({ length: 200 }, (_, i) => ({ coverRatio: 0.5 + i / 100, principalUsd: 1000, days: 7, defaulted: i % 20 === 0 }));
    const fit = fitBehaviour(samples);
    expect(fit.fittedSmall).toBe(false);
    expect(fit.params.qSmallLogOdds).toBe(DEFAULT_BEHAVIOUR.qSmallLogOdds);
  }, FIT_TIMEOUT_MS);
});
