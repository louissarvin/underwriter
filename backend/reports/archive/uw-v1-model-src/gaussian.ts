import { MODEL_CONFIG } from './config.ts';
import { normCdf } from './math.ts';

export interface GaussianInput {
  ltv: number;
  /** Owed multiple D = 1 + r * tau. */
  owed: number;
  /** Recovery factor k = 0.999 * (1 - h). */
  k: number;
  /** Mean of the term log return. */
  m: number;
  /** Standard deviation of the term log return. */
  s: number;
}

export interface GaussianResult {
  pd: number;
  /** E[k X 1{X < D}] per unit principal. */
  recoveryInDefault: number;
  el: number;
}

/** Driftless price: term log mean -sigma^2 tau / 2. */
export const driftlessLogMean = (sigmaAnnual: number, tau: number): number => -0.5 * sigmaAnnual * sigmaAnnual * tau;

/** Closed form A (DEEP_RESEARCH 2.6), ruthless default pi = 1{X < D}, R ~ N(m, s^2). */
export const gaussianClosedForm = ({ ltv, owed, k, m, s }: GaussianInput): GaussianResult => {
  if (!(ltv > 0) || !(owed > 0) || !(k >= 0) || !(s >= 0)) throw new Error('gaussianClosedForm: invalid input');
  if (s === 0) {
    const x = Math.exp(m) / ltv;
    const def = x < owed ? 1 : 0;
    return { pd: def, recoveryInDefault: def * k * x, el: def * Math.max(0, 1 - k * x) };
  }
  const zD = (Math.log(ltv * owed) - m) / s;
  const fwd = (k / ltv) * Math.exp(m + 0.5 * s * s);
  // K = min(D, 1/k): loss needs both default (X < D) and k X < 1.
  const K = k > 0 ? Math.min(owed, 1 / k) : owed;
  const zK = (Math.log(ltv * K) - m) / s;
  return {
    pd: normCdf(zD),
    recoveryInDefault: fwd * normCdf(zD - s),
    el: normCdf(zK) - fwd * normCdf(zK - s),
  };
};

export interface MertonInput {
  ltv: number;
  owed: number;
  k: number;
  tau: number;
  /** Annual arithmetic drift of the price (0 = martingale). */
  mu: number;
  sigma: number;
  /** Jumps per year. */
  lambda: number;
  /** Mean and sd of the log jump size. */
  a: number;
  d: number;
  nMax?: number;
}

export interface MertonResult extends GaussianResult {
  /** Poisson mass beyond nMax that the truncated sum ignores. */
  truncatedMass: number;
}

/** Merton (1976) jump diffusion as a Poisson mixture of closed form A (DEEP_RESEARCH 2.6 B). */
export const mertonMixture = (inp: MertonInput): MertonResult => {
  const { ltv, owed, k, tau, mu, sigma, lambda, a, d } = inp;
  const nMax = inp.nMax ?? MODEL_CONFIG.gaussian.mertonMaxJumps;
  const lt = lambda * tau;
  const kbar = Math.exp(a + 0.5 * d * d) - 1;
  let w = Math.exp(-lt);
  let mass = 0;
  const out = { pd: 0, recoveryInDefault: 0, el: 0 };
  for (let n = 0; n <= nMax; n++) {
    if (n > 0) w *= lt / n;
    const m = (mu - lambda * kbar - 0.5 * sigma * sigma) * tau + n * a;
    const s = Math.sqrt(sigma * sigma * tau + n * d * d);
    const r = gaussianClosedForm({ ltv, owed, k, m, s });
    out.pd += w * r.pd;
    out.recoveryInDefault += w * r.recoveryInDefault;
    out.el += w * r.el;
    mass += w;
  }
  return { ...out, truncatedMass: Math.max(0, 1 - mass) };
};
