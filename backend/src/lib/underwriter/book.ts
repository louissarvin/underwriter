import { assertCreditFloor, CreditFloorError } from '../coingecko/client.ts';
import { FixtureMissingError } from '../coingecko/fixtures.ts';
import { ProvenanceCollector, type Provenance } from '../coingecko/provenance.ts';
import { isFrozenClock, nowDate } from '../clock.ts';
import { getLivePrices, type LivePrice } from '../market/livePrices.ts';
import { getAggregatedPrices, maxDeviationPct, PRICE_CHECK_RULE } from '../market/priceCheck.ts';
import { jupLendFor, JUP_LEND_LABEL, type JupLendBenchmark } from '../jupiter/lendVaults.ts';
import { briefOf, getLiveRisk, LIVE_LABEL, LIVE_REUSE_MS, liveRiskAgeMs, peekLiveRisk, type LiveGate, type LiveRisk, type LiveRiskBrief } from '../market/liveRisk.ts';
import { makeDefaultRule } from '../model/behaviour.ts';
import { configHash, MODEL_CONFIG, MODEL_VERSION } from '../model/config.ts';
import { lossMoments, recoveryFactor, solveBreakEvenApy, solveMaxLtv } from '../model/pricing.ts';
import { copyTerms, newOfferUrl, offerTakeUrl } from '../offerbook/links.ts';
import { snapshotOpenOffers, snapshotSource, type DataSource } from '../offerbook/offerSource.ts';
import { replaySnapshot } from '../offerbook/snapshot.ts';
import { getOpenOffers, STABLE_MINTS, type OpenOfferView } from '../offerbook/stats.ts';
import { readOfferbookAsOf } from '../offerbook/sync.ts';
import { inBackground, JupiterBusyError } from '../jupiter/client.ts';
import { sleep } from '../../utils/miscUtils.ts';
import { ATTRIBUTION, calibrationInfo, curveAgeMs, getHaircut, getMintContext, mintContextAgeMs, MODEL_LABEL, ModelWarmingError, peekMintContext, rateCardFor, cardPrincipalBucket, rugModelState, termSim, warmUniverseFor, type MintContext } from './engine.ts';
import { loadFeeProfiles, offerFeeTag, type FeeTag } from './feeTag.ts';
import { mapLimit, TIMED_OUT, within } from './limits.ts';
import { calibratedPd, loadLiveModel, type LiveModel } from './liveModel.ts';
import { countVerdicts, verdictFor, type PriceVerdict, type RiskFlag, type Verdict } from './verdict.ts';

const CONTEXT_MAX_AGE_MS = 2 * 3600_000; // vol and overlays move slowly; LTV uses a 30 s live price
// Past the fresh limits a mint keeps being priced from its cached context and curve, up to this age, while one re-warm runs
const SERVE_MAX_AGE_MS = 3 * 3600_000;
const WARM_CONCURRENCY = 3;
const CREDITS_PER_COLD_MINT = 12;
// A page answers within this; mints still warming show as pending and fill on later requests (boot warm-up does the rest)
const DEFAULT_DEADLINE_MS = Math.max(1_000, Number(process.env.BOOK_REQUEST_DEADLINE_MS) || 8_000);
const DEFAULT_MAX_COLD_MINTS = 25; // per request; later requests warm the rest
// Page live overlay for mints the warm workers have not covered yet; the round keeps loading and the next request has it
const LIVE_DEADLINE_MS = 2_000;
const PRICE_CHECK_TIMEOUT_MS = 4_000;
// Jupiter Lend vaults are cached 5 min; a refresh queues for a Jupiter slot, so the page stops waiting after this
const JUP_LEND_TIMEOUT_MS = 3_000; // the deviation column is optional; a slow upstream must not hold the page
const EPS_ANNUAL = MODEL_CONFIG.pricing.epsAnnual;
// Replay (and fill, which records for it) warms every mint and waits, so no result depends on request order
const REPLAY = isFrozenClock();
const NOT_RECORDED = 'Not in the recorded data set (FIXTURES=1)';

export interface BookRow {
  offer: string;
  side: 'lend' | 'borrow';
  creator: string;
  collateralMint: string;
  symbol: string | null;
  principalMint: string | null;
  principalUi: number;
  remainingUi: number;
  principalUsd: number | null;
  collateralUi: number;
  collateralUsd: number | null;
  priceUsd: number | null;
  termDays: number;
  apy: number;
  impliedLtv: number | null;
  expiresAt: string;
  allowExtend: boolean;
  status: 'priced' | 'pending' | 'error';
  breakEvenApy: number | null;
  edge: number | null;
  maxLtv: number | null;
  pd: number | null;
  pdCalibrated: number | null;
  pdRuthless: number | null;
  expectedLoss: number | null;
  expectedLossAnnual: number | null;
  /** USD still takeable: principalUsd scaled by remainingUi / principalUi. */
  remainingPrincipalUsd: number | null;
  /** remainingPrincipalUsd x edge x termDays / 365: interest above break-even (which already covers expected loss and the hurdle). */
  expectedProfitUsd: number | null;
  /** remainingPrincipalUsd x expectedLoss (the term's expected loss rate). */
  expectedLossUsd: number | null;
  haircut: number | null;
  haircutBasis: string | null;
  verdict: Verdict | null;
  /** Price-only verdict; differs from verdict when the offer is over_limit. */
  priceVerdict: PriceVerdict | null;
  riskFlags: RiskFlag[];
  /** Live gate for the collateral (current only, not a model input); null while it loads. */
  live: LiveRiskBrief | null;
  /** Creator has an admin-set fee profile (null: unknown); pricing still assumes global fees. */
  feeProfile: boolean | null;
  feeProfileReason: string | null;
  /** Fee rates for this offer if taken now; the taker's side assumes Config. */
  feeRates: FeeTag['feeRates'];
  reasons: string[];
  deepLink: string;
  /** Break-even terms at min(LTV, max LTV), for posting your own offer. */
  copyTerms: string | null;
  error: string | null;
  /**
   * Live only: max deviation in percent among Coingecko's aggregated price, the best non-suspect pool price and the
   * row's on-chain price; null without the aggregated price. Filled for the returned page.
   */
  priceDeviationPct?: number | null;
}

