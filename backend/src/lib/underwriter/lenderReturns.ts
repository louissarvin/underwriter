/**
 * Ex-post lender returns on resolved Offerbook loans: exploratory, not pre-registered. Descriptive only; it is not a
 * hypothesis test and does not alter or reinterpret H1 to H5 of eval-plan-v1.1.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { clusterBootstrap, type BootstrapResult } from '../model/metrics.ts';

export const LENDER_RETURNS_FILE = path.resolve(import.meta.dir, '../../../reports/lender-returns.json');
export const LENDER_RETURNS_VERSION = 'uw-lender-returns-v1';
export const EXPLORATORY_LABEL =
  'Exploratory, not pre-registered. Descriptive ex-post analysis of lender returns; not a hypothesis test, and it does not alter or reinterpret H1 to H5.';

const BPS = 10_000;

export interface ReturnInput {
  principalUsd: number;
  /** Contractual interest I = P r tau, fixed at origination. */
  interestUsd: number;
  days: number;
  defaulted: boolean;
  /** Collateral tokens times price at expiry; required when defaulted. */
  collateralUsdAtExpiry: number | null;
  /** Exit haircut (liquidity band convention of the backtest). */
  haircut: number;
  repayFeeBps: number;
  liquidationFeeBps: number;
}

export interface RealizedReturn {
  /** USD the lender gets out of the claimed collateral after the liquidation fee and exit haircut; null when repaid. */
  recoveryUsd: number | null;
  /** Lender PnL in USD, net of protocol fees. */
  pnlUsd: number;
  /** PnL with default recovery capped at the repaid amount (model convention, creditItmSurplus = false). */
  pnlUsdCapped: number;
  termReturn: number;
  /** Simple annualization over the contractual term, the same convention as the offered APY. */
  apy: number;
  apyCapped: number;
}

const assertReturnInput = (i: ReturnInput): void => {
  const bad = (cond: boolean, msg: string): void => {
    if (cond) throw new Error(`realizedReturn: ${msg}`);
  };
  bad(!(i.principalUsd > 0) || !Number.isFinite(i.principalUsd), 'principalUsd must be positive');
  bad(!(i.interestUsd >= 0) || !Number.isFinite(i.interestUsd), 'interestUsd must be non-negative');
  bad(!(i.days > 0) || !Number.isFinite(i.days), 'days must be positive');
  bad(!(i.haircut >= 0 && i.haircut < 1), 'haircut must be in [0, 1)');
  for (const [k, v] of [['repayFeeBps', i.repayFeeBps], ['liquidationFeeBps', i.liquidationFeeBps]] as const) {
    bad(!Number.isInteger(v) || v < 0 || v > BPS, `${k} must be an integer in [0, 10000]`);
  }
  if (i.defaulted) {
    const c = i.collateralUsdAtExpiry;
    bad(c === null || !Number.isFinite(c) || c < 0, 'collateralUsdAtExpiry must be a non-negative number for a default');
  }
};

/**
 * Repaid: P + I (1 - repay fee). Default (claimed or overdue): collateral at expiry times (1 - liquidation fee)(1 - haircut),
 * the whole claim, so an in-the-money default can return more than was owed.
 */
export const realizedReturn = (i: ReturnInput): RealizedReturn => {
  assertReturnInput(i);
  const tau = i.days / 365;
  const netInterest = i.interestUsd * (1 - i.repayFeeBps / BPS);
  let recoveryUsd: number | null = null;
  let pnlUsd = netInterest;
  let pnlUsdCapped = netInterest;
  if (i.defaulted) {
    recoveryUsd = (i.collateralUsdAtExpiry as number) * (1 - i.liquidationFeeBps / BPS) * (1 - i.haircut);
    pnlUsd = recoveryUsd - i.principalUsd;
    pnlUsdCapped = Math.min(recoveryUsd, i.principalUsd + netInterest) - i.principalUsd;
  }
  const termReturn = pnlUsd / i.principalUsd;
  return { recoveryUsd, pnlUsd, pnlUsdCapped, termReturn, apy: termReturn / tau, apyCapped: pnlUsdCapped / i.principalUsd / tau };
};

export interface ReturnRow {
  /** Borrower wallet, the bootstrap cluster. */
  cluster: string;
  principalUsd: number;
  days: number;
  defaulted: boolean;
  offeredApy: number;
  /** Offered APY after the lender's repay fee: what a repaid loan earns. */
  offeredNetApy: number;
  realizedApy: number;
  realizedApyCapped: number;
  /** Raw Underwriter break-even at origination (the /book verdict basis); null when none exists up to the model max. */
  breakEvenApy: number | null;
  breakEvenApyCal: number | null;
  /** Model expected net APY at the offered terms, (G - 1) / tau. */
  expectedNetApy: number;
}

