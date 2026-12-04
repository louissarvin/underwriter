import { describe, expect, test } from 'bun:test';
import { expit, logit, mulberry32, randn } from './math.ts';
import {
  auc,
  avoidedLoss,
  brier,
  brierSkill,
  calibrationFit,
  clusterBootstrap,
  empiricalBayesRates,
  logLoss,
  prAuc,
  reliabilityBins,
  topNDeclines,
  wilson,
  type PolicyRow,
} from './metrics.ts';

describe('scores', () => {
  test('brier, skill and log loss on toy data', () => {
    const p = [0.1, 0.9, 0.2, 0.8];
    const y = [0, 1, 0, 1];
    expect(brier(p, y)).toBeCloseTo(0.025, 12);
    expect(brierSkill(p, y)).toBeCloseTo(1 - 0.025 / 0.25, 12);
    expect(logLoss(p, y)).toBeCloseTo(-(Math.log(0.9) * 2 + Math.log(0.8) * 2) / 4, 12);
    expect(brierSkill([0.5, 0.5], [0, 1])).toBeCloseTo(0, 12);
  });

  test('AUC on known toy data, ties count one half', () => {
    expect(auc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1])).toBeCloseTo(0.75, 12);
    expect(auc([0.5, 0.5, 0.5, 0.5], [0, 1, 0, 1])).toBeCloseTo(0.5, 12);
    expect(auc([0.2, 0.3, 0.3, 0.9], [0, 0, 1, 1])).toBeCloseTo(0.875, 12);
    expect(auc([0.1, 0.2, 0.3], [1, 0, 0])).toBe(0);
    expect(Number.isNaN(auc([0.1, 0.2], [0, 0]))).toBe(true);
  });

  test('PR-AUC as average precision', () => {
    expect(prAuc([0.9, 0.8, 0.7, 0.1], [1, 0, 1, 0])).toBeCloseTo(0.5 * 1 + 0.5 * (2 / 3), 12);
    expect(prAuc([0.9, 0.8, 0.1], [1, 1, 0])).toBeCloseTo(1, 12);
  });
});

describe('Wilson interval', () => {
  test('known values', () => {
    const a = wilson(5, 10);
    expect(a.lo).toBeCloseTo(0.236593, 5);
    expect(a.hi).toBeCloseTo(0.763407, 5);
    const b = wilson(0, 20);
    expect(b.lo).toBe(0);
    expect(b.hi).toBeCloseTo(0.16113, 5);
    const c = wilson(96, 1895);
    expect(c.lo).toBeLessThan(96 / 1895);
    expect(c.hi).toBeGreaterThan(96 / 1895);
  });
});

describe('calibration', () => {
  const synth = (n: number, seed: number, distort = (z: number) => z) => {
    const rng = mulberry32(seed);
    const p: number[] = [];
    const y: number[] = [];
    for (let i = 0; i < n; i++) {
      const truth = expit(-3 + 1.2 * randn(rng));
      p.push(expit(distort(logit(truth))));
      y.push(rng() < truth ? 1 : 0);
    }
    return { p, y };
  };

  test('slope ~1 and intercept ~0 on well-calibrated data', () => {
    const { p, y } = synth(50_000, 4);
    const fit = calibrationFit(p, y);
    expect(fit.converged).toBe(true);
    expect(Math.abs(fit.slope - 1)).toBeLessThan(0.06);
    expect(Math.abs(fit.intercept)).toBeLessThan(0.2);
    expect(Math.abs(fit.citl)).toBeLessThan(0.05);
  });

  test('slope < 1 for overconfident predictions', () => {
    const { p, y } = synth(50_000, 5, (z) => -3 + 2 * (z + 3));
    expect(calibrationFit(p, y).slope).toBeLessThan(0.6);
  });

  test('reliability bins are equal-count with Wilson CIs and dollar totals', () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ p: i / 100, y: i % 10 === 0 ? 1 : 0, predictedLossUsd: 1, realizedLossUsd: i % 10 === 0 ? 5 : 0 }));
    const bins = reliabilityBins(rows, 10);
    expect(bins).toHaveLength(10);
    for (const b of bins) {
      expect(b.n).toBe(10);
      expect(b.defaults).toBe(1);
      expect(b.lo).toBeLessThanOrEqual(b.observed);
      expect(b.hi).toBeGreaterThanOrEqual(b.observed);
      expect(b.predictedLossUsd).toBe(10);
      expect(b.realizedLossUsd).toBe(5);
    }
  });
});

