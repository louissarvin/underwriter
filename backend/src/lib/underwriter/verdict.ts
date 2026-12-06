/**
 * Offer verdicts from the lender's side: is the offered APY enough for the risk at the offer's implied LTV and term?
 * underpriced = lender is paid less than Underwriter's break-even (cheap for the borrower taking it),
 * generous = lender is paid clearly more than break-even, fair = within the band.
 * over_limit = LTV is above max LTV (or no LTV meets the loss target); it overrides the price verdict, edge stays reported.
 */
export type PriceVerdict = 'underpriced' | 'fair' | 'generous';
export type Verdict = PriceVerdict | 'over_limit';
export const VERDICTS: readonly Verdict[] = ['over_limit', 'underpriced', 'fair', 'generous'];
export type RiskFlag = 'above_max_ltv' | 'no_max_ltv' | 'underwater';

/** Fair band half-width: 1 APY point, or 10% of break-even when that is larger. */
export const FAIR_BAND_ABS = 0.01;
export const FAIR_BAND_REL = 0.1;

export interface VerdictInput {
  /** Offered APY, decimal. */
  apy: number;
  /** Null when no APY up to the on-chain max breaks even. */
  breakEvenApy: number | null;
  ltv: number;
  /** Null when even 1% LTV breaches the loss target. */
  maxLtv: number | null;
  lossTargetAnnual: number;
}

export interface VerdictResult {
  verdict: Verdict;
  /** Price-only verdict, kept so an over_limit offer still shows whether its APY was fair. */
  priceVerdict: PriceVerdict;
  /** offered - break-even, decimal APY; null when break-even does not exist. */
  edge: number | null;
  band: number | null;
  riskFlags: RiskFlag[];
  reasons: string[];
}

// Float slack so the band edge is inclusive (0.18 - 0.2 < -0.02 in IEEE 754)
const TOL = 1e-12;

const pct = (x: number, dp = 2): string => `${(x * 100).toFixed(dp)}%`;

export const fairBand = (breakEvenApy: number): number => Math.max(FAIR_BAND_ABS, FAIR_BAND_REL * breakEvenApy);

export const verdictFor = (i: VerdictInput): VerdictResult => {
  if (![i.apy, i.ltv, i.lossTargetAnnual].every(Number.isFinite)) throw new Error('verdictFor: non-finite input');
  const reasons: string[] = [];
  const riskFlags: RiskFlag[] = [];
  const target = pct(i.lossTargetAnnual, 0);
  if (i.maxLtv === null) {
    riskFlags.push('no_max_ltv');
    reasons.push(`Risk limit: expected loss breaches the ${target}/yr target even at 1% LTV`);
  } else if (i.ltv > i.maxLtv) {
    riskFlags.push('above_max_ltv');
    reasons.push(`Risk limit: LTV ${pct(i.ltv, 1)} is above max LTV ${pct(i.maxLtv, 1)} for a ${target}/yr loss target`);
  }
  if (i.ltv >= 1) {
    riskFlags.push('underwater');
    reasons.push(`Collateral is worth less than the principal at the live price (LTV ${pct(i.ltv, 1)})`);
  }

  // A generous APY does not make an over-limit loan acceptable: the loss target is breached at any price
  const overLimit = riskFlags.includes('no_max_ltv') || riskFlags.includes('above_max_ltv');

  if (i.breakEvenApy === null) {
    reasons.unshift(`No APY up to the on-chain max breaks even at LTV ${pct(i.ltv, 1)}`);
    return { verdict: overLimit ? 'over_limit' : 'underpriced', priceVerdict: 'underpriced', edge: null, band: null, riskFlags, reasons };
  }
  const edge = i.apy - i.breakEvenApy;
  const band = fairBand(i.breakEvenApy);
  let priceVerdict: PriceVerdict;
  if (edge < -band - TOL) priceVerdict = 'underpriced';
  else if (edge > band + TOL) priceVerdict = 'generous';
  else priceVerdict = 'fair';
  reasons.unshift(`Offered ${pct(i.apy)} vs break-even ${pct(i.breakEvenApy)} (edge ${edge >= 0 ? '+' : ''}${pct(edge)})`);
  return { verdict: overLimit ? 'over_limit' : priceVerdict, priceVerdict, edge, band, riskFlags, reasons };
};

/** Count of rows per verdict, every verdict present (zero when absent). */
export const countVerdicts = (verdicts: (Verdict | null)[]): Record<Verdict, number> => {
  const out = Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<Verdict, number>;
  for (const v of verdicts) if (v) out[v]++;
  return out;
};
