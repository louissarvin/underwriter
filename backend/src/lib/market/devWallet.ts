/**
 * Developer-wallet activity in the collateral token over the last 30 days (Coingecko onchain wallet trades and
 * transfers). Live only: developer_address is today's value, so it must never feed PD or the backtest.
 */
import { z } from 'zod';
import { cgCached } from '../coingecko/cache.ts';
import { NETWORK } from '../coingecko/client.ts';
import { nowSec as clockNowSec } from '../clock.ts';
import { FIXTURE_MODE } from '../coingecko/fixtures.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { isPubkey } from '../../utils/solanaUtils.ts';

export const DEV_WALLET_LABEL =
  'Developer wallet activity (current only): Coingecko developer_address is today\'s value and sells routed through other wallets are not seen. Not a model input.';

const HOUR = 3600;
const DAY = 86_400;
export const DEV_WINDOW_DAYS = 30;
const PER_PAGE = 300;
const MAX_PAGES = 3;
// Window end moves hourly, so one fetch per mint per hour at most
const DEV_TTL_SEC = HOUR;
// Coingecko wallet transfers cover Solana from this date (changelog 2026-12-01); earlier transfers are absent, not zero
export const SOLANA_TRANSFERS_SINCE = '2026-12-01T00:00:00Z';
/** Replay mode pins the window end to when the fixtures were recorded so offline runs resolve. */
export const DEV_WALLET_REPLAY_TO = 1796745600; // 2026-12-08T16:00Z, when the fixtures were recorded

/** Thresholds for the live gate; judgment calls, not fitted. */
export const DEV_RULE = {
  minNetSellUsd: 1_000,
  exitShare7d: 0.05,
  exitShare30d: 0.2,
  // Used only when exit liquidity is unknown
  absNetSellUsd7d: 25_000,
} as const;

const Str = z.union([z.string(), z.number()]).nullish();
const TradesBody = z.object({
  data: z.array(
    z.object({
      attributes: z.object({
        tx_hash: z.string(),
        block_timestamp: z.string(),
        from_token_address: z.string(),
        to_token_address: z.string(),
        from_token_amount: Str,
        to_token_amount: Str,
        volume_in_usd: Str,
      }),
    })
  ),
  meta: z.object({ next_cursor: z.string().nullish() }).nullish(),
});
const TransfersBody = z.object({
  data: z.array(
    z.object({
      attributes: z.object({
        tx_hash: z.string(),
        block_timestamp: z.string(),
        direction: z.enum(['in', 'out']),
        token_address: z.string(),
        amount: Str,
        amount_raw: Str,
        decimals: z.number().nullish(),
      }),
    })
  ),
  meta: z.object({ next_cursor: z.string().nullish() }).nullish(),
});

export interface DevTrade {
  tx: string;
  at: number;
  side: 'buy' | 'sell';
  tokens: number;
  usd: number;
}

export interface DevTransfer {
  tx: string;
  at: number;
  direction: 'in' | 'out';
  tokens: number;
}

export interface DevWalletRaw {
  address: string;
  from: number;
  to: number;
  trades: DevTrade[];
  transfers: DevTransfer[];
  truncated: boolean;
  provenance: Provenance[];
}

const n = (v: string | number | null | undefined): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

const ts = (s: string): number => Math.floor(Date.parse(s) / 1000);

/** Side from the token legs, not `kind`, so the direction is always relative to the collateral. */
export const parseTrades = (body: unknown, mint: string): { rows: DevTrade[]; next: string | null } => {
  const p = TradesBody.parse(body);
  const rows: DevTrade[] = [];
  for (const { attributes: a } of p.data) {
    const sell = a.from_token_address === mint;
    const buy = a.to_token_address === mint;
    if (sell === buy) continue;
    const tokens = n(sell ? a.from_token_amount : a.to_token_amount);
    const at = ts(a.block_timestamp);
    if (tokens === null || !Number.isFinite(at)) continue;
    rows.push({ tx: a.tx_hash, at, side: sell ? 'sell' : 'buy', tokens, usd: n(a.volume_in_usd) ?? 0 });
  }
  return { rows, next: p.meta?.next_cursor ?? null };
};

