/**
 * Point-in-time replay of Underwriter over resolved Offerbook loans (DEEP_RESEARCH 3.1 to 3.5, BUILD_SPEC 4.8).
 * Every input to a loan's prediction uses candles closed before its createdAt; outcomes enter only through fits on
 * loans already observable at the forecast origin. The evaluation plan below is hashed and attested before the final run.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { assertCreditFloor, getKeyUsage, liveCallCount } from '../coingecko/client.ts';
import { chooseResolution, fillGaps, getHourlyCandles, getLogReturns, segmentAt, type Candle, type CandleSeries } from '../market/history.ts';
import { DEFAULT_BEHAVIOUR, fitBehaviour, makeDefaultRule, type BehaviourParams, type DefaultRule } from '../model/behaviour.ts';
import { applyCalibration, fitCalibration, type CalibrationFit, type CalibrationRow } from '../model/calibration.ts';
import { fitLtvOnly, offerbookDeclines, offerbookLoanPd, offerbookRecommendation, type Tier } from '../model/baseline.ts';
import { canonicalJson, configHash, MODEL_CONFIG, MODEL_VERSION, sha256Hex } from '../model/config.ts';
import { simulateTermReturnsWithInfo } from '../model/fhs.ts';
import { hashSeed, stdev } from '../model/math.ts';
import {
  auc,
  avoidedLoss,
  brier,
  brierSkill,
  calibrationFit,
  clusterBootstrap,
  logLoss,
  prAuc,
  reliabilityBins,
  wilson,
  type PolicyRow,
} from '../model/metrics.ts';
import { lossMoments, priceLoan, recoveryFactor, shouldDecline, toGrowth } from '../model/pricing.ts';
import { STABLE_MINTS } from '../offerbook/stats.ts';
import { SYNC_KEY } from '../offerbook/sync.ts';
import { getOfferbookRecommendation } from '../offerbookApi/recommendation.ts';
import { prismaQuery } from '../prisma.ts';
import { COHORT_RULE, cohortTable, getRugIntensity, OVERLAY_RULE, RUG_RULE, warmRugUniverse, with429Retry, type LiquidityBand, type RugIntensity } from './cohort.ts';

const HOUR = 3600;
const DAY = 86_400;
const EV = MODEL_CONFIG.evaluation;

/** Several major pools (e.g. wSOL/USDC Orca) have no Coingecko candles before this; diagnostic only. */
const MAY_2026 = Date.UTC(2026, 4, 1) / 1000;

export const BACKEND_ROOT = path.resolve(import.meta.dir, '../../..');
export const REPORTS_DIR = path.join(BACKEND_ROOT, 'reports');

/** Frozen evaluation constants; part of the hashed plan. */
export const EVAL = {
  version: 'uw-eval-v1.1',
  lookbackDays: 90,
  maxStaleDays: 7,
  observabilityHours: EV.observabilityHours,
  defaultOutcomes: ['defaulted_claimed', 'overdue_unclaimed'],
  hurdleApy: 0.04,
  // No historical exit quotes exist: constant haircut per point-in-time liquidity band (cohort.ts bandOf), fee included
  haircutByBand: { high: 0.01, mid: 0.03, low: 0.1 } as Record<LiquidityBand, number>,
  rollingMonths: ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'],
  fixedSplitOrigin: '2026-10-01',
  relatedParty: { repeatPairDefaults: 5, deepItmCover: 1.5, deepItmMinPairLoans: 2 },
  // Behaviour-fit exclusions never depend on a loan's own outcome: outcome-based drops send the inattention floor q to 0
  rationalDefaultSet: { dustPrincipalUsd: 1, repeatPairDefaults: 5, maxCoverAtExpiry: 3 },
  coverBins: [0, 0.5, 0.8, 0.95, 1.0, 1.1, 1.5],
  bootstrap: { reps: EV.bootstrapReps, seed: 1, cluster: 'borrower' },
  useCohortSigmaPrior: true,
} as const;

/** Pre-declared tests on the rolling Jun to Nov set; a hypothesis holds only if the borrower-cluster CI of the difference excludes 0. */
export const HYPOTHESES = [
  { id: 'H1', claim: 'raw underwriter AUC > ltvOnly AUC', statistic: 'AUC(underwriter) - AUC(ltvOnly)', holdsIf: 'lo > 0' },
  { id: 'H2', claim: 'raw underwriter AUC > Offerbook reconstruction AUC', statistic: 'AUC(underwriter) - AUC(offerbook)', holdsIf: 'lo > 0' },
  { id: 'H3', claim: 'underwriterCal Brier < baseRate Brier (BSS vs base-rate model > 0)', statistic: 'Brier(underwriterCal) - Brier(baseRate)', holdsIf: 'hi < 0' },
  { id: 'H4', claim: 'underwriterCal Brier < gaussianA Brier', statistic: 'Brier(underwriterCal) - Brier(gaussianA)', holdsIf: 'hi < 0' },
  {
    id: 'H5',
    claim: 'calibrated policy avoided-loss net > matched-count LTV-cap baseline net',
    statistic: 'net(policyCal) - net(decline the N highest-LTV loans, N = policyCal decline count in the same resample)',
    holdsIf: 'lo > 0',
  },
] as const;

/** Every dry run before the final, and every change made after seeing results (part of the hashed plan). */
/** v1 disclosure, carried unchanged into later plans. */
export const DISCLOSURE_V1 = {
  note:
    'All dry runs used the same Offerbook loans as the final run, so the final is not an independent sample; H1 to H5 were declared after the dry runs. ' +
    'Dry runs 1 to 4 wrote the same file (only run 4 survives) and run 6 was overwritten by run 7; their ModelRun rows lived in scratch DBs, runs 1 to 4 in one that was dropped.',
  dryRuns: [
    { run: 1, startedAt: '2026-12-08T04:59:31Z', file: 'backtest-37d8a952.dryrun.json (overwritten)', config: '37d8a952', plan: '730e8cc8', snapshot: '2026-12-08T04:46:52Z' },
    { run: 2, startedAt: '2026-12-08T05:04:27Z', file: 'backtest-37d8a952.dryrun.json (overwritten)', config: '37d8a952', plan: '0ae0ae19', snapshot: '2026-12-08T04:46:52Z' },
    { run: 3, startedAt: '2026-12-08T05:08:33Z', file: 'backtest-37d8a952.dryrun.json (overwritten)', config: '37d8a952', plan: '51e773ae', snapshot: '2026-12-08T04:46:52Z' },
    { run: 4, startedAt: '2026-12-08T05:15:16Z', file: 'backtest-37d8a952.dryrun.json', config: '37d8a952', plan: 'ab9fabdc', snapshot: '2026-12-08T04:46:52Z' },
    { run: 5, startedAt: '2026-12-08T05:23:53Z', file: 'backtest-02cc4c47.dryrun.json', config: '02cc4c47', plan: '6346560d', snapshot: '2026-12-08T05:22:49Z' },
    { run: 6, startedAt: '2026-12-08T05:37:16Z', file: 'backtest-6233811c.dryrun.json (overwritten by run 7)', config: '6233811c', plan: '8efe6e94', snapshot: '2026-12-08T05:22:49Z' },
    { run: 7, startedAt: '2026-12-08T05:43:10Z', file: 'backtest-6233811c.dryrun.json', config: '6233811c', plan: '816e8258', snapshot: '2026-12-08T05:22:49Z' },
  ],
  changesAfterResults: [
    'After run 1: Coingecko 429 retry with backoff added (23 of 162 mints had failed to load).',
    'After run 1: per-month and decline-reason breakdowns added to the report (reporting only).',
    'After run 2: per-cohort and per-mint aggregates added to the report (reporting only).',
    'After run 3: history.ts pagination fixed and pool history spliced with token OHLCV by the market data owner (unpriced headline loans 678 to 186); price source labelled per segment.',
    'After run 4: model fitBehaviour bounds moved into config, e capped at 0.2 (was 0.5), size/term shifts need 10+ defaults per group (config 37d8a952 to 02cc4c47), because e sat at its bound.',
    'After run 4: behaviour training set restricted to the DEEP_RESEARCH 1.3/3.4 rational-default set (dust, all deep ITM defaults, repeat pairs excluded).',
    'After run 5: that set made qBase collapse to 1e-4, so it was narrowed to dust plus deep ITM defaults inside 5+ default pairs.',
    'After run 5: DEEP_RESEARCH 3.4 logistic calibration layer added (config 6233811c), reported as underwriterCal next to the raw PD, with liveModel coefficients.',
    'After run 6: behaviour-fit exclusions made outcome-independent (dust < $1, all loans of 5+ default pairs flagged before the origin, all loans with cover at expiry >= 3).',
    'After run 7: forward test after pre-registration dropped (about 20 to 40 loans); H1 to H5 and this disclosure added; no further metric runs.',
    'Before pre-registration: Offerbook re-synced, then one execution check of this frozen code that printed only counts (no metrics viewed, report not saved).',
  ],
} as const;

