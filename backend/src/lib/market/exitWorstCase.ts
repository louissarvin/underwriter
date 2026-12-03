import { z } from 'zod';
import { cached, TTL } from '../coingecko/cache.ts';
import { jupGet } from '../jupiter/client.ts';
import { USDC_MINT } from '../../utils/solanaUtils.ts';
import type { HaircutCurve } from './liquidity.ts';

// Same path and query as liquidity.ts quoteExit, so these reads hit the quotes the curve just cached
const ORDER_PATH = '/swap/v2/order';

const Order = z.object({
  outAmount: z.string().nullish(),
  otherAmountThreshold: z.string().nullish(),
  slippageBps: z.number().nullish(),
  inUsdValue: z.number().nullish(),
  outUsdValue: z.number().nullish(),
});

export interface WorstCasePoint {
  multiple: number;
  inUsd: number | null;
  /** USD out at otherAmountThreshold, the minimum fill after slippage. */
  minOutUsd: number | null;
  /** max(0, 1 - minOutUsd / inUsd); null when Jupiter applied no slippage tolerance. */
  worstHaircut: number | null;
  slippageBps: number | null;
  /** False when otherAmountThreshold equals outAmount (quote-only orders without a taker come back with slippageBps 0). */
  thresholdApplied: boolean | null;
}

/** Worst case from one /order body: USD out scaled by otherAmountThreshold / outAmount. */
export const worstCaseOf = (body: unknown): Omit<WorstCasePoint, 'multiple'> => {
  const o = Order.safeParse(body);
  const none = { inUsd: null, minOutUsd: null, worstHaircut: null, slippageBps: null, thresholdApplied: null };
  if (!o.success) return none;
  const { outAmount, otherAmountThreshold, inUsdValue: inUsd, outUsdValue: outUsd } = o.data;
  const slippageBps = o.data.slippageBps ?? null;
  if (!outAmount || !otherAmountThreshold || !(inUsd && inUsd > 0) || outUsd == null) return { ...none, inUsd: inUsd ?? null, slippageBps };
  const out = Number(outAmount);
  const min = Number(otherAmountThreshold);
  if (!(out > 0) || !(min >= 0)) return { ...none, inUsd, slippageBps };
  // A threshold equal to the expected fill says nothing about the worst case; report null, not a fake number
  if (min >= out) return { ...none, inUsd, slippageBps, thresholdApplied: false };
  const minOutUsd = outUsd * (min / out);
  return { inUsd, minOutUsd, worstHaircut: Math.max(0, 1 - minOutUsd / inUsd), slippageBps, thresholdApplied: true };
};

/**
 * Worst-case (after slippage) points for a haircut curve. Display only: the model haircut stays the expected
 * fill. Reads cached /order bodies, so it costs no Jupiter call right after the curve was built.
 */
export const worstCaseCurve = async (curve: HaircutCurve): Promise<WorstCasePoint[]> => {
  const out: WorstCasePoint[] = [];
  for (const p of curve.points) {
    if (p.error || p.haircut === null) {
      out.push({ multiple: p.multiple, inUsd: p.inUsd, minOutUsd: null, worstHaircut: null, slippageBps: null, thresholdApplied: null });
      continue;
    }
    const query: Record<string, string> = { inputMint: curve.mint, outputMint: USDC_MINT, amount: p.amountBaseUnits };
    if (curve.routers === 'metis') query.excludeRouters = 'jupiterz,dflow,okx';
    else if (curve.routers === 'no-rfq') query.excludeRouters = 'jupiterz';
    try {
      const r = await cached('jupiter', ORDER_PATH, query, TTL.jupQuote, () => jupGet<unknown>(ORDER_PATH, query));
      out.push({ multiple: p.multiple, ...worstCaseOf(r.body) });
    } catch {
      out.push({ multiple: p.multiple, inUsd: p.inUsd, minOutUsd: null, worstHaircut: null, slippageBps: null, thresholdApplied: null });
    }
  }
  return out;
};
