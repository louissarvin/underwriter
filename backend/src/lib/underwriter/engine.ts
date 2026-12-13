import { isFrozenClock, nowSec } from '../clock.ts';
import { ProvenanceCollector, type Provenance } from '../coingecko/provenance.ts';
import { getHurdleRate } from '../jupiter/lendRate.ts';
import { jupLendFor, type JupLendBenchmark } from '../jupiter/lendVaults.ts';
import { chooseResolution, fillGaps, getHourlyCandles, getLogReturns, type Candle, type CandleSeries } from '../market/history.ts';
import { worstCaseCurve, type WorstCasePoint } from '../market/exitWorstCase.ts';
import { getPoolScreen, verifiedPoolPrice } from '../market/poolScreen.ts';
import { assertMint, getTokenMarket, haircutCurve, interpolateHaircut, rankPools, usdToBaseUnits, type HaircutCurve, type PoolSummary } from '../market/liquidity.ts';
import { getLiveRiskOne, LIVE_REUSE_MS, peekLiveRisk, type LiveRisk } from '../market/liveRisk.ts';
import { getLivePrices } from '../market/livePrices.ts';
import { getOverlay, type Overlay } from '../market/overlays.ts';
import { getFearGreed, type FearGreed } from '../market/regime.ts';
import { getOfferbookRecommendation, type OfferbookBaseline } from '../offerbookApi/recommendation.ts';
import { makeDefaultRule } from '../model/behaviour.ts';
import { offerbookRecommendation, offerbookLoanPd, type OfferbookRecommendation, type Tier } from '../model/baseline.ts';
import { configHash, MODEL_CONFIG, MODEL_VERSION } from '../model/config.ts';
import { simulateTermReturnsWithInfo, type FhsInfo, type TermScenarios } from '../model/fhs.ts';
import { bisectPredicate, hashSeed } from '../model/math.ts';
import { lossMoments, priceLoan, rateCard, recoveryFactor, solveBreakEvenApy, solveMaxLtv, toGrowth, type GrowthInput, type RateCardTerm } from '../model/pricing.ts';
import { USDC_MINT } from '../../utils/solanaUtils.ts';
import { COHORT_RULE, getRugIntensity, warmRugUniverse, type RugIntensity as CohortRugIntensity } from './cohort.ts';
import { TIMED_OUT, TtlCache, within } from './limits.ts';
import { calibratedPd, loadLiveModel, type LiveModel } from './liveModel.ts';

export const MODEL_LABEL = 'Underwriter model estimate, not a Coingecko field, not financial advice';
export const ATTRIBUTION = {
  coingecko: 'Data provided by Coingecko',
  onchain: 'On-chain data provided by GeckoTerminal',
  url: 'https://www.coingecko.com/en/api/',
  // Coingecko attribution guide: GeckoTerminal credit links to geckoterminal.com
  onchainUrl: 'https://www.geckoterminal.com',
  nonCoingecko: 'Exit quotes from Jupiter Swap V2, hurdle from Jupiter Lend, loan data from Offerbook: not Coingecko data.',
} as const;

const HOUR = 3600;
const DAY = 86_400;
const LOOKBACK_DAYS = 90;
const { limits, pricing } = MODEL_CONFIG;

export class EngineInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineInputError';
  }
}

/** The rug cohort model has no universe yet (first build since boot); the build keeps running, retry shortly. */
export class ModelWarmingError extends Error {
  readonly retryAfterSec = 30;
  constructor() {
    super('Rug cohort model is still building its universe; retry shortly');
    this.name = 'ModelWarmingError';
  }
}

export class InsufficientHistoryError extends Error {
  constructor(mint: string, n: number) {
    super(`Not enough price history for ${mint}: ${n} returns`);
    this.name = 'InsufficientHistoryError';
  }
}

export type RugIntensity = Pick<CohortRugIntensity, 'perYear' | 'cohort' | 'basis' | 'reasons'> & Partial<Pick<CohortRugIntensity, 'cohortSigma' | 'band' | 'cohortRate' | 'overlayMultiplier'>>;

