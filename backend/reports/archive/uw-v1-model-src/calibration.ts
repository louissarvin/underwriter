import { MODEL_CONFIG, type CalibrationFeature } from './config.ts';
import { expit, logisticIrls, logit } from './math.ts';

export type CalibrationConfig = typeof MODEL_CONFIG.calibration;

export type LiquidityBand = 'high' | 'mid' | 'low';

export interface CalibrationInput {
  /** Model PD (FHS two-part PD) at loan start. */
  pd: number;
  principalUsd: number;
  days: number;
  liquidityBand: LiquidityBand;
}

export interface CalibrationRow extends CalibrationInput {
  defaulted: boolean;
}

export interface CalibrationFit {
  /** Intercept first, then one coefficient per feature in featureNames order. */
  coef: number[];
  featureNames: CalibrationFeature[];
  converged: boolean;
  n: number;
  nDefaults: number;
}

const featureValue = (name: CalibrationFeature, x: CalibrationInput, cfg: CalibrationConfig): number => {
  switch (name) {
    case 'logitPd': {
      if (!Number.isFinite(x.pd)) throw new Error('calibration: pd must be finite');
      return logit(Math.min(cfg.pdClip[1], Math.max(cfg.pdClip[0], x.pd)), 0);
    }
    case 'lnPrincipal': {
      if (!(x.principalUsd > 0) || !Number.isFinite(x.principalUsd)) throw new Error('calibration: principalUsd must be positive');
      return Math.log(x.principalUsd);
    }
    case 'shortTerm':
      return x.days <= cfg.shortTermDays ? 1 : 0;
    case 'bandMid':
      return x.liquidityBand === 'mid' ? 1 : 0;
    case 'bandLow':
      return x.liquidityBand === 'low' ? 1 : 0;
    default:
      throw new Error(`calibration: unknown feature ${String(name)}`);
  }
};

/** Feature vector in cfg.features order (no intercept). */
export const calibrationFeatures = (x: CalibrationInput, cfg: CalibrationConfig = MODEL_CONFIG.calibration): number[] =>
  cfg.features.map((f) => featureValue(f, x, cfg));

/** Fits y ~ logistic(b0 + b . features) by IRLS with ridge cfg.l2 on non-intercept terms. */
export const fitCalibration = (rows: CalibrationRow[], cfg: CalibrationConfig = MODEL_CONFIG.calibration): CalibrationFit => {
  if (rows.length === 0) throw new Error('fitCalibration: no rows');
  const X = rows.map((r) => calibrationFeatures(r, cfg));
  const y = rows.map((r) => (r.defaulted ? 1 : 0));
  const fit = logisticIrls(X, y, { l2: cfg.l2 });
  return {
    coef: fit.coef,
    featureNames: [...cfg.features],
    converged: fit.converged,
    n: rows.length,
    nDefaults: y.reduce<number>((a, b) => a + b, 0),
  };
};

/** Calibrated PD for one loan. */
export const applyCalibration = (coef: number[], x: CalibrationInput, cfg: CalibrationConfig = MODEL_CONFIG.calibration): number => {
  const f = calibrationFeatures(x, cfg);
  if (coef.length !== f.length + 1) throw new Error('applyCalibration: coef length does not match cfg.features');
  let eta = coef[0];
  for (let i = 0; i < f.length; i++) eta += coef[i + 1] * f[i];
  return expit(eta);
};
