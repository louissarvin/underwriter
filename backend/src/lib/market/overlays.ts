import { z } from 'zod';
import { cgCached, TTL } from '../coingecko/cache.ts';
import { errorStatus, NETWORK } from '../coingecko/client.ts';
import { ProvenanceCollector, type Provenance } from '../coingecko/provenance.ts';
import { nowSec } from '../clock.ts';
import { assertMint, getTokenMarket, num, rankPools, type PoolSummary } from './liquidity.ts';

const DAY = 86_400;
const LP_WINDOW_DAYS = 7;
/** Coingecko tracks liquidity events only on these Solana DEXes (others return 400). */
export const LP_EVENT_DEXES = new Set(['pumpswap', 'meteora-damm-v2']);

const YesNo = z.string().nullish();
const InfoResponse = z.object({
  data: z.object({
    attributes: z.object({
      mint_authority: YesNo,
      freeze_authority: YesNo,
      developer_address: z.string().nullish(),
      developer_holding_percentage: z.union([z.string(), z.number()]).nullish(),
      gt_score: z.number().nullish(),
      gt_verified: z.boolean().nullish(),
      holders: z
        .object({
          count: z.number().nullish(),
          distribution_percentage: z.record(z.string(), z.union([z.string(), z.number()])).nullish(),
          last_updated: z.string().nullish(),
        })
        .nullish(),
    }),
  }),
});

const TopHoldersResponse = z.object({
  data: z.object({
    attributes: z.object({
      last_updated_at: z.string().nullish(),
      holders: z.array(
        z.object({ rank: z.number(), address: z.string(), label: z.string().nullish(), percentage: z.union([z.string(), z.number()]).nullish() })
      ),
    }),
  }),
});

const HoldersChartResponse = z.object({
  data: z.object({ attributes: z.object({ token_holders_list: z.array(z.tuple([z.string(), z.number()])) }) }),
});

const LiquidityEventsResponse = z.object({
  data: z.array(
    z.object({
      attributes: z.object({
        block_timestamp: z.string(),
        kind: z.string(),
        volume_in_usd: z.union([z.string(), z.number()]).nullish(),
        tx_from_address: z.string().nullish(),
      }),
    })
  ),
  meta: z.object({ next_cursor: z.string().nullish() }).nullish(),
});

export type FieldTiming = 'current_only' | 'point_in_time';

/** current_only fields are today's snapshot: using them for a past loan is lookahead. */
export const OVERLAY_FIELD_TIMING: Record<string, FieldTiming> = {
  mintAuthority: 'current_only',
  freezeAuthority: 'current_only',
  developerHoldingPct: 'current_only',
  top10Pct: 'current_only',
  holderCount: 'current_only',
  gtScore: 'current_only',
  topHolders: 'current_only',
  holdersTrend: 'point_in_time', // holders_chart: daily (30d) or weekly (max) points
  lpRemovals: 'point_in_time', // event timestamps; coverage starts May 2026
};

export interface HoldersTrend {
  fromDate: string;
  fromCount: number;
  toDate: string;
  toCount: number;
  changePct: number;
}

export interface LpRemovals {
  supported: boolean;
  poolAddress: string;
  dex: string | null;
  windowDays: number;
  count: number;
  removedUsd: number;
  reserveUsd: number | null;
  /** removedUsd / (removedUsd + current reserve). */
  removedShare: number | null;
  /** True if the 50-per-page scan stopped before covering the window. */
  truncated: boolean;
}

export interface Overlay {
  mint: string;
  asOf: string | null;
  /** True when asOf is in the past, so current_only fields leak future information. */
  lookahead: boolean;
  mintAuthority: boolean | null;
  freezeAuthority: boolean | null;
  developerAddress: string | null;
  developerHoldingPct: number | null;
  top10Pct: number | null;
  holderCount: number | null;
  gtScore: number | null;
  gtVerified: boolean | null;
  topHolders: { rank: number; address: string; label: string | null; pct: number | null }[];
  holdersTrend: HoldersTrend | null;
  lpRemovals: LpRemovals | null;
  rugScore: number;
  /** Rug inputs that were observed (not null); 0 means every fetch failed and rugScore carries no information. */
  signalCount: number;
  reasons: string[];
  timing: Record<string, FieldTiming>;
  errors: string[];
  provenance: Provenance[];
}

export interface RugInputs {
  mintAuthority: boolean | null;
  freezeAuthority: boolean | null;
  top10Pct: number | null;
  developerHoldingPct: number | null;
  gtScore: number | null;
  holdersChangePct: number | null;
  lpRemovedShare: number | null;
  /** Tokenized stocks keep authorities by design. */
  authorityExempt?: boolean;
}

