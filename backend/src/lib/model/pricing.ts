import { makeDefaultRule, type BehaviourParams, type DefaultRule } from './behaviour.ts';
import { MODEL_CONFIG } from './config.ts';
import type { TermScenarios } from './fhs.ts';
import { driftlessLogMean, gaussianClosedForm } from './gaussian.ts';
import { bisectPredicate, stdev, type NumArray } from './math.ts';

const { fees, limits, pricing } = MODEL_CONFIG;
const LENDER_INTEREST_SHARE = 1 - fees.repayFeeOfInterest;

/** k = 0.999 * (1 - h): claim fee then exit haircut (DEEP_RESEARCH 2.2). */
export const recoveryFactor = (haircut: number): number => (1 - fees.claimFeeOfCollateral) * (1 - haircut);

export const owedMultiple = (apy: number, days: number): number => 1 + (apy * days) / 365;

export interface Moments {
  pd: number;
  pdRuthless: number;
  el: number;
  expectedShortfall: number;
  expectedPayoff: number;
}

/** exp(R) per scenario with probability weights (conditional rug mixture). */
export interface WeightedGrowth {
  g: Float64Array;
  w: Float64Array;
}

/** Plain Float64Array = equal-weight scenarios. */
export type GrowthInput = Float64Array | WeightedGrowth;

export type TermReturnsInput = NumArray | TermScenarios;

const isScenarios = (x: TermReturnsInput): x is TermScenarios =>
  typeof x === 'object' && x !== null && 'returns' in x && 'weights' in x;

const expAll = (termReturns: NumArray): Float64Array => {
  const g = new Float64Array(termReturns.length);
  for (let i = 0; i < g.length; i++) {
    const v = Math.exp(termReturns[i]);
    if (!Number.isFinite(v)) throw new Error('pricing: non-finite term return');
    g[i] = v;
  }
  if (g.length === 0) throw new Error('pricing: empty termReturns');
  return g;
};

const checkWeights = (w: Float64Array, n: number): void => {
  if (w.length !== n) throw new Error('pricing: weights length mismatch');
  let sum = 0;
  for (let i = 0; i < n; i++) {
    if (!(w[i] >= 0)) throw new Error('pricing: weights must be non-negative');
    sum += w[i];
  }
  if (Math.abs(sum - 1) > 1e-9) throw new Error('pricing: weights must sum to 1');
};

/** exp(R) per scenario, computed once and reused by the solvers; keeps scenario weights when present. */
export function toGrowth(termReturns: NumArray): Float64Array;
export function toGrowth(termReturns: TermScenarios): GrowthInput;
export function toGrowth(termReturns: TermReturnsInput): GrowthInput;
export function toGrowth(termReturns: TermReturnsInput): GrowthInput {
  if (!isScenarios(termReturns)) return expAll(termReturns);
  const g = expAll(termReturns.returns);
  if (termReturns.weights === null) return g;
  checkWeights(termReturns.weights, g.length);
  return { g, w: termReturns.weights };
}

// Equal weights use q = 1 and divide by n at the end, so uw-v1 results stay bit-identical.
const unpack = (x: GrowthInput): { g: Float64Array; w: Float64Array | null; norm: number } =>
  x instanceof Float64Array ? { g: x, w: null, norm: x.length } : { g: x.g, w: x.w, norm: 1 };

/** PD, EL, ES and G per unit principal (DEEP_RESEARCH 2.4), averaged over scenarios. */
export const lossMoments = (
  growth: GrowthInput,
  ltv: number,
  apy: number,
  days: number,
  k: number,
  rule: DefaultRule,
  creditSurplus: boolean = pricing.creditItmSurplus,
): Moments => {
  const tau = days / 365;
  const D = 1 + apy * tau;
  const repaid = 1 + LENDER_INTEREST_SHARE * apy * tau;
  const { g: gr, w, norm: n } = unpack(growth);
  let pd = 0;
  let pdR = 0;
  let el = 0;
  let es = 0;
  let g = 0;
  for (let j = 0; j < gr.length; j++) {
    const q = w === null ? 1 : w[j];
    const X = gr[j] / ltv;
    const pi = rule(X / D);
    const rec = k * X;
    pd += q * pi;
    if (X < D) pdR += q;
    if (rec < 1) el += q * (pi * (1 - rec));
    es += q * (pi * (repaid - rec));
    g += q * ((1 - pi) * repaid + pi * (creditSurplus ? rec : Math.min(rec, repaid)));
  }
  return { pd: pd / n, pdRuthless: pdR / n, el: el / n, expectedShortfall: es / n, expectedPayoff: g / n };
};

