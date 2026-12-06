/**
 * "Loans like this one": the base rate for an offer from real resolved Offerbook loans in the exploratory lender-returns
 * report. Same mint first, then the same cohort, then all token loans, each limited to LTV within 10 points and the
 * same term bucket. Offline and deterministic (fixed bootstrap seed), so replay and live answer the same.
 */
import { clusterBootstrap, type BootstrapResult } from '../model/metrics.ts';
import { wilsonInterval, type Interval } from '../offerbook/stats.ts';
import { CASES_LABEL, defaultTokenLookup, isDefault, loadCaseReport, toCase, type CasesResult, type TokenLookup } from './caseFiles.ts';
import { peekMintContext } from './engine.ts';
import { termBand } from './lenderReturns.ts';

type Json = Record<string, any>;

export const SIMILAR_RULE = {
  ltvWindow: 0.1,
  minLoans: 30,
  scopes: ['mint', 'cohort', 'all'],
  term: "same bucket as the report's byTerm: 0-3d, 3-7d, 7-14d, 14-30d, >30d",
  defaults: 'defaulted_claimed or overdue_unclaimed',
  realized: 'capped convention (recovery capped at the amount owed), principal-weighted; 95% CI by borrower-cluster bootstrap, 1000 reps, seed 1, as in the report',
} as const;
const BOOT_REPS = 1_000;
const BOOT_SEED = 1;
const EXAMPLES = 3;

export interface SimilarQuery {
  mint: string;
  ltv: number;
  days: number;
  apy?: number;
  /** Cohort to widen to when the mint is not in the report (e.g. from a live context). */
  cohortHint?: string | null;
}

export interface VerdictGroup {
  n: number;
  defaults: number;
  defaultRate: number | null;
}