/** Pinned history pool per mint (owned by market data), seeded from the v1 final's ObLoan.priceSource. */
export const PINNED_POOLS_FILE = 'fixtures/chain/history-pools.json';

export const DISCLOSURE = {
  v1: DISCLOSURE_V1,
  v1_1: {
    note:
      'v1 results were known before v1.1 was planned. v1 final: config 6233811c, plan a8cd51f0, results 73602e37, ' +
      'devnet pre 8Gd97kpcU2hVYnfkbm9ATC9Qf2AsTXNg7c1bsZeY8EyT, post 4Q6jHr4R7Q5MeXNdDu3WV4SLixCEdGkSdiA28StedwAJ; ' +
      'H4 held, H1 H2 H3 H5 not supported. H1 to H5 and their thresholds are unchanged in v1.1. The v1 code is archived in reports/code-v1/.',
    changes: [
      'Pinned history pools (PINNED_POOLS_FILE, sha256 in pointInTime): for reproducibility. In v1 the pool was re-picked by current 24h traders on every run, and the largest mint switched pools between runs (FnzKY6x... vs 6e7V9ee...).',
      "Model fhs.rugMode = 'conditional' (config 692b9df2, MODEL_VERSION uw-v1.1): mixes no-jump and n-jump scenarios with exact Poisson weights over the same diffusion paths, removing the 1/M lottery of per-path rug draws (variance reduction; equal to uw-v1 in expectation, per MODEL_NOTES 3).",
      'Backtest integration required by that change: pricing uses FhsResult.scenarios (weighted) instead of FhsResult.returns, and FHS draws are recomputed from the same deterministic seed instead of cached (memory). No other evaluation logic changed.',
    ],
    notChosenToMoveMetrics: 'Both changes target variance and reproducibility; no metric dry run was made for v1.1 (one counts-only execution check before pre).',
  },
} as const;

const pinnedPoolsSha = (): string | null => {
  try {
    return fileSha(PINNED_POOLS_FILE);
  } catch {
    return null;
  }
};

export const CODE_FILES = [
  'src/lib/underwriter/backtest.ts',
  'src/lib/underwriter/cohort.ts',
  'src/lib/market/history.ts',
  'src/lib/market/liquidity.ts',
  'src/lib/market/poolPins.ts',
  'src/lib/model/behaviour.ts',
  'src/lib/model/calibration.ts',
  'src/lib/model/baseline.ts',
  'src/lib/model/config.ts',
  'src/lib/model/fhs.ts',
  'src/lib/model/gaussian.ts',
  'src/lib/model/math.ts',
  'src/lib/model/metrics.ts',
  'src/lib/model/pricing.ts',
] as const;

const fileSha = (rel: string): string => createHash('sha256').update(readFileSync(path.join(BACKEND_ROOT, rel))).digest('hex');

/** The pre-registered evaluation plan. Deterministic given the code, so its hash pins code, config and protocol. */
export const buildEvalPlan = () => ({
  version: EVAL.version,
  model: MODEL_VERSION,
  configSha256: configHash(),
  data: {
    source: 'Offerbook Loan accounts decoded from Solana mainnet (ObLoan), snapshot = last Offerbook sync before the run',
    headline: 'Classic loans, token collateral, USDC/USDT principal, extensionCount = 0, repaidPrincipal = 0, outcome resolved, expiredAt + 72h < snapshot',
    defaultDefinition: 'outcome defaulted_claimed or overdue_unclaimed',
    reportedSeparately: ['Leverage loans', 'extended loans', 'partially repaid loans', 'NFT collateral', 'unobservable or active loans'],
    stablePrincipalMints: STABLE_MINTS,
  },
  pointInTime: {
    prices: 'Coingecko on-chain hourly OHLCV (pool chosen by rankPools), candles with t + 3600 <= createdAt only',
    lookbackDays: EVAL.lookbackDays,
    priceAtOpen: `close of the last closed hourly candle before createdAt, at most ${EVAL.maxStaleDays} days stale, else unpriced`,
    resolution: '4h bars (aggregated locally) when more than half the hours since the first candle in the window are empty',
    returns: 'bar log returns after flat-filling empty bars',
    fhsSeed: 'hashSeed(loan pubkey)',
    cohortSigmaPrior: EVAL.useCohortSigmaPrior ? 'cohort.ts cohortSigma at createdAt' : 'none',
    haircut: { rule: 'constant per point-in-time liquidity band (no historical quotes exist)', byBand: EVAL.haircutByBand },
    hurdleApy: EVAL.hurdleApy,
    rugIntensity: { source: 'cohort.ts getRugIntensity({ backtest: true }), no overlay', rugRule: RUG_RULE, cohortRule: COHORT_RULE, overlayRule: OVERLAY_RULE },
    pinnedHistoryPools: { file: PINNED_POOLS_FILE, sha256: pinnedPoolsSha() },
    lookaheadCaveats: ['history pools are pinned from the v1 final run, which chose them by 24h activity on 2026-12-08', 'Offerbook tiers are current tiers', 'cohort universe = mints that were Offerbook collateral before asOf, at risk from first loan'],
  },
  split: {
    rollingOrigin: { months: EVAL.rollingMonths, train: 'headline loans with expiredAt + 72h < month start, refit monthly' },
    fixed: { origin: EVAL.fixedSplitOrigin, train: 'headline loans with expiredAt + 72h < origin', test: 'headline loans created on or after origin' },
  },
  fitting: {
    behaviour:
      'fitBehaviour on cover = collateral value at expiry / (principal + interest), training loans minus: principal < dustPrincipalUsd; ' +
      'every loan (repaid or defaulted) of a lender-borrower pair with repeatPairDefaults+ defaults among loans resolved before the origin; ' +
      'every loan with cover at expiry >= maxCoverAtExpiry, regardless of outcome',
    rationalDefaultSet: EVAL.rationalDefaultSet,
    ltvOnly: 'fitLtvOnly on training loans minus related-party flags',
    baseRate: 'training default rate minus related-party flags',
    relatedPartyExcludedFromBaselineFits: EVAL.relatedParty,
    calibration:
      'DEEP_RESEARCH 3.4 logistic layer (model/calibration.ts, MODEL_CONFIG.calibration) refit at each origin on training loans minus related-party flags; ' +
      'its logitPd feature is the raw PD recomputed with that origin behaviour fit. underwriterCal = calibrated PD; EL, max LTV and break-even for ' +
      'underwriterCal scale the default rule per loan by pdCal / pdRaw (capped at 1), with the ratio fixed at the offered terms',
    liveCoefficients: 'refit at the snapshot on all observable headline loans and stored in the report (liveModel)',
    evaluation: 'all headline loans, no exclusions',
  },
  policy: {
    epsAnnual: MODEL_CONFIG.pricing.epsAnnual,
    decline: 'ltv > maxLtv(eps) or offered APY < break-even APY (shouldDecline)',
    avoidedLoss: 'metrics.avoidedLoss with matched-decline-count baselines (ltv, ltv minus tier cap, Gaussian PD, Offerbook PD) and random; Offerbook policy reported unmatched',
  },
  baselines: ['base rate', 'LTV-only logistic', 'Gaussian A (90d sample vol, ruthless)', "Offerbook reconstruction (baseline.ts, current tiers, risk-free = hurdle)", 'FHS ruthless (diagnostic)'],
  metrics: ['Brier', 'BSS vs climatology and vs base-rate model', 'log loss', 'AUC with borrower-clustered bootstrap CI', 'AUC and Brier differences vs Underwriter with CI', 'PR-AUC', 'calibration intercept/slope/CITL', 'reliability bins with Wilson CI', 'dollar calibration'],
  bootstrap: EVAL.bootstrap,
  hypotheses: { set: 'rolling Jun to Nov', primary: HYPOTHESES, secondary: 'the same statistics on the fixed split, reported without verdicts' },
  disclosure: DISCLOSURE,
  codeSha256: Object.fromEntries(CODE_FILES.map((f) => [f, fileSha(f)])),
});