// Majors and LSTs: overlay holder signals are not rug risk for these (wSOL scored 0.30 on holder churn)
const RUG_EXEMPT = new Set<string>([...COHORT_RULE.majors, USDC_MINT, 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);
const FALLBACK_RUG_PER_SCORE = 2; // jumps/yr at rugScore 1; only used when cohort.ts fails

/** An overlay whose fetches all failed scores 0 with no signals; treat it as missing so it cannot zero rug risk. */
export const usableOverlay = (overlay: Overlay | null): Overlay | null => (overlay && overlay.signalCount > 0 ? overlay : null);

/** Used only when getRugIntensity fails (e.g. credit floor during the universe build). */
export const fallbackRugIntensity = (mint: string, rawOverlay: Overlay | null): RugIntensity => {
  if (RUG_EXEMPT.has(mint)) return { perYear: 0, cohort: 'major', basis: 'engine-fallback: major/LST exempt list', reasons: [] };
  const overlay = usableOverlay(rawOverlay);
  const score = overlay?.rugScore ?? 0.5;
  return {
    perYear: FALLBACK_RUG_PER_SCORE * score,
    cohort: 'unknown',
    basis: overlay ? `engine-fallback: ${FALLBACK_RUG_PER_SCORE} x overlay rugScore` : 'engine-fallback: no overlay, rugScore 0.5 assumed',
    reasons: overlay?.reasons ?? ['Overlay unavailable'],
  };
};

/** True when the cohort model failed and a non-exempt mint got the overlay-based fallback. */
export const isRugFallback = (r: Pick<RugIntensity, 'basis' | 'cohort'>): boolean => r.basis.startsWith('engine-fallback') && r.cohort !== 'major';

export type RugModelState = 'ready' | 'previous_day' | 'building' | 'cold';

/**
 * Tracks the rug cohort universe this process can use. ready: today's (by the data clock) is built; previous_day:
 * yesterday's is active and cohort.ts serves it while today's builds; building/cold: none usable yet.
 */
export const createRugGate = (deps: { warm: (before: number) => Promise<unknown>; waitMs: number; frozen: () => boolean; now: () => number }) => {
  // Day boundary of the newest universe built (cohort.ts keeps it active) and of the one in progress
  let readyBefore: number | null = null;
  let building: number | null = null;
  const dayOf = (asOf: number): number => Math.floor(asOf / DAY) * DAY;

  /** Starts (or joins) the build for the day of `asOf`; records it once built. Safe to call often. */
  const warmFor = (asOf: number = deps.now()): Promise<unknown> => {
    const before = dayOf(asOf);
    if (readyBefore === before) return Promise.resolve();
    building = before;
    return deps.warm(before).then(
      (u) => {
        if (readyBefore === null || before > readyBefore) readyBefore = before;
        if (building === before) building = null;
        return u;
      },
      (err) => {
        if (building === before) building = null;
        throw err;
      }
    );
  };

  const state = (asOf: number = deps.now()): RugModelState => {
    if (readyBefore === dayOf(asOf)) return 'ready';
    if (readyBefore !== null && asOf <= readyBefore + DAY) return 'previous_day';
    return building !== null ? 'building' : 'cold';
  };

  /**
   * Before any upstream spend: waits up to waitMs for the day's universe. Yesterday's, while active, serves meanwhile.
   * With none yet (first build since boot) it throws ModelWarmingError rather than let a fallback rug rate be cached as
   * the mint's context for an hour. A failed build is left to rugIntensity's labelled fallback.
   */
  const ensure = async (asOf: number): Promise<void> => {
    const build = warmFor(asOf).then(
      () => 'built' as const,
      () => 'failed' as const
    );
    if (deps.frozen()) {
      await build;
      return;
    }
    const outcome = await within(build, deps.waitMs);
    if (outcome === TIMED_OUT && state(asOf) !== 'previous_day') throw new ModelWarmingError();
  };

  return { warmFor, state, ensure };
};

// Request paths wait this long for a universe build; replay waits for it (recorded data, and results must not depend on timing).
// cohort.ts defaults the universe to the wall-clock day; the gate pins it to the data clock so replay stays on recorded data.
const rugGate = createRugGate({
  warm: (before) => warmRugUniverse({ before }),
  waitMs: Math.max(0, Number(process.env.RUG_UNIVERSE_WAIT_MS) || 8_000),
  frozen: isFrozenClock,
  now: nowSec,
});
export const warmUniverseFor = rugGate.warmFor;
export const rugModelState = rugGate.state;
export const ensureRugModel = rugGate.ensure;

const rugIntensity = async (mint: string, asOf: number, rawOverlay: Overlay | null): Promise<RugIntensity> => {
  const overlay = usableOverlay(rawOverlay);
  try {
    // ensureRugModel ran first: today's universe is built, or yesterday's is active and cohort.ts serves it meanwhile.
    // Anything else means the build failed; never start and await a new multi-minute build on a request.
    const state = rugModelState(asOf);
    if (state === 'building' || state === 'cold') throw new Error('rug universe build failed');
    const r = await getRugIntensity({ mint, asOf, overlay });
    if (!(r.perYear >= 0) || !Number.isFinite(r.perYear)) throw new Error(`bad perYear ${r.perYear}`);
    return r;
  } catch (err) {
    log('warn', 'getRugIntensity failed, using fallback', { mint, err: errMsg(err) });
    return fallbackRugIntensity(mint, overlay);
  }
};

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'engine', msg, ...extra, ts: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};
const errMsg = (err: unknown): string => (err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200));

export const utcDay = (unix: number): string => new Date(unix * 1000).toISOString().slice(0, 10);

