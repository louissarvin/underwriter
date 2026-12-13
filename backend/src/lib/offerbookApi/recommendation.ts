import { z } from 'zod';
import { cached, SOURCE_BASE, TTL } from '../coingecko/cache.ts';
import { FixtureMissingError } from '../coingecko/fixtures.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { HttpError } from '../jupiter/client.ts';
import { assertMint } from '../market/liquidity.ts';
import { sleep } from '../../utils/miscUtils.ts';

const N = z.number().nullish();
const Recommendation = z.object({
  tier: z.string().nullish(),
  term_days: N,
  ltv_pct: N,
  apy_pct: N,
  collateral_amount: N,
  breakdown: z
    .object({
      risk_free_pct: N,
      expected_loss_premium_pct: N,
      liquidity_premium_pct: N,
      volatility_used: N,
      z_score: N,
      stablecoin_cap_applied: z.boolean().nullish(),
      tier_cap_applied: z.boolean().nullish(),
    })
    .nullish(),
  inputs: z
    .object({
      market_cap_usd: N,
      avg_daily_volume_usd: N,
      volatility_30d: N,
      volatility_90d: N,
      price_usd: N,
      slippage_notional_usd: N,
      data_age_secs: N,
    })
    .nullish(),
  warnings: z.array(z.unknown()).nullish(),
});

export type OfferbookRecommendation = z.infer<typeof Recommendation>;

export interface OfferbookBaseline {
  ok: boolean;
  recommendation: OfferbookRecommendation | null;
  error: string | null;
  fetchedAt: string | null;
  provenance: Provenance | null;
}

// Undocumented public API: be polite, one request at a time with spacing
let nextSlot = 0;
const polite = async (): Promise<void> => {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + 1000;
  if (at > now) await sleep(at - now);
};

const fetchJson = async (path: string, query: Record<string, string>): Promise<unknown> => {
  await polite();
  const url = `${SOURCE_BASE.offerbook}${path}?${new URLSearchParams(query)}`;
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new HttpError(res.status, url, (await res.text()).slice(0, 200));
  return res.json();
};

/**
 * Offerbook's in-app lender recommendation (incumbent baseline only; undocumented, may change).
 * Never throws: failures return ok=false so callers can render without it.
 */
export const getOfferbookRecommendation = async (
  mint: string,
  termDays: number,
  principalBaseUnits: bigint | string
): Promise<OfferbookBaseline> => {
  try {
    assertMint(mint);
    if (!Number.isInteger(termDays) || termDays < 1 || termDays > 90) throw new Error('termDays must be an integer in [1, 90]');
    const principal = BigInt(principalBaseUnits);
    if (principal <= 0n) throw new Error('principal must be positive');
    const path = `/tokens/${mint}/recommendation`;
    const query = { side: 'lender', termDays: String(termDays), principalAmount: principal.toString() };
    const r = await cached('offerbook', path, query, TTL.offerbookRec, () => fetchJson(path, query));
    const parsed = Recommendation.safeParse(r.body);
    if (!parsed.success) return { ok: false, recommendation: null, error: 'unexpected response shape', fetchedAt: r.fetchedAt, provenance: r.provenance };
    return { ok: true, recommendation: parsed.data, error: null, fetchedAt: r.fetchedAt, provenance: r.provenance };
  } catch (err) {
    // Replay records only some (mint, term, principal) combinations; say so instead of the fixture key
    if (err instanceof FixtureMissingError) return { ok: false, recommendation: null, error: 'Not in the recorded data set (FIXTURES=1)', fetchedAt: null, provenance: null };
    return { ok: false, recommendation: null, error: err instanceof Error ? err.message.slice(0, 200) : 'failed', fetchedAt: null, provenance: null };
  }
};