export type EvalPlan = ReturnType<typeof buildEvalPlan>;
export const planHash = (plan: EvalPlan = buildEvalPlan()): string => sha256Hex(canonicalJson(plan));

/** Observability rule (DEEP_RESEARCH 3.1): the loan's fate is final only once expiredAt + 72h has passed. */
export const isObservable = (expiredAt: number, snapshot: number, hours: number = EVAL.observabilityHours): boolean =>
  expiredAt + hours * HOUR < snapshot;

export type LoanCategory = 'nft' | 'leverage' | 'nonStablePrincipal' | 'extended' | 'partialRepay' | 'unresolved' | 'unobservable' | 'headline';

export interface CategorizeInput {
  collateralKind: string;
  loanType: string;
  principalMint: string;
  extensionCount: number;
  repaidPrincipal: number;
  outcome: string;
  expiredAt: number;
}

export const categorize = (l: CategorizeInput, snapshot: number): LoanCategory => {
  if (l.collateralKind !== 'Token') return 'nft';
  if (l.loanType !== 'Classic') return 'leverage';
  if (!STABLE_MINTS.includes(l.principalMint)) return 'nonStablePrincipal';
  if (l.extensionCount > 0) return 'extended';
  if (l.repaidPrincipal > 0) return 'partialRepay';
  if (l.outcome === 'active') return 'unresolved';
  if (!isObservable(l.expiredAt, snapshot)) return 'unobservable';
  return 'headline';
};

export interface PairRow {
  lender: string;
  borrower: string;
  defaulted: boolean;
  coverAtClaim: number | null;
}

/** Likely related-party loans: pairs with 5+ defaults, or deep in-the-money defaults inside a repeat pair (DEEP_RESEARCH 1.3). */
export const relatedPartyFlags = (rows: PairRow[], rule = EVAL.relatedParty): { flags: boolean[]; repeatPair: number; deepItmRepeat: number } => {
  const stats = new Map<string, { loans: number; defaults: number }>();
  const key = (r: PairRow): string => `${r.lender}|${r.borrower}`;
  for (const r of rows) {
    const s = stats.get(key(r)) ?? { loans: 0, defaults: 0 };
    s.loans++;
    if (r.defaulted) s.defaults++;
    stats.set(key(r), s);
  }
  let repeatPair = 0;
  let deepItmRepeat = 0;
  const flags = rows.map((r) => {
    const s = stats.get(key(r)) as { loans: number; defaults: number };
    const a = s.defaults >= rule.repeatPairDefaults;
    const b = r.defaulted && r.coverAtClaim !== null && r.coverAtClaim > rule.deepItmCover && s.loans >= rule.deepItmMinPairLoans;
    if (a) repeatPair++;
    if (b) deepItmRepeat++;
    return a || b;
  });
  return { flags, repeatPair, deepItmRepeat };
};

export interface RationalRow {
  lender: string;
  borrower: string;
  defaulted: boolean;
  principalUsd: number;
  /** Collateral value at expiry / amount owed. */
  cover: number | null;
}

/**
 * Behaviour-fit training mask. No rule looks at the loan's own outcome: dust principal, all loans of repeat pairs
 * (flagged from the rows passed in, i.e. loans resolved before the origin) and all loans with cover >= 3 at expiry.
 */
export const rationalDefaultMask = (
  rows: RationalRow[],
  rule = EVAL.rationalDefaultSet
): { keep: boolean[]; dust: number; repeatPair: number; highCover: number } => {
  const pairDefaults = new Map<string, number>();
  for (const r of rows) if (r.defaulted) pairDefaults.set(`${r.lender}|${r.borrower}`, (pairDefaults.get(`${r.lender}|${r.borrower}`) ?? 0) + 1);
  let dust = 0;
  let repeatPair = 0;
  let highCover = 0;
  const keep = rows.map((r) => {
    const d = r.principalUsd < rule.dustPrincipalUsd;
    const rp = (pairDefaults.get(`${r.lender}|${r.borrower}`) ?? 0) >= rule.repeatPairDefaults;
    const hc = r.cover !== null && r.cover >= rule.maxCoverAtExpiry;
    if (d) dust++;
    if (rp) repeatPair++;
    if (hc) highCover++;
    return !(d || rp || hc);
  });
  return { keep, dust, repeatPair, highCover };
};

/** Number of candles fully closed at ts (t + intervalSec <= ts); candles ascending. */
export const closedCount = (candles: Candle[], ts: number, intervalSec = HOUR): number => {
  let lo = 0;
  let hi = candles.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].t + intervalSec <= ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** Close of the last candle closed before ts, if at most maxStaleSec old. */
export const closeBefore = (candles: Candle[], ts: number, maxStaleSec = EVAL.maxStaleDays * DAY): { price: number; staleSec: number; t: number } | null => {
  const i = closedCount(candles, ts) - 1;
  if (i < 0) return null;
  const staleSec = ts - (candles[i].t + HOUR);
  return staleSec <= maxStaleSec ? { price: candles[i].c, staleSec, t: candles[i].t } : null;
};

const aggregate = (candles: Candle[], barSec: number): Candle[] => {
  const out: Candle[] = [];
  for (const c of candles) {
    const t = Math.floor(c.t / barSec) * barSec;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, c.h);
      last.l = Math.min(last.l, c.l);
      last.c = c.c;
      last.v += c.v;
    } else out.push({ ...c, t });
  }
  return out;
};

