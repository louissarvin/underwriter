import { z } from 'zod';
import { planBatchWithGaps } from '../coingecko/batchReplay.ts';
import { cached, TTL } from '../coingecko/cache.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { isPubkey } from '../../utils/solanaUtils.ts';
import { jupGet } from './client.ts';

const TOKENS_PATH = '/tokens/v2/search';
const PRICE_PATH = '/price/v3';
export const TOKENS_MAX = 100; // per Tokens V2 search call
export const PRICE_MAX = 50; // per Price V3 call

const N = z.number().nullish();
const Stats = z
  .object({
    priceChange: N,
    holderChange: N,
    liquidityChange: N,
    buyVolume: N,
    sellVolume: N,
    buyOrganicVolume: N,
    sellOrganicVolume: N,
    numBuys: N,
    numSells: N,
    numTraders: N,
    numOrganicBuyers: N,
    numNetBuyers: N,
  })
  .nullish();

const Token = z.object({
  id: z.string(),
  symbol: z.string().nullish(),
  audit: z
    .object({
      isSus: z.boolean().nullish(),
      mintAuthorityDisabled: z.boolean().nullish(),
      freezeAuthorityDisabled: z.boolean().nullish(),
      topHoldersPercentage: N,
      devBalancePercentage: N,
      devMints: N,
    })
    .nullish(),
  mintAuthority: z.string().nullish(),
  freezeAuthority: z.string().nullish(),
  organicScore: N,
  organicScoreLabel: z.string().nullish(),
  isVerified: z.boolean().nullish(),
  tags: z.array(z.string()).nullish(),
  stats1h: Stats,
  stats24h: Stats,
  liquidity: N,
  holderCount: N,
  usdPrice: N,
  launchpad: z.string().nullish(),
  graduatedAt: z.string().nullish(),
});

export interface JupWindowStats {
  buyVolumeUsd: number | null;
  sellVolumeUsd: number | null;
  organicBuyVolumeUsd: number | null;
  organicSellVolumeUsd: number | null;
  /** Organic share of total volume, 0..1; low share means most volume looks like bots or wash trading. */
  organicShare: number | null;
  numTraders: number | null;
  numOrganicBuyers: number | null;
}

export interface JupToken {
  mint: string;
  symbol: string | null;
  /** Present only when Jupiter flags the token; absence is not proof of safety. */
  isSus: boolean;
  mintAuthorityDisabled: boolean | null;
  freezeAuthorityDisabled: boolean | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  /** 0..100 scale. */
  topHoldersPct: number | null;
  /** 0..100 scale. */
  devBalancePct: number | null;
  devMints: number | null;
  organicScore: number | null;
  organicScoreLabel: string | null;
  isVerified: boolean | null;
  tags: string[];
  liquidityUsd: number | null;
  holderCount: number | null;
  usdPrice: number | null;
  launchpad: string | null;
  graduatedAt: string | null;
  h1: JupWindowStats | null;
  h24: JupWindowStats | null;
}

const fin = (x: number | null | undefined): number | null => (typeof x === 'number' && Number.isFinite(x) ? x : null);

const windowStats = (s: z.infer<typeof Stats>): JupWindowStats | null => {
  if (!s) return null;
  const buy = fin(s.buyVolume);
  const sell = fin(s.sellVolume);
  const ob = fin(s.buyOrganicVolume);
  const os = fin(s.sellOrganicVolume);
  const total = (buy ?? 0) + (sell ?? 0);
  return {
    buyVolumeUsd: buy,
    sellVolumeUsd: sell,
    organicBuyVolumeUsd: ob,
    organicSellVolumeUsd: os,
    organicShare: total > 0 && (ob !== null || os !== null) ? Math.min(1, ((ob ?? 0) + (os ?? 0)) / total) : null,
    numTraders: fin(s.numTraders),
    numOrganicBuyers: fin(s.numOrganicBuyers),
  };
};