const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/**
 * Underwriter's heuristic rug score, not a Coingecko field. Noisy-OR of weighted signals:
 * rug = 1 - prod(1 - w_i * x_i), x_i in [0,1]. Weights are judgment calls to be calibrated on Offerbook defaults:
 * mint authority 0.30, freeze authority 0.25, top-10 share 0.30 (30% -> 0, 80% -> 1), dev holding 0.20 (0 -> 20%),
 * GT score 0.15 (70 -> 0, 20 -> 1), 30d holder decline 0.15 (0 -> -20%), 7d LP removed share 0.35 (0 -> 50%).
 */
export const rugScore = (i: RugInputs): { score: number; reasons: string[]; signalCount: number } => {
  const signals: { w: number; x: number; why: string }[] = [];
  if (!i.authorityExempt && i.mintAuthority) signals.push({ w: 0.3, x: 1, why: 'Mint authority is enabled: supply can be inflated' });
  if (!i.authorityExempt && i.freezeAuthority) signals.push({ w: 0.25, x: 1, why: 'Freeze authority is enabled: accounts can be frozen' });
  if (i.top10Pct !== null) signals.push({ w: 0.3, x: clamp01((i.top10Pct - 30) / 50), why: `Top 10 holders own ${i.top10Pct.toFixed(1)}% of supply` });
  if (i.developerHoldingPct !== null) signals.push({ w: 0.2, x: clamp01(i.developerHoldingPct / 20), why: `Developer holds ${i.developerHoldingPct.toFixed(1)}% of supply` });
  if (i.gtScore !== null) signals.push({ w: 0.15, x: clamp01((70 - i.gtScore) / 50), why: `GT score ${i.gtScore.toFixed(0)}/100` });
  if (i.holdersChangePct !== null) signals.push({ w: 0.15, x: clamp01(-i.holdersChangePct / 20), why: `Holder count ${i.holdersChangePct.toFixed(1)}% over 30d` });
  if (i.lpRemovedShare !== null) signals.push({ w: 0.35, x: clamp01(i.lpRemovedShare / 0.5), why: `${(i.lpRemovedShare * 100).toFixed(1)}% of top pool liquidity removed in ${LP_WINDOW_DAYS}d` });

  let survive = 1;
  for (const s of signals) survive *= 1 - s.w * s.x;
  const reasons = signals
    .filter((s) => s.w * s.x >= 0.03)
    .sort((a, b) => b.w * b.x - a.w * a.x)
    .map((s) => s.why);
  const observed = [i.mintAuthority, i.freezeAuthority, i.top10Pct, i.developerHoldingPct, i.gtScore, i.holdersChangePct, i.lpRemovedShare];
  return { score: clamp01(1 - survive), reasons, signalCount: observed.filter((x) => x !== null).length };
};

const yes = (v: string | null | undefined): boolean | null => (v === 'yes' ? true : v === 'no' ? false : null);

/** Holder count change over the 30 days ending at asOf, from holders_chart points at or before asOf. */
export const holdersTrendAt = (points: [string, number][], asOf: number): HoldersTrend | null => {
  const pts = points.map(([d, c]) => ({ t: Date.parse(d) / 1000, d, c })).filter((p) => Number.isFinite(p.t) && p.t <= asOf).sort((a, b) => a.t - b.t);
  const to = pts[pts.length - 1];
  if (!to) return null;
  const from = [...pts].reverse().find((p) => p.t <= to.t - 25 * DAY) ?? pts[0];
  if (from === to || from.c <= 0) return null;
  return { fromDate: from.d, fromCount: from.c, toDate: to.d, toCount: to.c, changePct: ((to.c - from.c) / from.c) * 100 };
};

const fetchLpRemovals = async (pool: PoolSummary, asOf: number, prov: ProvenanceCollector): Promise<LpRemovals> => {
  const base: LpRemovals = {
    supported: true,
    poolAddress: pool.address,
    dex: pool.dex,
    windowDays: LP_WINDOW_DAYS,
    count: 0,
    removedUsd: 0,
    reserveUsd: pool.reserveUsd,
    removedShare: null,
    truncated: false,
  };
  const path = `/onchain/networks/${NETWORK}/pools/${pool.address}/liquidity_events`;
  const from = asOf - LP_WINDOW_DAYS * DAY;
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    let body;
    try {
      // Event feed is real-time upstream; short TTL keeps repeat views free
      const r = await cgCached<unknown>(path, { kind: 'remove', per_page: 50, cursor }, TTL.liquidityEvents);
      prov.add(r.provenance);
      body = LiquidityEventsResponse.parse(r.body);
    } catch (err) {
      if (errorStatus(err) === 400) return { ...base, supported: false };
      throw err;
    }
    let reachedStart = false;
    for (const e of body.data) {
      const t = Date.parse(e.attributes.block_timestamp) / 1000;
      if (t > asOf) continue;
      if (t < from) {
        reachedStart = true;
        continue;
      }
      if (e.attributes.kind !== 'remove') continue;
      base.count++;
      base.removedUsd += num(e.attributes.volume_in_usd) ?? 0;
    }
    cursor = body.meta?.next_cursor ?? undefined;
    if (reachedStart || !cursor) break;
    if (page === 2) base.truncated = true;
  }
  const denom = base.removedUsd + (base.reserveUsd ?? 0);
  base.removedShare = denom > 0 ? base.removedUsd / denom : null;
  return base;
};

