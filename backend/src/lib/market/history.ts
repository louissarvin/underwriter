import { z } from 'zod';
import { cgCached, TTL } from '../coingecko/cache.ts';
import { assertCreditFloor, CreditFloorError, errorStatus, NETWORK } from '../coingecko/client.ts';
import { ProvenanceCollector, type Provenance } from '../coingecko/provenance.ts';
import { assertMint, getTokenMarket, pickHistoryPool } from './liquidity.ts';
import { getPin, getPinMode, loadPins, PIN_FILE_REL, pinPool, type PoolPin } from './poolPins.ts';

/** t = candle open time (unix s). Prices in USD. */
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface CandleSeries {
  mint: string;
  intervalSec: number;
  /** Only candles with t + intervalSec <= before are included. */
  before: number;
  windowStart: number;
  /** Ascending by t. */
  candles: Candle[];
  /** Primary source: 'pool' whenever the chosen pool supplied candles. */
  source: 'pool' | 'token';
  poolAddress: string | null;
  /** True when token OHLCV fills the window before the pool's first candle; use segmentAt for per-candle source. */
  spliced: boolean;
  /** Ascending, non-overlapping; candles with from <= t < to came from this segment. */
  segments: SeriesSegment[];
  /** Pool pin in force for this mint and the sha256 of the pin file it came from. */
  poolPin: SeriesPoolPin;
  provenance: Provenance[];
}

export interface SeriesPoolPin extends PoolPin {
  /** pinned: from the file; new: picked and written by this call; unpinned: picked but not written (readonly mode). */
  status: 'pinned' | 'new' | 'unpinned';
  /** status === 'pinned'. */
  preexisting: boolean;
  file: string;
  fileSha256: string | null;
}

export interface SeriesSegment {
  source: 'pool' | 'token';
  /** Pool address for 'pool'; for 'token' Coingecko picks the pool (include_inactive_source). */
  poolAddress: string | null;
  from: number;
  to: number;
}

export interface HistoryOpts {
  before: number;
  lookbackDays: number;
}

const HOUR = 3600;
// A pool series starting later than this past the window start is treated as a gap to fill
const GAP_TOLERANCE_SEC = 86_400;
// Consecutive empty pages (~125 days hourly) taken as the start of a pool's data; some pools start 2026-05-01
const MAX_EMPTY_RUN = 3;
/** Max |ln(token close / pool open)| at a splice; beyond it token OHLCV likely tracks a different or fake pool. */
export const MAX_SPLICE_JUMP = Math.log(1.25);
const PAGE_LIMIT = 1000; // max candles per call
const MAX_PAGES = 40;

const OhlcvResponse = z.object({
  data: z.object({ attributes: z.object({ ohlcv_list: z.array(z.array(z.number()).min(6)) }) }),
});

/** Keeps only candles fully closed at `before` (C2: the candle containing before_timestamp may hold later trades). */
export const dropUnclosed = (candles: Candle[], intervalSec: number, before: number): Candle[] =>
  candles.filter((c) => c.t + intervalSec <= before);

/** Interval grid boundary at or below ts. */
export const floorTo = (ts: number, step: number): number => Math.floor(ts / step) * step;

/**
 * Page cursors on a fixed grid of PAGE_LIMIT intervals so pages ending in the past are byte-identical across
 * requests and cacheable forever. Returns before_timestamp and limit for the first (most recent) page.
 */
export const firstPage = (before: number, intervalSec: number): { cursor: number; limit: number; gridStart: number } => {
  const alignedEnd = floorTo(before, intervalSec);
  const gridStart = floorTo(alignedEnd, PAGE_LIMIT * intervalSec);
  return { cursor: alignedEnd - 1, limit: (alignedEnd - gridStart) / intervalSec, gridStart };
};

/** Next cursor: smallest grid boundary >= oldest candle, so dense series align and sparse ones overlap at most one page. */
export const nextCursor = (oldestT: number, prevCursor: number, intervalSec: number): number => {
  const step = PAGE_LIMIT * intervalSec;
  const g = Math.ceil(oldestT / step) * step;
  return g - 1 < prevCursor ? g - 1 : oldestT - 1;
};

const toCandles = (rows: number[][]): Candle[] =>
  rows
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }))
    .filter((k) => Number.isFinite(k.t) && k.c > 0 && Number.isFinite(k.c));