const expectedPayoff = (growth: GrowthInput, ltv: number, apy: number, tau: number, k: number, rule: DefaultRule, creditSurplus: boolean): number => {
  const { g: gr, w, norm } = unpack(growth);
  const D = 1 + apy * tau;
  const repaid = 1 + LENDER_INTEREST_SHARE * apy * tau;
  let g = 0;
  for (let j = 0; j < gr.length; j++) {
    const q = w === null ? 1 : w[j];
    const X = gr[j] / ltv;
    const pi = rule(X / D);
    const rec = k * X;
    g += q * ((1 - pi) * repaid + pi * (creditSurplus ? rec : Math.min(rec, repaid)));
  }
  return g / norm;
};

const expectedLoss = (growth: GrowthInput, ltv: number, D: number, k: number, rule: DefaultRule): number => {
  const { g: gr, w, norm } = unpack(growth);
  let el = 0;
  for (let j = 0; j < gr.length; j++) {
    const X = gr[j] / ltv;
    const rec = k * X;
    if (rec < 1) el += (w === null ? 1 : w[j]) * (rule(X / D) * (1 - rec));
  }
  return el / norm;
};

/** Standard deviation of the term returns, weighted when scenarios carry weights. */
const termReturnsSd = (x: TermReturnsInput): number => {
  if (!isScenarios(x)) return stdev(x);
  if (x.weights === null) return stdev(x.returns);
  let m = 0;
  for (let i = 0; i < x.returns.length; i++) m += x.weights[i] * x.returns[i];
  let v = 0;
  for (let i = 0; i < x.returns.length; i++) v += x.weights[i] * (x.returns[i] - m) ** 2;
  return Math.sqrt(v);
};

/**
 * Smallest r in [0, maxApy] with G(r, L) >= 1 + (hurdle + spread) tau (DEEP_RESEARCH 2.4).
 * PD depends on r through D, so G can bend; a quadratic grid finds the first crossing, then bisection.
 * Returns null when no rate up to maxApy breaks even.
 */
export const solveBreakEvenApy = (
  growth: GrowthInput,
  ltv: number,
  days: number,
  k: number,
  rule: DefaultRule,
  hurdleApy: number,
  spreadApy = 0,
  creditSurplus: boolean = pricing.creditItmSurplus,
): number | null => {
  const tau = days / 365;
  const target = 1 + (hurdleApy + spreadApy) * tau;
  const ok = (r: number): boolean => expectedPayoff(growth, ltv, r, tau, k, rule, creditSurplus) >= target;
  if (ok(0)) return 0;
  const N = pricing.breakEvenGridPoints;
  let prev = 0;
  for (let i = 1; i < N; i++) {
    const r = limits.maxApy * (i / (N - 1)) ** 2;
    if (ok(r)) return bisectPredicate(ok, prev, r, pricing.apyTol);
    prev = r;
  }
  return null;
};

/** sup{ L in [0.01, 1] : EL(L) <= eps }, EL increasing in L (DEEP_RESEARCH 2.4). Null if even L = 0.01 breaches eps. */
export const solveMaxLtv = (growth: GrowthInput, apy: number, days: number, k: number, rule: DefaultRule, eps: number): number | null => {
  const D = owedMultiple(apy, days);
  const breach = (L: number): boolean => expectedLoss(growth, L, D, k, rule) > eps;
  if (!breach(limits.maxLtv)) return limits.maxLtv;
  if (breach(limits.minLtv)) return null;
  return bisectPredicate(breach, limits.minLtv, limits.maxLtv, pricing.ltvTol);
};

export interface PriceLoanInput {
  /** Equal-weight term log returns, or FhsResult.scenarios (weighted conditional rug mixture). */
  termReturns: TermReturnsInput;
  ltv: number;
  /** Offer APY as a decimal (0.3 = 30%). */
  apy: number;
  days: number;
  haircut: number;
  hurdleApy: number;
  behaviour: DefaultRule;
  epsAnnual?: number;
  spreadApy?: number;
  /** Annual vol for the Gaussian side-by-side; defaults to the sd of termReturns scaled to a year. */
  sigmaAnnual?: number;
  creditItmSurplus?: boolean;
}

export interface PriceLoanResult extends Moments {
  breakEvenApy: number | null;
  maxLtv: number | null;
  owedMultiple: number;
  recoveryFactor: number;
  tau: number;
  lossTarget: number;
  gaussian: { pd: number; el: number; sigmaAnnual: number };
}

