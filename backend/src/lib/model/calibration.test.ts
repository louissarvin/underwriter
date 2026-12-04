import { describe, expect, test } from 'bun:test';
import { applyCalibration, calibrationFeatures, fitCalibration, type CalibrationRow, type LiquidityBand } from './calibration.ts';
import { configHash, MODEL_CONFIG } from './config.ts';
import { expit, mulberry32, quantile, randn } from './math.ts';

const BANDS: LiquidityBand[] = ['high', 'mid', 'low'];

const synth = (n: number, seed: number, trueCoef: number[] | null): CalibrationRow[] => {
  const rng = mulberry32(seed);
  return Array.from({ length: n }, () => {
    const x = {
      pd: expit(-3 + 1.2 * randn(rng)),
      principalUsd: Math.exp(6 + 1.5 * randn(rng)),
      days: 1 + Math.floor(rng() * 30),
      liquidityBand: BANDS[Math.floor(rng() * 3)],
    };
    const p = trueCoef === null ? x.pd : applyCalibration(trueCoef, x);
    return { ...x, defaulted: rng() < p };
  });
};

describe('calibration layer', () => {
  test('recovers known coefficients', () => {
    const truth = [-0.5, 1.1, -0.2, 0.6, 0.3, 0.8];
    const fit = fitCalibration(synth(80_000, 1, truth));
    expect(fit.converged).toBe(true);
    expect(fit.featureNames).toEqual(['logitPd', 'lnPrincipal', 'shortTerm', 'bandMid', 'bandLow']);
    expect(fit.n).toBe(80_000);
    for (let i = 0; i < truth.length; i++) expect(Math.abs(fit.coef[i] - truth[i])).toBeLessThan(0.15);
  });

  test('is close to the identity when the input PD is already calibrated', () => {
    const rows = synth(80_000, 2, null);
    const fit = fitCalibration(rows);
    expect(Math.abs(fit.coef[1] - 1)).toBeLessThan(0.06);
    for (let i = 3; i < fit.coef.length; i++) expect(Math.abs(fit.coef[i])).toBeLessThan(0.1);
    expect(Math.abs(fit.coef[2])).toBeLessThan(0.03);
    const relErr = rows.slice(0, 5000).map((r) => Math.abs(applyCalibration(fit.coef, r) / r.pd - 1));
    expect(quantile(relErr, 0.5)).toBeLessThan(0.1);
  });

  test('clips PD and validates inputs', () => {
    const base = { pd: 0, principalUsd: 100, days: 2, liquidityBand: 'low' as const };
    const f = calibrationFeatures(base);
    expect(f[0]).toBeCloseTo(Math.log(1e-4 / (1 - 1e-4)), 12);
    expect(f.slice(2)).toEqual([1, 0, 1]);
    expect(calibrationFeatures({ ...base, pd: 1 })[0]).toBeCloseTo(Math.log(0.999 / 0.001), 12);
    expect(() => calibrationFeatures({ ...base, principalUsd: 0 })).toThrow();
    expect(() => applyCalibration([0, 1], base)).toThrow();
  });

  test('config hash covers the calibration block', () => {
    expect(configHash({ ...MODEL_CONFIG, calibration: { ...MODEL_CONFIG.calibration, l2: 2 } })).not.toBe(configHash());
  });
});
