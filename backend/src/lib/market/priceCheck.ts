/**
 * Live-only price deviation check (Gauntlet-style oracle monitoring): Coingecko's aggregated price vs Jupiter Price V3
 * vs the best non-suspect pool. Not a model input. The aggregated prices come from one batched call per refresh over the
 * collateral set only.
 */
import { ANON_CREDIT_FLOOR } from '../../config/main-config.ts';
import { planBatch, type BatchCall } from '../coingecko/batchReplay.ts';
import { cgCached } from '../coingecko/cache.ts';
import { assertCreditFloor, CreditFloorError } from '../coingecko/client.ts';
import { FIXTURE_MODE, FixtureMissingError } from '../coingecko/fixtures.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { nowDate } from '../clock.ts';
import { jupQueueWaitMs } from '../jupiter/client.ts';
import { getJupPrices } from '../jupiter/tokens.ts';
import { peekLiveRisk } from './liveRisk.ts';
import { prismaQuery } from '../prisma.ts';

/** docs.coingecko.com/reference/simple-token-price: global average across exchanges, up to 515 addresses, 1 credit. */
const SIMPLE_PATH = '/simple/token_price/solana';
const SIMPLE_QUERY = { vs_currencies: 'usd', include_last_updated_at: true } as const;
const MAX_ADDRESSES = 515;
// Upstream cache is 20 s; two minutes caps a busy site at one call per refresh window
const AGG_TTL_SEC = 120;
const UNIVERSE_TTL_MS = 10 * 60_000;
// A mint missing from the set triggers at most one reload per this window
const UNIVERSE_NUDGE_MS = 60_000;

export const PRICE_CHECK_RULE = { flagPct: 5, sources: ['coingecko', 'jupiter', 'pool'] } as const;

export interface PriceCheck {
  /** Coingecko aggregated USD price (listed tokens only). */
  coingecko: number | null;
  /** Jupiter Price V3 USD price. */
  jupiter: number | null;
  /** Price of the token in its best non-suspect pool (Coingecko top pools after the spoof screen). */
  pool: number | null;
  poolAddress: string | null;
  /** (max / min - 1) x 100 over the prices present; null with fewer than two. */
  maxDeviationPct: number | null;
  /** maxDeviationPct above PRICE_CHECK_RULE.flagPct. */
  flag: boolean;
  thresholdPct: number;
  /** Why a source is missing (not listed, not recorded in replay, budget, upstream error). */
  notes: string[];
  timing: 'current_only';
}

/** Pure: max pairwise deviation in percent over positive prices. */
export const maxDeviationPct = (prices: (number | null | undefined)[]): number | null => {
  const xs = prices.filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0);
  if (xs.length < 2) return null;
  return Math.round((Math.max(...xs) / Math.min(...xs) - 1) * 10_000) / 100;
};

const SimpleEntry = (v: unknown): number | null => {
  const usd = (v as { usd?: unknown } | null)?.usd;
  return typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? usd : null;
};

export interface AggregatedPrices {
  prices: Record<string, number | null>;
  /** Set when no aggregated price could be read at all. */
  unavailable: string | null;
  /** Requested mints outside the collateral set: never priced, so callers cannot choose what we pay for. */
  outside: string[];
  provenance: Provenance[];
}

const unavailableReason = (err: unknown): string => {
  // The price audit's aggregated series (reports/price-audit.json) stops at 05:00Z, 12 h before the replay snapshot, and
  // its raw responses are not fixtures, so no aggregated price at the snapshot time can be derived
  if (err instanceof FixtureMissingError) return 'Coingecko aggregated price is not in the recorded data set (FIXTURES=1): none was recorded at the snapshot time';
  if (err instanceof CreditFloorError) return 'Coingecko aggregated price skipped: market data budget floor';
  return 'Coingecko aggregated price unavailable';
};

export interface PricerDeps {
  loadUniverse: () => Promise<string[]>;
  plan: (ids: string[]) => Promise<BatchCall[]>;
  fetch: (call: BatchCall) => Promise<{ body: Record<string, unknown> | null; provenance: Provenance }>;
  assertFloor: (calls: number) => Promise<unknown>;
  now: () => number;
}

const logWarn = (msg: string, err: unknown): void =>
  console.warn(JSON.stringify({ level: 'warn', mod: 'priceCheck', msg, err: err instanceof Error ? err.message.slice(0, 160) : 'failed' }));

/**
 * Aggregated prices, only ever for the collateral set (open offers plus active loans, sorted): one batch, one cache key
 * per refresh, whatever mints or order a caller asks for. Mints outside the set come back null and nudge one universe
 * reload, at most once a minute, so a new collateral is priced on a later refresh. Callers can never trigger a paid call
 * for a set they chose.
 */
interface Universe {
  mints: string[];
  set: Set<string>;
  at: number;
}