const assertInputs = (i: PriceLoanInput): void => {
  const bad = (cond: boolean, msg: string): void => {
    if (cond) throw new Error(`priceLoan: ${msg}`);
  };
  bad(!(i.ltv > 0) || !Number.isFinite(i.ltv), 'ltv must be positive');
  bad(!(i.apy >= 0 && i.apy <= limits.maxApy), `apy must be in [0, ${limits.maxApy}]`);
  bad(!(i.days > 0) || !Number.isFinite(i.days), 'days must be positive');
  bad(!(i.haircut >= 0 && i.haircut < 1), 'haircut must be in [0, 1)');
  bad(!Number.isFinite(i.hurdleApy), 'hurdleApy must be finite');
};

export const priceLoan = (inp: PriceLoanInput): PriceLoanResult => {
  assertInputs(inp);
  const eps = (inp.epsAnnual ?? pricing.epsAnnual) * (inp.days / 365);
  const growth = toGrowth(inp.termReturns);
  const k = recoveryFactor(inp.haircut);
  const tau = inp.days / 365;
  const D = owedMultiple(inp.apy, inp.days);
  const credit = inp.creditItmSurplus ?? pricing.creditItmSurplus;
  const m = lossMoments(growth, inp.ltv, inp.apy, inp.days, k, inp.behaviour, credit);

  const sigmaAnnual = inp.sigmaAnnual ?? termReturnsSd(inp.termReturns) / Math.sqrt(tau);
  const gs = sigmaAnnual * Math.sqrt(tau);
  const g = Number.isFinite(gs)
    ? gaussianClosedForm({ ltv: inp.ltv, owed: D, k, m: driftlessLogMean(sigmaAnnual, tau), s: gs })
    : { pd: NaN, el: NaN };

  return {
    ...m,
    breakEvenApy: solveBreakEvenApy(growth, inp.ltv, inp.days, k, inp.behaviour, inp.hurdleApy, inp.spreadApy ?? 0, credit),
    maxLtv: solveMaxLtv(growth, inp.apy, inp.days, k, inp.behaviour, eps),
    owedMultiple: D,
    recoveryFactor: k,
    tau,
    lossTarget: eps,
    gaussian: { pd: g.pd, el: g.el, sigmaAnnual },
  };
};

/** Policy of DEEP_RESEARCH 3.5: decline if L > L_max or the offered APY is below break-even. */
export const shouldDecline = (res: Pick<PriceLoanResult, 'maxLtv' | 'breakEvenApy'>, ltv: number, apy: number): boolean =>
  res.maxLtv === null || ltv > res.maxLtv || res.breakEvenApy === null || apy < res.breakEvenApy;

export interface RateCardInput {
  termReturnsByDays: Record<number, TermReturnsInput>;
  ltvGrid: number[];
  apyGrid: number[];
  haircut: number;
  hurdleApy: number;
  behaviour: BehaviourParams;
  principalUsd: number;
  epsAnnual?: number;
  creditItmSurplus?: boolean;
}

export interface RateCardTerm {
  days: number;
  breakEvenApyByLtv: { ltv: number; breakEvenApy: number | null }[];
  maxLtvByApy: { apy: number; maxLtv: number | null }[];
  cells: ({ ltv: number; apy: number } & Moments)[];
}

/** Break-even APY per LTV, max LTV per APY and the PD/EL grid for each term. */
export const rateCard = (inp: RateCardInput): RateCardTerm[] => {
  const k = recoveryFactor(inp.haircut);
  const epsAnnual = inp.epsAnnual ?? pricing.epsAnnual;
  const credit = inp.creditItmSurplus ?? pricing.creditItmSurplus;
  return Object.keys(inp.termReturnsByDays)
    .map(Number)
    .sort((a, b) => a - b)
    .map((days) => {
      const growth = toGrowth(inp.termReturnsByDays[days]);
      const rule = makeDefaultRule(inp.behaviour, { principalUsd: inp.principalUsd, days });
      return {
        days,
        breakEvenApyByLtv: inp.ltvGrid.map((ltv) => ({ ltv, breakEvenApy: solveBreakEvenApy(growth, ltv, days, k, rule, inp.hurdleApy, 0, credit) })),
        maxLtvByApy: inp.apyGrid.map((apy) => ({ apy, maxLtv: solveMaxLtv(growth, apy, days, k, rule, epsAnnual * (days / 365)) })),
        cells: inp.ltvGrid.flatMap((ltv) => inp.apyGrid.map((apy) => ({ ltv, apy, ...lossMoments(growth, ltv, apy, days, k, rule, credit) }))),
      };
    });
};