export const parseTransfers = (body: unknown, mint: string): { rows: DevTransfer[]; next: string | null } => {
  const p = TransfersBody.parse(body);
  const rows: DevTransfer[] = [];
  for (const { attributes: a } of p.data) {
    if (a.token_address !== mint) continue;
    const raw = n(a.amount_raw);
    const tokens = n(a.amount) ?? (raw !== null && a.decimals != null ? raw / 10 ** a.decimals : null);
    const at = ts(a.block_timestamp);
    if (tokens === null || !Number.isFinite(at)) continue;
    rows.push({ tx: a.tx_hash, at, direction: a.direction, tokens });
  }
  return { rows, next: p.meta?.next_cursor ?? null };
};

const iso = (unix: number): string => new Date(unix * 1000).toISOString().slice(0, 16);

/** Window [to - 30d, to] with `to` on the hour, so repeat requests within the hour share a cache key. */
export const devWindow = (nowSec: number): { from: number; to: number } => {
  const to = FIXTURE_MODE === 'replay' ? DEV_WALLET_REPLAY_TO : Math.floor(nowSec / HOUR) * HOUR;
  return { from: to - DEV_WINDOW_DAYS * DAY, to };
};

const paged = async <R>(
  path: string,
  base: Record<string, string | number>,
  parse: (body: unknown) => { rows: R[]; next: string | null },
  prov: Provenance[]
): Promise<{ rows: R[]; truncated: boolean }> => {
  const rows: R[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await cgCached<unknown>(path, cursor ? { ...base, cursor } : base, DEV_TTL_SEC);
    prov.push(r.provenance);
    const p = parse(r.body);
    rows.push(...p.rows);
    cursor = p.next;
    if (!cursor) return { rows, truncated: false };
  }
  return { rows, truncated: true };
};

/** Dev trades and transfers in `mint` over the last 30 days: 2 credits per mint, more only past 300 rows. */
export const fetchDevWallet = async (mint: string, address: string, nowSec = clockNowSec()): Promise<DevWalletRaw> => {
  // Upstream value goes into a URL path; only a real pubkey may
  if (!isPubkey(address)) throw new Error('developer_address is not a valid Solana address');
  const { from, to } = devWindow(nowSec);
  const base = { token: mint, from: iso(from), to: iso(to), per_page: PER_PAGE };
  const root = `/onchain/networks/${NETWORK}/wallets/${address}`;
  // Separate lists so provenance order does not depend on which request finishes first
  const tradeProv: Provenance[] = [];
  const transferProv: Provenance[] = [];
  const [trades, transfers] = await Promise.all([
    paged(`${root}/trades`, base, (b) => parseTrades(b, mint), tradeProv),
    paged(`${root}/transfers`, base, (b) => parseTransfers(b, mint), transferProv),
  ]);
  return { address, from, to, trades: trades.rows, transfers: transfers.rows, truncated: trades.truncated || transfers.truncated, provenance: [...tradeProv, ...transferProv] };
};

export interface FlowWindow {
  sells: { count: number; usd: number; tokens: number };
  buys: { count: number; usd: number; tokens: number };
  /** Sells minus buys in USD; positive means the developer is a net seller. */
  netSellUsd: number;
  /** All token transfers in minus out (swap legs included). */
  netFlowTokens: number;
  /** Out-transfers not part of a swap: moves to other wallets or exchanges. */
  nonTradeOut: { count: number; tokens: number };
  /** netSellUsd / exit liquidity. */
  netSellShareOfExit: number | null;
}