describe('cluster bootstrap', () => {
  test('deterministic and wider than the naive CI under clustering', () => {
    const rng = mulberry32(1);
    const items: { c: string; v: number }[] = [];
    for (let c = 0; c < 40; c++) {
      const shift = randn(rng);
      for (let i = 0; i < 25; i++) items.push({ c: `b${c}`, v: shift + 0.2 * randn(rng) });
    }
    const stat = (s: { v: number }[]) => s.reduce((a, b) => a + b.v, 0) / s.length;
    const a = clusterBootstrap(items, (x) => x.c, stat, 500, 7);
    const b = clusterBootstrap(items, (x) => x.c, stat, 500, 7);
    const naive = clusterBootstrap(items, (_x) => String(Math.random()), stat, 500, 7);
    expect(a).toEqual(b);
    expect(a.nClusters).toBe(40);
    expect(a.lo).toBeLessThan(a.estimate);
    expect(a.hi).toBeGreaterThan(a.estimate);
    expect(a.se).toBeGreaterThan(2 * naive.se);
  });
});

describe('empirical Bayes rates', () => {
  test('shrinks small groups toward the pooled mean', () => {
    const groups = [
      { key: 'a', defaults: 50, n: 1000 },
      { key: 'b', defaults: 30, n: 300 },
      { key: 'c', defaults: 2, n: 4 },
      { key: 'd', defaults: 10, n: 400 },
    ];
    const r = empiricalBayesRates(groups);
    expect(r.m).toBeCloseTo(92 / 1704, 12);
    const c = r.rows.find((x) => x.key === 'c')!;
    expect(c.posterior).toBeLessThan(0.5);
    expect(c.posterior).toBeGreaterThan(r.m);
    const a = r.rows.find((x) => x.key === 'a')!;
    expect(Math.abs(a.posterior - 0.05)).toBeLessThan(0.005);
  });
});

describe('avoided loss', () => {
  const row = (o: Partial<PolicyRow>): PolicyRow => ({ cluster: 'x', principalUsd: 1000, interestUsd: 10, days: 7, hurdleApy: 0.0365, defaulted: false, recoveryUsd: 0, ...o });
  const rows = [
    row({ cluster: 'a' }),
    row({ cluster: 'b', defaulted: true, recoveryUsd: 400 }),
    row({ cluster: 'c', defaulted: true, recoveryUsd: 1200 }),
    row({ cluster: 'd' }),
  ];
  const hurdle = 0.0365 * (7 / 365) * 1000;

  test('per-doc accounting and matched baselines', () => {
    const rep = avoidedLoss(rows, [false, true, true, true], {
      baselines: [{ name: 'ltv', score: [4, 3, 2, 1] }],
      bootstrap: { reps: 200, seed: 3 },
    });
    expect(rep.model.declinedCount).toBe(3);
    expect(rep.model.lossesAvoidedUsd).toBeCloseTo(600, 12);
    expect(rep.model.interestForgoneUsd).toBeCloseTo(9, 12);
    expect(rep.model.surplusForgoneUsd).toBeCloseTo(200, 12);
    expect(rep.model.hurdleIncomeUsd).toBeCloseTo(3 * hurdle, 12);
    expect(rep.model.netUsd).toBeCloseTo(600 - 9 + 3 * hurdle, 12);
    expect(rep.model.netAllPnlUsd).toBeCloseTo(600 - 9 - 200 + 3 * hurdle, 12);
    expect(rep.matched[0].summary.declinedCount).toBe(3);
    expect(rep.matched[0].summary.interestForgoneUsd).toBeCloseTo(9, 12);
    expect(rep.random.netUsd).toBeCloseTo((3 / 4) * (600 - 18 + 4 * hurdle), 10);
    expect(rep.netCi?.nClusters).toBe(4);
  });

  test('topNDeclines breaks ties by row order', () => {
    expect(topNDeclines([1, 2, 2, 0], 2)).toEqual([false, true, true, false]);
    expect(topNDeclines([1, 1, 1], 1)).toEqual([true, false, false]);
  });
});