const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]): number => (xs.length ? sum(xs) / xs.length : NaN);

export const median = (xs: number[]): number => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};

/** sum(w x) / sum(w); NaN when the weights sum to 0. */
export const weightedMean = (xs: number[], ws: number[]): number => {
  const W = sum(ws);
  return W > 0 ? sum(xs.map((x, i) => x * ws[i])) / W : NaN;
};

/** A null break-even (no rate breaks even) is never beaten. */
export const beats = (realized: number, breakEven: number | null): boolean => breakEven !== null && realized > breakEven;

const pw = (rows: ReturnRow[], f: (r: ReturnRow) => number): number => weightedMean(rows.map(f), rows.map((r) => r.principalUsd));

/** Principal-weighted over rows where the break-even exists. */
const pwBreakEven = (rows: ReturnRow[], f: (r: ReturnRow) => number | null): number => {
  const s = rows.filter((r) => f(r) !== null);
  return weightedMean(s.map((r) => f(r) as number), s.map((r) => r.principalUsd));
};

export type Variant = 'wholeClaim' | 'capped';
export const VARIANTS: readonly Variant[] = ['wholeClaim', 'capped'];
const realizedOf = (v: Variant) => (r: ReturnRow): number => (v === 'capped' ? r.realizedApyCapped : r.realizedApy);

export const realizedPw = (rows: ReturnRow[], v: Variant = 'wholeClaim'): number => pw(rows, realizedOf(v));

/** Principal-weighted realized minus break-even, both over the rows that have a break-even. */
export const realizedMinusBreakEvenPw = (rows: ReturnRow[], v: Variant = 'wholeClaim'): number => {
  const s = rows.filter((r) => r.breakEvenApy !== null);
  return pw(s, realizedOf(v)) - pw(s, (r) => r.breakEvenApy as number);
};

export const shareBeat = (rows: ReturnRow[], v: Variant = 'wholeClaim', f: (r: ReturnRow) => number | null = (r) => r.breakEvenApy): number => {
  const g = realizedOf(v);
  return rows.length ? rows.filter((r) => beats(g(r), f(r))).length / rows.length : NaN;
};

/** Principal-weighted offered net APY minus realized APY: the yield defaults took (negative when claims paid more). */
export const defaultDragPw = (rows: ReturnRow[], v: Variant = 'wholeClaim'): number => pw(rows, (r) => r.offeredNetApy) - realizedPw(rows, v);

export interface RealizedStats {
  mean: number;
  median: number;
  principalWeighted: number;
  capitalTimeWeighted: number;
  shareBeatBreakEven: number;
  shareBeatBreakEvenCal: number;
  defaultDragPrincipalWeighted: number;
  /** Principal-weighted realized minus principal-weighted break-even (rows with a break-even). */
  minusBreakEvenPrincipalWeighted: number;
}

export interface GroupStats {
  n: number;
  defaults: number;
  borrowers: number;
  principalUsd: number;
  /** wholeClaim: default recovery is the whole claim; capped: recovery capped at P + net interest (model convention). */
  realizedApy: Record<Variant, RealizedStats>;
  offeredApy: { mean: number; principalWeighted: number; netPrincipalWeighted: number };
  breakEvenApy: { mean: number; median: number; principalWeighted: number; none: number };
  breakEvenApyCal: { mean: number; principalWeighted: number; none: number };
  modelExpectedNetApyPrincipalWeighted: number;
}

const realizedStats = (rows: ReturnRow[], v: Variant): RealizedStats => {
  const g = realizedOf(v);
  const xs = rows.map(g);
  return {
    mean: mean(xs),
    median: median(xs),
    principalWeighted: realizedPw(rows, v),
    capitalTimeWeighted: weightedMean(xs, rows.map((r) => (r.principalUsd * r.days) / 365)),
    shareBeatBreakEven: shareBeat(rows, v),
    shareBeatBreakEvenCal: shareBeat(rows, v, (r) => r.breakEvenApyCal),
    defaultDragPrincipalWeighted: defaultDragPw(rows, v),
    minusBreakEvenPrincipalWeighted: realizedMinusBreakEvenPw(rows, v),
  };
};