export const parseJupToken = (raw: unknown): JupToken | null => {
  const p = Token.safeParse(raw);
  if (!p.success) return null;
  const t = p.data;
  return {
    mint: t.id,
    symbol: t.symbol ?? null,
    isSus: t.audit?.isSus === true,
    mintAuthorityDisabled: t.audit?.mintAuthorityDisabled ?? null,
    freezeAuthorityDisabled: t.audit?.freezeAuthorityDisabled ?? null,
    mintAuthority: t.mintAuthority ?? null,
    freezeAuthority: t.freezeAuthority ?? null,
    topHoldersPct: fin(t.audit?.topHoldersPercentage),
    devBalancePct: fin(t.audit?.devBalancePercentage),
    devMints: fin(t.audit?.devMints),
    organicScore: fin(t.organicScore),
    organicScoreLabel: t.organicScoreLabel ?? null,
    isVerified: t.isVerified ?? null,
    tags: t.tags ?? [],
    liquidityUsd: fin(t.liquidity),
    holderCount: fin(t.holderCount),
    usdPrice: fin(t.usdPrice),
    launchpad: t.launchpad ?? null,
    graduatedAt: t.graduatedAt ?? null,
    h1: windowStats(t.stats1h),
    h24: windowStats(t.stats24h),
  };
};

const uniqueMints = (mints: string[]): string[] => {
  const u = [...new Set(mints)].sort();
  for (const m of u) if (!isPubkey(m)) throw new Error(`Invalid mint: ${String(m).slice(0, 64)}`);
  return u;
};

/**
 * Jupiter Tokens V2 by mint, 100 per call. Mints Jupiter does not know are absent from the map; replay mints with no
 * recording are listed in `unrecorded` instead, since their absence says nothing about Jupiter.
 */
export const getJupTokens = async (mints: string[]): Promise<{ tokens: Record<string, JupToken>; unrecorded: string[]; provenance: Provenance[] }> => {
  const tokens: Record<string, JupToken> = {};
  const provenance: Provenance[] = [];
  const plan = await planBatchWithGaps({ source: 'jupiter', path: TOKENS_PATH, param: 'query' }, uniqueMints(mints), TOKENS_MAX, { partial: true });
  for (const call of plan.calls) {
    const query = call.query as Record<string, string>;
    const r = await cached('jupiter', TOKENS_PATH, query, TTL.jupTokens, () => jupGet<unknown>(TOKENS_PATH, query));
    provenance.push(r.provenance);
    if (!Array.isArray(r.body)) throw new Error('Jupiter tokens: unexpected shape');
    const want = new Set(call.ids);
    // Search can return fuzzy matches; keep exact mint hits only
    for (const raw of r.body) {
      const t = parseJupToken(raw);
      if (t && want.has(t.mint)) tokens[t.mint] = t;
    }
  }
  return { tokens, unrecorded: plan.unrecorded, provenance };
};

const PriceEntry = z.object({ usdPrice: z.number().nullish(), blockId: z.number().nullish(), liquidity: z.number().nullish() });

export interface JupPrice {
  usdPrice: number;
  blockId: number | null;
  liquidityUsd: number | null;
}

/**
 * Jupiter Price V3, 50 per call. Tokens without a reliable price are omitted upstream, so a mint missing
 * from `prices` is itself the signal (listed in `omitted`).
 */
export const getJupPrices = async (mints: string[]): Promise<{ prices: Record<string, JupPrice>; omitted: string[]; unrecorded: string[]; provenance: Provenance[] }> => {
  const prices: Record<string, JupPrice> = {};
  const omitted: string[] = [];
  const provenance: Provenance[] = [];
  const plan = await planBatchWithGaps({ source: 'jupiter', path: PRICE_PATH, param: 'ids' }, uniqueMints(mints), PRICE_MAX, { partial: true });
  for (const call of plan.calls) {
    const query = call.query as Record<string, string>;
    const r = await cached('jupiter', PRICE_PATH, query, TTL.jupPrice, () => jupGet<unknown>(PRICE_PATH, query));
    provenance.push(r.provenance);
    const body = (r.body ?? {}) as Record<string, unknown>;
    // A recorded call that listed the mint but has no entry for it is a real omission, not a gap
    for (const m of call.ids) {
      const p = PriceEntry.safeParse(body[m]);
      const usd = p.success ? fin(p.data.usdPrice) : null;
      if (usd === null || usd <= 0) omitted.push(m);
      else prices[m] = { usdPrice: usd, blockId: p.success ? (p.data.blockId ?? null) : null, liquidityUsd: p.success ? fin(p.data.liquidity) : null };
    }
  }
  return { prices, omitted, unrecorded: plan.unrecorded, provenance };
};