/**
 * Risk overlays from Coingecko token info, top holders, holders chart and LP removal events on the top pool.
 * asOf (unix s) filters the point-in-time fields; current_only fields are still today's values (see `lookahead`).
 */
export const getOverlay = async (mint: string, opts: { asOf?: number; authorityExempt?: boolean } = {}): Promise<Overlay> => {
  assertMint(mint);
  const now = nowSec();
  const asOf = Math.min(opts.asOf ?? now, now);
  const prov = new ProvenanceCollector();
  const errors: string[] = [];
  const fail = (what: string) => (err: unknown) => {
    errors.push(`${what}: ${err instanceof Error ? err.message.slice(0, 160) : 'failed'}`);
    return null;
  };

  const base = `/onchain/networks/${NETWORK}/tokens/${mint}`;
  const [info, top, chart, market] = await Promise.all([
    cgCached<unknown>(`${base}/info`, {}, TTL.tokenInfo).catch(fail('info')),
    cgCached<unknown>(`${base}/top_holders`, { holders: 20 }, TTL.topHolders).catch(fail('top_holders')),
    cgCached<unknown>(`${base}/holders_chart`, { days: now - asOf > 25 * DAY ? 'max' : '30' }, TTL.holdersChart).catch(fail('holders_chart')),
    getTokenMarket(mint).catch(fail('token')),
  ]);

  const infoA = info ? InfoResponse.safeParse(info.body) : null;
  const a = infoA?.success ? infoA.data.data.attributes : null;
  if (info) prov.add(info.provenance);
  if (infoA && !infoA.success) errors.push('info: unexpected shape');

  const topP = top ? TopHoldersResponse.safeParse(top.body) : null;
  if (top) prov.add(top.provenance);
  const topHolders = topP?.success
    ? topP.data.data.attributes.holders.slice(0, 10).map((h) => ({ rank: h.rank, address: h.address, label: h.label ?? null, pct: num(h.percentage) }))
    : [];

  const chartP = chart ? HoldersChartResponse.safeParse(chart.body) : null;
  if (chart) prov.add(chart.provenance);
  const holdersTrend = chartP?.success ? holdersTrendAt(chartP.data.data.attributes.token_holders_list, asOf) : null;

  let lpRemovals: LpRemovals | null = null;
  if (market) {
    prov.add(market.provenance);
    const pool = rankPools(market.topPools, mint)[0];
    if (pool && pool.dex && LP_EVENT_DEXES.has(pool.dex)) {
      lpRemovals = await fetchLpRemovals(pool, asOf, prov).catch(fail('liquidity_events'));
    }
  }

  const fields = {
    mintAuthority: yes(a?.mint_authority),
    freezeAuthority: yes(a?.freeze_authority),
    developerAddress: a?.developer_address ?? null,
    developerHoldingPct: num(a?.developer_holding_percentage),
    top10Pct: num(a?.holders?.distribution_percentage?.top_10),
    holderCount: a?.holders?.count ?? null,
    gtScore: a?.gt_score ?? null,
    gtVerified: a?.gt_verified ?? null,
  };
  const rug = rugScore({
    ...fields,
    holdersChangePct: holdersTrend?.changePct ?? null,
    lpRemovedShare: lpRemovals?.supported ? lpRemovals.removedShare : null,
    authorityExempt: opts.authorityExempt,
  });

  return {
    mint,
    asOf: opts.asOf !== undefined ? new Date(asOf * 1000).toISOString() : null,
    lookahead: now - asOf > DAY,
    ...fields,
    topHolders,
    holdersTrend,
    lpRemovals,
    rugScore: rug.score,
    signalCount: rug.signalCount,
    reasons: rug.reasons,
    timing: OVERLAY_FIELD_TIMING,
    errors,
    provenance: prov.list(),
  };
};