/** Daily close log returns from complete UTC days before `before`, flat-filled (same rule as the live engine). */
export const dailyReturnsBefore = (candles: Candle[], before: number): number[] => {
  const lastFullDay = Math.floor(before / DAY) - 1;
  const closes = new Map<number, number>();
  for (const c of candles) {
    const d = Math.floor(c.t / DAY);
    if (d <= lastFullDay) closes.set(d, c.c);
  }
  const days = [...closes.keys()].sort((a, b) => a - b);
  if (days.length < 2) return [];
  const out: number[] = [];
  let prev = closes.get(days[0]) as number;
  for (let d = days[0] + 1; d <= days[days.length - 1]; d++) {
    const c = closes.get(d) ?? prev;
    out.push(Math.log(c / prev));
    prev = c;
  }
  return out;
};

export interface HistoryWindow {
  barHours: 1 | 4;
  returns: number[];
  historyDays: number;
  sigmaSample: number | null;
  daily: number[];
}

/** Bar returns for FHS from candles closed before asOf in the lookback window. */
export const historyWindow = (series: CandleSeries, asOf: number, lookbackDays = EVAL.lookbackDays): HistoryWindow | null => {
  const start = asOf - lookbackDays * DAY;
  const all = series.candles;
  let i0 = 0;
  while (i0 < all.length && all[i0].t < start) i0++;
  const win = all.slice(i0, closedCount(all, asOf));
  if (win.length < 2) return null;
  const pseudo: CandleSeries = { ...series, before: asOf, windowStart: win[0].t, candles: win };
  const barHours = chooseResolution(pseudo);
  const barSec = barHours * HOUR;
  const bars = barHours === 1 ? win : aggregate(win, barSec).filter((b) => b.t + barSec <= asOf);
  const returns = getLogReturns(fillGaps(bars, barSec), barSec).map((r) => r.r);
  if (returns.length < 2) return null;
  const sd = stdev(returns);
  return {
    barHours,
    returns,
    historyDays: (win[win.length - 1].t - win[0].t) / DAY,
    sigmaSample: Number.isFinite(sd) && sd > 0 ? sd * Math.sqrt((365 * 24) / barHours) : null,
    daily: dailyReturnsBefore(win, asOf),
  };
};

interface LoanRow {
  pubkey: string;
  lender: string;
  borrower: string;
  outcome: string;
  category: LoanCategory;
  mint: string | null;
  collTokens: number;
  principalUsd: number;
  interestUsd: number;
  apy: number;
  durationS: number;
  days: number;
  createdAt: number;
  expiredAt: number;
  updatedAt: number;
  defaulted: boolean;
  priceAtOpen: number | null;
  ltvAtOpen: number | null;
  priceAtExpiry: number | null;
  priceAtClaim: number | null;
  priceSource: string | null;
  cover: number | null;
  coverAtClaim: number | null;
  claimAt: number | null;
}

type ModelName = 'underwriter' | 'underwriterCal' | 'baseRate' | 'ltvOnly' | 'gaussianA' | 'offerbook' | 'fhsRuthless';
const MODELS: ModelName[] = ['underwriter', 'underwriterCal', 'baseRate', 'ltvOnly', 'gaussianA', 'offerbook', 'fhsRuthless'];
const REFS: ModelName[] = ['underwriter', 'underwriterCal'];

interface Pred {
  cluster: string;
  y: number;
  p: Record<ModelName, number>;
  ltv: number;
  tierCap: number;
  principalUsd: number;
  elUsd: number;
  elUsdCal: number;
  realizedLossUsd: number;
  policy: PolicyRow;
  uwDecline: boolean;
  uwCalDecline: boolean;
  declineReason: 'none' | 'maxLtv' | 'breakEven' | 'both';
  declineReasonCal: 'none' | 'maxLtv' | 'breakEven' | 'both';
  obDecline: boolean;
  month: string;
  mint: string;
  cohort: string;
  sigmaPost: number;
}

interface OriginFit {
  label: string;
  origin: number;
  nTrain: number;
  nTrainDefaults: number;
  excludedRelatedParty: number;
  repeatPair: number;
  deepItmRepeat: number;
  nBehaviour: number;
  behaviourExcluded: { dust: number; repeatPair: number; highCover: number };
  calibration: CalibrationFit | null;
  behaviour: BehaviourParams;
  behaviourFit: { logLik: number; n: number; nDefaults: number; fittedSmall: boolean; fittedShort: boolean } | null;
  ltvOnly: { intercept: number; slope: number; converged: boolean };
  baseRate: number;
}

const monthStart = (ym: string): number => {
  const [y, m] = ym.split('-').map(Number);
  return Date.UTC(y, m - 1, 1) / 1000;
};
const monthEnd = (ym: string): number => {
  const [y, m] = ym.split('-').map(Number);
  return Date.UTC(y, m, 1) / 1000;
};

const fitAt = (rows: LoanRow[], origin: number, label: string): OriginFit => {
  const train = rows.filter((r) => r.createdAt < origin && isObservable(r.expiredAt, origin) && r.ltvAtOpen !== null);
  // Claims after the origin are not yet known there, so fall back to the cover at expiry
  const pit = train.map((r) => ({ ...r, coverAtClaim: r.claimAt !== null && r.claimAt < origin ? r.coverAtClaim : r.cover }));
  const rp = relatedPartyFlags(pit);
  const fitRows = train.filter((_, i) => !rp.flags[i]);
  const rational = rationalDefaultMask(train);
  const samples = train
    .filter((r, i) => rational.keep[i] && r.cover !== null)
    .map((r) => ({ coverRatio: r.cover as number, defaulted: r.defaulted, principalUsd: r.principalUsd, days: r.days }));
  const bf = samples.length > 0 ? fitBehaviour(samples) : null;
  const lo = fitLtvOnly(fitRows.map((r) => ({ ltv: r.ltvAtOpen as number, defaulted: r.defaulted })));
  const nDef = fitRows.filter((r) => r.defaulted).length;
  return {
    label,
    origin,
    nTrain: fitRows.length,
    nTrainDefaults: nDef,
    excludedRelatedParty: rp.flags.filter(Boolean).length,
    repeatPair: rp.repeatPair,
    deepItmRepeat: rp.deepItmRepeat,
    nBehaviour: samples.length,
    behaviourExcluded: { dust: rational.dust, repeatPair: rational.repeatPair, highCover: rational.highCover },
    calibration: null,
    behaviour: bf ? bf.params : DEFAULT_BEHAVIOUR,
    behaviourFit: bf ? { logLik: bf.logLik, n: bf.n, nDefaults: bf.nDefaults, fittedSmall: bf.fittedSmall, fittedShort: bf.fittedShort } : null,
    ltvOnly: { intercept: lo.intercept, slope: lo.slope, converged: lo.converged },
    baseRate: fitRows.length ? nDef / fitRows.length : NaN,
  };
};

const declineReason = (res: { maxLtv: number | null; breakEvenApy: number | null }, ltv: number, apy: number): Pred['declineReason'] => {
  const a = res.maxLtv === null || ltv > res.maxLtv;
  const b = res.breakEvenApy === null || apy < res.breakEvenApy;
  return a && b ? 'both' : a ? 'maxLtv' : b ? 'breakEven' : 'none';
};

interface LoanSim {
  hw: HistoryWindow;
  rug: RugIntensity;
  haircut: number;
  method: string;
  sigmaPost: number;
  rugMaxJumpCount: number;
}

/** pi scaled by the per-loan calibration ratio, capped at 1; the ratio is fixed at the offered terms. */
export const scaledRule = (rule: DefaultRule, c: number): DefaultRule => (x) => Math.min(1, c * rule(x));