const fetchPage = async (
  path: string,
  base: Record<string, string | number | boolean>,
  cursor: number,
  limit: number,
  intervalSec: number,
  prov: ProvenanceCollector
): Promise<Candle[]> => {
  // Pages whose end is two intervals in the past no longer change
  const ttl = cursor + 1 <= Date.now() / 1000 - 2 * intervalSec ? TTL.ohlcvClosed : TTL.ohlcvRecent;
  const r = await cgCached<unknown>(path, { ...base, before_timestamp: cursor, limit }, ttl);
  prov.add(r.provenance);
  return toCandles(OhlcvResponse.parse(r.body).data.attributes.ohlcv_list);
};

const paginate = async (
  path: string,
  base: Record<string, string | number | boolean>,
  before: number,
  windowStart: number,
  intervalSec: number,
  prov: ProvenanceCollector
): Promise<Candle[]> => {
  const byT = new Map<number, Candle>();
  const first = firstPage(before, intervalSec);
  let cursor = first.cursor;
  let limit = first.limit;
  if (limit === 0) {
    cursor = first.gridStart - 1;
    limit = PAGE_LIMIT;
  }
  // A call covers roughly `limit` intervals of time, so a short or empty page only means a quiet stretch, not the start
  // of history (live 2026-12-08: CARDS pool returned 676 rows back to Aug 29, then 921 more before it).
  let emptyRun = 0;
  for (let page = 0; page < MAX_PAGES && cursor >= windowStart && emptyRun < MAX_EMPTY_RUN; page++) {
    const rows = await fetchPage(path, base, cursor, limit, intervalSec, prov);
    for (const c of rows) byT.set(c.t, c);
    if (rows.length === 0) {
      emptyRun++;
      cursor -= limit * intervalSec; // skip the empty span; stays on the page grid
    } else {
      emptyRun = 0;
      const oldest = Math.min(...rows.map((c) => c.t));
      if (oldest <= windowStart) break;
      cursor = nextCursor(oldest, cursor, intervalSec);
    }
    limit = PAGE_LIMIT;
  }
  return [...byT.values()].filter((c) => c.t >= windowStart).sort((a, b) => a.t - b.t);
};

/** Today's best history pool for a mint (see rankPools); pool null when Coingecko has no usable pool. */
export const chooseHistoryPool = async (mint: string, prov = new ProvenanceCollector()): Promise<{ pool: string | null; reason: string }> => {
  assertMint(mint);
  try {
    const market = await getTokenMarket(mint);
    const picked = await pickHistoryPool(market);
    prov.add(market.provenance, picked.provenance);
    const p = picked.pool;
    if (!p) return { pool: null, reason: 'auto: no pool listed, token OHLCV' };
    return { pool: p.address, reason: `auto: top pool by 24h unique traders (${p.uniqueTraders24h ?? 'n/a'}), ${p.dex ?? 'unknown dex'}` };
  } catch (err) {
    if (errorStatus(err) !== 404) throw err;
    return { pool: null, reason: 'auto: token unknown to Coingecko (404), token OHLCV' };
  }
};

/** Which segment a candle open time belongs to, for per-candle price source labels. */
export const segmentAt = (series: Pick<CandleSeries, 'segments'>, t: number): SeriesSegment | null =>
  series.segments.find((g) => t >= g.from && t < g.to) ?? null;

/** True when the pool series starts late enough that older candles may exist on another pool. */
export const hasLeadingGap = (poolFirst: number, windowStart: number): boolean => poolFirst > windowStart + GAP_TOLERANCE_SEC;

/** Token candles may precede the pool only if the price is continuous at the join. */
export const spliceContinuous = (tokenLast: Candle, poolFirst: Candle): boolean =>
  tokenLast.c > 0 && poolFirst.o > 0 && Math.abs(Math.log(tokenLast.c / poolFirst.o)) <= MAX_SPLICE_JUMP;

/**
 * Point-in-time OHLCV in USD for `mint`. Uses pool OHLCV (token=mint, currency=usd) on the pinned pool for the mint
 * (fixtures/chain/history-pools.json); unpinned mints get the pool with the most 24h unique traders (rankPools), pinned
 * on first use. If that pool starts inside the window (younger pool, migration), token OHLCV with
 * include_inactive_source fills [windowStart, poolFirst); if the pool has no candles at all, token OHLCV covers the window.
 * Caveats: the pool is chosen by today's activity, not activity at `before`; token OHLCV follows Coingecko's own pool
 * choice, which can be a fake high-reserve pool, so a splice is kept only if continuous (MAX_SPLICE_JUMP). Pool data can
 * start well after pool creation (several pools, incl. wSOL/USDC Orca, begin 2026-05-01T00:00Z).
 */