export interface BookResult {
  label: string;
  modelVersion: string;
  configHash: string;
  asOf: string;
  side: 'lend' | 'borrow';
  /** Where the offer list came from; snapshot when the synced DB was unreachable. */
  offersSource: DataSource;
  /** Book-level caveats, e.g. offers left out because their funding could not be checked. */
  warnings: string[];
  counts: {
    open: number;
    funded: number;
    /** Open offers whose funding check failed at the last sync; not scored. */
    fundingUnknown: number;
    scored: number;
    priced: number;
    pending: number;
    errors: number;
    /** Rows left after the verdict, mint and search filters (equals page.total). */
    filtered: number;
    skipped: Record<string, number>;
    /** Over priced rows (all scored offers, before filters and paging). */
    verdicts: Record<Verdict, number>;
    /** Over the returned page only (see liveGatesScope); rows whose live overlay is still loading count as unknown. */
    liveGates: Record<LiveGate | 'unknown', number>;
    /** Always 'page': liveGates counts the liveGatesRows returned rows, not the book. */
    liveGatesScope?: 'page';
    liveGatesRows?: number;
    /** Over every scored row, from live overlays already cached (no fetch); rows without one count as unknown. */
    liveGatesBook?: Record<LiveGate | 'unknown', number>;
    /** Returned rows whose creator has an admin-set fee profile. */
    feeProfile: number;
    /** Returned rows whose priceDeviationPct is above PRICE_CHECK_RULE.flagPct. */
    priceDeviationFlags?: number;
  };
  page: PageInfo;
  /** Why priceDeviationPct is null on every row (replay without a recording, budget floor, upstream down). */
  priceCheckNote?: string | null;
  rows: BookRow[];
  mints: Record<
    string,
    {
      symbol: string | null;
      contextAsOf: string | null;
      sigmaAnnual: number | null;
      rugPerYear: number | null;
      rugCohort: string | null;
      hurdleApy: number | null;
      /** External benchmark for a liquidating loan (Jupiter Lend Borrow); null when no USDC vault exists. */
      jupLend: JupLendBenchmark | null;
      live: (LiveRiskBrief & { exitLiquidityUsd: number | null; lockedShare: number | null; classHint: string | null }) | null;
    }
  >;
  liveLabel: string;
  jupLendLabel: string;
  calibration: ReturnType<typeof calibrationInfo>;
  /** Only with include=provenance; it is about a third of the payload. */
  provenance?: Provenance[];
  attribution: typeof ATTRIBUTION;
}

const log = (level: 'info' | 'warn', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'book', msg, ...extra, ts: new Date().toISOString() });
  if (level === 'warn') console.warn(line);
  else console.log(line);
};
const errMsg = (err: unknown): string => (err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200));

const ui = (amount: string, dec: number): number => Number(amount) / 10 ** dec;
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// Mint -> anchor size (USD) of its cached book curve, set once context + curve are warm
const ready = new Map<string, { anchor: number; at: number }>();

/** The haircut curve anchor /book priced this mint on, so /offer reads the same curve; undefined until warm. */
export const bookAnchorFor = (mint: string): number | undefined => ready.get(mint)?.anchor;
const failed = new Map<string, { err: string; at: number }>();
const warming = new Map<string, Promise<WarmOutcome>>();
const FAIL_RETRY_MS = 10 * 60_000;
const READY_MAX_AGE_MS = 55 * 60_000; // re-warm after this; rows price on the cached curve, never quoting Jupiter inline
// A re-warm re-quotes curves older than this, so the mint comes back fresh for a while instead of at its limit
const REWARM_CURVE_MAX_AGE_MS = 45 * 60_000;

export type MintFreshness = 'fresh' | 'stale' | 'cold';

/**
 * Pure: fresh mints price as is; stale ones price from the cached context and curve while one re-warm runs; cold ones
 * wait for a warm. Replay never ages: its data is recorded, so the first warm stays valid for the life of the process.
 */
export const mintFreshness = (s: { readyAgeMs: number | null; contextAgeMs: number | null; replay: boolean }): MintFreshness => {
  if (s.readyAgeMs === null || s.contextAgeMs === null) return 'cold';
  if (s.replay) return 'fresh';
  if (s.readyAgeMs < READY_MAX_AGE_MS && s.contextAgeMs < CONTEXT_MAX_AGE_MS) return 'fresh';
  return s.readyAgeMs < SERVE_MAX_AGE_MS && s.contextAgeMs < SERVE_MAX_AGE_MS ? 'stale' : 'cold';
};

export type WarmOutcome = 'ready' | 'failed' | 'budget' | 'busy';

interface WarmOpts {
  /** Rebuild the context when older than this (keep-warm passes refresh before the 2 h book limit). */
  contextMaxAgeMs?: number;
  /** Re-quote the curve when older than this. */
  maxCurveAgeMs?: number;
}

const warmMint = (mint: string, anchor: number, opts: WarmOpts = {}): Promise<WarmOutcome> => {
  const pending = warming.get(mint);
  if (pending) return pending;
  const ctxAge = opts.contextMaxAgeMs ?? CONTEXT_MAX_AGE_MS;
  // Background lane: a warm-up never makes a page request wait behind its Jupiter quotes
  const p = inBackground(async (): Promise<WarmOutcome> => {
    try {
      // A rebuild spends credits whether the context is missing or only older than ctxAge
      if (!peekMintContext(mint, ctxAge)) await assertCreditFloor(CREDITS_PER_COLD_MINT);
      const ctx = await getMintContext(mint, { maxAgeMs: ctxAge });
      await getHaircut(ctx, anchor, { anchorUsd: anchor, maxCurveAgeMs: opts.maxCurveAgeMs ?? (REPLAY ? Infinity : REWARM_CURVE_MAX_AGE_MS) });
      // Age the entry by the curve's real age, so a cached curve never reads as fresher than it is
      ready.set(mint, { anchor, at: Date.now() - (curveAgeMs(mint, anchor) ?? 0) });
      failed.delete(mint);
      return 'ready';
    } catch (err) {
      // Not a failure of this mint: rows stay pending until the cohort model has a universe
      if (err instanceof ModelWarmingError) return 'busy';
      failed.set(mint, { err: err instanceof CreditFloorError ? 'Market data budget exhausted' : err instanceof FixtureMissingError ? NOT_RECORDED : errMsg(err), at: Date.now() });
      log('warn', 'mint warm failed', { mint, err: errMsg(err) });
      return err instanceof CreditFloorError ? 'budget' : err instanceof JupiterBusyError ? 'busy' : 'failed';
    }
  }).finally(() => warming.delete(mint));
  warming.set(mint, p);
  return p;
};

