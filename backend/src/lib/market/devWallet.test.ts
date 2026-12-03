import { describe, expect, mock, test } from 'bun:test';

const MINT = '9cRCn9rGT8V2imeM2BaKs13yhMEais3ruM3rPvTGpump';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEV = 'yHCxHBEaJW5tbndqC8JciSThr7U1cqLpdcsvHcx6PRe';
const NOW = 1796745600; // 2026-12-08T16:00Z
const DAY = 86_400;
const at = (s: number) => new Date(s * 1000).toISOString();

const trade = (tx: string, t: number, side: 'buy' | 'sell', tokens: string, usd: string) => ({
  id: tx,
  type: 'trade',
  attributes: {
    tx_hash: tx,
    block_timestamp: at(t),
    kind: side,
    from_token_address: side === 'sell' ? MINT : USDC,
    to_token_address: side === 'sell' ? USDC : MINT,
    from_token_amount: side === 'sell' ? tokens : usd,
    to_token_amount: side === 'sell' ? usd : tokens,
    volume_in_usd: usd,
  },
});
const transfer = (tx: string, t: number, direction: 'in' | 'out', amount: string | null, raw = '0') => ({
  id: tx,
  type: 'transfer',
  attributes: { tx_hash: tx, block_timestamp: at(t), direction, token_address: MINT, amount, amount_raw: raw, decimals: 6 },
});

const calls: { path: string; query: Record<string, unknown> }[] = [];
let tradePages: unknown[] = [];
let transferPages: unknown[] = [];
const fakeCgGet = async (path: string, query: Record<string, unknown> = {}): Promise<unknown> => {
  calls.push({ path, query });
  const pages = path.endsWith('/trades') ? tradePages : transferPages;
  const i = query.cursor ? Number(query.cursor) : 0;
  return pages[i];
};
const realClient = await import('../coingecko/client.ts');
mock.module('../coingecko/client.ts', () => ({ ...realClient, cgGet: fakeCgGet, assertCreditFloor: async () => null }));
mock.module('../prisma.ts', () => ({ prismaQuery: { apiCache: { findUnique: async () => null, upsert: async () => ({}) } } }));

const dw = await import('./devWallet.ts');
const { liveGate, exemptionsFor } = await import('./liveRisk.ts');
const cache = await import('../coingecko/cache.ts');

describe('dev wallet parsing', () => {
  test('trade side comes from the token legs, not kind', () => {
    const body = {
      data: [trade('a', NOW - 100, 'sell', '1000', '50'), { ...trade('b', NOW - 50, 'buy', '10', '1'), attributes: { ...trade('b', NOW - 50, 'buy', '10', '1').attributes, kind: 'sell' } }],
      meta: { next_cursor: null },
    };
    const r = dw.parseTrades(body, MINT);
    expect(r.rows.map((x) => [x.side, x.tokens, x.usd])).toEqual([
      ['sell', 1000, 50],
      ['buy', 10, 1],
    ]);
    expect(r.next).toBeNull();
  });

  test('trades not touching the mint are dropped', () => {
    const t = trade('c', NOW, 'sell', '5', '5');
    const other = { ...t, attributes: { ...t.attributes, from_token_address: USDC, to_token_address: USDC } };
    expect(dw.parseTrades({ data: [other], meta: null }, MINT).rows).toHaveLength(0);
  });

  test('transfer amount falls back to amount_raw / 10^decimals', () => {
    const r = dw.parseTransfers({ data: [transfer('t', NOW, 'out', null, '2500000')], meta: { next_cursor: 'x' } }, MINT);
    expect(r.rows[0].tokens).toBe(2.5);
    expect(r.next).toBe('x');
  });

  test('window ends on the hour and spans 30 days', () => {
    const w = dw.devWindow(NOW + 1234);
    expect(w.to).toBe(NOW);
    expect(w.to - w.from).toBe(30 * DAY);
  });
});

