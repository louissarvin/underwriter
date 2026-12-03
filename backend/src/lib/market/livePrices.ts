import { z } from 'zod';
import { planBatch } from '../coingecko/batchReplay.ts';
import { cgCached, TTL } from '../coingecko/cache.ts';
import { NETWORK } from '../coingecko/client.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { assertMint, num } from './liquidity.ts';

export interface LivePrice {
  priceUsd: number | null;
  totalReserveUsd: number | null;
  volume24hUsd: number | null;
}

const MAX_ADDRS = 100; // Analyst+ limit per call

const NumMap = z.record(z.string(), z.union([z.string(), z.number()]).nullable()).nullish();
const PriceResponse = z.object({
  data: z.object({
    attributes: z.object({ token_prices: NumMap, total_reserve_in_usd: NumMap, h24_volume_usd: NumMap }),
  }),
});

/**
 * Real-time USD prices via onchain simple price, 100 mints per call, cached TTL.livePrice seconds. In replay each mint
 * comes from whichever recorded call holds it, so results do not depend on the exact mint set.
 */
export const getLivePrices = async (mints: string[]): Promise<{ prices: Record<string, LivePrice>; provenance: Provenance[] }> => {
  const unique = [...new Set(mints)].sort();
  unique.forEach(assertMint);
  const prices: Record<string, LivePrice> = {};
  const provenance: Provenance[] = [];
  const spec = {
    source: 'coingecko' as const,
    pathPrefix: `/onchain/simple/networks/${NETWORK}/token_price/`,
    query: { include_total_reserve_in_usd: true, include_24hr_vol: true, include_inactive_source: true },
  };
  for (const call of await planBatch(spec, unique, MAX_ADDRS)) {
    const r = await cgCached<unknown>(call.path, call.query, TTL.livePrice);
    provenance.push(r.provenance);
    const a = PriceResponse.parse(r.body).data.attributes;
    for (const m of call.ids) {
      prices[m] = {
        priceUsd: num(a.token_prices?.[m]),
        totalReserveUsd: num(a.total_reserve_in_usd?.[m]),
        volume24hUsd: num(a.h24_volume_usd?.[m]),
      };
    }
  }
  return { prices, provenance };
};