export const getCandles = async (mint: string, opts: HistoryOpts & { aggregateHours: 1 | 4 }): Promise<CandleSeries> => {
  assertMint(mint);
  if (!(opts.lookbackDays > 0 && opts.lookbackDays <= 400)) throw new Error('lookbackDays must be in (0, 400]');
  const intervalSec = opts.aggregateHours * HOUR;
  const before = Math.min(Math.floor(opts.before), Math.floor(Date.now() / 1000));
  const windowStart = before - Math.round(opts.lookbackDays * 86_400);
  const prov = new ProvenanceCollector();
  const common = { aggregate: String(opts.aggregateHours), currency: 'usd' };
  const tokenPath = `/onchain/networks/${NETWORK}/tokens/${mint}/ohlcv/hour`;
  const tokenCandles = async (end: number): Promise<Candle[]> =>
    dropUnclosed(await paginate(tokenPath, { ...common, include_inactive_source: true }, end, windowStart, intervalSec, prov), intervalSec, end);
  // Pinned pool keeps reruns reproducible; otherwise pick from today's activity and pin it
  let pin = await getPin(mint);
  let status: SeriesPoolPin['status'] = 'pinned';
  if (!pin) {
    const choice = { ...(await chooseHistoryPool(mint, prov)), pinnedAt: new Date().toISOString() };
    if (getPinMode() === 'readonly') {
      pin = choice;
      status = 'unpinned';
    } else {
      pin = await pinPool(mint, choice);
      status = pin === choice ? 'new' : 'pinned'; // another writer may have pinned it first
    }
  }
  const poolAddress = pin.pool;
  const poolPin: SeriesPoolPin = { ...pin, status, preexisting: status === 'pinned', file: PIN_FILE_REL, fileSha256: (await loadPins()).sha256 };

  const result = (candles: Candle[], source: CandleSeries['source'], pa: string | null, segments: SeriesSegment[]): CandleSeries => ({
    mint, intervalSec, before, windowStart, candles, source, poolAddress: pa, spliced: segments.length > 1, segments, poolPin, provenance: prov.list(),
  });

  if (poolAddress) {
    const path = `/onchain/networks/${NETWORK}/pools/${poolAddress}/ohlcv/hour`;
    let pool: Candle[] = [];
    try {
      pool = dropUnclosed(await paginate(path, { ...common, token: mint }, before, windowStart, intervalSec, prov), intervalSec, before);
    } catch (err) {
      if (errorStatus(err) !== 404) throw err;
    }
    if (pool.length > 0) {
      const poolFirst = pool[0].t;
      const poolSeg: SeriesSegment = { source: 'pool', poolAddress, from: poolFirst, to: before };
      if (!hasLeadingGap(poolFirst, windowStart)) return result(pool, 'pool', poolAddress, [{ ...poolSeg, from: windowStart }]);
      const older = await tokenCandles(poolFirst);
      if (older.length === 0 || !spliceContinuous(older[older.length - 1], pool[0])) {
        return result(pool, 'pool', poolAddress, [{ ...poolSeg, from: windowStart }]);
      }
      return result([...older, ...pool], 'pool', poolAddress, [
        { source: 'token', poolAddress: null, from: windowStart, to: poolFirst },
        poolSeg,
      ]);
    }
  }

  return result(await tokenCandles(before), 'token', null, [{ source: 'token', poolAddress: null, from: windowStart, to: before }]);
};

export const getHourlyCandles = (mint: string, opts: HistoryOpts): Promise<CandleSeries> => getCandles(mint, { ...opts, aggregateHours: 1 });

/** 4h candles: for sparse tokens, where hourly gaps and bid-ask bounce inflate vol. */
export const getFourHourCandles = (mint: string, opts: HistoryOpts): Promise<CandleSeries> => getCandles(mint, { ...opts, aggregateHours: 4 });

export interface LogReturn {
  /** Open time of the later candle. */
  t: number;
  r: number;
  /** Intervals spanned; >1 when empty intervals were skipped. */
  gap: number;
}

