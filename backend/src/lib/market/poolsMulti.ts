import { z } from 'zod';
import { planBatchWithGaps } from '../coingecko/batchReplay.ts';
import { cgCached, TTL } from '../coingecko/cache.ts';
import { NETWORK } from '../coingecko/client.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { isPubkey } from '../../utils/solanaUtils.ts';
import { num } from './liquidity.ts';

export const POOLS_PER_CALL = 50; // Analyst+ limit, 1 credit per call

const NumLike = z.union([z.string(), z.number()]).nullish();
const Windows = z.record(z.string(), NumLike).nullish();
const TxWin = z.object({ buys: z.number().nullish(), sells: z.number().nullish(), buyers: z.number().nullish(), sellers: z.number().nullish(), unique_traders: z.number().nullish() }).nullish();
const RelId = z.object({ data: z.object({ id: z.string() }).nullish() }).nullish();

const MultiResponse = z.object({
  data: z.array(
    z.object({
      attributes: z.object({
        address: z.string(),
        name: z.string().nullish(),
        reserve_in_usd: NumLike,
        locked_liquidity_percentage: NumLike,
        base_token_liquidity_usd: NumLike,
        quote_token_liquidity_usd: NumLike,
        volume_usd: Windows,
        buy_volume_usd: Windows,
        sell_volume_usd: Windows,
        net_buy_volume_usd: Windows,
        transactions: z.record(z.string(), TxWin).nullish(),
      }),
      relationships: z.object({ dex: RelId, base_token: RelId, quote_token: RelId }).partial().nullish(),
    })
  ),
});

export interface FlowWindow {
  buyUsd: number | null;
  sellUsd: number | null;
  /** buy minus sell volume; negative means net selling. */
  netBuyUsd: number | null;
  buys: number | null;
  sells: number | null;
  uniqueTraders: number | null;
}

export interface PoolLive {
  address: string;
  name: string | null;
  dex: string | null;
  baseMint: string | null;
  quoteMint: string | null;
  reserveUsd: number | null;
  /** Share of LP that is locked or burned, 0..100; updated daily upstream. */
  lockedLiquidityPct: number | null;
  baseLiquidityUsd: number | null;
  quoteLiquidityUsd: number | null;
  m5: FlowWindow;
  h1: FlowWindow;
  h6: FlowWindow;
  h24: FlowWindow;
}

const relAddr = (id: string | null | undefined): string | null => (id ? id.slice(id.indexOf('_') + 1) : null);

const flow = (a: z.infer<typeof MultiResponse>['data'][number]['attributes'], w: string): FlowWindow => {
  const tx = a.transactions?.[w];
  return {
    buyUsd: num(a.buy_volume_usd?.[w]),
    sellUsd: num(a.sell_volume_usd?.[w]),
    netBuyUsd: num(a.net_buy_volume_usd?.[w]),
    buys: tx?.buys ?? null,
    sells: tx?.sells ?? null,
    uniqueTraders: tx?.unique_traders ?? null,
  };
};

export const parsePoolsMulti = (body: unknown): PoolLive[] =>
  MultiResponse.parse(body).data.map(({ attributes: a, relationships: r }) => ({
    address: a.address,
    name: a.name ?? null,
    dex: r?.dex?.data?.id ?? null,
    baseMint: relAddr(r?.base_token?.data?.id),
    quoteMint: relAddr(r?.quote_token?.data?.id),
    reserveUsd: num(a.reserve_in_usd),
    lockedLiquidityPct: num(a.locked_liquidity_percentage),
    baseLiquidityUsd: num(a.base_token_liquidity_usd),
    quoteLiquidityUsd: num(a.quote_token_liquidity_usd),
    m5: flow(a, 'm5'),
    h1: flow(a, 'h1'),
    h6: flow(a, 'h6'),
    h24: flow(a, 'h24'),
  }));

/** Live pool stats with buy/sell breakdown and base/quote composition, 50 pools per credit. Unknown pools are skipped upstream. */
export const getPoolsMulti = async (addresses: string[]): Promise<{ pools: Record<string, PoolLive>; provenance: Provenance[] }> => {
  const unique = [...new Set(addresses)].sort();
  for (const a of unique) if (!isPubkey(a)) throw new Error(`Invalid pool address: ${String(a).slice(0, 64)}`);
  const pools: Record<string, PoolLive> = {};
  const provenance: Provenance[] = [];
  const spec = { source: 'coingecko' as const, pathPrefix: `/onchain/networks/${NETWORK}/pools/multi/`, query: { include_volume_breakdown: true, include_composition: true } };
  // Replay pools with no recording are skipped like unknown pools, so the mint reads as exit liquidity unknown
  for (const call of (await planBatchWithGaps(spec, unique, POOLS_PER_CALL, { partial: true })).calls) {
    const r = await cgCached<unknown>(call.path, call.query, TTL.poolsMulti);
    provenance.push(r.provenance);
    const want = new Set(call.ids);
    for (const p of parsePoolsMulti(r.body)) if (want.has(p.address)) pools[p.address] = p;
  }
  return { pools, provenance };
};