const freshnessOf = (mint: string): MintFreshness => {
  const r = ready.get(mint);
  return mintFreshness({ readyAgeMs: r ? Date.now() - r.at : null, contextAgeMs: mintContextAgeMs(mint), replay: REPLAY });
};
const isReady = (mint: string): boolean => freshnessOf(mint) === 'fresh';
const isServable = (mint: string): boolean => freshnessOf(mint) !== 'cold';
/** The cached context a servable mint prices from, whatever its age. */
const servedContext = (mint: string): MintContext | undefined => (isServable(mint) ? peekMintContext(mint, Infinity) : undefined);

interface Sized {
  o: OpenOfferView;
  mint: string;
  principalUi: number;
  remainingUi: number;
  collateralUi: number;
  principalPrice: number | null;
  price: number | null;
}

const baseRow = (s: Sized, ctx: MintContext | undefined): BookRow => {
  const { o } = s;
  const principalUsd = s.principalPrice === null ? null : s.principalUi * s.principalPrice;
  const collateralUsd = s.price === null ? null : s.collateralUi * s.price;
  const impliedLtv = principalUsd !== null && collateralUsd ? principalUsd / collateralUsd : null;
  return {
    offer: o.pubkey,
    side: o.side,
    creator: o.creator,
    collateralMint: s.mint,
    symbol: ctx?.symbol ?? null,
    principalMint: o.principalMint,
    principalUi: s.principalUi,
    remainingUi: s.remainingUi,
    principalUsd,
    collateralUi: s.collateralUi,
    collateralUsd,
    priceUsd: s.price,
    termDays: o.durationS / 86_400,
    apy: o.apyBps / 10_000,
    impliedLtv,
    expiresAt: o.expiredAt,
    allowExtend: o.allowExtend,
    status: 'pending',
    breakEvenApy: null,
    edge: null,
    maxLtv: null,
    pd: null,
    pdCalibrated: null,
    pdRuthless: null,
    expectedLoss: null,
    expectedLossAnnual: null,
    remainingPrincipalUsd: principalUsd === null ? null : principalUsd * (s.principalUi > 0 ? s.remainingUi / s.principalUi : 1),
    expectedProfitUsd: null,
    expectedLossUsd: null,
    haircut: null,
    haircutBasis: null,
    verdict: null,
    priceVerdict: null,
    riskFlags: [],
    live: null,
    feeProfile: null,
    feeProfileReason: null,
    feeRates: null,
    reasons: [],
    deepLink: o.side === 'lend' ? offerTakeUrl(o.pubkey) : newOfferUrl('lend', s.mint),
    copyTerms: null,
    error: null,
  };
};

/** Prices one offer against the warm context; pure CPU (the haircut curve is cached). */
const priceRow = async (s: Sized, ctx: MintContext, lm: LiveModel): Promise<BookRow> => {
  const row = baseRow(s, ctx);
  if (row.impliedLtv === null || row.principalUsd === null || row.collateralUsd === null) {
    return { ...row, status: 'error', error: 'No live price for collateral or principal' };
  }
  const days = row.termDays;
  const remainingShare = s.principalUi > 0 ? s.remainingUi / s.principalUi : 1;
  const sizeUsd = Math.max(1, row.collateralUsd * remainingShare);
  // The warm step cached this curve; a stale one is served rather than re-quoted on the request path
  const haircut = await getHaircut(ctx, sizeUsd, { anchorUsd: ready.get(s.mint)?.anchor, maxCurveAgeMs: REPLAY ? Infinity : SERVE_MAX_AGE_MS });
  const sim = termSim(ctx, days);
  const sizePrincipalUsd = Math.max(1, s.remainingUi * (s.principalPrice as number));
  const rule = makeDefaultRule(lm.behaviour, { principalUsd: sizePrincipalUsd, days });
  const k = recoveryFactor(haircut.haircut);
  const ltv = row.impliedLtv;
  const apy = row.apy;
  const tau = days / 365;
  const m = lossMoments(sim.growth, ltv, apy, days, k, rule);
  const breakEvenApy = solveBreakEvenApy(sim.growth, ltv, days, k, rule, ctx.hurdle.apy);
  const maxLtv = solveMaxLtv(sim.growth, apy, days, k, rule, EPS_ANNUAL * tau);
  const v = verdictFor({ apy, breakEvenApy, ltv, maxLtv, lossTargetAnnual: EPS_ANNUAL });

  let terms: string | null = null;
  if (maxLtv !== null) {
    const ltvS = Math.min(ltv, maxLtv);
    const apyS = ltvS === ltv ? breakEvenApy : solveBreakEvenApy(sim.growth, ltvS, days, k, rule, ctx.hurdle.apy);
    if (apyS !== null) terms = copyTerms({ apyPct: Math.ceil(apyS * 10_000) / 100, ltvPct: Math.floor(ltvS * 1000) / 10, termDays: days });
  }
  return {
    ...row,
    status: 'priced',
    breakEvenApy,
    edge: v.edge,
    maxLtv,
    pd: m.pd,
    pdCalibrated: calibratedPd(lm, { pd: m.pd, principalUsd: sizePrincipalUsd, days, liquidityBand: ctx.rug.band }),
    pdRuthless: m.pdRuthless,
    expectedLoss: m.el,
    expectedLossAnnual: m.el / tau,
    ...rowDollars(row.remainingPrincipalUsd, v.edge, m.el, days),
    haircut: haircut.haircut,
    haircutBasis: haircut.basis,
    verdict: v.verdict,
    priceVerdict: v.priceVerdict,
    riskFlags: v.riskFlags,
    reasons: v.reasons,
    copyTerms: terms,
  };
};

const cents = (usd: number): number => Math.round(usd * 100) / 100;

/** Dollar view of a priced row: profit above break-even over the term, and expected loss, on the remaining principal. */
export const rowDollars = (remainingUsd: number | null, edge: number | null, expectedLoss: number, days: number): Pick<BookRow, 'expectedProfitUsd' | 'expectedLossUsd'> => ({
  expectedProfitUsd: remainingUsd === null || edge === null ? null : cents((remainingUsd * edge * days) / 365),
  expectedLossUsd: remainingUsd === null ? null : cents(remainingUsd * expectedLoss),
});

