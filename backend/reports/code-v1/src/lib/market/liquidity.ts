import { z } from 'zod';
import { cached, cgCached, TTL } from '../coingecko/cache.ts';
import { NETWORK } from '../coingecko/client.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { jupGet } from '../jupiter/client.ts';
import { isPubkey, USDC_MINT } from '../../utils/solanaUtils.ts';

export const assertMint = (mint: string): void => {
  if (!isPubkey(mint)) throw new Error(`Invalid mint: ${String(mint).slice(0, 64)}`);
};

/** Parses Coingecko numeric strings ("1298646.29...") and numbers; null when absent or non-finite. */
export const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

const NumLike = z.union([z.string(), z.number()]).nullish();
const Tx = z.object({ buys: z.number().nullish(), sells: z.number().nullish(), unique_traders: z.number().nullish() }).nullish();

const PoolAttrs = z.object({
  address: z.string(),
  name: z.string().nullish(),
  pool_created_at: z.string().nullish(),
  reserve_in_usd: NumLike,
  token_price_usd: NumLike,
  volume_usd: z.object({ h24: NumLike }).partial().nullish(),
  transactions: z.object({ h24: Tx }).partial().nullish(),
});

const RelId = z.object({ data: z.object({ id: z.string() }).nullish() }).nullish();
const PoolRels = z.object({ dex: RelId, base_token: RelId, quote_token: RelId }).partial().nullish();

const TokenResponse = z.object({
  data: z.object({
    attributes: z.object({
      address: z.string(),
      name: z.string().nullish(),
      symbol: z.string().nullish(),
      decimals: z.number().nullish(),
      coingecko_coin_id: z.string().nullish(),
      price_usd: NumLike,
      fdv_usd: NumLike,
      market_cap_usd: NumLike,
      total_reserve_in_usd: NumLike,
      volume_usd: z.object({ h24: NumLike }).partial().nullish(),
    }),
  }),
  included: z
    .array(
      z.object({
        type: z.string(),
        attributes: z.unknown(),
        relationships: PoolRels,
      })
    )
    .nullish(),
});

export interface PoolSummary {
  address: string;
  name: string | null;
  dex: string | null;
  baseMint: string | null;
  quoteMint: string | null;
  reserveUsd: number | null;
  volume24hUsd: number | null;
  tx24h: number | null;
  /** Distinct wallets in 24h; low vs tx24h hints at wash trading. */
  uniqueTraders24h: number | null;
  createdAt: string | null;
}

export interface TokenMarket {
  mint: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
  coingeckoCoinId: string | null;
  priceUsd: number | null;
  fdvUsd: number | null;
  marketCapUsd: number | null;
  totalReserveUsd: number | null;
  volume24hUsd: number | null;
  /** In Coingecko's order, which follows reserve_in_usd and can be led by fake pools; use rankPools. */
  topPools: PoolSummary[];
  fetchedAt: string;
  provenance: Provenance[];
}

// Relationship ids look like "solana_<address>"
const relAddr = (id: string | null | undefined): string | null => (id ? id.slice(id.indexOf('_') + 1) : null);

const parsePool = (raw: { attributes: unknown; relationships?: z.infer<typeof PoolRels> }): PoolSummary | null => {
  const p = PoolAttrs.safeParse(raw.attributes);
  if (!p.success) return null;
  const tx = p.data.transactions?.h24;
  const rel = raw.relationships;
  return {
    address: p.data.address,
    name: p.data.name ?? null,
    dex: rel?.dex?.data?.id ?? null,
    baseMint: relAddr(rel?.base_token?.data?.id),
    quoteMint: relAddr(rel?.quote_token?.data?.id),
    reserveUsd: num(p.data.reserve_in_usd),
    volume24hUsd: num(p.data.volume_usd?.h24),
    tx24h: tx ? (tx.buys ?? 0) + (tx.sells ?? 0) : null,
    uniqueTraders24h: tx?.unique_traders ?? null,
    createdAt: p.data.pool_created_at ?? null,
  };
};

/** Coingecko token data with include=top_pools. */
export const getTokenMarket = async (mint: string): Promise<TokenMarket> => {
  assertMint(mint);
  const r = await cgCached<unknown>(`/onchain/networks/${NETWORK}/tokens/${mint}`, { include: 'top_pools' }, TTL.tokenData);
  const body = TokenResponse.parse(r.body);
  const a = body.data.attributes;
  const topPools = (body.included ?? []).filter((i) => i.type === 'pool').map(parsePool).filter((p): p is PoolSummary => p !== null);
  return {
    mint,
    symbol: a.symbol ?? null,
    name: a.name ?? null,
    decimals: a.decimals ?? null,
    coingeckoCoinId: a.coingecko_coin_id ?? null,
    priceUsd: num(a.price_usd),
    fdvUsd: num(a.fdv_usd),
    marketCapUsd: num(a.market_cap_usd),
    totalReserveUsd: num(a.total_reserve_in_usd),
    volume24hUsd: num(a.volume_usd?.h24),
    topPools,
    fetchedAt: r.fetchedAt,
    provenance: [r.provenance],
  };
};