/** Loans that train the calibration layer at an origin: observable training loans minus related-party flags. */
const calibrationTrainKeys = (fit: OriginFit, rows: LoanRow[]): Set<string> => {
  const train = rows.filter((r) => r.createdAt < fit.origin && isObservable(r.expiredAt, fit.origin) && r.ltvAtOpen !== null);
  const rp = relatedPartyFlags(train.map((r) => ({ ...r, coverAtClaim: r.claimAt !== null && r.claimAt < fit.origin ? r.coverAtClaim : r.cover })));
  return new Set(train.filter((_, i) => !rp.flags[i]).map((r) => r.pubkey));
};

const ltvOnlyPredict = (f: OriginFit, ltv: number): number => 1 / (1 + Math.exp(-(f.ltvOnly.intercept + f.ltvOnly.slope * ltv)));

const evaluate = (preds: Pred[]) => {
  const y = preds.map((p) => p.y);
  const n = preds.length;
  const defaults = y.reduce((a, b) => a + b, 0);
  const borrowers = new Set(preds.map((p) => p.cluster)).size;
  if (n === 0) return { n, defaults, borrowers, models: {}, differences: {}, dollar: null };
  const { reps, seed } = EVAL.bootstrap;
  const key = (p: Pred): string => p.cluster;
  const col = (s: Pred[], m: ModelName): number[] => s.map((p) => p.p[m]);
  const ys = (s: Pred[]): number[] => s.map((p) => p.y);
  const baseBrier = brier(col(preds, 'baseRate'), y);
  const models = Object.fromEntries(
    MODELS.map((m) => {
      const p = col(preds, m);
      return [
        m,
        {
          meanP: p.reduce((a, b) => a + b, 0) / n,
          brier: brier(p, y),
          bss: brierSkill(p, y),
          bssVsBaseRate: brierSkill(p, y, baseBrier),
          logLoss: logLoss(p, y),
          auc: clusterBootstrap(preds, key, (s) => auc(col(s, m), ys(s)), reps, seed),
          prAuc: prAuc(p, y),
          calibration: calibrationFit(p, y),
          reliability: reliabilityBins(preds.map((q) => ({ p: q.p[m], y: q.y }))),
        },
      ];
    })
  );
  // differences[ref][m] = metric(ref) - metric(m), paired over the same borrower resamples
  const differences = Object.fromEntries(
    REFS.map((ref) => [
      ref,
      Object.fromEntries(
        MODELS.filter((m) => m !== ref).map((m) => [
          m,
          {
            auc: clusterBootstrap(preds, key, (s) => auc(col(s, ref), ys(s)) - auc(col(s, m), ys(s)), reps, seed),
            brier: clusterBootstrap(preds, key, (s) => brier(col(s, ref), ys(s)) - brier(col(s, m), ys(s)), reps, seed),
          },
        ])
      ),
    ])
  );
  const dollarFor = (m: 'underwriter' | 'underwriterCal', el: (p: Pred) => number) => ({
    principalUsd: preds.reduce((a, p) => a + p.principalUsd, 0),
    predictedElUsd: preds.reduce((a, p) => a + el(p), 0),
    realizedLossUsd: preds.reduce((a, p) => a + p.realizedLossUsd, 0),
    bins: reliabilityBins(preds.map((p) => ({ p: p.p[m], y: p.y, predictedLossUsd: el(p), realizedLossUsd: p.realizedLossUsd }))).map((b) => ({
      n: b.n,
      pMean: b.pMean,
      predictedLossUsd: b.predictedLossUsd,
      realizedLossUsd: b.realizedLossUsd,
    })),
  });
  const dollar = dollarFor('underwriter', (p) => p.elUsd);
  const dollarCal = dollarFor('underwriterCal', (p) => p.elUsdCal);
  const months = [...new Set(preds.map((p) => p.month))].sort();
  const byMonth = months.map((m) => {
    const s = preds.filter((p) => p.month === m);
    const yy = ys(s);
    return {
      month: m,
      n: s.length,
      defaults: yy.reduce((a, b) => a + b, 0),
      models: Object.fromEntries(MODELS.map((k) => [k, { meanP: col(s, k).reduce((a, b) => a + b, 0) / s.length, auc: auc(col(s, k), yy), brier: brier(col(s, k), yy) }])),
    };
  });
  const groupBy = (keyOf: (p: Pred) => string, limit: number) => {
    const g = new Map<string, Pred[]>();
    for (const p of preds) {
      const k = keyOf(p);
      const a = g.get(k);
      if (a) a.push(p);
      else g.set(k, [p]);
    }
    return [...g.entries()]
      .sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))
      .slice(0, limit)
      .map(([k, s]) => {
        const sig = s.map((p) => p.sigmaPost).sort((a, b) => a - b);
        return {
          key: k,
          n: s.length,
          defaults: s.reduce((a, p) => a + p.y, 0),
          medianSigmaPost: sig[sig.length >> 1],
          meanP: Object.fromEntries(MODELS.map((m) => [m, col(s, m).reduce((a, b) => a + b, 0) / s.length])),
        };
      });
  };
  return { n, defaults, borrowers, defaultRate: wilson(defaults, n), models, differences, dollar, dollarCal, byMonth, byCohort: groupBy((p) => p.cohort, 50), byMint: groupBy((p) => p.mint, 25) };
};

const policyStudy = (preds: Pred[], variant: 'raw' | 'cal') => {
  if (preds.length === 0) return null;
  const rows = preds.map((p) => p.policy);
  const study = avoidedLoss(
    rows,
    preds.map((p) => (variant === 'raw' ? p.uwDecline : p.uwCalDecline)),
    {
      baselines: [
        { name: 'ltv', score: preds.map((p) => p.ltv) },
        { name: 'ltvMinusTierCap', score: preds.map((p) => p.ltv - p.tierCap) },
        { name: 'gaussianPd', score: preds.map((p) => p.p.gaussianA) },
        { name: 'offerbookPd', score: preds.map((p) => p.p.offerbook) },
      ],
      bootstrap: { reps: EVAL.bootstrap.reps, seed: EVAL.bootstrap.seed },
    }
  );
  const offerbookPolicy = avoidedLoss(rows, preds.map((p) => p.obDecline)).model;
  const declineReasons: Record<string, number> = {};
  for (const p of preds) {
    const r = variant === 'raw' ? p.declineReason : p.declineReasonCal;
    declineReasons[r] = (declineReasons[r] ?? 0) + 1;
  }
  return { ...study, offerbookPolicy, declineReasons };
};

type Ci = { estimate: number; lo: number; hi: number; se: number; reps: number; validReps: number; nClusters: number };

export const verdict = (ci: Pick<Ci, 'lo' | 'hi'>, holdsIf: string): 'holds' | 'contradicted' | 'not supported' => {
  const pos = ci.lo > 0;
  const neg = ci.hi < 0;
  if (holdsIf === 'lo > 0') return pos ? 'holds' : neg ? 'contradicted' : 'not supported';
  return neg ? 'holds' : pos ? 'contradicted' : 'not supported';
};

/** H1 to H5 on one prediction set; H5 recomputes the matched LTV baseline inside every borrower resample. */
const testHypotheses = (preds: Pred[], ev: ReturnType<typeof evaluate>) => {
  if (preds.length === 0) return null;
  const diff = ev.differences as Record<string, Record<string, { auc: Ci; brier: Ci }>>;
  const policyNet = (s: Pred[]): number => {
    const r = avoidedLoss(
      s.map((p) => p.policy),
      s.map((p) => p.uwCalDecline),
      { baselines: [{ name: 'ltv', score: s.map((p) => p.ltv) }] }
    );
    return r.model.netUsd - r.matched[0].summary.netUsd;
  };
  const stats: Record<string, Ci> = {
    H1: diff.underwriter.ltvOnly.auc,
    H2: diff.underwriter.offerbook.auc,
    H3: diff.underwriterCal.baseRate.brier,
    H4: diff.underwriterCal.gaussianA.brier,
    H5: clusterBootstrap(preds, (p) => p.cluster, policyNet, EVAL.bootstrap.reps, EVAL.bootstrap.seed),
  };
  return HYPOTHESES.map((h) => ({ ...h, ci: stats[h.id], verdict: verdict(stats[h.id], h.holdsIf) }));
};