export interface DevWalletPanel {
  label: string;
  timing: 'current_only';
  status: 'ok' | 'no_developer' | 'exempt' | 'not_fetched' | 'error';
  address: string | null;
  addressSource: 'coingecko token info developer_address (current value)';
  window: { from: string; to: string } | null;
  d7: FlowWindow | null;
  d30: FlowWindow | null;
  /** netFlowTokens over 30d at today's price; an estimate. */
  netFlowUsdEstimate30d: number | null;
  holding: { coingeckoPct: number | null; jupiterPct: number | null };
  transfersCoverageFrom: string;
  truncated: boolean;
  dumping: boolean;
  dumpingWindow: '7d' | '30d' | null;
  error: string | null;
}

const flow = (raw: DevWalletRaw, since: number, exitUsd: number | null): FlowWindow => {
  const t = raw.trades.filter((x) => x.at >= since);
  const tr = raw.transfers.filter((x) => x.at >= since);
  const tradeTx = new Set(raw.trades.map((x) => x.tx));
  const sum = (xs: DevTrade[]) => ({ count: xs.length, usd: xs.reduce((s, x) => s + x.usd, 0), tokens: xs.reduce((s, x) => s + x.tokens, 0) });
  const sells = sum(t.filter((x) => x.side === 'sell'));
  const buys = sum(t.filter((x) => x.side === 'buy'));
  const netSellUsd = sells.usd - buys.usd;
  const out = tr.filter((x) => x.direction === 'out' && !tradeTx.has(x.tx));
  return {
    sells,
    buys,
    netSellUsd,
    netFlowTokens: tr.reduce((s, x) => s + (x.direction === 'in' ? x.tokens : -x.tokens), 0),
    nonTradeOut: { count: out.length, tokens: out.reduce((s, x) => s + x.tokens, 0) },
    netSellShareOfExit: exitUsd !== null && exitUsd > 0 ? netSellUsd / exitUsd : null,
  };
};

/** Window in which the developer's net selling is large against exit liquidity (or in absolute USD when exit is unknown). */
export const dumpingWindow = (d7: FlowWindow | null, d30: FlowWindow | null): '7d' | '30d' | null => {
  const hit = (f: FlowWindow | null, share: number, abs: number | null): boolean => {
    if (!f || f.netSellUsd < DEV_RULE.minNetSellUsd) return false;
    if (f.netSellShareOfExit !== null) return f.netSellShareOfExit >= share;
    return abs !== null && f.netSellUsd >= abs;
  };
  return hit(d7, DEV_RULE.exitShare7d, DEV_RULE.absNetSellUsd7d) ? '7d' : hit(d30, DEV_RULE.exitShare30d, null) ? '30d' : null;
};

export const emptyDevPanel = (status: DevWalletPanel['status'], holding: DevWalletPanel['holding'], address: string | null = null, error: string | null = null): DevWalletPanel => ({
  label: DEV_WALLET_LABEL,
  timing: 'current_only',
  status,
  address,
  addressSource: 'coingecko token info developer_address (current value)',
  window: null,
  d7: null,
  d30: null,
  netFlowUsdEstimate30d: null,
  holding,
  transfersCoverageFrom: SOLANA_TRANSFERS_SINCE,
  truncated: false,
  dumping: false,
  dumpingWindow: null,
  error,
});

/** Pure: panel from raw activity, today's price and exit liquidity. */
export const buildDevPanel = (raw: DevWalletRaw, o: { priceUsd: number | null; exitLiquidityUsd: number | null; holding: DevWalletPanel['holding'] }): DevWalletPanel => {
  const d7 = flow(raw, raw.to - 7 * DAY, o.exitLiquidityUsd);
  const d30 = flow(raw, raw.from, o.exitLiquidityUsd);
  return {
    ...emptyDevPanel('ok', o.holding, raw.address),
    window: { from: new Date(raw.from * 1000).toISOString(), to: new Date(raw.to * 1000).toISOString() },
    d7,
    d30,
    netFlowUsdEstimate30d: o.priceUsd !== null ? d30.netFlowTokens * o.priceUsd : null,
    truncated: raw.truncated,
    dumping: dumpingWindow(d7, d30) !== null,
    dumpingWindow: dumpingWindow(d7, d30),
  };
};