/** Unique 24h traders below this means the pool is not a trustworthy price source. */
export const MIN_UNIQUE_TRADERS = 50;

/**
 * Ranks pools for price history: pools with `mint` as base first, then 24h unique traders, then volume.
 * reserve_in_usd is easy to fake: live 2026-12-08, wSOL's top_pools were "MONERO / SOL" pools (wSOL as quote)
 * claiming $1.7B to $1.9B reserve with 12 to 122 unique traders, ahead of SOL/USDC with 7,265.
 */
export const rankPools = (pools: PoolSummary[], mint?: string): PoolSummary[] => {
  const isBase = (p: PoolSummary): number => (mint && p.baseMint === mint ? 1 : 0);
  return [...pools].sort(
    (a, b) => isBase(b) - isBase(a) || (b.uniqueTraders24h ?? -1) - (a.uniqueTraders24h ?? -1) || (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0)
  );
};

const PoolsResponse = z.object({ data: z.array(z.object({ attributes: z.unknown(), relationships: PoolRels })) });

/** Up to 20 pools containing the mint, by 24h volume. */
export const getTokenPools = async (mint: string): Promise<{ pools: PoolSummary[]; provenance: Provenance }> => {
  assertMint(mint);
  const r = await cgCached<unknown>(`/onchain/networks/${NETWORK}/tokens/${mint}/pools`, { sort: 'h24_volume_usd_desc' }, TTL.tokenData);
  const pools = PoolsResponse.parse(r.body).data.map(parsePool).filter((p): p is PoolSummary => p !== null);
  return { pools, provenance: r.provenance };
};

/** Best pool for price history: from top_pools if a base-side pool is well traded, else from the wider pools list (1 extra call). */
export const pickHistoryPool = async (market: TokenMarket): Promise<{ pool: PoolSummary | null; provenance: Provenance[] }> => {
  const best = rankPools(market.topPools, market.mint)[0];
  if (best && best.baseMint === market.mint && (best.uniqueTraders24h ?? 0) >= MIN_UNIQUE_TRADERS) return { pool: best, provenance: [] };
  const more = await getTokenPools(market.mint);
  const seen = new Set(market.topPools.map((p) => p.address));
  const merged = [...market.topPools, ...more.pools.filter((p) => !seen.has(p.address))];
  return { pool: rankPools(merged, market.mint)[0] ?? null, provenance: [more.provenance] };
};

const OrderResponse = z.object({
  inAmount: z.string().nullish(),
  outAmount: z.string().nullish(),
  inUsdValue: z.number().nullish(),
  outUsdValue: z.number().nullish(),
  priceImpact: z.number().nullish(),
  router: z.string().nullish(),
  feeBps: z.number().nullish(),
  routePlan: z.array(z.object({ swapInfo: z.object({ label: z.string().nullish() }).nullish() })).nullish(),
  error: z.string().nullish(),
});

export interface ExitQuote {
  mint: string;
  amountBaseUnits: string;
  inUsd: number;
  outUsd: number;
  /** max(0, 1 - outUsd/inUsd): impact plus fees, as a fraction. */
  haircut: number;
  /** Jupiter priceImpact in percentage points (-0.1 = -0.1%). */
  priceImpactPct: number | null;
  router: string | null;
  feeBps: number | null;
  routeLabels: string[];
  fetchedAt: string;
  provenance: Provenance;
}

export interface QuoteOpts {
  /** Exclude JupiterZ RFQ makers. */
  excludeRfq?: boolean;
  /** Metis only: reproducible on-chain AMM depth. */
  metisOnly?: boolean;
}

export class NoRouteError extends Error {
  constructor(mint: string, amount: string, detail: string) {
    super(`No Jupiter route for ${amount} of ${mint}: ${detail}`);
    this.name = 'NoRouteError';
  }
}

const ORDER_PATH = '/swap/v2/order';

/** Quote-only Jupiter Swap V2 sell of collateral into USDC (no taker, so no transaction is built). */
export const quoteExit = async (mint: string, amountBaseUnits: bigint | string, opts: QuoteOpts = {}): Promise<ExitQuote> => {
  assertMint(mint);
  const amount = BigInt(amountBaseUnits);
  if (amount <= 0n) throw new Error('amountBaseUnits must be positive');
  if (mint === USDC_MINT) throw new Error('Collateral is USDC; no exit haircut');
  const query: Record<string, string> = { inputMint: mint, outputMint: USDC_MINT, amount: amount.toString() };
  if (opts.metisOnly) query.excludeRouters = 'jupiterz,dflow,okx';
  else if (opts.excludeRfq) query.excludeRouters = 'jupiterz';

  const r = await cached('jupiter', ORDER_PATH, query, TTL.jupQuote, () => jupGet<unknown>(ORDER_PATH, query));
  const o = OrderResponse.parse(r.body);
  const inUsd = o.inUsdValue ?? 0;
  const outUsd = o.outUsdValue ?? 0;
  if (!(inUsd > 0) || !(outUsd >= 0) || !o.outAmount) throw new NoRouteError(mint, query.amount, o.error ?? 'missing USD values');
  return {
    mint,
    amountBaseUnits: query.amount,
    inUsd,
    outUsd,
    haircut: Math.max(0, 1 - outUsd / inUsd),
    priceImpactPct: o.priceImpact ?? null,
    router: o.router ?? null,
    feeBps: o.feeBps ?? null,
    routeLabels: (o.routePlan ?? []).map((p) => p.swapInfo?.label ?? '').filter(Boolean),
    fetchedAt: r.fetchedAt,
    provenance: r.provenance,
  };
};