describe('dev wallet panel', () => {
  const raw = (trades: ReturnType<typeof dw.parseTrades>['rows'], transfers: ReturnType<typeof dw.parseTransfers>['rows']) => ({
    address: DEV,
    from: NOW - 30 * DAY,
    to: NOW,
    trades,
    transfers,
    truncated: false,
    provenance: [],
  });
  const holding = { coingeckoPct: 2, jupiterPct: null };

  test('7d and 30d windows, net sell, swap legs excluded from non-trade outflow', () => {
    const trades = [
      { tx: 's1', at: NOW - 2 * DAY, side: 'sell' as const, tokens: 1000, usd: 6000 },
      { tx: 'b1', at: NOW - 20 * DAY, side: 'buy' as const, tokens: 100, usd: 500 },
    ];
    const transfers = [
      { tx: 's1', at: NOW - 2 * DAY, direction: 'out' as const, tokens: 1000 },
      { tx: 'cex', at: NOW - 3 * DAY, direction: 'out' as const, tokens: 400 },
      { tx: 'in', at: NOW - 1 * DAY, direction: 'in' as const, tokens: 50 },
    ];
    const p = dw.buildDevPanel(raw(trades, transfers), { priceUsd: 6, exitLiquidityUsd: 100_000, holding });
    expect(p.status).toBe('ok');
    expect(p.d7?.netSellUsd).toBe(6000);
    expect(p.d30?.netSellUsd).toBe(5500);
    expect(p.d7?.nonTradeOut).toEqual({ count: 1, tokens: 400 });
    expect(p.d30?.netFlowTokens).toBe(-1350);
    expect(p.netFlowUsdEstimate30d).toBe(-8100);
    expect(p.d7?.netSellShareOfExit).toBeCloseTo(0.06, 10);
    expect(p.dumping).toBe(true);
    expect(p.dumpingWindow).toBe('7d');
    expect(p.timing).toBe('current_only');
  });

  test('small or net-buying developers are not dumping', () => {
    const small = dw.buildDevPanel(raw([{ tx: 's', at: NOW - DAY, side: 'sell', tokens: 1, usd: 900 }], []), { priceUsd: 1, exitLiquidityUsd: 1000, holding });
    expect(small.dumping).toBe(false);
    const buyer = dw.buildDevPanel(
      raw(
        [
          { tx: 's', at: NOW - DAY, side: 'sell', tokens: 1, usd: 50_000 },
          { tx: 'b', at: NOW - DAY, side: 'buy', tokens: 1, usd: 60_000 },
        ],
        []
      ),
      { priceUsd: 1, exitLiquidityUsd: 10_000, holding }
    );
    expect(buyer.dumping).toBe(false);
  });

  test('30d rule fires when 7d is quiet; unknown exit uses the absolute 7d floor only', () => {
    const old = [{ tx: 's', at: NOW - 15 * DAY, side: 'sell' as const, tokens: 1, usd: 30_000 }];
    expect(dw.buildDevPanel(raw(old, []), { priceUsd: 1, exitLiquidityUsd: 100_000, holding }).dumpingWindow).toBe('30d');
    expect(dw.buildDevPanel(raw(old, []), { priceUsd: 1, exitLiquidityUsd: null, holding }).dumping).toBe(false);
    const recent = [{ tx: 's', at: NOW - DAY, side: 'sell' as const, tokens: 1, usd: 30_000 }];
    expect(dw.buildDevPanel(raw(recent, []), { priceUsd: 1, exitLiquidityUsd: null, holding }).dumpingWindow).toBe('7d');
  });

  test('gate adds a dev_selling caution, but never for majors', () => {
    const p = dw.buildDevPanel(raw([{ tx: 's', at: NOW - DAY, side: 'sell', tokens: 1, usd: 20_000 }], []), { priceUsd: 1, exitLiquidityUsd: 100_000, holding });
    const base = { jup: null, jupPriceReturned: true, info: null, liquidity: null, overhang: null, classHint: 'launchpad' as const, devWallet: p };
    const g = liveGate({ ...base, exempt: exemptionsFor(MINT) });
    expect(g.gate).toBe('caution');
    expect(g.reasons.map((r) => r.code)).toContain('dev_selling');
    expect(g.reasons.find((r) => r.code === 'dev_selling')?.message).toContain('$20,000');
    const sol = liveGate({ ...base, exempt: exemptionsFor('So11111111111111111111111111111111111111112') });
    expect(sol.reasons.map((r) => r.code)).not.toContain('dev_selling');
  });
});

describe('fetchDevWallet', () => {
  test('one call per endpoint, token-filtered 30-day window, 300 per page', async () => {
    cache._resetMemoryCache();
    calls.length = 0;
    tradePages = [{ data: [trade('a', NOW - DAY, 'sell', '10', '100')], meta: { next_cursor: null } }];
    transferPages = [{ data: [transfer('a', NOW - DAY, 'out', '10')], meta: { next_cursor: null } }];
    const r = await dw.fetchDevWallet(MINT, DEV, NOW + 10);
    expect(calls.map((c) => c.path).sort()).toEqual([`/onchain/networks/solana/wallets/${DEV}/trades`, `/onchain/networks/solana/wallets/${DEV}/transfers`]);
    expect(calls[0].query).toMatchObject({ token: MINT, from: '2026-11-08T16:00', to: '2026-12-08T16:00', per_page: 300 });
    expect(r.trades).toHaveLength(1);
    expect(r.transfers).toHaveLength(1);
    expect(r.provenance).toHaveLength(2);
    expect(r.truncated).toBe(false);
  });

  test('follows cursors up to the page cap and flags truncation', async () => {
    cache._resetMemoryCache();
    calls.length = 0;
    tradePages = [0, 1, 2].map((i) => ({ data: [trade(`t${i}`, NOW - DAY, 'buy', '1', '1')], meta: { next_cursor: String(i + 1) } }));
    transferPages = [{ data: [], meta: { next_cursor: null } }];
    const r = await dw.fetchDevWallet(MINT, DEV, NOW + 20);
    expect(r.trades).toHaveLength(3);
    expect(r.truncated).toBe(true);
    expect(calls.filter((c) => c.path.endsWith('/trades'))).toHaveLength(3);
  });

  test('rejects a non-pubkey developer address before any call', async () => {
    calls.length = 0;
    await expect(dw.fetchDevWallet(MINT, '../../key')).rejects.toThrow('not a valid Solana address');
    expect(calls).toHaveLength(0);
  });
});
