import { MODEL_CONFIG } from './config.ts';
import { expit, logisticIrls, normCdf, stdev, type NumArray } from './math.ts';

const B = MODEL_CONFIG.baseline;

export type Tier = keyof typeof B.tierLtvCaps;

/** Annualized vol from the last `windowDays` daily log returns (sqrt(365) scaling); null with fewer than 2 returns. */
export const annualizedVol = (dailyLogReturns: NumArray, windowDays: number): number | null => {
  const xs = Array.from(dailyLogReturns).filter(Number.isFinite).slice(-windowDays);
  return xs.length >= 2 ? stdev(xs) * Math.sqrt(B.daysPerYear) : null;
};

/** E[max(0, D - S_T)] with S_T = (1/L) exp(sigma sqrt(tau) Z): no drift term, as in Offerbook's fitted formula (2.9). */
export const lognormalPut = (ltv: number, owed: number, sigma: number, tau: number): number => {
  const s = sigma * Math.sqrt(tau);
  if (!(s > 0)) return Math.max(0, owed - 1 / ltv);
  const d = Math.log(ltv * owed) / s;
  return owed * normCdf(d) - (1 / ltv) * Math.exp(0.5 * s * s) * normCdf(d - s);
};

export interface OfferbookRecommendation {
  tier: Tier;
  ltv: number;
  apyPct: number;
  apy: number;
  apyUnroundedPct: number;
  sigma: number;
  vol30: number | null;
  vol90: number | null;
  elPremPct: number;
  liqPremPct: number;
  riskFreePct: number;
}

/**
 * Offerbook's in-app recommendation, reconstructed (DEEP_RESEARCH 2.9):
 * APY = round_0.5(riskFree + EL_prem + liqPrem), EL_prem = lognormal put / tau, LTV = tier cap unless `ltv` is given
 * (live Offerbook LTV is term-dependent; historical caps are unknown, so backtests keep the tier cap).
 * D depends on APY, so the unrounded APY is solved as a fixed point (a contraction: dEL_prem/dAPY = Phi(d) < 1).
 */
export const offerbookQuote = (inp: {
  sigma: number;
  tier: Tier;
  days: number;
  riskFreePct?: number;
  liqPremPct?: number;
  ltv?: number;
}): Omit<OfferbookRecommendation, 'vol30' | 'vol90'> => {
  const { sigma } = inp;
  if (!(sigma >= 0)) throw new Error('offerbookQuote: sigma must be non-negative');
  if (inp.ltv !== undefined && !(inp.ltv > 0 && inp.ltv <= 1)) throw new Error('offerbookQuote: ltv must be in (0, 1]');
  const ltv = inp.ltv ?? B.tierLtvCaps[inp.tier];
  const riskFreePct = inp.riskFreePct ?? B.riskFreePct;
  const liqPremPct = inp.liqPremPct ?? B.tierLiqPremPct[inp.tier];
  const tau = inp.days / B.daysPerYear;
  const elPrem = (apyPct: number): number => (100 * lognormalPut(ltv, 1 + (apyPct / 100) * tau, sigma, tau)) / tau;

  let a = riskFreePct + liqPremPct;
  for (let i = 0; i < 200; i++) {
    const next = riskFreePct + liqPremPct + elPrem(a);
    const done = Math.abs(next - a) < 1e-10;
    a = next;
    if (done) break;
  }
  const apyPct = Math.round(a / B.roundToPct) * B.roundToPct;
  return { tier: inp.tier, ltv, apyPct, apy: apyPct / 100, apyUnroundedPct: a, sigma, elPremPct: elPrem(a), liqPremPct, riskFreePct };
};

/** Same quote with sigma = max(vol30, vol90) from point-in-time daily log returns. */
export const offerbookRecommendation = (inp: {
  dailyLogReturns: NumArray;
  tier: Tier;
  days: number;
  riskFreePct?: number;
  liqPremPct?: number;
  ltv?: number;
}): OfferbookRecommendation => {
  const vol30 = annualizedVol(inp.dailyLogReturns, B.vol30Days);
  const vol90 = annualizedVol(inp.dailyLogReturns, B.vol90Days);
  if (vol30 === null && vol90 === null) throw new Error('offerbookRecommendation: need at least 2 daily returns');
  const sigma = Math.max(vol30 ?? 0, vol90 ?? 0);
  return { ...offerbookQuote({ ...inp, sigma }), vol30, vol90 };
};

/** Offerbook-model PD of a specific loan: P(S_T < D) under its driftless-median lognormal. */
export const offerbookLoanPd = (sigma: number, ltv: number, apy: number, days: number): number => {
  const tau = days / B.daysPerYear;
  const s = sigma * Math.sqrt(tau);
  const D = 1 + apy * tau;
  return s > 0 ? normCdf(Math.log(ltv * D) / s) : ltv * D > 1 ? 1 : 0;
};

/** Decline rule implied by the recommendation: LTV above the tier cap or APY below the suggested APY. */
export const offerbookDeclines = (rec: Pick<OfferbookRecommendation, 'ltv' | 'apy'>, ltv: number, apy: number): boolean =>
  ltv > rec.ltv || apy < rec.apy;

export interface LtvOnlyModel {
  intercept: number;
  slope: number;
  converged: boolean;
  predict: (ltv: number) => number;
}

/** LTV-only logistic baseline: P(default) = expit(a + b * LTV), fit on training loans. */
export const fitLtvOnly = (rows: { ltv: number; defaulted: boolean }[]): LtvOnlyModel => {
  const clean = rows.filter((r) => Number.isFinite(r.ltv));
  if (clean.length < 2) throw new Error('fitLtvOnly: need at least 2 rows');
  const fit = logisticIrls(clean.map((r) => [r.ltv]), clean.map((r) => (r.defaulted ? 1 : 0)));
  const [intercept, slope] = fit.coef;
  return { intercept, slope, converged: fit.converged, predict: (ltv) => expit(intercept + slope * ltv) };
};