/** Buckets hourly candles into barSec bars; the bar close equals the native candle close. */
export const aggregateCandles = (candles: Candle[], barSec: number): Candle[] => {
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

/** Bar log returns with empty bars filled flat, so bar count matches calendar time. */
export const barLogReturns = (candles: Candle[], barSec: number): number[] => {
  const bars = barSec === HOUR ? candles : aggregateCandles(candles, barSec);
  return getLogReturns(fillGaps(bars, barSec), barSec).map((r) => r.r);
};

/** Log returns of UTC daily closes, complete days only, flat-filled. */
export const dailyLogReturns = (candles: Candle[], before: number): number[] => {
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

export interface MintContext {
  mint: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  priceUsd: number | null;
  priceSource: 'coingecko-onchain-simple-price' | 'coingecko-token' | null;
  /** Unix s, floored to the hour: candles are closed before this. */
  asOf: number;
  day: string;
  history: {
    source: 'pool' | 'token';
    poolAddress: string | null;
    candles: number;
    firstCandleAt: string | null;
    barHours: 1 | 4;
    nReturns: number;
    historyDays: number;
  };
  returns: number[];
  dailyReturns: number[];
  /** Model input: reserve of the unscreened rankPools leader (kept as attested, see poolScreen.ts). */
  topPoolReserveUsd: number | null;
  /** Non-suspect top pools ranked by rankPools; live liquidity panel input only. */
  topPools: PoolSummary[];
  /** Live display only: spoof screen totals and the best non-suspect pool's price for this mint. */
  poolScreen: { suspectPools: number; reserveUsdReported: number | null; reserveUsdVerified: number | null; composition: boolean } | null;
  poolPrice: { priceUsd: number; pool: string } | null;
  overlay: Overlay | null;
  overlayAt: number;
  rug: RugIntensity;
  hurdle: { apy: number; source: 'jupiter-lend-jlUSDC' | 'config-fallback'; fetchedAt: string | null };
  regime: FearGreed | null;
  provenance: Provenance[];
  warnings: string[];
  builtAt: number;
}

const CONTEXT_TTL_MS = 60 * 60_000;
const OVERLAY_MAX_AGE_MS = 6 * 3600_000; // matches marketRefresh cadence; overlays move slowly
const contexts = new TtlCache<MintContext>(CONTEXT_TTL_MS, 500);

const buildContext = async (mint: string): Promise<MintContext> => {
  const asOf = Math.floor(nowSec() / HOUR) * HOUR;
  await ensureRugModel(asOf);
  const prov = new ProvenanceCollector();
  const warnings: string[] = [];
  const prev = contexts.stale(mint)?.value;
  const reuseOverlay = prev && usableOverlay(prev.overlay) && Date.now() - prev.overlayAt < OVERLAY_MAX_AGE_MS;

  const [market, series, live, overlay, hurdle, regime] = await Promise.all([
    getTokenMarket(mint),
    getHourlyCandles(mint, { before: asOf, lookbackDays: LOOKBACK_DAYS }),
    getLivePrices([mint]).catch((err) => {
      warnings.push(`live price: ${errMsg(err)}`);
      return null;
    }),
    reuseOverlay
      ? Promise.resolve(prev.overlay)
      : getOverlay(mint, { authorityExempt: RUG_EXEMPT.has(mint) }).catch((err) => {
          warnings.push(`overlay: ${errMsg(err)}`);
          return null;
        }),
    getHurdleRate().catch((err) => {
      warnings.push(`hurdle: ${errMsg(err)}`);
      return null;
    }),
    getFearGreed().catch(() => null),
  ]);
  prov.add(market.provenance, series.provenance, live?.provenance, overlay?.provenance, hurdle?.provenance, regime?.provenance);
  if (overlay?.errors.length) warnings.push(...overlay.errors.map((e) => `overlay ${e}`));

  const res = resolutionOf(series);
  const returns = barLogReturns(series.candles, res * HOUR);
  const first = series.candles[0];
  const last = series.candles[series.candles.length - 1];
  if (returns.length < 2) throw new InsufficientHistoryError(mint, returns.length);
  if (res === 4) warnings.push('Sparse trading: 4h bars aggregated from hourly candles');

  const livePrice = live?.prices[mint]?.priceUsd ?? null;
  const topPool = rankPools(market.topPools, mint)[0];
  // Same pinned response as `market` (memory hit, no credit); screening failures fall back to the unscreened order
  const screen = await getPoolScreen(mint, { composition: false }).catch((err) => {
    warnings.push(`pool screen: ${errMsg(err)}`);
    return null;
  });
  const rug = await rugIntensity(mint, asOf, overlay);
  // The fallback is not the attested cohort model and can move max LTV by 10x, so never let it pass silently
  if (isRugFallback(rug)) warnings.push(`Rug intensity from ${rug.basis} (cohort model unavailable): ${rug.perYear.toFixed(3)} jumps/yr; PD, break-even and max LTV are not the attested model's`);
  return {
    mint,
    symbol: market.symbol,
    name: market.name,
    decimals: market.decimals,
    priceUsd: livePrice ?? market.priceUsd,
    priceSource: livePrice !== null ? 'coingecko-onchain-simple-price' : market.priceUsd !== null ? 'coingecko-token' : null,
    asOf,
    day: utcDay(asOf),
    history: {
      source: series.source,
      poolAddress: series.poolAddress,
      candles: series.candles.length,
      firstCandleAt: first ? new Date(first.t * 1000).toISOString() : null,
      barHours: res,
      nReturns: returns.length,
      historyDays: first && last ? (last.t - first.t) / DAY : 0,
    },
    returns,
    dailyReturns: dailyLogReturns(series.candles, asOf),
    topPoolReserveUsd: topPool?.reserveUsd ?? null,
    topPools: screen ? screen.ranked : rankPools(market.topPools, mint),
    poolScreen: screen ? { suspectPools: screen.suspectPools, reserveUsdReported: screen.reserveUsdReported, reserveUsdVerified: screen.reserveUsdVerified, composition: screen.composition } : null,
    poolPrice: screen ? verifiedPoolPrice(screen) : null,
    overlay,
    overlayAt: reuseOverlay ? prev.overlayAt : Date.now(),
    rug,
    hurdle: hurdle
      ? { apy: hurdle.apy, source: 'jupiter-lend-jlUSDC', fetchedAt: hurdle.fetchedAt }
      : { apy: MODEL_CONFIG.baseline.riskFreePct / 100, source: 'config-fallback', fetchedAt: null },
    regime,
    provenance: prov.list(),
    warnings,
    builtAt: Date.now(),
  };
};

// emptyShare from the first candle, so a young but active token is not called sparse
const resolutionOf = (s: CandleSeries): 1 | 4 => (s.candles.length ? chooseResolution({ ...s, windowStart: s.candles[0].t }) : 1);

/** Cached per-mint market context; maxAgeMs lets batch callers accept older history. */
export const getMintContext = (mint: string, opts: { maxAgeMs?: number } = {}): Promise<MintContext> => {
  assertMint(mint);
  return contexts.get(mint, () => buildContext(mint), opts.maxAgeMs ?? CONTEXT_TTL_MS);
};

export const peekMintContext = (mint: string, maxAgeMs = CONTEXT_TTL_MS): MintContext | undefined => contexts.peek(mint, maxAgeMs);
/** Age of the cached context for a mint whatever its age, or null when none is cached. */
export const mintContextAgeMs = (mint: string): number | null => contexts.stale(mint)?.ageMs ?? null;
export const isContextLoading = (mint: string): boolean => contexts.isLoading(mint);

export interface TermSim {
  days: number;
  seed: number;
  returns: Float64Array;
  /** Weighted rug-mixture scenarios (uw-v1.1): what pricing uses. */
  scenarios: TermScenarios;
  growth: GrowthInput;
  info: FhsInfo;
}

const terms = new TtlCache<TermSim>(CONTEXT_TTL_MS, 2000);

/** FHS term returns for (mint, day, days), seeded hashSeed(mint:day:days) so results are reproducible. */
export const termSim = (ctx: MintContext, days: number, M?: number): TermSim => {
  const key = `${ctx.mint}:${ctx.day}:${days}:${M ?? 'd'}:${ctx.builtAt}`;
  const hit = terms.peek(key);
  if (hit) return hit;
  const seed = hashSeed(`${ctx.mint}:${ctx.day}:${days}`);
  const { returns, scenarios, info } = simulateTermReturnsWithInfo({
    hourlyLogReturns: ctx.returns,
    barHours: ctx.history.barHours,
    termHours: days * 24,
    seed,
    M,
    rugIntensityPerYear: ctx.rug.perYear,
    cohortSigmaPrior: ctx.rug.cohortSigma && ctx.rug.cohortSigma > 0 ? ctx.rug.cohortSigma : undefined,
    historyDays: ctx.history.historyDays,
  });
  const sim = { days, seed, returns, scenarios, growth: toGrowth(scenarios), info };
  terms.set(key, sim);
  return sim;
};

export interface HaircutLine {
  routers: 'no-rfq' | 'all';
  anchorUsd: number;
  haircut: number | null;
  /** Live display only: haircut at Jupiter's otherAmountThreshold (minimum fill after slippage). */
  worstCaseHaircut: number | null;
  points: HaircutCurve['points'];
  worstCasePoints: WorstCasePoint[];
}

export interface WorstCaseHaircut {
  label: string;
  timing: 'current_only';
  routers: 'no-rfq' | 'all';
  /** Worst case at this size after slippage; null when the quotes carried no threshold. */
  haircut: number | null;
  /** Worst minus modelled haircut: what slippage tolerance adds on top of the expected fill. */
  slippageAdd: number | null;
  slippageBps: number | null;
  /** Why haircut is null, when it is. */
  note: string | null;
}

export interface HaircutResult {
  sizeUsd: number;
  /** Haircut used by the model (expected fill). */
  haircut: number;
  basis: 'jupiter-no-rfq' | 'jupiter-all-routers' | 'reserve-cpmm-estimate' | 'stablecoin';
  /** Live exit display; never used by the model. */
  worstCase: WorstCaseHaircut | null;
  noRfq: HaircutLine | null;
  allRouters: HaircutLine | null;
  provenance: Provenance[];
}

const CURVE_TTL_MS = 60 * 60_000; // Jupiter is keyless at 0.5 RPS: 3 quotes per curve
const curves = new TtlCache<{ curve: HaircutCurve; worst: WorstCasePoint[] }>(CURVE_TTL_MS, 1000);
const WORST_CASE_LABEL = 'Live worst case: Jupiter otherAmountThreshold (minimum output after slippage). Display only; the model uses the expected fill.';

/** Power-of-two USD anchor so nearby sizes share one cached 3-point curve. */
export const anchorUsd = (usd: number): number => 2 ** Math.round(Math.log2(Math.max(usd, 1)));

/** Age of the cached no-RFQ curve at this anchor, or null when none is cached. */
export const curveAgeMs = (mint: string, anchorAt: number): number | null => curves.stale(`${mint}:${anchorUsd(anchorAt)}:no-rfq`)?.ageMs ?? null;

const curveFor = async (
  ctx: MintContext,
  usd: number,
  routers: 'no-rfq' | 'all',
  anchorAt?: number,
  maxAgeMs: number = CURVE_TTL_MS
): Promise<{ line: HaircutLine; provenance: Provenance[] } | null> => {
  if (ctx.priceUsd === null || ctx.decimals === null) return null;
  const anchor = anchorUsd(anchorAt ?? usd);
  const { curve, worst } = await curves.get(`${ctx.mint}:${anchor}:${routers}`, async () => {
    const c = await haircutCurve(ctx.mint, usdToBaseUnits(anchor, ctx.priceUsd as number, ctx.decimals as number), { excludeRfq: routers === 'no-rfq' });
    // Right after the curve, so these reads hit the cached quotes
    const w = await worstCaseCurve(c).catch(() => []);
    return { curve: c, worst: w };
  }, maxAgeMs);
  const worstCaseHaircut = interpolateHaircut(
    worst.map((p) => ({ inUsd: p.inUsd, haircut: p.worstHaircut })),
    usd
  );
  return {
    line: { routers, anchorUsd: anchor, haircut: interpolateHaircut(curve.points, usd), worstCaseHaircut, points: curve.points, worstCasePoints: worst },
    provenance: curve.provenance,
  };
};

const worstCaseOf = (line: HaircutLine | null, modelled: number): WorstCaseHaircut | null => {
  if (!line) return null;
  const bps = line.worstCasePoints.map((p) => p.slippageBps).filter((x): x is number => x !== null);
  const h = line.worstCaseHaircut === null ? null : Math.max(line.worstCaseHaircut, modelled);
  return {
    label: WORST_CASE_LABEL,
    timing: 'current_only',
    routers: line.routers,
    haircut: h,
    slippageAdd: h === null ? null : h - modelled,
    slippageBps: bps.length ? Math.max(...bps) : null,
    note:
      h !== null
        ? null
        : line.worstCasePoints.some((p) => p.thresholdApplied === false)
          ? 'Jupiter returned slippageBps 0 on these quote-only orders (no taker), so otherAmountThreshold equals the expected fill and gives no separate worst case'
          : 'No otherAmountThreshold on these quotes',
  };
};

/** Constant-product impact of selling Q into a pool with total reserve R: Q / (R/2 + Q), plus 0.1% route fee. */
export const reserveHaircut = (qUsd: number, reserveUsd: number): number => Math.min(0.99, qUsd / (reserveUsd / 2 + qUsd) + 0.001);

/** Model haircut at another collateral size from the curves already in `h` (no new quotes); matches getHaircut on that anchor. */
export const haircutAtSize = (h: HaircutResult, ctx: Pick<MintContext, 'topPoolReserveUsd'>, collateralUsd: number): number => {
  if (h.basis === 'stablecoin') return 0;
  const sizeUsd = collateralUsd * (1 - MODEL_CONFIG.fees.claimFeeOfCollateral);
  const line = h.basis === 'jupiter-no-rfq' ? h.noRfq : h.basis === 'jupiter-all-routers' ? h.allRouters : null;
  const x = line ? interpolateHaircut(line.points, sizeUsd) : reserveHaircut(sizeUsd, ctx.topPoolReserveUsd as number);
  return Math.min(x ?? h.haircut, 0.99);
};

/** Max LTV where the haircut follows the LTV (collateral = principal / L), as /rate would price that LTV. */
export const solveMaxLtvSized = (growth: GrowthInput, apy: number, days: number, kAt: (ltv: number) => number, rule: ReturnType<typeof makeDefaultRule>, eps: number): number | null => {
  const breach = (L: number): boolean => lossMoments(growth, L, apy, days, kAt(L), rule).el > eps;
  if (!breach(limits.maxLtv)) return limits.maxLtv;
  if (breach(limits.minLtv)) return null;
  return bisectPredicate(breach, limits.minLtv, limits.maxLtv, pricing.ltvTol);
};

/** Exit haircut for selling `collateralUsd` of collateral: no-RFQ Jupiter line drives the model, all-router line is the best case. */
export const getHaircut = async (
  ctx: MintContext,
  collateralUsd: number,
  opts: { allRouters?: boolean; anchorUsd?: number; maxCurveAgeMs?: number } = {}
): Promise<HaircutResult> => {
  const sizeUsd = collateralUsd * (1 - MODEL_CONFIG.fees.claimFeeOfCollateral);
  if (ctx.mint === USDC_MINT) return { sizeUsd, haircut: 0, basis: 'stablecoin', worstCase: null, noRfq: null, allRouters: null, provenance: [] };
  const prov = new ProvenanceCollector();
  const safe = (routers: 'no-rfq' | 'all') =>
    curveFor(ctx, sizeUsd, routers, opts.anchorUsd, opts.maxCurveAgeMs).catch((err) => {
      log('warn', 'haircut curve failed', { mint: ctx.mint, routers, err: errMsg(err) });
      return null;
    });
  const a = await safe('no-rfq');
  const b = opts.allRouters ? await safe('all') : null;
  prov.add(a?.provenance, b?.provenance);
  const noRfq = a?.line ?? null;
  const allRouters = b?.line ?? null;

  let haircut: number;
  let basis: HaircutResult['basis'];
  if (noRfq?.haircut != null) {
    haircut = noRfq.haircut;
    basis = 'jupiter-no-rfq';
  } else if (allRouters?.haircut != null) {
    haircut = allRouters.haircut;
    basis = 'jupiter-all-routers';
  } else if (ctx.topPoolReserveUsd && ctx.topPoolReserveUsd > 0) {
    haircut = reserveHaircut(sizeUsd, ctx.topPoolReserveUsd);
    basis = 'reserve-cpmm-estimate';
  } else {
    throw new EngineInputError(`No exit route or pool reserve for ${ctx.mint}`);
  }
  const modelled = Math.min(haircut, 0.99);
  const driving = basis === 'jupiter-no-rfq' ? noRfq : basis === 'jupiter-all-routers' ? allRouters : null;
  return { sizeUsd, haircut: modelled, basis, worstCase: worstCaseOf(driving, modelled), noRfq, allRouters, provenance: prov.list() };
};

export interface PriceCollateralInput {
  mint: string;
  days: number;
  /** Decimal, 0.01..1. */
  ltv?: number;
  /** Decimal APY, 0..5. */
  apy?: number;
  principalUsd?: number;
  /** Collateral in base units. */
  collateralAmount?: bigint | string;
  /** Haircut curve anchor (USD); /offer passes the book's per-mint anchor so both read one curve. Default: the size itself. */
  anchorUsd?: number;
  /** Also quote the all-routers line (display only; the model uses no-RFQ). Default true; /offer skips it to save 3 Jupiter quotes. */
  allRouters?: boolean;
}

export interface OfferbookSide {
  /** Offerbook's live in-app recommendation for the same mint and term (undocumented API). */
  live: { label: string; ok: boolean; tier: string | null; ltvPct: number | null; apyPct: number | null; breakdown: unknown; error: string | null; fetchedAt: string | null };
  /** Our reconstruction of Offerbook's formula (DEEP_RESEARCH 2.9) from the same Coingecko history. */
  reconstruction: (OfferbookRecommendation & { label: string; ltvSource: 'offerbook-live' | 'tier-cap'; tierAssumed: boolean; pdAtRequestedTerms: number | null }) | null;
}

export interface PriceCollateralResult {
  label: string;
  modelVersion: string;
  configHash: string;
  asOf: string;
  mint: string;
  token: { symbol: string | null; name: string | null; decimals: number | null; priceUsd: number | null; priceSource: MintContext['priceSource'] };
  inputs: {
    days: number;
    ltv: number;
    apy: number;
    apyAssumed: boolean;
    /** requested: caller's APY. break-even: solved. no-break-even-max-apy: no APY up to the cap breaks even, so moments are at the cap. */
    apyBasis: 'requested' | 'break-even' | 'no-break-even-max-apy';
    ltvAssumed: boolean;
    principalUsd: number;
    principalAssumed: boolean;
    collateralUsd: number;
  };
  /** Raw model PD: FHS term returns through the behavioural default rule. */
  pd: number;
  /** Logistic recalibration of pd from the final backtest; null when uncalibrated. */
  pdCalibrated: number | null;
  calibration: Omit<LiveModel, 'behaviour' | 'coef'> & { pdLabel: string; pdCalibratedLabel: string };
  pdRuthless: number;
  expectedLoss: number;
  /** Annualized EL, comparable to the 5%/yr loss target. */
  expectedLossAnnual: number;
  expectedShortfall: number;
  breakEvenApy: number | null;
  maxLtv: number | null;
  /** Jupiter Lend Borrow USDC vault for this collateral: external liquidating-loan benchmark, not comparable 1:1. Null when no vault. */
  jupLend: JupLendBenchmark | null;
  lossTargetAnnual: number;
  haircut: HaircutResult;
  recoveryFactor: number;
  hurdle: MintContext['hurdle'];
  rug: RugIntensity;
  overlays: { rugScore: number | null; reasons: string[]; overlay: Overlay | null; regime: FearGreed | null };
  fhs: FhsInfo & { seed: number; M: number; barHours: 1 | 4; historyDays: number; historySource: string; poolAddress: string | null };
  gaussian: { pd: number; el: number; sigmaAnnual: number; label: string };
  offerbook: OfferbookSide;
  /** Live gate and signals (current only, not a model input). Null when every live source failed. */
  live: LiveRisk | null;
  notes: readonly string[];
  warnings: string[];
  provenance: Provenance[];
  attribution: typeof ATTRIBUTION;
}

/** Live overlay for a context; failures become a warning, never a pricing error. */
const liveFor = async (ctx: MintContext, warnings: string[]): Promise<LiveRisk | null> => {
  // A round the warm workers computed (it carries its asOf) instead of 2 Jupiter calls and several Coingecko reads per view
  const cached = peekLiveRisk(ctx.mint, LIVE_REUSE_MS);
  if (cached) return cached;
  try {
    return await getLiveRiskOne(ctx.mint, { pools: ctx.topPools, cohort: ctx.rug.cohort });
  } catch (err) {
    warnings.push(`live risk: ${errMsg(err)}`);
    return null;
  }
};

/** Public calibration metadata (coefficients and behaviour stay internal; the source report has them). */
export const calibrationInfo = (lm: LiveModel): PriceCollateralResult['calibration'] => ({
  calibrated: lm.calibrated,
  behaviourSource: lm.behaviourSource,
  source: lm.source,
  reason: lm.reason,
  label: lm.label,
  pdLabel: 'Raw PD: Underwriter FHS model with the behavioural default rule',
  pdCalibratedLabel: lm.calibrated ? 'Calibrated PD: raw PD recalibrated on realised Offerbook defaults (final backtest)' : 'Not available: no final backtest calibration for this model config',
});

const UNCALIBRATED_NOTE =
  'Uncalibrated estimate: in the pre-registered backtest the raw model overstated default rates on high-volatility launchpad tokens (mean PD 0.064 vs 0.045 observed). Calibrated pricing turns on when the uw-v1.1 evaluation is published.';

/** Notes shown with pricing results; the uncalibrated note stays until a final backtest for this config is loaded. */
export const modelNotes = (lm: Pick<LiveModel, 'calibrated'>): readonly string[] => (lm.calibrated ? [] : [UNCALIBRATED_NOTE]);

const DEFAULT_PRINCIPAL_USD = 1000;
const DEFAULT_LTV = 0.5;
const TIERS = new Set<Tier>(['Tier1', 'Tier2', 'Tier3']);

const assertInput = (i: PriceCollateralInput): void => {
  assertMint(i.mint);
  if (!Number.isInteger(i.days) || i.days < limits.minDays || i.days > limits.maxDays) throw new EngineInputError(`days must be an integer in [${limits.minDays}, ${limits.maxDays}]`);
  if (i.ltv !== undefined && !(i.ltv >= limits.minLtv && i.ltv <= limits.maxLtv)) throw new EngineInputError(`ltv must be in [${limits.minLtv}, ${limits.maxLtv}]`);
  if (i.apy !== undefined && !(i.apy >= 0 && i.apy <= limits.maxApy)) throw new EngineInputError(`apy must be in [0, ${limits.maxApy}]`);
  if (i.principalUsd !== undefined && !(i.principalUsd > 0 && i.principalUsd <= 1e8)) throw new EngineInputError('principalUsd must be in (0, 1e8]');
  if (i.anchorUsd !== undefined && !(i.anchorUsd >= 1 && i.anchorUsd <= 1e9)) throw new EngineInputError('anchorUsd must be in [1, 1e9]');
};

/** ltv/apy for the reconstruction's PD default to its own recommended terms. */
const offerbookSide = async (ctx: MintContext, days: number, principalUsd: number, ltv?: number, apy?: number): Promise<{ side: OfferbookSide; prov: Provenance | null }> => {
  const rec: OfferbookBaseline = await getOfferbookRecommendation(ctx.mint, days, BigInt(Math.max(1, Math.round(principalUsd * 1e6))));
  const r = rec.recommendation;
  const liveTier = r?.tier && TIERS.has(r.tier as Tier) ? (r.tier as Tier) : null;
  let reconstruction: OfferbookSide['reconstruction'] = null;
  if (ctx.dailyReturns.length >= 2) {
    // Offerbook's caps now vary by term (SOL Tier1: 80% at 7d, 70% at 30d), so reuse its live LTV when available
    const liveLtv = r?.ltv_pct != null && r.ltv_pct > 0 && r.ltv_pct <= 100 ? r.ltv_pct / 100 : undefined;
    const q = offerbookRecommendation({ dailyLogReturns: ctx.dailyReturns, tier: liveTier ?? 'Tier3', days, riskFreePct: ctx.hurdle.apy * 100, ltv: liveLtv });
    reconstruction = {
      ...q,
      label: "Underwriter's reconstruction of Offerbook's formula (Gaussian lognormal put), from Coingecko daily closes",
      ltvSource: liveLtv !== undefined ? 'offerbook-live' : 'tier-cap',
      tierAssumed: liveTier === null,
      pdAtRequestedTerms: offerbookLoanPd(q.sigma, ltv ?? q.ltv, apy ?? q.apy, days),
    };
  }
  return {
    side: {
      live: {
        label: "Offerbook's own recommendation (app API, not Underwriter, not Coingecko)",
        ok: rec.ok,
        tier: r?.tier ?? null,
        ltvPct: r?.ltv_pct ?? null,
        apyPct: r?.apy_pct ?? null,
        breakdown: r?.breakdown ?? null,
        error: rec.error,
        fetchedAt: rec.fetchedAt,
      },
      reconstruction,
    },
    prov: rec.provenance,
  };
};

/** Context with a fresh (30 s cached) live price; history and overlays keep their own TTLs. */
const withLivePrice = async (base: MintContext): Promise<MintContext> => {
  const live = await getLivePrices([base.mint]).catch(() => null);
  const p = live?.prices[base.mint]?.priceUsd ?? null;
  if (p === null || !live) return base;
  return { ...base, priceUsd: p, priceSource: 'coingecko-onchain-simple-price', provenance: new ProvenanceCollector().add(base.provenance, live.provenance).list() };
};

const computePrice = async (inp: PriceCollateralInput): Promise<PriceCollateralResult> => {
  const ctx = await withLivePrice(await getMintContext(inp.mint));
  if (ctx.priceUsd === null) throw new EngineInputError(`No live price for ${inp.mint}`);

  let ltv = inp.ltv;
  let principalUsd = inp.principalUsd;
  let collateralUsd: number;
  if (inp.collateralAmount !== undefined) {
    if (ctx.decimals === null) throw new EngineInputError('Token decimals unknown; pass principalUsd instead');
    const amt = BigInt(inp.collateralAmount);
    if (amt <= 0n) throw new EngineInputError('collateralAmount must be positive');
    collateralUsd = (Number(amt) / 10 ** ctx.decimals) * ctx.priceUsd;
    if (ltv === undefined && principalUsd !== undefined) ltv = principalUsd / collateralUsd;
    ltv ??= DEFAULT_LTV;
    principalUsd ??= ltv * collateralUsd;
    if (!(ltv >= limits.minLtv && ltv <= limits.maxLtv)) throw new EngineInputError(`Implied LTV ${ltv.toFixed(4)} outside [${limits.minLtv}, ${limits.maxLtv}]`);
  } else {
    ltv ??= DEFAULT_LTV;
    principalUsd ??= DEFAULT_PRINCIPAL_USD;
    collateralUsd = principalUsd / ltv;
  }

  const { days } = inp;
  const prov = new ProvenanceCollector().add(ctx.provenance);
  const haircut = await getHaircut(ctx, collateralUsd, { allRouters: inp.allRouters !== false, anchorUsd: inp.anchorUsd });
  prov.add(haircut.provenance);
  const sim = termSim(ctx, days);
  const lm = await loadLiveModel();
  const rule = makeDefaultRule(lm.behaviour, { principalUsd, days });
  const k = recoveryFactor(haircut.haircut);

  let apy = inp.apy;
  let apyBasis: PriceCollateralResult['inputs']['apyBasis'] = 'requested';
  if (apy === undefined) {
    const be = solveBreakEvenApy(sim.growth, ltv, days, k, rule, ctx.hurdle.apy);
    apy = be ?? limits.maxApy;
    apyBasis = be === null ? 'no-break-even-max-apy' : 'break-even';
  }
  const res = priceLoan({ termReturns: sim.scenarios, ltv, apy, days, haircut: haircut.haircut, hurdleApy: ctx.hurdle.apy, behaviour: rule, sigmaAnnual: sim.info.sigmaPost });
  const ob = await offerbookSide(ctx, days, principalUsd, ltv, apy);
  prov.add(ob.prov);
  const warnings = [...ctx.warnings];
  if (apyBasis === 'no-break-even-max-apy') {
    warnings.push(`No break-even APY: no rate up to the ${limits.maxApy * 100}% cap pays the lender's hurdle at LTV ${ltv.toFixed(4)} over ${days}d. PD and expected loss are shown at the cap; do not lend on these terms.`);
  }
  const live = await liveFor(ctx, warnings);
  prov.add(live?.provenance);
  const jl = await jupLendFor([ctx.mint]);
  prov.add(jl.provenance);
  if (jl.error) warnings.push(jl.error);

  return {
    label: MODEL_LABEL,
    modelVersion: MODEL_VERSION,
    configHash: configHash(),
    asOf: new Date(ctx.asOf * 1000).toISOString(),
    mint: ctx.mint,
    token: { symbol: ctx.symbol, name: ctx.name, decimals: ctx.decimals, priceUsd: ctx.priceUsd, priceSource: ctx.priceSource },
    inputs: {
      days,
      ltv,
      apy,
      apyAssumed: inp.apy === undefined,
      apyBasis,
      ltvAssumed: inp.ltv === undefined && !(inp.collateralAmount !== undefined && inp.principalUsd !== undefined),
      principalUsd,
      principalAssumed: inp.principalUsd === undefined && inp.collateralAmount === undefined,
      collateralUsd,
    },
    pd: res.pd,
    pdCalibrated: calibratedPd(lm, { pd: res.pd, principalUsd, days, liquidityBand: ctx.rug.band }),
    calibration: calibrationInfo(lm),
    pdRuthless: res.pdRuthless,
    expectedLoss: res.el,
    expectedLossAnnual: res.el / res.tau,
    expectedShortfall: res.expectedShortfall,
    breakEvenApy: res.breakEvenApy,
    maxLtv: res.maxLtv,
    jupLend: jl.byMint[ctx.mint] ?? null,
    lossTargetAnnual: pricing.epsAnnual,
    haircut,
    recoveryFactor: res.recoveryFactor,
    hurdle: ctx.hurdle,
    rug: ctx.rug,
    overlays: { rugScore: usableOverlay(ctx.overlay)?.rugScore ?? null, reasons: ctx.overlay?.reasons ?? [], overlay: ctx.overlay, regime: ctx.regime },
    fhs: {
      ...sim.info,
      seed: sim.seed,
      M: sim.returns.length,
      barHours: ctx.history.barHours,
      historyDays: ctx.history.historyDays,
      historySource: ctx.history.source,
      poolAddress: ctx.history.poolAddress,
    },
    gaussian: { ...res.gaussian, label: 'Gaussian closed form, ruthless default, same sigma: what an Offerbook-style model says' },
    offerbook: ob.side,
    live,
    notes: modelNotes(lm),
    warnings,
    provenance: prov.list(),
    attribution: ATTRIBUTION,
  };
};

const RESULT_TTL_MS = 5 * 60_000;
const results = new TtlCache<PriceCollateralResult>(RESULT_TTL_MS, 500);

export const resultKey = (i: PriceCollateralInput): string =>
  [
    i.mint,
    i.days,
    i.ltv === undefined ? '-' : i.ltv.toFixed(4),
    i.apy === undefined ? '-' : Math.round(i.apy * 10_000),
    i.principalUsd === undefined ? '-' : Math.round(i.principalUsd),
    i.collateralAmount === undefined ? '-' : String(i.collateralAmount),
    i.anchorUsd === undefined ? '-' : anchorUsd(i.anchorUsd),
    i.allRouters === false ? 'norfq' : 'all',
  ].join('|');

/** Full Underwriter pricing for one collateral and term; cached 5 min per input bucket. */
export const priceCollateral = (inp: PriceCollateralInput): Promise<PriceCollateralResult> => {
  assertInput(inp);
  return results.get(resultKey(inp), () => computePrice(inp));
};

export const RATE_CARD_TERMS = [1, 3, 7, 14, 30] as const;
export const RATE_CARD_LTVS = [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] as const;
export const RATE_CARD_APYS = [0.05, 0.1, 0.2, 0.3, 0.5, 1.0] as const;

export interface RateCardOfferbookRow {
  days: number;
  offerbook: OfferbookSide;
  /** Underwriter at Offerbook's live LTV and APY: same loan, two models. Null when Offerbook's API gave no terms. */
  underwriterAtOfferbookTerms: { ltv: number; apy: number; breakEvenApy: number | null; maxLtv: number | null; pd: number; expectedLossAnnual: number } | null;
}

export interface RateCardResult {
  label: string;
  modelVersion: string;
  configHash: string;
  asOf: string;
  mint: string;
  token: PriceCollateralResult['token'];
  principalUsd: number;
  /** Curve built at the 50% LTV collateral size; each LTV is priced at its own size on this curve. */
  haircut: HaircutResult;
  haircutByLtv: { ltv: number; collateralUsd: number; haircut: number }[];
  hurdle: MintContext['hurdle'];
  rug: RugIntensity;
  sigmaAnnual: number;
  calibration: PriceCollateralResult['calibration'];
  terms: RateCardTerm[];
  offerbook: RateCardOfferbookRow[];
  /** External liquidating-loan benchmark (Jupiter Lend Borrow); null when no USDC vault exists. */
  jupLend: JupLendBenchmark | null;
  live: LiveRisk | null;
  notes: readonly string[];
  warnings: string[];
  provenance: Provenance[];
  attribution: typeof ATTRIBUTION;
}

const cards = new TtlCache<RateCardResult>(RESULT_TTL_MS, 300);
// A card older than its 5 min TTL is served at once while one refresh runs, up to this age (keep-warm refreshes hourly)
const CARD_STALE_MS = 60 * 60_000;

/** Power-of-two principal bucket for rate cards shown on offers, so offers of similar size share one card. */
export const cardPrincipalBucket = (usd: number): number => Math.min(10_000_000, Math.max(16, anchorUsd(Math.min(10_000_000, Math.max(10, usd)))));

/**
 * Break-even APY by LTV and max LTV by APY for terms 1/3/7/14/30 at a $1,000 principal. With anchorUsd (the /book curve
 * anchor for the mint) the haircut reads the book's cached curve instead of quoting a new one. Live display only.
 */
const cardKey = (mint: string, principalUsd: number, anchor?: number): string => `${mint}|${Math.round(principalUsd)}|${anchor ? anchorUsd(anchor) : '-'}`;
// Principal buckets with a card per mint, so an offer page can show the nearest one while its own computes
const cardBuckets = new Map<string, Map<string, number>>();

/**
 * A card for this mint that is already cached (within its stale window): the exact bucket when present, else the one
 * with the nearest principal. Never computes. exact says which.
 */
export const cachedRateCard = (mint: string, principalUsd: number, anchor?: number): { card: RateCardResult; exact: boolean } | null => {
  const want = cardKey(mint, principalUsd, anchor);
  const usable = (k: string): RateCardResult | null => {
    const e = cards.stale(k);
    return e && e.ageMs < RESULT_TTL_MS + CARD_STALE_MS ? e.value : null;
  };
  const exact = usable(want);
  if (exact) return { card: exact, exact: true };
  let best: { card: RateCardResult; d: number } | null = null;
  for (const [k, p] of cardBuckets.get(mint) ?? []) {
    const c = usable(k);
    const d = Math.abs(Math.log(p / principalUsd));
    if (c && (!best || d < best.d)) best = { card: c, d };
  }
  return best ? { card: best.card, exact: false } : null;
};

export const rateCardFor = (mint: string, principalUsd = DEFAULT_PRINCIPAL_USD, opts: { anchorUsd?: number } = {}): Promise<RateCardResult> => {
  assertMint(mint);
  const key = cardKey(mint, principalUsd, opts.anchorUsd);
  const buckets = cardBuckets.get(mint) ?? new Map<string, number>();
  if (buckets.size < 32) buckets.set(key, principalUsd);
  cardBuckets.set(mint, buckets);
  return cards.getStale(key, async () => {
    const ctx = await withLivePrice(await getMintContext(mint));
    if (ctx.priceUsd === null) throw new EngineInputError(`No live price for ${mint}`);
    // One cached curve at the mid-grid size (or the book's), each LTV reading its own collateral size off it, as /rate does
    const haircut = await getHaircut(ctx, principalUsd / 0.5, { anchorUsd: opts.anchorUsd });
    const hAt = (L: number): number => haircutAtSize(haircut, ctx, principalUsd / L);
    const kAt = (L: number): number => recoveryFactor(hAt(L));
    const sims = Object.fromEntries(RATE_CARD_TERMS.map((d) => [d, termSim(ctx, d)]));
    const lm = await loadLiveModel();
    const termReturnsByDays = Object.fromEntries(Object.entries(sims).map(([d, s]) => [d, s.scenarios]));
    // rateCard takes one haircut, so run it per LTV and stitch; max LTV by APY is solved with the size-dependent haircut
    const perLtv = RATE_CARD_LTVS.map((L) =>
      rateCard({ termReturnsByDays, ltvGrid: [L], apyGrid: [...RATE_CARD_APYS], haircut: hAt(L), hurdleApy: ctx.hurdle.apy, behaviour: lm.behaviour, principalUsd })
    );
    const card: RateCardTerm[] = perLtv[0].map((t, i) => {
      const rule = makeDefaultRule(lm.behaviour, { principalUsd, days: t.days });
      const eps = pricing.epsAnnual * (t.days / 365);
      return {
        days: t.days,
        breakEvenApyByLtv: perLtv.map((c) => c[i].breakEvenApyByLtv[0]),
        maxLtvByApy: RATE_CARD_APYS.map((apy) => ({ apy, maxLtv: solveMaxLtvSized(sims[t.days].growth, apy, t.days, kAt, rule, eps) })),
        cells: perLtv.flatMap((c) => c[i].cells),
      };
    });
    const prov = new ProvenanceCollector().add(ctx.provenance, haircut.provenance);
    const offerbook: RateCardOfferbookRow[] = [];
    // Sequential: the Offerbook app API is called politely, one request per second
    for (const d of RATE_CARD_TERMS) {
      const ob = await offerbookSide(ctx, d, principalUsd);
      prov.add(ob.prov);
      const L = ob.side.live.ltvPct != null ? ob.side.live.ltvPct / 100 : null;
      const r = ob.side.live.apyPct != null ? ob.side.live.apyPct / 100 : null;
      let uw: RateCardOfferbookRow['underwriterAtOfferbookTerms'] = null;
      if (L !== null && r !== null && L >= limits.minLtv && L <= limits.maxLtv && r >= 0 && r <= limits.maxApy) {
        const g = sims[d].growth;
        const rule = makeDefaultRule(lm.behaviour, { principalUsd, days: d });
        const k = kAt(L);
        const m = lossMoments(g, L, r, d, k, rule);
        uw = {
          ltv: L,
          apy: r,
          breakEvenApy: solveBreakEvenApy(g, L, d, k, rule, ctx.hurdle.apy),
          // Same haircut as /rate for this exact loan
          maxLtv: solveMaxLtv(g, r, d, k, rule, pricing.epsAnnual * (d / 365)),
          pd: m.pd,
          expectedLossAnnual: m.el / (d / 365),
        };
      }
      offerbook.push({ days: d, offerbook: ob.side, underwriterAtOfferbookTerms: uw });
    }
    const warnings = [...ctx.warnings];
    const live = await liveFor(ctx, warnings);
    prov.add(live?.provenance);
    const jl = await jupLendFor([mint]);
    prov.add(jl.provenance);
    if (jl.error) warnings.push(jl.error);
    return {
      label: MODEL_LABEL,
      modelVersion: MODEL_VERSION,
      configHash: configHash(),
      asOf: new Date(ctx.asOf * 1000).toISOString(),
      mint,
      token: { symbol: ctx.symbol, name: ctx.name, decimals: ctx.decimals, priceUsd: ctx.priceUsd, priceSource: ctx.priceSource },
      principalUsd,
      haircut,
      haircutByLtv: RATE_CARD_LTVS.map((L) => ({ ltv: L, collateralUsd: principalUsd / L, haircut: hAt(L) })),
      hurdle: ctx.hurdle,
      rug: ctx.rug,
      sigmaAnnual: sims[7].info.sigmaPost,
      calibration: calibrationInfo(lm),
      terms: card,
      offerbook,
      jupLend: jl.byMint[mint] ?? null,
      live,
      notes: modelNotes(lm),
      warnings,
      provenance: prov.list(),
      attribution: ATTRIBUTION,
    };
    }, CARD_STALE_MS, (err) => log('warn', 'rate card refresh failed', { mint, err: errMsg(err) }));
};