/** NaN/Infinity become null so the canonical hash is well defined. */
export const jsonSafe = (v: unknown): unknown => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v === null || typeof v !== 'object') return v;
  if (ArrayBuffer.isView(v)) return Array.from(v as unknown as ArrayLike<number>, (x) => (Number.isFinite(x) ? x : null));
  if (Array.isArray(v)) return v.map(jsonSafe);
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).map(([k, x]) => [k, jsonSafe(x)]));
};

const log = (msg: string, extra: Record<string, unknown> = {}): void =>
  console.log(JSON.stringify({ level: 'info', mod: 'backtest', msg, ...extra, ts: new Date().toISOString() }));

const toNum = (d: { toString(): string } | null): number => (d === null ? NaN : Number(d.toString()));

export type BacktestMode = 'dry-run' | 'final';

export interface BacktestResult {
  report: Record<string, unknown>;
  resultsSha256: string;
  json: string;
}

/** Runs the replay and returns the canonical report. Callers enforce the pre-registration gate for 'final'. */
export const runBacktest = async (opts: { mode: BacktestMode; concurrency?: number }): Promise<BacktestResult> => {
  const t0 = Date.now();
  const calls0 = liveCallCount();
  const key0 = await getKeyUsage(0).catch(() => null);
  const plan = buildEvalPlan();
  const cfgHash = configHash();
  const pHash = planHash(plan);

  const sync = await prismaQuery.syncState.findUnique({ where: { key: SYNC_KEY } });
  const sv = (sync?.value ?? {}) as { lastRunAt?: string; loanSlot?: string };
  if (!sv.lastRunAt) throw new Error('backtest: no Offerbook sync state; run scripts/sync-offerbook.ts first');
  const snapshot = Math.floor(Date.parse(sv.lastRunAt) / 1000);
  const snapshotHour = Math.floor(snapshot / HOUR) * HOUR;

  const raw = await prismaQuery.obLoan.findMany();
  const rows: LoanRow[] = raw.map((l) => {
    const pDec = l.principalDec ?? 6;
    const principalUsd = toNum(l.principalAmt) / 10 ** pDec;
    const created = Math.floor(l.createdAt.getTime() / 1000);
    const expired = Math.floor(l.expiredAt.getTime() / 1000);
    return {
      pubkey: l.pubkey,
      lender: l.lender,
      borrower: l.borrower,
      outcome: l.outcome,
      category: categorize(
        {
          collateralKind: l.collateralKind,
          loanType: l.loanType,
          principalMint: l.principalMint,
          extensionCount: l.extensionCount,
          repaidPrincipal: toNum(l.repaidPrincipal),
          outcome: l.outcome,
          expiredAt: expired,
        },
        snapshot
      ),
      mint: l.collateralKind === 'Token' ? l.collateralMint : null,
      collTokens: l.collateralDec !== null ? toNum(l.collateralAmt) / 10 ** l.collateralDec : NaN,
      principalUsd,
      interestUsd: toNum(l.interestAmt) / 10 ** pDec,
      apy: l.apyBps / 1e4,
      durationS: l.durationS,
      days: l.durationS / DAY,
      createdAt: created,
      expiredAt: expired,
      updatedAt: Math.floor(l.updatedAt.getTime() / 1000),
      defaulted: (EVAL.defaultOutcomes as readonly string[]).includes(l.outcome),
      priceAtOpen: null,
      ltvAtOpen: null,
      priceAtExpiry: null,
      priceAtClaim: null,
      priceSource: null,
      cover: null,
      coverAtClaim: null,
      claimAt: null,
    };
  });

  const tokenRows = rows.filter((r) => r.mint !== null && r.category !== 'nft');
  const mints = [...new Set(tokenRows.map((r) => r.mint as string))].sort();
  const minCreated = Math.min(...tokenRows.map((r) => r.createdAt));
  const histLookback = Math.min(400, Math.ceil((snapshotHour - minCreated) / DAY) + EVAL.lookbackDays + 1);
  log('start', { mode: opts.mode, configHash: cfgHash, planHash: pHash, snapshot: sv.lastRunAt, loans: rows.length, mints: mints.length, histLookback });

  // Offerbook current tiers (undocumented API, polite 1 req/s) run alongside the Coingecko fetches
  const tiersP = (async () => {
    const out = new Map<string, Tier | null>();
    for (const m of mints) {
      const r = await getOfferbookRecommendation(m, 7, 1_000_000_000n);
      const t = r.recommendation?.tier;
      out.set(m, t === 'Tier1' || t === 'Tier2' || t === 'Tier3' ? t : null);
    }
    return out;
  })();

  const rugSummary = await warmRugUniverse({ before: Math.floor(snapshot / DAY) * DAY, concurrency: opts.concurrency ?? 6 });

  const series = new Map<string, CandleSeries>();
  const histErrors: { mint: string; error: string }[] = [];
  const perMint = 2 + 2 * (Math.ceil((histLookback * 24) / 1000) + 1);
  const queue = [...mints];
  const worker = async (): Promise<void> => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      try {
        await assertCreditFloor(perMint);
        series.set(m, await with429Retry(() => getHourlyCandles(m, { before: snapshotHour, lookbackDays: histLookback })));
      } catch (err) {
        histErrors.push({ mint: m, error: err instanceof Error ? err.message.slice(0, 160) : 'failed' });
        if (err instanceof Error && err.name === 'CreditFloorError') throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 6, 8)) }, worker));
  log('history fetched', { ok: series.size, failed: histErrors.length, liveCalls: liveCallCount() - calls0 });

  for (const r of tokenRows) {
    const s = series.get(r.mint as string);
    if (!s || !(r.collTokens > 0)) continue;
    const open = closeBefore(s.candles, r.createdAt);
    if (!open) continue;
    r.priceAtOpen = open.price;
    r.ltvAtOpen = r.principalUsd / (r.collTokens * open.price);
    const seg = segmentAt(s, open.t);
    r.priceSource = `coingecko:${seg?.source ?? s.source}:${(seg ? seg.poolAddress : s.poolAddress) ?? r.mint}:1h`;
    const owed = r.principalUsd + r.interestUsd;
    if (r.expiredAt < snapshot) {
      const exp = closeBefore(s.candles, r.expiredAt);
      if (exp) {
        r.priceAtExpiry = exp.price;
        r.cover = (r.collTokens * exp.price) / owed;
      }
    }
    if (r.defaulted) {
      const claimAt = r.outcome === 'defaulted_claimed' ? Math.max(r.updatedAt, r.expiredAt) : snapshot;
      r.claimAt = claimAt;
      const c = closeBefore(s.candles, claimAt) ?? (r.priceAtExpiry !== null ? { price: r.priceAtExpiry } : null);
      if (c) {
        r.priceAtClaim = c.price;
        r.coverAtClaim = (r.collTokens * c.price) / owed;
      }
    }
  }

  const headline = rows.filter((r) => r.category === 'headline');
  const priced = headline.filter((r) => r.ltvAtOpen !== null);

  const tiers = await tiersP;
  const rollingStart = monthStart(EVAL.rollingMonths[0]);
  const rollingEnd = monthEnd(EVAL.rollingMonths[EVAL.rollingMonths.length - 1]);
  const fixedOrigin = Date.parse(`${EVAL.fixedSplitOrigin}T00:00:00Z`) / 1000;
  const monthOf = (t: number): string => new Date(t * 1000).toISOString().slice(0, 7);

  // Behaviour, LTV-only and base-rate fits use realized data only; the calibration layer needs model PDs (below)
  const fits = new Map<string, OriginFit>();
  for (const m of EVAL.rollingMonths) fits.set(m, fitAt(priced, monthStart(m), m));
  const fixedFit = fitAt(priced, fixedOrigin, `fixed:${EVAL.fixedSplitOrigin}`);
  const liveFit = fitAt(priced, snapshot, 'live:snapshot');
  const allFits = [...fits.values(), fixedFit, liveFit];
  const calKeys = allFits.map((f) => calibrationTrainKeys(f, priced));
  const calRows: CalibrationRow[][] = allFits.map(() => []);

  // FHS scenarios are recomputed from the deterministic seed when needed instead of cached (memory)
  const scenariosFor = (r: LoanRow, sm: Pick<LoanSim, 'hw' | 'rug'>) =>
    simulateTermReturnsWithInfo({
      hourlyLogReturns: sm.hw.returns,
      barHours: sm.hw.barHours,
      termHours: r.durationS / HOUR,
      seed: hashSeed(r.pubkey),
      rugIntensityPerYear: sm.rug.perYear,
      cohortSigmaPrior: EVAL.useCohortSigmaPrior ? sm.rug.cohortSigma ?? undefined : undefined,
      historyDays: sm.hw.historyDays,
    });

  const sims = new Map<string, LoanSim>();
  const simSkip = new Map<string, string>();
  const simSkips: Record<string, number> = {};
  for (const [idx, r] of priced.entries()) {
    if (idx % 1000 === 0) log('simulating', { done: idx, of: priced.length });
    const why = (w: string): void => {
      simSkip.set(r.pubkey, w);
      simSkips[w] = (simSkips[w] ?? 0) + 1;
    };
    const hw = historyWindow(series.get(r.mint as string) as CandleSeries, r.createdAt);
    if (!hw) {
      why('insufficientHistory');
      continue;
    }
    if (r.apy > MODEL_CONFIG.limits.maxApy) {
      why('apyAboveModelMax');
      continue;
    }
    const rug = await getRugIntensity({ mint: r.mint as string, asOf: r.createdAt, backtest: true });
    let sim;
    try {
      sim = scenariosFor(r, { hw, rug });
    } catch {
      why('fhsFailed');
      continue;
    }
    const sm: LoanSim = { hw, rug, haircut: EVAL.haircutByBand[rug.band], method: sim.info.method, sigmaPost: sim.info.sigmaPost, rugMaxJumpCount: sim.info.rugMaxJumpCount };
    sims.set(r.pubkey, sm);
    let growth: ReturnType<typeof toGrowth> | null = null;
    allFits.forEach((f, i) => {
      if (!calKeys[i].has(r.pubkey)) return;
      growth ??= toGrowth(sim.scenarios);
      const rule = makeDefaultRule(f.behaviour, { principalUsd: r.principalUsd, days: r.days });
      const pd = lossMoments(growth, r.ltvAtOpen as number, r.apy, r.days, recoveryFactor(sm.haircut), rule).pd;
      calRows[i].push({ pd, principalUsd: r.principalUsd, days: r.days, liquidityBand: rug.band, defaulted: r.defaulted });
    });
  }
  allFits.forEach((f, i) => {
    f.calibration = calRows[i].some((x) => x.defaulted) ? fitCalibration(calRows[i]) : null;
  });
  log('fits done', { origins: allFits.length });

  const toScore = priced.filter((r) => (r.createdAt >= rollingStart && r.createdAt < rollingEnd) || r.createdAt >= fixedOrigin);
  const skipped: Record<string, number> = {};
  const skip = (why: string): void => {
    skipped[why] = (skipped[why] ?? 0) + 1;
  };
  const diag = { fhsMethod: {} as Record<string, number>, barHours: {} as Record<string, number>, cohorts: {} as Record<string, number>, tierUnknownLoans: 0, rugPerYear: [] as number[] };
  const rolling: Pred[] = [];
  const fixed: Pred[] = [];

  for (const [idx, r] of toScore.entries()) {
    if (idx % 500 === 0) log('scoring', { done: idx, of: toScore.length });
    const sm = sims.get(r.pubkey);
    if (!sm) {
      skip(simSkip.get(r.pubkey) ?? 'notSimulated');
      continue;
    }
    const { hw, rug, haircut } = sm;
    const sim = scenariosFor(r, sm);
    if (hw.daily.length < 2 || hw.sigmaSample === null) {
      skip('noBaselineVol');
      continue;
    }
    if (r.defaulted && r.priceAtClaim === null) {
      skip('noClaimPrice');
      continue;
    }
    diag.fhsMethod[sm.method] = (diag.fhsMethod[sm.method] ?? 0) + 1;
    diag.barHours[hw.barHours] = (diag.barHours[hw.barHours] ?? 0) + 1;
    diag.cohorts[rug.cohort] = (diag.cohorts[rug.cohort] ?? 0) + 1;
    diag.rugPerYear.push(rug.perYear);

    const tierLive = tiers.get(r.mint as string) ?? null;
    if (tierLive === null) diag.tierUnknownLoans++;
    const tier: Tier = tierLive ?? 'Tier3';
    const ob = offerbookRecommendation({ dailyLogReturns: hw.daily, tier, days: r.days, riskFreePct: EVAL.hurdleApy * 100 });
    const obPd = offerbookLoanPd(ob.sigma, r.ltvAtOpen as number, r.apy, r.days);
    const recovery = r.defaulted ? recoveryFactor(haircut) * r.collTokens * (r.priceAtClaim as number) : 0;
    const realizedLossUsd = r.defaulted ? Math.max(0, r.principalUsd - recovery) : 0;
    const policy: PolicyRow = {
      cluster: r.borrower,
      principalUsd: r.principalUsd,
      interestUsd: r.interestUsd,
      days: r.days,
      hurdleApy: EVAL.hurdleApy,
      defaulted: r.defaulted,
      recoveryUsd: recovery,
    };
    const ltv = r.ltvAtOpen as number;

    const predFor = (fit: OriginFit): Pred => {
      const rule = makeDefaultRule(fit.behaviour, { principalUsd: r.principalUsd, days: r.days });
      const base = { termReturns: sim.scenarios, ltv, apy: r.apy, days: r.days, haircut, hurdleApy: EVAL.hurdleApy, sigmaAnnual: hw.sigmaSample as number };
      const res = priceLoan({ ...base, behaviour: rule });
      const pdCal = fit.calibration
        ? applyCalibration(fit.calibration.coef, { pd: res.pd, principalUsd: r.principalUsd, days: r.days, liquidityBand: rug.band })
        : res.pd;
      const resCal = priceLoan({ ...base, behaviour: scaledRule(rule, res.pd > 0 ? pdCal / res.pd : 1) });
      return {
        cluster: r.borrower,
        y: r.defaulted ? 1 : 0,
        p: {
          underwriter: res.pd,
          underwriterCal: pdCal,
          baseRate: fit.baseRate,
          ltvOnly: ltvOnlyPredict(fit, ltv),
          gaussianA: res.gaussian.pd,
          offerbook: obPd,
          fhsRuthless: res.pdRuthless,
        },
        ltv,
        tierCap: ob.ltv,
        principalUsd: r.principalUsd,
        elUsd: res.el * r.principalUsd,
        elUsdCal: resCal.el * r.principalUsd,
        realizedLossUsd,
        policy,
        uwDecline: shouldDecline(res, ltv, r.apy),
        uwCalDecline: shouldDecline(resCal, ltv, r.apy),
        declineReason: declineReason(res, ltv, r.apy),
        declineReasonCal: declineReason(resCal, ltv, r.apy),
        obDecline: offerbookDeclines(ob, ltv, r.apy),
        month: monthOf(r.createdAt),
        mint: r.mint as string,
        cohort: rug.cohort,
        sigmaPost: sm.sigmaPost,
      };
    };

    if (r.createdAt >= rollingStart && r.createdAt < rollingEnd) rolling.push(predFor(fits.get(monthOf(r.createdAt)) as OriginFit));
    if (r.createdAt >= fixedOrigin) fixed.push(predFor(fixedFit));
  }
  log('scored', { rolling: rolling.length, fixed: fixed.length, skipped });

  await writeLoanPrices(tokenRows);

  const count = (pred: (r: LoanRow) => boolean) => {
    const sel = rows.filter(pred);
    return { loans: sel.length, defaults: sel.filter((r) => r.defaulted).length, active: sel.filter((r) => r.outcome === 'active').length };
  };
  const coverTable = EVAL.coverBins.map((lo, i) => {
    const hi = EVAL.coverBins[i + 1] ?? Infinity;
    const sel = priced.filter((r) => r.cover !== null && r.cover >= lo && r.cover < hi);
    const d = sel.filter((r) => r.defaulted).length;
    return { lo, hi: Number.isFinite(hi) ? hi : null, loans: sel.length, defaults: d, rate: wilson(d, sel.length) };
  });
  const rpAll = relatedPartyFlags(priced);
  const rugs = [...diag.rugPerYear].sort((a, b) => a - b);
  const q = (p: number): number => (rugs.length ? rugs[Math.min(rugs.length - 1, Math.floor(p * rugs.length))] : NaN);
  const key1 = await getKeyUsage(0).catch(() => null);
  const rollingEval = evaluate(rolling);
  const fixedEval = evaluate(fixed);

  const report = {
    kind: 'backtest',
    mode: opts.mode,
    label: opts.mode === 'final' ? 'Pre-registered final run' : 'DRY RUN: development only, not pre-registered, never attested',
    model: MODEL_VERSION,
    configSha256: cfgHash,
    evalPlanSha256: pHash,
    generatedAt: new Date().toISOString(),
    snapshot: { at: sv.lastRunAt, loanSlot: sv.loanSlot ?? null },
    data: {
      loans: rows.length,
      byCategory: Object.fromEntries(
        (['headline', 'unobservable', 'unresolved', 'extended', 'partialRepay', 'leverage', 'nft', 'nonStablePrincipal'] as LoanCategory[]).map((c) => [
          c,
          count((r) => r.category === c),
        ])
      ),
      headlinePriced: { loans: priced.length, defaults: priced.filter((r) => r.defaulted).length },
      headlineUnpriced: headline.length - priced.length,
      headlineUnpricedCreatedBeforeMay: headline.filter((r) => r.ltvAtOpen === null && r.createdAt < MAY_2026).length,
      openPriceSource: Object.fromEntries(['pool', 'token'].map((k) => [k, priced.filter((r) => r.priceSource?.startsWith(`coingecko:${k}:`)).length])),
      splicedMints: [...series.values()].filter((x) => x.spliced).length,
      scored: { candidates: toScore.length, skipped, rolling: rolling.length, fixed: fixed.length },
      historyMints: { requested: mints.length, ok: series.size, failed: histErrors.length, errors: [...histErrors].sort((a, b) => (a.mint < b.mint ? -1 : 1)).slice(0, 20) },
      relatedPartyAtSnapshot: { flagged: rpAll.flags.filter(Boolean).length, repeatPair: rpAll.repeatPair, deepItmRepeat: rpAll.deepItmRepeat },
      rationalSetAtSnapshot: (({ keep, ...c }) => ({ kept: keep.filter(Boolean).length, ...c }))(rationalDefaultMask(priced)),
      simulated: { loans: sims.size, skipped: simSkips },
      coverAtExpiry: coverTable,
    },
    rug: {
      universe: rugSummary,
      cohortTableAtSnapshot: await cohortTable(Math.floor(snapshot / DAY) * DAY),
      perYearAcrossScoredLoans: { p50: q(0.5), p90: q(0.9), max: rugs[rugs.length - 1] ?? null },
    },
    hypotheses: { primary: testHypotheses(rolling, rollingEval), secondaryFixedSplit: testHypotheses(fixed, fixedEval)?.map(({ verdict: _v, ...h }) => h) ?? null },
    rolling: { origins: EVAL.rollingMonths.map((m) => fits.get(m)), ...rollingEval, policy: policyStudy(rolling, 'raw'), policyCal: policyStudy(rolling, 'cal') },
    fixed: { origin: fixedFit, ...fixedEval, policy: policyStudy(fixed, 'raw'), policyCal: policyStudy(fixed, 'cal') },
    liveModel: {
      label: 'Refit at the snapshot on all observable headline loans; apply applyCalibration(coef, { pd, principalUsd, days, liquidityBand }) to the raw PD computed with this behaviour',
      origin: new Date(snapshot * 1000).toISOString(),
      nTrain: liveFit.nTrain,
      nBehaviour: liveFit.nBehaviour,
      behaviour: liveFit.behaviour,
      calibration: liveFit.calibration,
      calibrationConfig: MODEL_CONFIG.calibration,
    },
    diagnostics: { fhsMethod: diag.fhsMethod, barHours: diag.barHours, cohorts: diag.cohorts, tierUnknownLoans: diag.tierUnknownLoans },
    pinnedPools: { file: PINNED_POOLS_FILE, sha256AtPlan: plan.pointInTime.pinnedHistoryPools.sha256, sha256AtEnd: pinnedPoolsSha() },
    credits: {
      liveCoingeckoCalls: liveCallCount() - calls0,
      remainingBefore: key0?.remaining ?? null,
      remainingAfter: key1?.remaining ?? null,
    },
    runtimeSec: (Date.now() - t0) / 1000,
  };
  const safe = jsonSafe(report) as Record<string, unknown>;
  const json = canonicalJson(safe);
  return { report: safe, resultsSha256: sha256Hex(json), json };
};

/** Point-in-time open/expiry prices onto ObLoan (deterministic, written in every mode). */
const writeLoanPrices = async (rows: LoanRow[]): Promise<void> => {
  const w = rows.filter((r) => r.priceAtOpen !== null);
  for (let i = 0; i < w.length; i += 1000) {
    const c = w.slice(i, i + 1000);
    await prismaQuery.$executeRaw`
      UPDATE "ObLoan" AS l SET "priceAtOpen" = u.po, "ltvAtOpen" = u.ltv, "priceAtExpiry" = u.pe, "priceSource" = u.src
      FROM unnest(${c.map((r) => r.pubkey)}::text[], ${c.map((r) => r.priceAtOpen)}::float8[], ${c.map((r) => r.ltvAtOpen)}::float8[],
                  ${c.map((r) => r.priceAtExpiry)}::float8[], ${c.map((r) => r.priceSource)}::text[]) AS u(pk, po, ltv, pe, src)
      WHERE l."pubkey" = u.pk`;
  }
};