/** Close-to-close log returns between consecutive candles. */
export const getLogReturns = (candles: Candle[], intervalSec: number): LogReturn[] => {
  const out: LogReturn[] = [];
  for (let i = 1; i < candles.length; i++) {
    const a = candles[i - 1];
    const b = candles[i];
    if (!(a.c > 0 && b.c > 0) || b.t <= a.t) continue;
    out.push({ t: b.t, r: Math.log(b.c / a.c), gap: Math.round((b.t - a.t) / intervalSec) });
  }
  return out;
};

/** Inserts flat zero-volume candles for skipped intervals (what include_empty_intervals would return). */
export const fillGaps = (candles: Candle[], intervalSec: number): Candle[] => {
  const out: Candle[] = [];
  for (const c of candles) {
    const prev = out[out.length - 1];
    if (prev) for (let t = prev.t + intervalSec; t < c.t; t += intervalSec) out.push({ t, o: prev.c, h: prev.c, l: prev.c, c: prev.c, v: 0 });
    out.push(c);
  }
  return out;
};

/** Share of intervals in [windowStart, before) with no candle. */
export const emptyShare = (candles: Candle[], intervalSec: number, windowStart: number, before: number): number => {
  const total = Math.floor((floorTo(before, intervalSec) - Math.ceil(windowStart / intervalSec) * intervalSec) / intervalSec);
  if (total <= 0) return 1;
  const have = candles.filter((c) => c.t >= windowStart && c.t + intervalSec <= before).length;
  return Math.max(0, 1 - have / total);
};

/** Recommended resolution per DEEP_RESEARCH 2.6: 4h when more than half the hours are empty. */
export const chooseResolution = (hourly: CandleSeries): 1 | 4 =>
  emptyShare(hourly.candles, hourly.intervalSec, hourly.windowStart, hourly.before) > 0.5 ? 4 : 1;

export interface PriceAt {
  mint: string;
  price: number;
  candleOpen: number;
  /** Seconds between candle close and ts. */
  staleSec: number;
  source: 'pool' | 'token';
  /** Set when source is 'pool'. */
  poolAddress: string | null;
  provenance: Provenance[];
}

/** Close of the last hourly candle fully closed before ts; null if none within maxLookbackDays. */
export const priceAt = async (mint: string, ts: number, maxLookbackDays = 7): Promise<PriceAt | null> => {
  for (const lookbackDays of [2, maxLookbackDays]) {
    const s = await getHourlyCandles(mint, { before: ts, lookbackDays });
    const last = s.candles[s.candles.length - 1];
    if (last) {
      const seg = segmentAt(s, last.t);
      const source = seg?.source ?? s.source;
      return {
        mint, price: last.c, candleOpen: last.t, staleSec: s.before - (last.t + s.intervalSec), source,
        poolAddress: source === 'pool' ? s.poolAddress : null, provenance: s.provenance,
      };
    }
    if (lookbackDays >= maxLookbackDays) break;
  }
  return null;
};

export interface PrefetchResult {
  mint: string;
  ok: boolean;
  candles: number;
  source: CandleSeries['source'] | null;
  error: string | null;
}

/** Credits one mint can cost: token data + candle pages (+1 for a partial first page, +fallback). */
export const estimateCredits = (lookbackDays: number, aggregateHours: 1 | 4): number =>
  1 + 2 * (Math.ceil((lookbackDays * 24) / aggregateHours / PAGE_LIMIT) + 1);

/** Warms history for many mints; stops everything once remaining credits would cross CREDIT_FLOOR. */
export const prefetchHistory = async (
  mints: string[],
  opts: HistoryOpts & { aggregateHours?: 1 | 4; concurrency?: number }
): Promise<{ results: PrefetchResult[]; aborted: boolean }> => {
  const agg = opts.aggregateHours ?? 1;
  const need = estimateCredits(opts.lookbackDays, agg);
  const queue = [...new Set(mints)];
  const results: PrefetchResult[] = [];
  let aborted = false;

  const worker = async (): Promise<void> => {
    for (let mint = queue.shift(); mint && !aborted; mint = queue.shift()) {
      try {
        await assertCreditFloor(need);
        const s = await getCandles(mint, { before: opts.before, lookbackDays: opts.lookbackDays, aggregateHours: agg });
        results.push({ mint, ok: true, candles: s.candles.length, source: s.source, error: null });
      } catch (err) {
        if (err instanceof CreditFloorError) aborted = true;
        results.push({ mint, ok: false, candles: 0, source: null, error: err instanceof Error ? err.message.slice(0, 200) : 'failed' });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, 8)) }, worker));
  return { results, aborted };
};