export interface SimilarResult {
  label: string;
  exploratory: true;
  preRegistered: false;
  rule: typeof SIMILAR_RULE;
  query: { mint: string; ltv: number; days: number; apy: number | null; termBucket: string; ltvRange: [number, number] };
  scope: 'mint' | 'cohort' | 'all';
  cohort: string | null;
  /** Loans in each wider scope, for context (mint, cohort, all). */
  candidates: { mint: number; cohort: number | null; all: number };
  n: number;
  defaults: number;
  defaultRate: number | null;
  defaultRate95: Interval | null;
  realizedApyCappedPrincipalWeighted: { estimate: number; lo: number | null; hi: number | null; nClusters: number } | null;
  medianOfferedApy: number | null;
  /** Share of similar loans whose offered APY was at or below the query APY. */
  offerApyPercentile: number | null;
  byPriceVerdictAtOrigin: { underpriced: VerdictGroup; fair: VerdictGroup; generous: VerdictGroup };
  examples: Array<ReturnType<typeof toCase> & { isCase: boolean; casePath: string | null }>;
  source: CasesResult['source'];
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const pwRealizedCapped = (rows: Json[]): number => {
  let w = 0;
  let t = 0;
  for (const r of rows) {
    w += r.principalUsd;
    t += r.principalUsd * r.realizedApyCapped;
  }
  return w > 0 ? t / w : Number.NaN;
};

const group = (rows: Json[]): VerdictGroup => {
  const d = rows.filter(isDefault).length;
  return { n: rows.length, defaults: d, defaultRate: rows.length ? d / rows.length : null };
};

const finite = (x: number): number | null => (Number.isFinite(x) ? x : null);

/** Cohort of a mint in the report: the one on its most recent loan. */
const cohortOfMint = (loans: Json[], mint: string): string | null => {
  let best: Json | null = null;
  for (const l of loans) if (l.mint === mint && (!best || l.createdAt > best.createdAt)) best = l;
  return best?.cohort ?? null;
};

/** Pure: the base rate for one query against a parsed report. */
export const buildSimilar = (report: Json, source: CasesResult['source'], q: SimilarQuery, tokenOf?: TokenLookup): SimilarResult => {
  const loans = ((report.loans ?? []) as Json[]).filter((l) => typeof l.ltvAtOpen === 'number' && typeof l.days === 'number' && l.days > 0);
  const bucket = termBand(q.days);
  const lo = Math.max(0, q.ltv - SIMILAR_RULE.ltvWindow);
  const hi = q.ltv + SIMILAR_RULE.ltvWindow;
  const like = loans.filter((l) => termBand(l.days) === bucket && l.ltvAtOpen >= lo - 1e-12 && l.ltvAtOpen <= hi + 1e-12);
  const cohort = cohortOfMint(report.loans ?? [], q.mint) ?? q.cohortHint ?? null;
  const byMint = like.filter((l) => l.mint === q.mint);
  const byCohort = cohort ? like.filter((l) => l.cohort === cohort) : null;
  const [scope, rows] =
    byMint.length >= SIMILAR_RULE.minLoans ? (['mint', byMint] as const) : byCohort && byCohort.length >= SIMILAR_RULE.minLoans ? (['cohort', byCohort] as const) : (['all', like] as const);

  const defaults = rows.filter(isDefault).length;
  const boot: BootstrapResult | null = rows.length ? clusterBootstrap(rows, (r) => String(r.borrower), pwRealizedCapped, BOOT_REPS, BOOT_SEED) : null;
  const offered = rows.map((r) => r.offeredApy as number).filter(Number.isFinite);
  const examples = rows
    .filter(isDefault)
    .map((l) => ({ l, c: toCase(l, tokenOf) }))
    .sort((a, b) => b.c.lossUsd - a.c.lossUsd || (a.c.pubkey < b.c.pubkey ? -1 : 1))
    .slice(0, EXAMPLES)
    .map(({ l, c }) => {
      const isCase = l.priceVerdictAtOrigin === 'underpriced';
      return { ...c, isCase, casePath: isCase ? `/backtest/cases/${c.pubkey}` : null };
    });

  return {
    label: `${CASES_LABEL} Similar loans are matched on mint or cohort, LTV and term only; they are a base rate, not a prediction for this offer.`,
    exploratory: true,
    preRegistered: false,
    rule: SIMILAR_RULE,
    query: { mint: q.mint, ltv: q.ltv, days: q.days, apy: q.apy ?? null, termBucket: bucket, ltvRange: [lo, hi] },
    scope,
    cohort,
    candidates: { mint: byMint.length, cohort: byCohort?.length ?? null, all: like.length },
    n: rows.length,
    defaults,
    defaultRate: rows.length ? defaults / rows.length : null,
    defaultRate95: wilsonInterval(defaults, rows.length),
    realizedApyCappedPrincipalWeighted: boot ? { estimate: boot.estimate, lo: finite(boot.lo), hi: finite(boot.hi), nClusters: boot.nClusters } : null,
    medianOfferedApy: median(offered),
    offerApyPercentile: q.apy === undefined || !offered.length ? null : offered.filter((x) => x <= q.apy! + 1e-12).length / offered.length,
    byPriceVerdictAtOrigin: {
      underpriced: group(rows.filter((r) => r.priceVerdictAtOrigin === 'underpriced')),
      fair: group(rows.filter((r) => r.priceVerdictAtOrigin === 'fair')),
      generous: group(rows.filter((r) => r.priceVerdictAtOrigin === 'generous')),
    },
    examples,
    source,
  };
};

// Results depend only on the report and the query bucket, so cache by both (the bootstrap is the costly part)
const memo = new Map<string, SimilarResult>();

export const similarKey = (sha: string, q: SimilarQuery): string =>
  [sha, q.mint, Math.round(q.ltv * 1000), termBand(q.days), q.apy === undefined ? '-' : Math.round(q.apy * 10_000), q.cohortHint ?? '-'].join('|');

export const similarCached = (report: Json, source: CasesResult['source'], q: SimilarQuery, tokenOf?: TokenLookup): SimilarResult => {
  const k = similarKey(source.sha256, q);
  const hit = memo.get(k);
  if (hit) return hit;
  const r = buildSimilar(report, source, q, tokenOf);
  if (memo.size >= 2_000) memo.delete(memo.keys().next().value as string);
  memo.set(k, r);
  return r;
};

/** Loads the hash-checked report and answers one query; the cohort hint comes from a context already built (no fetch). */
export const similarFor = async (q: SimilarQuery): Promise<SimilarResult | null> => {
  const loaded = await loadCaseReport();
  if (!loaded) return null;
  const cohortHint = q.cohortHint ?? peekMintContext(q.mint, Number.POSITIVE_INFINITY)?.rug.cohort ?? null;
  return similarCached(loaded.report, loaded.source, { ...q, cohortHint }, await defaultTokenLookup());
};
