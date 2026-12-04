import { createHash } from 'node:crypto';

export const MODEL_VERSION = 'uw-v1.1';

export type CalibrationFeature = 'logitPd' | 'lnPrincipal' | 'shortTerm' | 'bandMid' | 'bandLow';

type Frozen<T> = { readonly [K in keyof T]: T[K] extends object ? Frozen<T[K]> : T[K] };

const deepFreeze = <T>(obj: T): Frozen<T> => {
  if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(obj);
  }
  return obj as Frozen<T>;
};

// Single source of truth for every model parameter; the hash of this object is the pre-registration id.
export const MODEL_CONFIG = deepFreeze({
  version: MODEL_VERSION,
  fees: {
    originationFeeOfInterest: 0.25,
    repayFeeOfInterest: 0.1,
    claimFeeOfCollateral: 0.001,
  },
  limits: {
    maxApy: 5.0,
    minDays: 1,
    maxDays: 90,
    minLtv: 0.01,
    maxLtv: 1.0,
  },
  pricing: {
    epsAnnual: 0.05,
    // true = DEEP_RESEARCH 2.4 G as written (inattentive ITM defaults pay the lender kX > owed, which drives
    // break-even APY to 0 at moderate LTV); false caps a default's payoff at the repaid amount (conservative).
    creditItmSurplus: false,
    apyTol: 1e-6,
    ltvTol: 1e-6,
    breakEvenGridPoints: 21,
  },
  // DEEP_RESEARCH 2.3/2.5: pi(x) = q + (1 - q - e) / (1 + exp((x - x0) / s)), q on the log-odds scale.
  behaviour: {
    x0: 0.97,
    s: 0.05,
    e: 0.03,
    qBase: 0.025,
    qSmallLogOdds: 0.966, // q = 6.3% for principal < $100 (2.5)
    qShortLogOdds: 0.72, // q ~5% for term <= 3d (1.2: 7.1% vs 3.4% default rate at 1-3d vs 4-7d)
    smallUsd: 100,
    shortDays: 3,
  },
  // fitBehaviour search space; e capped at 0.2 so a sparse deep-underwater tail cannot halve EL (MODEL_NOTES.md).
  behaviourFit: {
    bounds: {
      x0: [0.5, 1.5] as [number, number],
      s: [0.005, 0.5] as [number, number],
      e: [1e-4, 0.2] as [number, number],
      qBase: [1e-4, 0.3] as [number, number],
      shift: [-3, 3] as [number, number],
    },
    minGroupLoans: 30,
    minGroupDefaults: 10,
    gridX0: { from: 0.8, to: 1.2, step: 0.02 },
    gridS: [0.01, 0.02, 0.03, 0.05, 0.08, 0.12, 0.2],
    initDeepItmCover: 1.5,
    initDeepOtmCover: 0.8,
    maxSweeps: 30,
    goldenIters: 40,
    tol: 1e-7,
  },
  // Logistic layer on top of the model PD (DEEP_RESEARCH 3.4); band dummies use 'high' liquidity as the reference.
  calibration: {
    features: ['logitPd', 'lnPrincipal', 'shortTerm', 'bandMid', 'bandLow'] as CalibrationFeature[],
    pdClip: [1e-4, 0.999] as [number, number],
    // Small ridge on non-intercept coefficients: keeps the fit finite when a dummy is near-separable on ~300 defaults.
    l2: 1.0,
    shortTermDays: 3,
  },
  fhs: {
    M: 4000,
    lambda: 0.99743, // 0.94^(1/24), RiskMetrics half-life at hourly frequency (2.6 C)
    meanBlockHours: 24,
    minReturns: 72,
    shrinkN0Days: 30, // 2.7
    rugLogSize: Math.log(0.05),
    rugLogSd: 0.1,
    // uw-v1.1: 'conditional' mixes no-jump and n-jump scenarios with Poisson weights over the same diffusion paths,
    // removing the 1/M lottery of per-path rug draws; 'sampled' is uw-v1 behaviour.
    rugMode: 'conditional' as 'conditional' | 'sampled',
    rugTailMass: 1e-6, // jump counts above K are lumped into K once P(N > K) < this
    rugMaxJumps: 10,
    hoursPerYear: 8760,
    sigmaFloorAnnual: 1e-4,
    // 'martingale': demeaned residuals shifted so E[exp(R)] = 1 before the rug overlay (matches Gaussian A with
    // mu = -sigma^2/2); 'historical': raw residual sum per 2.6 C step 4, which carries the sample drift into R.
    drift: 'martingale' as 'martingale' | 'historical',
  },
  gaussian: {
    mertonMaxJumps: 10,
  },
  baseline: {
    tierLtvCaps: { Tier1: 0.8, Tier2: 0.55, Tier3: 0.35 },
    // Live liquidity premiums observed 2026-12-03 (2.9); the formula behind them is not reconstructable.
    tierLiqPremPct: { Tier1: 0.038, Tier2: 3.02, Tier3: 8.5 },
    riskFreePct: 3.89,
    roundToPct: 0.5,
    vol30Days: 30,
    vol90Days: 90,
    daysPerYear: 365,
  },
  evaluation: {
    reliabilityBins: 10,
    wilsonZ: 1.96,
    bootstrapReps: 1000,
    bootstrapAlpha: 0.05,
    observabilityHours: 72,
    logLossClip: 1e-15,
  },
});

export type ModelConfig = typeof MODEL_CONFIG;

/** JSON with recursively sorted keys; throws on non-finite numbers so the hash is unambiguous. */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`canonicalJson: non-finite number ${value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  throw new Error(`canonicalJson: unsupported type ${typeof value}`);
};

export const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** sha256 of the canonical JSON of MODEL_CONFIG (or any config override). */
export const configHash = (config: unknown = MODEL_CONFIG): string => sha256Hex(canonicalJson(config));