export const groupStats = (rows: ReturnRow[]): GroupStats => {
  const be = rows.filter((r) => r.breakEvenApy !== null).map((r) => r.breakEvenApy as number);
  const beCal = rows.filter((r) => r.breakEvenApyCal !== null).map((r) => r.breakEvenApyCal as number);
  return {
    n: rows.length,
    defaults: rows.filter((r) => r.defaulted).length,
    borrowers: new Set(rows.map((r) => r.cluster)).size,
    principalUsd: sum(rows.map((r) => r.principalUsd)),
    realizedApy: { wholeClaim: realizedStats(rows, 'wholeClaim'), capped: realizedStats(rows, 'capped') },
    offeredApy: { mean: mean(rows.map((r) => r.offeredApy)), principalWeighted: pw(rows, (r) => r.offeredApy), netPrincipalWeighted: pw(rows, (r) => r.offeredNetApy) },
    breakEvenApy: { mean: mean(be), median: median(be), principalWeighted: pwBreakEven(rows, (r) => r.breakEvenApy), none: rows.length - be.length },
    breakEvenApyCal: { mean: mean(beCal), principalWeighted: pwBreakEven(rows, (r) => r.breakEvenApyCal), none: rows.length - beCal.length },
    modelExpectedNetApyPrincipalWeighted: pw(rows, (r) => r.expectedNetApy),
  };
};

export interface VariantCis {
  mean: BootstrapResult;
  median: BootstrapResult;
  principalWeighted: BootstrapResult;
  shareBeatBreakEven: BootstrapResult;
  minusBreakEvenPrincipalWeighted: BootstrapResult;
  defaultDragPrincipalWeighted: BootstrapResult;
}

/** Borrower-cluster percentile CIs; every statistic uses the same resamples (same seed). */
export const groupCis = (rows: ReturnRow[], reps: number, seed: number): Record<Variant, VariantCis> => {
  const boot = (f: (s: ReturnRow[]) => number) => clusterBootstrap(rows, (r) => r.cluster, f, reps, seed);
  const one = (v: Variant): VariantCis => ({
    mean: boot((s) => mean(s.map(realizedOf(v)))),
    median: boot((s) => median(s.map(realizedOf(v)))),
    principalWeighted: boot((s) => realizedPw(s, v)),
    shareBeatBreakEven: boot((s) => shareBeat(s, v)),
    minusBreakEvenPrincipalWeighted: boot((s) => realizedMinusBreakEvenPw(s, v)),
    defaultDragPrincipalWeighted: boot((s) => defaultDragPw(s, v)),
  });
  return { wholeClaim: one('wholeClaim'), capped: one('capped') };
};

/** Bands fixed before the data was read: [lo, hi) with the last band open-ended. */
export const LTV_BANDS = [0, 0.25, 0.5, 0.75, 1] as const;
/** Term bands in days: (lo, hi], the first closed at 0. */
export const TERM_BANDS = [0, 3, 7, 14, 30] as const;

const pctLabel = (x: number): string => `${Math.round(x * 100)}%`;

export const ltvBand = (ltv: number): string => {
  if (!Number.isFinite(ltv) || ltv < 0) throw new Error('ltvBand: ltv must be a non-negative number');
  for (let i = LTV_BANDS.length - 1; i >= 0; i--) {
    if (ltv >= LTV_BANDS[i]) return i === LTV_BANDS.length - 1 ? `${pctLabel(LTV_BANDS[i])}+` : `${pctLabel(LTV_BANDS[i])}-${pctLabel(LTV_BANDS[i + 1])}`;
  }
  return `${pctLabel(LTV_BANDS[0])}-${pctLabel(LTV_BANDS[1])}`;
};

export const termBand = (days: number): string => {
  if (!(days > 0) || !Number.isFinite(days)) throw new Error('termBand: days must be positive');
  for (let i = 1; i < TERM_BANDS.length; i++) if (days <= TERM_BANDS[i]) return `${TERM_BANDS[i - 1]}-${TERM_BANDS[i]}d`;
  return `>${TERM_BANDS[TERM_BANDS.length - 1]}d`;
};

/** Collateral class from a cohort key like "launchpad/high". */
export const cohortClass = (cohort: string): string => cohort.split('/')[0] || 'unknown';

export interface LenderReturnsReport {
  version: string;
  label: string;
  [k: string]: unknown;
}

let cache: { mtimeMs: number; report: LenderReturnsReport } | null = null;

/** Reads the offline report; null when it has not been generated. Cached until the file changes. */
export const readLenderReturns = async (file = LENDER_RETURNS_FILE): Promise<LenderReturnsReport | null> => {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(file)).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (cache && cache.mtimeMs === mtimeMs && file === LENDER_RETURNS_FILE) return cache.report;
  const report = JSON.parse(await readFile(file, 'utf8')) as LenderReturnsReport;
  if (report?.version !== LENDER_RETURNS_VERSION) throw new Error('lender returns report has an unexpected version');
  if (file === LENDER_RETURNS_FILE) cache = { mtimeMs, report };
  return report;
};
