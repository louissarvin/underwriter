/**
 * Live-only spoofed-pool screen. Coingecko ranks top_pools by reserve_in_usd, which a fake token can inflate: on
 * 2026-12-08 wSOL's top_pools were three "MONERO / SOL" pools claiming $1.7B to $1.9B with about $3M daily volume.
 * The attested model inputs keep using the pinned getTokenMarket (liquidity.ts); this module only feeds display and
 * the live liquidity panel. tokenMarketFromBody reproduces getTokenMarket field for field (checked against fixtures).
 */
import { z } from 'zod';
import { cgCached, cacheKey, normalizeQuery, TTL } from '../coingecko/cache.ts';
import { NETWORK } from '../coingecko/client.ts';
import { FIXTURE_MODE, readFixture } from '../coingecko/fixtures.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { USDC_MINT } from '../../utils/solanaUtils.ts';
import { TtlCache } from '../underwriter/limits.ts';
import { assertMint, getTokenMarket, num, rankPools, type PoolSummary, type TokenMarket } from './liquidity.ts';

const WSOL = 'So11111111111111111111111111111111111111112';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

/** Thresholds behind `suspect`; documented in the API so a reader can recompute the flag. */
export const POOL_SCREEN_RULE = {
  /** Tokens Coingecko values at a real market price, so their side of a pool is verifiable. */
  verifiableMints: [WSOL, USDC_MINT, USDT] as readonly string[],
  /** Suspect when reserve_in_usd > this multiple of the verifiable reserve (2x a verifiable side, or both sides). */
  compositionMultiple: 10,
  /** Suspect when reserve_in_usd is above minReserveUsd and above volumeMultiple times 24h volume. */
  minReserveUsd: 10_000_000,
  volumeMultiple: 50,
  /** Suspect below this many distinct 24h traders (liquidity.ts MIN_UNIQUE_TRADERS). */
  minUniqueTraders: 50,
} as const;

export type SuspectCode = 'composition' | 'reserve_vs_volume' | 'few_traders';

export interface ScreenedPool extends PoolSummary {
  /** include_composition: USD value of each side; null when composition was not fetched (replay). */
  baseLiquidityUsd: number | null;
  quoteLiquidityUsd: number | null;
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
  /** Price of `mint` in this pool (its own side's token price). */
  mintPriceUsd: number | null;
  suspect: boolean;
  suspectCodes: SuspectCode[];
  suspectReason: string | null;
}

export interface PoolScreen {
  mint: string;
  /** Every top pool in Coingecko's order, each flagged (then the widened list, if any). */
  pools: ScreenedPool[];
  /** Non-suspect pools ranked by rankPools: the live ordering. */
  ranked: ScreenedPool[];
  /** Sum of reserve_in_usd over every screened pool, as reported. */
  reserveUsdReported: number | null;
  /** Same sum over non-suspect pools only. */
  reserveUsdVerified: number | null;
  suspectPools: number;
  /** False in replay when the composition call was not recorded: only the activity rules ran. */
  composition: boolean;
  /** True when every top pool was suspect and the volume-sorted pools list was screened too. */
  widened: boolean;
  market: TokenMarket;
  provenance: Provenance[];
}

const NumLike = z.union([z.string(), z.number()]).nullish();
const Tx = z.object({ buys: z.number().nullish(), sells: z.number().nullish(), unique_traders: z.number().nullish() }).nullish();
const PoolAttrs = z.object({
  address: z.string(),
  name: z.string().nullish(),
  pool_created_at: z.string().nullish(),
  reserve_in_usd: NumLike,
  token_price_usd: NumLike,
  base_token_price_usd: NumLike,
  quote_token_price_usd: NumLike,
  base_token_liquidity_usd: NumLike,
  quote_token_liquidity_usd: NumLike,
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
  included: z.array(z.object({ type: z.string(), attributes: z.unknown(), relationships: PoolRels })).nullish(),
});

const relAddr = (id: string | null | undefined): string | null => (id ? id.slice(id.indexOf('_') + 1) : null);

type RawPool = PoolSummary & Omit<ScreenedPool, keyof PoolSummary | 'suspect' | 'suspectCodes' | 'suspectReason'>;