export const BOOK_SORTS = ['edge_desc', 'edge_asc', 'profit_desc', 'size_desc'] as const;
export type BookSort = (typeof BOOK_SORTS)[number];

// NaN marks rows that sort last whatever the direction
const sortKey: Record<BookSort, (r: BookRow) => number> = {
  edge_desc: (r) => (r.status !== 'priced' ? NaN : (r.edge ?? -Infinity)),
  edge_asc: (r) => (r.status !== 'priced' ? NaN : (r.edge ?? -Infinity)),
  profit_desc: (r) => (r.status !== 'priced' ? NaN : (r.expectedProfitUsd ?? -Infinity)),
  size_desc: (r) => r.remainingPrincipalUsd ?? NaN,
};

/** Unkeyed rows (unpriced, or unsized for size_desc) last; ties break on the offer pubkey so pages never shuffle between calls. */
export const sortRows = (rows: BookRow[], sort: BookSort): BookRow[] => {
  const dir = sort === 'edge_asc' ? 1 : -1;
  const key = sortKey[sort];
  const tie = (a: BookRow, b: BookRow): number => (a.offer < b.offer ? -1 : a.offer > b.offer ? 1 : 0);
  return [...rows].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (Number.isNaN(ka) !== Number.isNaN(kb)) return Number.isNaN(ka) ? 1 : -1;
    if (Number.isNaN(ka) || ka === kb) return tie(a, b);
    return ka < kb ? -dir : dir;
  });
};

export interface BookFilter {
  verdict?: Verdict[];
  q?: string;
}

/** Verdict and search filters; no verdict list keeps every row, including pending and errored ones. */
export const filterRows = (rows: BookRow[], f: BookFilter): BookRow[] => {
  const verdicts = f.verdict?.length ? new Set<Verdict>(f.verdict) : null;
  const q = f.q?.trim().toLowerCase() ?? '';
  return rows.filter((r) => {
    if (verdicts && (!r.verdict || !verdicts.has(r.verdict))) return false;
    if (q && !(r.symbol ?? '').toLowerCase().includes(q) && !r.collateralMint.toLowerCase().startsWith(q)) return false;
    return true;
  });
};

export interface PageInfo {
  offset: number;
  limit: number;
  total: number;
  nextOffset: number | null;
  /** When these rows were scored. */
  snapshotAt: string;
  /** True when served past the 30 s TTL while a background re-score runs; snapshotAt says how old. */
  stale?: boolean;
}

export const pageOf = <T>(rows: T[], offset: number, limit: number, snapshotAt: string): { rows: T[]; page: PageInfo } => ({
  rows: rows.slice(offset, offset + limit),
  page: { offset, limit, total: rows.length, nextOffset: offset + limit < rows.length ? offset + limit : null, snapshotAt },
});

export const countGates = (rows: Pick<BookRow, 'live'>[]): BookResult['counts']['liveGates'] => {
  const c = { clean: 0, partial: 0, caution: 0, block: 0, unknown: 0 };
  for (const r of rows) c[r.live?.gate ?? 'unknown']++;
  return c;
};

/** Live overlay for the warm mints in `rows`, bounded by a deadline; a slow round finishes in the background and fills the cache. */
// Book rows, gate counts and the gate filter accept a cached live round up to this old; the warm workers refresh any
// book mint whose round is older than LIVE_GATE_REFRESH_MS, so in steady state every scored collateral has one
export const LIVE_GATE_STALE_MS = LIVE_REUSE_MS;
const LIVE_GATE_REFRESH_MS = 45 * 60_000;
const LIVE_GATE_CHUNK = 25;

/** Cached live gate for a mint (stale tolerant), with its age; null when no round is cached. */
export const cachedLiveBrief = (mint: string): LiveRiskBrief | null => {
  const lr = peekLiveRisk(mint, LIVE_GATE_STALE_MS);
  if (!lr) return null;
  const age = liveRiskAgeMs(mint);
  return { ...(briefOf(lr) as LiveRiskBrief), ...(age !== null ? { ageSec: Math.round(age / 1000) } : {}) };
};

export type GateFilter = LiveGate | 'unknown';

/** Live gate of a row for the gate filter: priced rows read the cached round; anything else is unknown. */
export const rowGate = (r: Pick<BookRow, 'status' | 'collateralMint'>, brief: (mint: string) => LiveRiskBrief | null = cachedLiveBrief): GateFilter =>
  r.status === 'priced' ? (brief(r.collateralMint)?.gate ?? 'unknown') : 'unknown';

/**
 * Live gate for every scored collateral, so the book can show clean offers without a live call per page. Refreshes mints
 * whose cached round is older than LIVE_GATE_REFRESH_MS (the loan watch keeps active-loan mints fresh), in chunks, in
 * the Jupiter background lane; getLiveRisk checks the credit floor.
 */
export const warmLiveGates = async (opts: { shouldStop?: () => boolean } = {}): Promise<{ mints: number; refreshed: number; known: number }> => {
  const { mints } = await prepareBook({});
  const all = [...new Set(mints.map((m) => m.mint))];
  const due = all.filter((m) => {
    const age = liveRiskAgeMs(m);
    return peekMintContext(m, CONTEXT_MAX_AGE_MS) && (age === null || age > LIVE_GATE_REFRESH_MS);
  });
  let refreshed = 0;
  for (let i = 0; i < due.length && !opts.shouldStop?.(); i += LIVE_GATE_CHUNK) {
    const chunk = due.slice(i, i + LIVE_GATE_CHUNK);
    const pools: Record<string, MintContext['topPools']> = {};
    const cohorts: Record<string, string> = {};
    for (const m of chunk) {
      const ctx = peekMintContext(m, CONTEXT_MAX_AGE_MS) as MintContext;
      (pools[m] = ctx.topPools), (cohorts[m] = ctx.rug.cohort);
    }
    const got = await inBackground(() => getLiveRisk(chunk, { pools, cohorts, maxColdMints: LIVE_GATE_CHUNK })).catch((err) => {
      log('warn', 'live gate warm failed', { err: errMsg(err) });
      return {} as Record<string, LiveRisk>;
    });
    refreshed += Object.keys(got).length;
  }
  const known = all.filter((m) => peekLiveRisk(m, LIVE_GATE_STALE_MS)).length;
  log('info', 'live gates warmed', { mints: all.length, due: due.length, refreshed, known });
  return { mints: all.length, refreshed, known };
};