export interface HaircutPoint {
  multiple: number;
  amountBaseUnits: string;
  inUsd: number | null;
  haircut: number | null;
  priceImpactPct: number | null;
  router: string | null;
  error: string | null;
}

export interface HaircutCurve {
  mint: string;
  typicalAmountBaseUnits: string;
  routers: 'all' | 'no-rfq' | 'metis';
  points: HaircutPoint[];
  provenance: Provenance[];
}

export const CURVE_MULTIPLES = [0.1, 1, 10] as const;

/** Exit haircut at 0.1x, 1x, 10x of a typical collateral amount. Quotes run sequentially under the Jupiter rate limit. */
export const haircutCurve = async (mint: string, typicalAmount: bigint | string, opts: QuoteOpts = {}): Promise<HaircutCurve> => {
  const typical = BigInt(typicalAmount);
  const sizes = [typical / 10n, typical, typical * 10n];
  const points: HaircutPoint[] = [];
  const provenance: Provenance[] = [];
  for (const [i, size] of sizes.entries()) {
    const base: HaircutPoint = { multiple: CURVE_MULTIPLES[i], amountBaseUnits: size.toString(), inUsd: null, haircut: null, priceImpactPct: null, router: null, error: null };
    if (size <= 0n) {
      points.push({ ...base, error: 'amount rounds to zero' });
      continue;
    }
    try {
      const q = await quoteExit(mint, size, opts);
      provenance.push(q.provenance);
      points.push({ ...base, inUsd: q.inUsd, haircut: q.haircut, priceImpactPct: q.priceImpactPct, router: q.router });
    } catch (err) {
      points.push({ ...base, error: err instanceof Error ? err.message.slice(0, 200) : 'quote failed' });
    }
  }
  return {
    mint,
    typicalAmountBaseUnits: typical.toString(),
    routers: opts.metisOnly ? 'metis' : opts.excludeRfq ? 'no-rfq' : 'all',
    points,
    provenance,
  };
};

/**
 * h(Q): haircut at USD size Q, linear in ln(Q) between quoted sizes. Haircuts are made non-decreasing in size
 * (RFQ noise can invert them), flat below the smallest quote, extrapolated on the last slope above the largest, clamped to [0, 1].
 * Returns null when no point is usable.
 */
export const interpolateHaircut = (points: { inUsd: number | null; haircut: number | null }[], qUsd: number): number | null => {
  const pts = points
    .filter((p): p is { inUsd: number; haircut: number } => p.inUsd !== null && p.inUsd > 0 && p.haircut !== null && Number.isFinite(p.haircut))
    .sort((a, b) => a.inUsd - b.inUsd);
  if (pts.length === 0 || !(qUsd > 0)) return null;
  let runMax = 0;
  const mono = pts.map((p) => ({ x: Math.log(p.inUsd), h: (runMax = Math.max(runMax, p.haircut)) }));
  const x = Math.log(qUsd);
  const clamp = (h: number): number => Math.min(1, Math.max(0, h));
  if (mono.length === 1 || x <= mono[0].x) return clamp(mono[0].h);
  for (let i = 1; i < mono.length; i++) {
    if (x <= mono[i].x) {
      const a = mono[i - 1];
      const b = mono[i];
      return clamp(b.x === a.x ? b.h : a.h + ((x - a.x) / (b.x - a.x)) * (b.h - a.h));
    }
  }
  const a = mono[mono.length - 2];
  const b = mono[mono.length - 1];
  const slope = b.x === a.x ? 0 : (b.h - a.h) / (b.x - a.x);
  return clamp(b.h + slope * (x - b.x));
};

/** Base units worth `usd` at `priceUsd`. */
export const usdToBaseUnits = (usd: number, priceUsd: number, decimals: number): bigint => {
  if (!(usd > 0) || !(priceUsd > 0) || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    throw new Error('usdToBaseUnits: invalid inputs');
  }
  const tokens = usd / priceUsd;
  // Split integer and fractional parts so large supplies keep precision
  const whole = Math.floor(tokens);
  const frac = Math.round((tokens - whole) * 10 ** Math.min(decimals, 9));
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac) * 10n ** BigInt(decimals - Math.min(decimals, 9));
};
