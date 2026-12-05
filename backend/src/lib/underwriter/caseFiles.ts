/**
 * Case files: real defaulted loans whose offered APY at origination was below Underwriter's break-even, from the
 * exploratory lender-returns report (reports/lender-returns.json). Read-only and offline; the selection is post hoc.
 * "Below break-even" reuses the report's own priceVerdictAtOrigin field (verdictFor priceVerdict on the raw break-even,
 * the field byPriceVerdictAtOrigin groups by): 'underpriced'. The report stores no per-loan max LTV, so over_limit
 * cannot be told apart from the price verdict here.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { cleanSymbol, recordedTokens, type RecordedToken } from '../market/recordedSymbols.ts';
import { peekMintContext } from './engine.ts';
import { EXPLORATORY_LABEL, LENDER_RETURNS_FILE, readLenderReturns } from './lenderReturns.ts';

type Json = Record<string, any>;

export const CASES_LABEL = `${EXPLORATORY_LABEL} Case selection is post hoc: these loans were picked after their outcomes were known, to illustrate the model's break-even, not to test it.`;
export const CASES_SELECTION = {
  set: 'Loans in the uw-v1.1 rolling evaluation set of the lender-returns report',
  defaulted: "outcome defaulted_claimed or overdue_unclaimed (the report's default outcomes)",
  belowBreakEven: "priceVerdictAtOrigin = 'underpriced' (verdictFor priceVerdict on the raw break-even at origination; the field byPriceVerdictAtOrigin groups by)",
  overLimit: 'Not identifiable: the report stores no per-loan max LTV',
  sort: 'Largest realized loss first, capped convention (recovery capped at the amount owed, the basis of the break-even)',
} as const;
export const DEFAULT_OUTCOMES = ['defaulted_claimed', 'overdue_unclaimed'] as const;
export const MAX_CASES = 50;

export interface CaseLoan {
  pubkey: string;
  mint: string;
  symbol: string | null;
  /** Token name from recorded data, when known. */
  name: string | null;
  createdAt: string;
  expiredAt: string;
  days: number;
  principalUsd: number;
  offeredApy: number;
  /** Null with noBreakEven when no APY up to the model max broke even (the report counts these as underpriced). */
  breakEvenApy: number | null;
  noBreakEven: boolean;
  breakEvenApyCal: number | null;
  ltvAtOpen: number | null;
  outcome: string;
  priceVerdictAtOrigin: string | null;
  /** Whole-claim PnL (report field): an in-the-money default can show a gain. */
  pnlUsd: number;
  /** Recovery capped at the amount owed, from realizedApyCapped; the convention behind the break-even. */
  pnlUsdCapped: number;
  lossUsd: number;
  pd: number | null;
  haircut: number | null;
  cohort: string | null;
  collateralUsdAtExpiry: number | null;
  recoveryUsd: number | null;
}