const CARD_FEATURED = 10;
const CARD_LARGEST = 20;

/** Offers whose rate cards keep-warm pre-computes: the largest generous clean-gate offers, then the largest overall. */
export const cardTargets = (rows: BookRow[], gateOf: (r: BookRow) => GateFilter = (r) => rowGate(r)): Array<{ mint: string; principalUsd: number }> => {
  const remainingUsd = (r: BookRow): number => (r.principalUsd ?? 0) * (r.principalUi > 0 ? r.remainingUi / r.principalUi : 1);
  const priced = rows.filter((r) => r.status === 'priced' && r.principalUsd !== null).sort((a, b) => remainingUsd(b) - remainingUsd(a) || (a.offer < b.offer ? -1 : 1));
  const featured = priced.filter((r) => r.verdict === 'generous' && gateOf(r) === 'clean').slice(0, CARD_FEATURED);
  const seen = new Set<string>();
  const out: Array<{ mint: string; principalUsd: number }> = [];
  for (const r of [...featured, ...priced.slice(0, CARD_LARGEST)]) {
    const principalUsd = cardPrincipalBucket(remainingUsd(r));
    const k = `${r.collateralMint}|${principalUsd}`;
    if (!seen.has(k)) seen.add(k), out.push({ mint: r.collateralMint, principalUsd });
  }
  return out;
};

/**
 * Pre-computes the rate cards the offer pages of featured and largest offers show, on the book's cached curves (no new
 * Jupiter quotes). Each card makes 5 Offerbook recommendation calls (polite, one at a time), so cards run in sequence.
 */
export const warmOfferCards = async (opts: { shouldStop?: () => boolean } = {}): Promise<{ targets: number; warmed: number }> => {
  const books = await Promise.all((['lend', 'borrow'] as const).map((side) => getScoredBook({ side })));
  const targets = cardTargets(books.flatMap((b) => b.rows)).filter((t) => isReady(t.mint));
  let warmed = 0;
  for (const t of targets) {
    if (opts.shouldStop?.()) break;
    await inBackground(() => rateCardFor(t.mint, t.principalUsd, { anchorUsd: bookAnchorFor(t.mint) }))
      .then(() => warmed++)
      .catch((err) => log('warn', 'rate card warm failed', { mint: t.mint, err: errMsg(err) }));
  }
  log('info', 'offer rate cards warmed', { targets: targets.length, warmed });
  return { targets: targets.length, warmed };
};

/** Live round per page mint: the cached one when recent enough, else one bounded getLiveRisk call for the rest. */
const liveOverlay = async (rows: BookRow[]): Promise<Record<string, LiveRisk>> => {
  const all = [...new Set(rows.filter((r) => r.status === 'priced').map((r) => r.collateralMint))];
  const cached: Record<string, LiveRisk> = {};
  for (const m of all) {
    const hit = REPLAY ? undefined : peekLiveRisk(m, LIVE_GATE_STALE_MS);
    if (hit) cached[m] = hit;
  }
  const mints = all.filter((m) => !cached[m]);
  if (!mints.length) return cached;
  const pools: Record<string, MintContext['topPools']> = {};
  const cohorts: Record<string, string> = {};
  for (const m of mints) {
    const ctx = peekMintContext(m, CONTEXT_MAX_AGE_MS);
    if (ctx) (pools[m] = ctx.topPools), (cohorts[m] = ctx.rug.cohort);
  }
  const p = getLiveRisk(mints, { pools, cohorts }).catch((err) => {
    log('warn', 'live overlay failed', { err: errMsg(err) });
    return {} as Record<string, LiveRisk>;
  });
  const fresh = await (REPLAY ? p : Promise.race([p, sleep(LIVE_DEADLINE_MS).then(() => ({}) as Record<string, LiveRisk>)]));
  return { ...cached, ...fresh };
};

/**
 * Scores open, unexpired, funded token offers. Each mint's context and haircut curve is warmed once (bounded
 * concurrency, credit floor checked); offers whose mint is not warm by the deadline come back as pending.
 */
export interface OpenOffersDeps {
  fromDb: typeof getOpenOffers;
  asOf: typeof readOfferbookAsOf;
  fromSnapshot: typeof snapshotOpenOffers;
  snapshotSource: () => DataSource;
}

const openOffersDeps: OpenOffersDeps = {
  fromDb: getOpenOffers,
  asOf: readOfferbookAsOf,
  fromSnapshot: snapshotOpenOffers,
  snapshotSource: () => snapshotSource(replaySnapshot(), true),
};

/** Open offers from the synced DB; the offline snapshot, labelled as such, when the DB read fails. */
export const loadOpenOffers = async (
  q: { side?: 'lend' | 'borrow'; mint?: string; limit: number },
  deps: OpenOffersDeps = openOffersDeps
): Promise<{ offers: OpenOfferView[]; source: DataSource }> => {
  try {
    const offers = await deps.fromDb(q);
    const asOf = await deps.asOf().catch(() => null);
    return { offers, source: { source: asOf?.source ?? 'rpc', asOf: asOf ? asOf.asOf.toISOString() : null, fallback: false, reason: null } };
  } catch (err) {
    log('warn', 'offer DB unavailable, using the offline snapshot', { err: errMsg(err) });
    try {
      const source = deps.snapshotSource();
      return { offers: deps.fromSnapshot(q), source: { ...source, reason: 'Offer database unavailable; offers come from the offline snapshot, not live chain state' } };
    } catch (snapErr) {
      log('warn', 'snapshot fallback failed', { err: errMsg(snapErr) });
      throw err;
    }
  }
};

interface PreparedBook {
  open: OpenOfferView[];
  source: DataSource;
  funded: OpenOfferView[];
  fundingUnknown: OpenOfferView[];
  skipped: Record<string, number>;
  sized: Sized[];
  /** Mint, its offers and the curve anchor (median offer collateral USD), busiest mint first. */
  mints: { mint: string; rows: Sized[]; anchor: number }[];
  prov: ProvenanceCollector;
}