const parsePool = (raw: { attributes: unknown; relationships?: z.infer<typeof PoolRels> }, mint: string): RawPool | null => {
  const p = PoolAttrs.safeParse(raw.attributes);
  if (!p.success) return null;
  const tx = p.data.transactions?.h24;
  const rel = raw.relationships;
  const baseMint = relAddr(rel?.base_token?.data?.id);
  const quoteMint = relAddr(rel?.quote_token?.data?.id);
  const basePriceUsd = num(p.data.base_token_price_usd);
  const quotePriceUsd = num(p.data.quote_token_price_usd);
  return {
    address: p.data.address,
    name: p.data.name ?? null,
    dex: rel?.dex?.data?.id ?? null,
    baseMint,
    quoteMint,
    reserveUsd: num(p.data.reserve_in_usd),
    volume24hUsd: num(p.data.volume_usd?.h24),
    tx24h: tx ? (tx.buys ?? 0) + (tx.sells ?? 0) : null,
    uniqueTraders24h: tx?.unique_traders ?? null,
    createdAt: p.data.pool_created_at ?? null,
    baseLiquidityUsd: num(p.data.base_token_liquidity_usd),
    quoteLiquidityUsd: num(p.data.quote_token_liquidity_usd),
    basePriceUsd,
    quotePriceUsd,
    mintPriceUsd: baseMint === mint ? basePriceUsd : quoteMint === mint ? quotePriceUsd : null,
  };
};

/** Same fields as liquidity.ts getTokenMarket, from a token body fetched with or without include_composition. */
export const tokenMarketFromBody = (mint: string, body: unknown, fetchedAt: string, provenance: Provenance[]): { market: TokenMarket; pools: RawPool[] } => {
  const b = TokenResponse.parse(body);
  const a = b.data.attributes;
  const pools = (b.included ?? []).filter((i) => i.type === 'pool').map((i) => parsePool(i, mint)).filter((p): p is RawPool => p !== null);
  const topPools: PoolSummary[] = pools.map((p) => ({
    address: p.address,
    name: p.name,
    dex: p.dex,
    baseMint: p.baseMint,
    quoteMint: p.quoteMint,
    reserveUsd: p.reserveUsd,
    volume24hUsd: p.volume24hUsd,
    tx24h: p.tx24h,
    uniqueTraders24h: p.uniqueTraders24h,
    createdAt: p.createdAt,
  }));
  return {
    market: {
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
      fetchedAt,
      provenance,
    },
    pools,
  };
};

const fmtUsd = (x: number): string => `$${Math.round(x).toLocaleString('en-US')}`;

/** Pure: why a pool looks spoofed, or no codes. Composition rules only run when composition is present. */
export const screenPool = (p: RawPool): { codes: SuspectCode[]; reason: string | null } => {
  const r = POOL_SCREEN_RULE;
  const codes: SuspectCode[] = [];
  const why: string[] = [];
  const reserve = p.reserveUsd;
  const baseOk = p.baseMint !== null && r.verifiableMints.includes(p.baseMint) && p.baseLiquidityUsd !== null;
  const quoteOk = p.quoteMint !== null && r.verifiableMints.includes(p.quoteMint) && p.quoteLiquidityUsd !== null;
  if (reserve !== null && (baseOk || quoteOk)) {
    const verifiable = baseOk && quoteOk ? (p.baseLiquidityUsd as number) + (p.quoteLiquidityUsd as number) : 2 * ((baseOk ? p.baseLiquidityUsd : p.quoteLiquidityUsd) as number);
    if (reserve > r.compositionMultiple * verifiable) {
      codes.push('composition');
      why.push(`reported reserve ${fmtUsd(reserve)} is over ${r.compositionMultiple}x the ${fmtUsd(verifiable)} its SOL/USDC/USDT side supports`);
    }
  }
  if (reserve !== null && reserve > r.minReserveUsd && reserve > r.volumeMultiple * (p.volume24hUsd ?? 0)) {
    codes.push('reserve_vs_volume');
    why.push(`reserve ${fmtUsd(reserve)} is over ${r.volumeMultiple}x its 24h volume ${fmtUsd(p.volume24hUsd ?? 0)}`);
  }
  if (p.uniqueTraders24h !== null && p.uniqueTraders24h < r.minUniqueTraders) {
    codes.push('few_traders');
    why.push(`${p.uniqueTraders24h} unique traders in 24h (under ${r.minUniqueTraders})`);
  }
  return { codes, reason: why.length ? why.join('; ') : null };
};

const sumOrNull = (xs: (number | null)[]): number | null => (xs.some((x) => x !== null) ? xs.reduce<number>((s, x) => s + (x ?? 0), 0) : null);