export interface CaseAggregate {
  priceVerdictAtOrigin: string;
  /** Defaulted loans in this verdict bucket. */
  defaultedLoans: number;
  defaultedPrincipalUsd: number;
  /** Sum of lossUsd over those loans (capped convention). */
  totalLossUsd: number;
  /** Whole bucket (repaid and defaulted) from byPriceVerdictAtOrigin, with its bootstrap CIs. */
  bucket: { n: number; defaults: number; defaultRate: number | null; principalUsd: number; realizedApyCappedPrincipalWeighted: Json | null; minusBreakEvenPrincipalWeighted: Json | null; ciNote: string } | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round2 = (x: number): number => Math.round(x * 100) / 100;

export const isDefault = (l: Json): boolean => (DEFAULT_OUTCOMES as readonly string[]).includes(l.outcome);

/** Pure: one report loan as a case row. */
export type TokenLookup = (mint: string) => { symbol: string | null; name: string | null } | null;

export const toCase = (l: Json, tokenOf: TokenLookup = () => null): CaseLoan => {
  const token = tokenOf(l.mint);
  const principal = num(l.principalUsd) ?? 0;
  const days = num(l.days) ?? 0;
  const capped = num(l.realizedApyCapped) === null ? (num(l.pnlUsd) ?? 0) : (l.realizedApyCapped as number) * principal * (days / 365);
  return {
    pubkey: l.pubkey,
    mint: l.mint,
    symbol: token?.symbol ?? null,
    name: token?.name ?? null,
    createdAt: l.createdAt,
    expiredAt: l.expiredAt,
    days,
    principalUsd: round2(principal),
    offeredApy: l.offeredApy,
    breakEvenApy: num(l.breakEvenApy),
    noBreakEven: num(l.breakEvenApy) === null,
    breakEvenApyCal: num(l.breakEvenApyCal),
    ltvAtOpen: num(l.ltvAtOpen),
    outcome: l.outcome,
    priceVerdictAtOrigin: l.priceVerdictAtOrigin ?? null,
    pnlUsd: round2(num(l.pnlUsd) ?? 0),
    pnlUsdCapped: round2(capped),
    lossUsd: round2(Math.max(0, -capped)),
    pd: num(l.pd),
    haircut: num(l.haircut),
    cohort: l.cohort ?? null,
    collateralUsdAtExpiry: num(l.collateralUsdAtExpiry),
    recoveryUsd: num(l.recoveryUsd),
  };
};

const aggregate = (report: Json, verdict: string, cases: CaseLoan[]): CaseAggregate => {
  const b = (report.byPriceVerdictAtOrigin as Json[] | undefined)?.find((x) => x.key === verdict) ?? null;
  return {
    priceVerdictAtOrigin: verdict,
    defaultedLoans: cases.length,
    defaultedPrincipalUsd: round2(cases.reduce((s, c) => s + c.principalUsd, 0)),
    totalLossUsd: round2(cases.reduce((s, c) => s + c.lossUsd, 0)),
    bucket: b
      ? {
          n: b.n,
          defaults: b.defaults,
          defaultRate: b.n ? b.defaults / b.n : null,
          principalUsd: round2(b.principalUsd),
          realizedApyCappedPrincipalWeighted: b.ci?.capped?.principalWeighted ?? null,
          minusBreakEvenPrincipalWeighted: b.ci?.capped?.minusBreakEvenPrincipalWeighted ?? null,
          ciNote: report.headline?.ciNote ?? 'percentile 95% CI, borrower-cluster bootstrap',
        }
      : null,
  };
};

export interface CasesResult {
  label: string;
  exploratory: true;
  preRegistered: false;
  selection: typeof CASES_SELECTION;
  source: { file: string; sha256: string; generatedAt: string | null; backtestReport: { file: string; sha256: string; verified: boolean } };
  belowBreakEven: CaseAggregate;
  generous: CaseAggregate;
  cases: CaseLoan[];
}

/** Pure: cases and aggregates from a parsed report. */
export const buildCases = (report: Json, source: CasesResult['source'], limit = 20, symbolOf?: TokenLookup): CasesResult => {
  const loans = (report.loans ?? []) as Json[];
  const defaults = loans.filter(isDefault);
  const below = defaults.filter((l) => l.priceVerdictAtOrigin === 'underpriced').map((l) => toCase(l, symbolOf));
  const generous = defaults.filter((l) => l.priceVerdictAtOrigin === 'generous').map((l) => toCase(l, symbolOf));
  const byLoss = [...below].sort((a, b) => b.lossUsd - a.lossUsd || a.pnlUsd - b.pnlUsd || (a.pubkey < b.pubkey ? -1 : 1));
  return {
    label: CASES_LABEL,
    exploratory: true,
    preRegistered: false,
    selection: CASES_SELECTION,
    source,
    belowBreakEven: aggregate(report, 'underpriced', below),
    generous: aggregate(report, 'generous', generous),
    cases: byLoss.slice(0, Math.max(1, Math.min(MAX_CASES, limit))),
  };
};

export class ReportMismatchError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'ReportMismatchError';
  }
}

const sha256 = async (file: string): Promise<string> => createHash('sha256').update(await readFile(file)).digest('hex');

let verified: { reportSha: string; source: CasesResult['source'] } | null = null;

/**
 * The report plus its provenance check: the attested backtest file it names must hash to the sha256 it recorded, so the
 * cases come from the same run as the pre-registered results. Null when the report has not been generated.
 */
export const loadCaseReport = async (file = LENDER_RETURNS_FILE): Promise<{ report: Json; source: CasesResult['source'] } | null> => {
  const report = (await readLenderReturns(file)) as Json | null;
  if (!report) return null;
  const reportSha = await sha256(file);
  if (verified?.reportSha === reportSha) return { report, source: verified.source };
  const bt = report.inputs?.backtestReport as { file?: string; sha256?: string } | undefined;
  if (!bt?.file || !bt.sha256) throw new ReportMismatchError('lender returns report names no backtest report');
  // The path comes from a report file; only a plain file under reports/ is ever read
  if (!/^reports\/[A-Za-z0-9._-]+\.json$/.test(bt.file)) throw new ReportMismatchError('unexpected backtest report path');
  const btFile = path.resolve(path.dirname(file), '..', bt.file);
  const btSha = await sha256(btFile).catch(() => {
    throw new ReportMismatchError(`backtest report ${bt.file} is missing`);
  });
  if (btSha !== bt.sha256) throw new ReportMismatchError(`backtest report hash mismatch for ${bt.file}`);
  const source = {
    file: `reports/${path.basename(file)}`,
    sha256: reportSha,
    generatedAt: report.generatedAt ?? null,
    backtestReport: { file: bt.file, sha256: btSha, verified: true },
  };
  verified = { reportSha, source };
  return { report, source };
};

/** Symbols from contexts already built, else from recorded fixtures (local files only): never the network. */
export const defaultTokenLookup = async (): Promise<TokenLookup> => {
  const recorded = await recordedTokens().catch(() => new Map<string, RecordedToken>());
  return (mint) => {
    const r = recorded.get(mint) ?? null;
    const live = cleanSymbol(peekMintContext(mint, Number.POSITIVE_INFINITY)?.symbol);
    return live || r ? { symbol: live ?? r?.symbol ?? null, name: r?.name ?? null } : null;
  };
};