/** Shared by scoring and warm-up: scoreable offers, live prices and per-mint warm anchors. */
const prepareBook = async (q: { side?: 'lend' | 'borrow'; mint?: string }): Promise<PreparedBook> => {
  const { offers: open, source } = await loadOpenOffers({ side: q.side, mint: q.mint, limit: 5000 });
  const skipped: Record<string, number> = {};
  const skip = (why: string): void => {
    skipped[why] = (skipped[why] ?? 0) + 1;
  };
  // Unknown funding (null) means the check failed at sync; say so instead of dropping offers silently
  const fundingUnknown = open.filter((o) => o.funded === null);
  for (let i = 0; i < fundingUnknown.length; i++) skip('funding_unknown');
  const funded = open.filter((o) => o.funded === true);
  const usable = funded.filter((o) => {
    if (o.collateralKind !== 'Token' || !o.collateralMint) return skip('nft_collateral'), false;
    if (o.collateralDec === null || o.principalDec === null) return skip('unknown_decimals'), false;
    if (o.durationS <= 0 || o.apyBps < 0) return skip('invalid_terms'), false;
    return true;
  });

  const mints = [...new Set(usable.map((o) => o.collateralMint as string))];
  const principalMints = [...new Set(usable.map((o) => o.principalMint).filter((m): m is string => !!m && !STABLE_MINTS.includes(m)))];
  const prov = new ProvenanceCollector();
  let prices: Record<string, LivePrice> = {};
  if (mints.length) {
    const live = await getLivePrices([...mints, ...principalMints]);
    prices = live.prices;
    prov.add(live.provenance);
  }

  const sized: Sized[] = usable.map((o) => {
    const mint = o.collateralMint as string;
    return {
      o,
      mint,
      principalUi: ui(o.principalAmt, o.principalDec as number),
      remainingUi: ui(o.remainingAmt, o.principalDec as number),
      collateralUi: ui(o.collateralAmt, o.collateralDec as number),
      principalPrice: o.principalMint && STABLE_MINTS.includes(o.principalMint) ? 1 : (prices[o.principalMint ?? '']?.priceUsd ?? null),
      price: prices[mint]?.priceUsd ?? null,
    };
  });

  // Busiest mints first, curve anchored at the mint's median offer collateral size
  const byMint = new Map<string, Sized[]>();
  for (const s of sized) byMint.set(s.mint, [...(byMint.get(s.mint) ?? []), s]);
  const mintList = [...byMint.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([mint, rows]) => {
      const sizes = rows.map((s) => (s.price ?? 0) * s.collateralUi).filter((x) => x > 0);
      return { mint, rows, anchor: sizes.length ? median(sizes) : 1000 };
    });
  return { open, source, funded, fundingUnknown, skipped, sized, mints: mintList, prov };
};

const recentlyFailed = (m: string): boolean => {
  const f = failed.get(m);
  return !!f && Date.now() - f.at < FAIL_RETRY_MS;
};

export interface BookWarmProgress {
  total: number;
  done: number;
  ready: number;
  failed: number;
  /** Stopped early: the Coingecko credit floor was reached. */
  budgetExhausted: boolean;
}

export interface WarmAllOpts extends WarmOpts {
  concurrency?: number;
  /** Re-warm ready mints whose curve is older than this; undefined warms only mints that are not ready. */
  refreshOlderThanMs?: number;
  /** Awaited before each mint, e.g. to leave Jupiter headroom for user requests. */
  beforeEach?: () => Promise<void>;
  onProgress?: (p: BookWarmProgress) => void;
  shouldStop?: () => boolean;
}

/** Warms every scoreable book mint (both sides) through the same warmMint path as scoreBook; stops at the credit floor. */
export const warmBookMints = async (opts: WarmAllOpts = {}): Promise<BookWarmProgress> => {
  const { mints } = await prepareBook({});
  const due = mints.filter(({ mint }) => {
    if (recentlyFailed(mint)) return false;
    const r = ready.get(mint);
    if (!isReady(mint) || !r) return true;
    if (opts.contextMaxAgeMs !== undefined && !peekMintContext(mint, opts.contextMaxAgeMs)) return true;
    return opts.refreshOlderThanMs !== undefined && Date.now() - r.at > opts.refreshOlderThanMs;
  });
  const p: BookWarmProgress = { total: due.length, done: 0, ready: 0, failed: 0, budgetExhausted: false };
  opts.onProgress?.({ ...p });
  const busy: typeof due = [];
  const run = async (list: typeof due, retry: boolean): Promise<void> => {
    await mapLimit(list, opts.concurrency ?? WARM_CONCURRENCY, async (m) => {
      if (p.budgetExhausted || opts.shouldStop?.()) return;
      await opts.beforeEach?.();
      const out = await warmMint(m.mint, m.anchor, opts);
      if (out === 'busy' && !retry) {
        busy.push(m);
        return;
      }
      p.done++;
      if (out === 'ready') p.ready++;
      else p.failed++;
      if (out === 'budget') p.budgetExhausted = true;
      opts.onProgress?.({ ...p });
    });
  };
  await run(due, false);
  // One retry for mints that lost a Jupiter rate slot to user traffic
  if (busy.length && !p.budgetExhausted && !opts.shouldStop?.()) {
    for (const m of busy) failed.delete(m.mint);
    await run(busy, true);
  }
  log('info', 'book warm-all finished', { ...p });
  return p;
};

const SCORED_TTL_MS = 30_000;
const SCORED_PENDING_TTL_MS = 5_000; // pending rows turn priced as background warms finish
const SCORED_MAX_KEYS = 256;
// Past TTL, rows up to this old are served while one background re-score runs; older ones make the request wait
const SCORED_MAX_STALE_MS = 30 * 60_000;

export type WarmPolicy = 'none' | 'model_warming' | 'background' | 'wait_deadline' | 'wait_all';

/**
 * Pure: how a re-score treats cold mints. Replay waits for all (results must not depend on timing). Live never makes a
 * request wait once anything is priced; only an entirely cold book waits, bounded by the deadline.
 */