/** Flags, ranks and totals parsed pools; pure, so the SOL case is testable from a recorded body. */
export const buildScreen = (mint: string, market: TokenMarket, raw: RawPool[], composition: boolean, provenance: Provenance[], widened = false): PoolScreen => {
  const pools: ScreenedPool[] = raw.map((p) => {
    const s = screenPool(p);
    return { ...p, suspect: s.codes.length > 0, suspectCodes: s.codes, suspectReason: s.reason };
  });
  const clean = pools.filter((p) => !p.suspect);
  return {
    mint,
    pools,
    ranked: rankPools(clean, mint) as ScreenedPool[],
    reserveUsdReported: sumOrNull(pools.map((p) => p.reserveUsd)),
    reserveUsdVerified: pools.length ? (sumOrNull(clean.map((p) => p.reserveUsd)) ?? 0) : null,
    suspectPools: pools.length - clean.length,
    composition,
    widened,
    market,
    provenance,
  };
};

const PoolsResponse = z.object({ data: z.array(z.object({ attributes: z.unknown(), relationships: PoolRels })) });
// Same 15 min memo as liveRisk's fallback list: the volume-sorted pool set moves slowly
const widened = new TtlCache<Awaited<ReturnType<typeof cgCached<unknown>>>>(15 * 60_000, 1000);

/**
 * When every top pool is suspect (wSOL on 2026-12-10: only the MONERO / SOL pools), screen the volume-sorted pools list
 * too. Same key as liquidity.ts getTokenPools, which the live panel already falls back to, so usually a cache hit.
 */
const widen = async (s: PoolScreen): Promise<PoolScreen> => {
  if (s.ranked.length > 0) return s;
  try {
    const r = await widened.get(s.mint, () => cgCached<unknown>(`${PATH(s.mint)}/pools`, { sort: 'h24_volume_usd_desc' }, TTL.tokenData));
    const seen = new Set(s.pools.map((p) => p.address));
    const more = PoolsResponse.parse(r.body)
      .data.map((d) => parsePool(d, s.mint))
      .filter((p): p is RawPool => p !== null && !seen.has(p.address));
    return buildScreen(s.mint, s.market, [...s.pools, ...more], s.composition, [...s.provenance, r.provenance], true);
  } catch {
    // Not recorded in replay, or upstream down: keep the top-pools screen
    return s;
  }
};

const PATH = (mint: string): string => `/onchain/networks/${NETWORK}/tokens/${mint}`;
const COMPOSITION_QUERY = { include: 'top_pools', include_composition: true } as const;
// The pinned getTokenMarket key; replay always has it recorded
const PINNED_QUERY = { include: 'top_pools' } as const;

const replayHas = async (mint: string): Promise<boolean> =>
  (await readFixture('coingecko', cacheKey('coingecko', PATH(mint), normalizeQuery(COMPOSITION_QUERY)))) !== null;

/**
 * Token data plus a pool screen. composition=true (display routes): the include_composition call, the same 1 credit as
 * a plain token call, adding the composition rule. composition=false (engine, live panel): the pinned getTokenMarket
 * key, so a warm context costs nothing and rating inputs_sha256 (sha256 of the response bodies) is unchanged.
 * Replay and fill read recordings only; a composition call that was not recorded falls back to the pinned recording.
 */
export const getPoolScreen = async (mint: string, opts: { composition?: boolean } = {}): Promise<PoolScreen> => {
  assertMint(mint);
  const recorded = FIXTURE_MODE === 'replay' || FIXTURE_MODE === 'fill';
  if (opts.composition !== false && (!recorded || (await replayHas(mint)))) {
    const r = await cgCached<unknown>(PATH(mint), COMPOSITION_QUERY, TTL.tokenData);
    const { market, pools } = tokenMarketFromBody(mint, r.body, r.fetchedAt, [r.provenance]);
    return widen(buildScreen(mint, market, pools, true, [r.provenance]));
  }
  const market = await getTokenMarket(mint);
  const r = await cgCached<unknown>(PATH(mint), PINNED_QUERY, TTL.tokenData);
  return widen(buildScreen(mint, market, tokenMarketFromBody(mint, r.body, r.fetchedAt, market.provenance).pools, false, market.provenance));
};

/** Price of `mint` in its best non-suspect pool, with the pool address. */
export const verifiedPoolPrice = (s: Pick<PoolScreen, 'ranked'>): { priceUsd: number; pool: string } | null => {
  const p = s.ranked.find((x) => x.mintPriceUsd !== null && x.mintPriceUsd > 0);
  return p ? { priceUsd: p.mintPriceUsd as number, pool: p.address } : null;
};
