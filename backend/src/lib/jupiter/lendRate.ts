import { z } from 'zod';
import { cached, TTL } from '../coingecko/cache.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { USDC_MINT } from '../../utils/solanaUtils.ts';
import { jupGet } from './client.ts';

const EarnToken = z.object({
  symbol: z.string(),
  assetAddress: z.string(),
  supplyRate: z.union([z.string(), z.number()]),
  rewardsRate: z.union([z.string(), z.number()]),
  totalRate: z.union([z.string(), z.number()]),
});

export interface HurdleRate {
  /** Decimal, e.g. 0.0345. */
  apy: number;
  totalRateBps: number;
  supplyRateBps: number;
  rewardsRateBps: number;
  symbol: string;
  fetchedAt: string;
  provenance: Provenance;
}

const PATH = '/lend/v1/earn/tokens';

const toBps = (v: string | number, field: string): number => {
  const n = Number(v);
  // Live API returns integer bps (1e4 units); the OpenAPI example shows decimals
  if (!Number.isFinite(n) || n < 0 || n >= 10_000) throw new Error(`Jupiter Lend ${field} out of range: ${v}`);
  return n;
};

/** GET /lend/v1/earn/tokens through the shared cache and Jupiter rate queue; one upstream call serves every caller. */
export const getEarnTokens = () => cached('jupiter', PATH, {}, TTL.jupLend, () => jupGet<unknown>(PATH));

/** Jupiter Lend USDC earn rate (supply + rewards), the lender's opportunity cost. */
export const getHurdleRate = async (): Promise<HurdleRate> => {
  const r = await getEarnTokens();
  const list = z.array(z.unknown()).parse(r.body);
  const usdc = list.map((t) => EarnToken.safeParse(t)).find((p) => p.success && p.data.assetAddress === USDC_MINT);
  if (!usdc?.success) throw new Error('Jupiter Lend: no USDC earn market in response');
  const totalRateBps = toBps(usdc.data.totalRate, 'totalRate');
  return {
    apy: totalRateBps / 10_000,
    totalRateBps,
    supplyRateBps: toBps(usdc.data.supplyRate, 'supplyRate'),
    rewardsRateBps: toBps(usdc.data.rewardsRate, 'rewardsRate'),
    symbol: usdc.data.symbol,
    fetchedAt: r.fetchedAt,
    provenance: r.provenance,
  };
};