export const warmPolicy = (s: { replay: boolean; model: string; cold: number; ready: number }): WarmPolicy => {
  if (s.cold === 0) return 'none';
  if (s.replay) return 'wait_all';
  if (s.model === 'building' || s.model === 'cold') return 'model_warming';
  return s.ready > 0 ? 'background' : 'wait_deadline';
};
const YIELD_EVERY = 25;

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export interface ScoredBook {
  open: number;
  funded: number;
  fundingUnknown: number;
  source: DataSource;
  skipped: Record<string, number>;
  warnings: string[];
  /** Every scored row, unsorted; shared across requests, so callers copy before mutating. */
  rows: BookRow[];
  lm: LiveModel;
  priceProvenance: Provenance[];
  snapshotAt: string;
  /** Set on a copy served past its TTL while one refresh runs. */
  stale?: boolean;
}

interface ScoreOpts {
  side: 'lend' | 'borrow';
  mint?: string;
  deadlineMs?: number;
  maxColdMints?: number;
}

const scoredCache = new Map<string, { until: number; value: ScoredBook }>();
const scoring = new Map<string, Promise<ScoredBook>>();

export const clearScoredBookCache = (): void => scoredCache.clear();

/** Warms cold mints (bounded by the deadline) and prices every scoreable offer for one side and mint filter. */
const computeScoredBook = async (q: ScoreOpts): Promise<ScoredBook> => {
  const { open, source, funded, fundingUnknown, skipped, sized, mints, prov } = await prepareBook({ side: q.side, mint: q.mint });
  const warnings: string[] = [];
  if (source.fallback && source.reason) warnings.push(`${source.reason} (as of ${source.asOf})`);
  if (fundingUnknown.length) {
    warnings.push(`${fundingUnknown.length} of ${open.length} open offers are not scored: their escrow funding could not be checked at the last sync`);
  }
  const cold = mints.filter(({ mint }) => !isReady(mint) && !recentlyFailed(mint)).slice(0, REPLAY ? undefined : (q.maxColdMints ?? DEFAULT_MAX_COLD_MINTS));
  const stale = mints.filter(({ mint }) => freshnessOf(mint) === 'stale').length;
  const policy = warmPolicy({ replay: REPLAY, model: REPLAY ? 'ready' : rugModelState(), cold: cold.length, ready: mints.filter(({ mint }) => isServable(mint)).length });
  if (stale) warnings.push(`${stale} collateral mints are priced on market data up to ${SERVE_MAX_AGE_MS / 3600_000} h old while it refreshes`);
  if (policy === 'model_warming') {
    // No context can be built before the cohort universe: start it, answer now with pending rows, spend nothing per mint
    warmUniverseFor().catch(() => undefined);
    warnings.push('The risk model is warming up after a restart: unpriced rows show as pending until it is ready (a few minutes on a cold start).');
  } else if (policy !== 'none') {
    const all = mapLimit(cold, WARM_CONCURRENCY, ({ mint, anchor }) => warmMint(mint, anchor));
    if (policy === 'background') {
      // Something is priced already: answer with it now; the cold mints show as pending and fill on a later request
      all.catch(() => undefined);
    } else {
      await (policy === 'wait_all' ? all : Promise.race([all, sleep(q.deadlineMs ?? DEFAULT_DEADLINE_MS)]));
      log('info', 'book warm', { cold: cold.length, readyNow: cold.filter(({ mint }) => isReady(mint)).length });
    }
  }

  const lm = await loadLiveModel();
  const rows: BookRow[] = [];
  for (let i = 0; i < sized.length; i++) {
    // The solvers are CPU bound; yield so /health and other requests are not starved
    if (i > 0 && i % YIELD_EVERY === 0) await yieldToLoop();
    const s = sized[i];
    const ctx = servedContext(s.mint);
    if (!ctx) {
      const f = failed.get(s.mint);
      rows.push(f ? { ...baseRow(s, undefined), status: 'error', error: f.err } : baseRow(s, undefined));
      continue;
    }
    try {
      rows.push(await priceRow(s, ctx, lm));
    } catch (err) {
      rows.push({ ...baseRow(s, ctx), status: 'error', error: 'Pricing failed' });
      log('warn', 'offer pricing failed', { offer: s.o.pubkey, err: errMsg(err) });
    }
  }
  return {
    open: open.length,
    funded: funded.length,
    fundingUnknown: fundingUnknown.length,
    source,
    skipped,
    warnings,
    rows,
    lm,
    priceProvenance: prov.list(),
    snapshotAt: new Date().toISOString(),
  };
};

/**
 * Scored rows cached per (side, mint filter) for 30 s; concurrent misses share one computation. Rows up to
 * SCORED_MAX_STALE_MS past their TTL are returned at once (marked stale) while one background re-score runs.
 */
export const getScoredBook = (q: ScoreOpts, compute: (q: ScoreOpts) => Promise<ScoredBook> = computeScoredBook): Promise<ScoredBook> => {
  const key = `${q.side}|${q.mint ?? '*'}`;
  const now = Date.now();
  const hit = scoredCache.get(key);
  if (hit && hit.until > now) return Promise.resolve(hit.value);
  const refresh = (): Promise<ScoredBook> => {
    const pending = scoring.get(key);
    if (pending) return pending;
    const p = compute(q)
      .then((value) => {
        const t = Date.now();
        if (scoredCache.size >= SCORED_MAX_KEYS) {
          for (const [k, v] of scoredCache) if (v.until + SCORED_MAX_STALE_MS <= t) scoredCache.delete(k);
          if (scoredCache.size >= SCORED_MAX_KEYS) scoredCache.delete(scoredCache.keys().next().value as string);
        }
        const ttl = value.rows.some((r) => r.status === 'pending') ? SCORED_PENDING_TTL_MS : SCORED_TTL_MS;
        scoredCache.set(key, { until: t + ttl, value });
        return value;
      })
      .finally(() => scoring.delete(key));
    scoring.set(key, p);
    return p;
  };
  if (hit && now - hit.until < SCORED_MAX_STALE_MS) {
    refresh().catch((err) => log('warn', 'background book re-score failed', { key, err: errMsg(err) }));
    return Promise.resolve({ ...hit.value, stale: true });
  }
  return refresh();
};

export interface BookQueryOpts extends ScoreOpts, BookFilter {
  /** Keep only rows whose cached live gate is one of these (unpriced rows and mints without a round are unknown). */
  gate?: GateFilter[];
  limit: number;
  offset?: number;
  sort: BookSort;
  includeProvenance?: boolean;
}

