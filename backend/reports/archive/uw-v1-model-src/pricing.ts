import { makeDefaultRule, type BehaviourParams, type DefaultRule } from './behaviour.ts';
import { MODEL_CONFIG } from './config.ts';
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

/** exp(R) per scenario, computed once and reused by the solvers. */
export const toGrowth = (termReturns: NumArray): Float64Array => {
  const g = new Float64Array(termReturns.length);
  for (let i = 0; i < g.length; i++) {
    const v = Math.exp(termReturns[i]);
    if (!Number.isFinite(v)) throw new Error('pricing: non-finite term return');
    g[i] = v;
  }
  if (g.length === 0) throw new Error('pricing: empty termReturns');
  return g;
};

/** PD, EL, ES and G per unit principal (DEEP_RESEARCH 2.4), averaged over scenarios. */
export const lossMoments = (
  growth: Float64Array,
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
  let pd = 0;
  let pdR = 0;
  let el = 0;
  let es = 0;
  let g = 0;
  for (let j = 0; j < growth.length; j++) {
    const X = growth[j] / ltv;
    const pi = rule(X / D);
    const rec = k * X;
    pd += pi;
    if (X < D) pdR += 1;
    if (rec < 1) el += pi * (1 - rec);
    es += pi * (repaid - rec);
    g += (1 - pi) * repaid + pi * (creditSurplus ? rec : Math.min(rec, repaid));
  }
  const n = growth.length;
  return { pd: pd / n, pdRuthless: pdR / n, el: el / n, expectedShortfall: es / n, expectedPayoff: g / n };
};

const expectedPayoff = (growth: Float64Array, ltv: number, apy: number, tau: number, k: number, rule: DefaultRule, creditSurplus: boolean): number => {
  const D = 1 + apy * tau;
  const repaid = 1 + LENDER_INTEREST_SHARE * apy * tau;
  let g = 0;
  for (let j = 0; j < growth.length; j++) {
    const X = growth[j] / ltv;
    const pi = rule(X / D);
    const rec = k * X;
    g += (1 - pi) * repaid + pi * (creditSurplus ? rec : Math.min(rec, repaid));
  }
  return g / growth.length;
};

const expectedLoss = (growth: Float64Array, ltv: number, D: number, k: number, rule: DefaultRule): number => {
  let el = 0;
  for (let j = 0; j < growth.length; j++) {
    const X = growth[j] / ltv;
    const rec = k * X;
    if (rec < 1) el += rule(X / D) * (1 - rec);
  }
  return el / growth.length;
};

/**
 * Smallest r in [0, maxApy] with G(r, L) >= 1 + (hurdle + spread) tau (DEEP_RESEARCH 2.4).
 * PD depends on r through D, so G can bend; a quadratic grid finds the first crossing, then bisection.
 * Returns null when no rate up to maxApy breaks even.
 */
export const solveBreakEvenApy = (
  growth: Float64Array,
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
export const solveMaxLtv = (growth: Float64Array, apy: number, days: number, k: number, rule: DefaultRule, eps: number): number | null => {
  const D = owedMultiple(apy, days);
  const breach = (L: number): boolean => expectedLoss(growth, L, D, k, rule) > eps;
  if (!breach(limits.maxLtv)) return limits.maxLtv;
  if (breach(limits.minLtv)) return null;
  return bisectPredicate(breach, limits.minLtv, limits.maxLtv, pricing.ltvTol);
};

export interface PriceLoanInput {
  termReturns: NumArray;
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

  const sigmaAnnual = inp.sigmaAnnual ?? stdev(inp.termReturns) / Math.sqrt(tau);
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
  termReturnsByDays: Record<number, NumArray>;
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