export const createAggregatedPricer = (deps: PricerDeps) => {
  let universe: Universe | null = null;
  let loading: Promise<Universe> | null = null;
  let lastNudge = Number.NEGATIVE_INFINITY;

  const reload = (): Promise<Universe> =>
    (loading ??= deps
      .loadUniverse()
      .then((m) => {
        const mints = [...new Set(m)].sort().slice(0, MAX_ADDRESSES);
        universe = { mints, set: new Set(mints), at: deps.now() };
        return universe;
      })
      .finally(() => {
        loading = null;
      }));

  const getUniverse = async (): Promise<Universe> => {
    if (!universe) return reload();
    if (deps.now() - universe.at >= UNIVERSE_TTL_MS) reload().catch((err) => logWarn('collateral set reload failed', err));
    return universe;
  };

  const nudge = (): void => {
    const t = deps.now();
    if (loading || t - lastNudge < UNIVERSE_NUDGE_MS) return;
    lastNudge = t;
    reload().catch((err) => logWarn('collateral set reload failed', err));
  };

  return async (mints: string[]): Promise<AggregatedPrices> => {
    const want = [...new Set(mints)];
    const nulls = (): Record<string, number | null> => Object.fromEntries(want.map((m) => [m, null]));
    let u: Universe;
    try {
      u = await getUniverse();
    } catch (err) {
      logWarn('collateral set unavailable', err);
      return { prices: nulls(), unavailable: 'Coingecko aggregated price unavailable: collateral set not loaded', outside: [], provenance: [] };
    }
    const outside = want.filter((m) => !u.set.has(m));
    if (outside.length) nudge();
    if (outside.length === want.length) return { prices: nulls(), unavailable: null, outside, provenance: [] };
    try {
      const calls = await deps.plan(u.mints);
      await deps.assertFloor(calls.length);
      const prices: Record<string, number | null> = {};
      const provenance: Provenance[] = [];
      for (const call of calls) {
        const r = await deps.fetch(call);
        provenance.push(r.provenance);
        // Key case is not documented for Solana; match case-insensitively
        const byLower = new Map(Object.entries(r.body ?? {}).map(([k, v]) => [k.toLowerCase(), SimpleEntry(v)]));
        for (const m of call.ids) prices[m] = byLower.get(m.toLowerCase()) ?? null;
      }
      return { prices: Object.fromEntries(want.map((m) => [m, prices[m] ?? null])), unavailable: null, outside, provenance };
    } catch (err) {
      return { prices: nulls(), unavailable: unavailableReason(err), outside, provenance: [] };
    }
  };
};

/** Default pricer: Postgres collateral set, planBatch (replay reads recordings only), anonymous credit floor when live. */
export const getAggregatedPrices = createAggregatedPricer({
  loadUniverse: async () => {
    const rows = await prismaQuery.$queryRaw<Array<{ mint: string }>>`
      SELECT DISTINCT "collateralMint" AS mint FROM "ObOffer"
      WHERE closed = false AND "expiredAt" > ${nowDate()} AND "collateralKind" = 'Token' AND "collateralMint" IS NOT NULL
      UNION
      SELECT DISTINCT "collateralMint" FROM "ObLoan" WHERE outcome = 'active' AND "collateralMint" IS NOT NULL`;
    return rows.map((r) => r.mint);
  },
  plan: (ids) => planBatch({ source: 'coingecko', path: SIMPLE_PATH, param: 'contract_addresses', query: SIMPLE_QUERY }, ids, MAX_ADDRESSES),
  fetch: (call) => cgCached<Record<string, unknown> | null>(call.path, call.query, AGG_TTL_SEC),
  assertFloor: (calls) => (FIXTURE_MODE === 'off' ? assertCreditFloor(calls, ANON_CREDIT_FLOOR) : Promise.resolve(null)),
  now: Date.now,
});

/** Pure assembly, so the flag rule is testable without upstreams. */
export const buildPriceCheck = (p: { coingecko: number | null; jupiter: number | null; pool: { priceUsd: number; pool: string } | null; notes: string[] }): PriceCheck => {
  const dev = maxDeviationPct([p.coingecko, p.jupiter, p.pool?.priceUsd]);
  return {
    coingecko: p.coingecko,
    jupiter: p.jupiter,
    pool: p.pool?.priceUsd ?? null,
    poolAddress: p.pool?.pool ?? null,
    maxDeviationPct: dev,
    flag: dev !== null && dev > PRICE_CHECK_RULE.flagPct,
    thresholdPct: PRICE_CHECK_RULE.flagPct,
    notes: p.notes,
    timing: 'current_only',
  };
};

// Above this queue wait a Jupiter price would hold the page; use the live overlay's recent price or skip it
const JUP_BUSY_MS = 1_000;

/** Jupiter USD price: the live overlay's cached one if present, else a Price V3 call unless the shared queue is busy. */
const jupiterPrice = async (mint: string, notes: string[]): Promise<{ prices: Record<string, { usdPrice: number }>; omitted: string[] } | null> => {
  const cached = peekLiveRisk(mint)?.jupiter;
  if (cached?.priceUsd != null && cached.priceUsd > 0) return { prices: { [mint]: { usdPrice: cached.priceUsd } }, omitted: [] };
  if (jupQueueWaitMs() > JUP_BUSY_MS) {
    notes.push('Jupiter price skipped: the Jupiter rate limit queue is busy');
    return null;
  }
  return getJupPrices([mint]).catch((err) => {
    notes.push(err instanceof FixtureMissingError ? 'Jupiter price is not in the recorded data set (FIXTURES=1)' : 'Jupiter price unavailable');
    return null;
  });
};

/** Price check for one mint; every source failure becomes a note, never a throw. */
export const priceCheckFor = async (mint: string, pool: { priceUsd: number; pool: string } | null): Promise<PriceCheck> => {
  const notes: string[] = [];
  const [agg, jup] = await Promise.all([getAggregatedPrices([mint]), jupiterPrice(mint, notes)]);
  if (agg.unavailable) notes.push(agg.unavailable);
  else if (agg.outside.includes(mint)) notes.push('Outside the Offerbook collateral set: no Coingecko aggregated price');
  else if (agg.prices[mint] === null) notes.push('Not listed on Coingecko: no aggregated price');
  if (jup && jup.omitted.includes(mint)) notes.push('Jupiter returned no price');
  if (!pool) notes.push('No non-suspect pool price');
  return buildPriceCheck({ coingecko: agg.prices[mint] ?? null, jupiter: jup?.prices[mint]?.usdPrice ?? null, pool, notes });
};