/** Filtered, sorted rows with fee tags and no live overlay; for exports. */
export const bookRowsFiltered = async (q: Omit<BookQueryOpts, 'limit' | 'offset' | 'includeProvenance'>): Promise<{ rows: BookRow[]; snapshotAt: string; source: DataSource }> => {
  const [book, fees] = await Promise.all([getScoredBook(q), loadFeeProfiles()]);
  const rows = sortRows(filterRows(book.rows, q), q.sort).map((r) => ({ ...r, ...offerFeeTag(r.side, r.creator, fees) }));
  return { rows, snapshotAt: book.snapshotAt, source: book.source };
};

/**
 * Scores open, unexpired, funded token offers. Each mint's context and haircut curve is warmed once (bounded
 * concurrency, credit floor checked); offers whose mint is not warm by the deadline come back as pending.
 * Live overlay, fee tags and the Jupiter Lend benchmark are computed for the returned page only.
 */
export const scoreBook = async (q: BookQueryOpts): Promise<BookResult> => {
  const book = await getScoredBook(q);
  const gates = q.gate?.length ? new Set<GateFilter>(q.gate) : null;
  const filtered = sortRows(filterRows(book.rows, q), q.sort).filter((r) => !gates || gates.has(rowGate(r)));
  const page = pageOf(filtered, q.offset ?? 0, q.limit, book.snapshotAt);
  page.page.stale = book.stale === true;
  const out = page.rows.map((r) => ({ ...r }));
  const prov = q.includeProvenance ? new ProvenanceCollector().add(book.priceProvenance) : null;

  const outMints = [...new Set(out.map((r) => r.collateralMint))];
  const noLend = { byMint: {} as Record<string, JupLendBenchmark | null>, provenance: null, error: null as string | null };
  // Page extras run in parallel, each bounded: a cold cache must never hold the page (live smoke: 16 s when serial)
  const [liveByMint, fees, aggOut, jlOut] = await Promise.all([
    liveOverlay(out),
    loadFeeProfiles(),
    // One batched aggregated-price call per refresh, shared with /rate/card and /market/token
    outMints.length ? within(getAggregatedPrices(outMints), PRICE_CHECK_TIMEOUT_MS) : Promise.resolve(null),
    outMints.length ? within(jupLendFor(outMints), JUP_LEND_TIMEOUT_MS) : Promise.resolve(noLend),
  ]);
  for (const r of out) {
    const fresh = liveByMint[r.collateralMint];
    const age = fresh ? liveRiskAgeMs(r.collateralMint) : null;
    r.live = fresh ? { ...(briefOf(fresh) as LiveRiskBrief), ...(age !== null && age > 120_000 ? { ageSec: Math.round(age / 1000) } : {}) } : null;
    Object.assign(r, offerFeeTag(r.side, r.creator, fees));
  }
  const mintInfo: BookResult['mints'] = {};
  const agg = aggOut === TIMED_OUT ? { prices: {} as Record<string, number | null>, unavailable: 'Coingecko aggregated price timed out', outside: [], provenance: [] } : aggOut;
  for (const r of out) {
    const cg = agg?.prices[r.collateralMint] ?? null;
    r.priceDeviationPct = cg === null ? null : maxDeviationPct([cg, peekMintContext(r.collateralMint, CONTEXT_MAX_AGE_MS)?.poolPrice?.priceUsd, r.priceUsd]);
  }
  const jl = jlOut === TIMED_OUT ? { ...noLend, error: 'jupiter lend vaults: still loading' } : jlOut;
  prov?.add(jl.provenance);
  if (jl.error) log('warn', 'jupiter lend benchmark failed', { err: jl.error });
  for (const m of outMints) {
    const ctx = peekMintContext(m, CONTEXT_MAX_AGE_MS);
    const lr = liveByMint[m];
    prov?.add(lr?.provenance);
    if (ctx) prov?.add(ctx.provenance);
    const sim = ctx ? termSim(ctx, 7) : null;
    mintInfo[m] = {
      symbol: ctx?.symbol ?? null,
      contextAsOf: ctx ? new Date(ctx.asOf * 1000).toISOString() : null,
      sigmaAnnual: sim?.info.sigmaPost ?? null,
      rugPerYear: ctx?.rug.perYear ?? null,
      rugCohort: ctx?.rug.cohort ?? null,
      hurdleApy: ctx?.hurdle.apy ?? null,
      jupLend: jl.byMint[m] ?? null,
      live: lr ? { ...(briefOf(lr) as LiveRiskBrief), exitLiquidityUsd: lr.liquidity?.exitLiquidityUsd ?? null, lockedShare: lr.liquidity?.lockedShare ?? null, classHint: lr.classHint.hint } : null,
    };
  }

  const rows = book.rows;
  const outLive = new Map(out.filter((r) => r.live).map((r) => [r.offer, r.live]));
  return {
    label: MODEL_LABEL,
    modelVersion: MODEL_VERSION,
    configHash: configHash(),
    asOf: nowDate().toISOString(),
    side: q.side,
    offersSource: book.source,
    warnings: book.warnings,
    counts: {
      open: book.open,
      funded: book.funded,
      fundingUnknown: book.fundingUnknown,
      scored: rows.length,
      priced: rows.filter((r) => r.status === 'priced').length,
      pending: rows.filter((r) => r.status === 'pending').length,
      errors: rows.filter((r) => r.status === 'error').length,
      filtered: page.page.total,
      skipped: book.skipped,
      verdicts: countVerdicts(rows.map((r) => r.verdict)),
      liveGates: countGates(out),
      liveGatesScope: 'page',
      liveGatesRows: out.length,
      liveGatesBook: countGates(rows.map((r) => ({ live: r.status === 'priced' ? (outLive.get(r.offer) ?? cachedLiveBrief(r.collateralMint)) : null }))),
      feeProfile: out.filter((r) => r.feeProfile === true).length,
      priceDeviationFlags: out.filter((r) => (r.priceDeviationPct ?? 0) > PRICE_CHECK_RULE.flagPct).length,
    },
    page: page.page,
    priceCheckNote: agg?.unavailable ?? null,
    rows: out,
    mints: mintInfo,
    liveLabel: LIVE_LABEL,
    jupLendLabel: JUP_LEND_LABEL,
    calibration: calibrationInfo(book.lm),
    ...(prov ? { provenance: prov.list() } : {}),
    attribution: ATTRIBUTION,
  };
};
