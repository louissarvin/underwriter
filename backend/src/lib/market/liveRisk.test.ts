import { beforeEach, describe, expect, mock, test } from 'bun:test';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ANSEM = '9cRCn9rGT8V2imeM2BaKs13yhMEais3ruM3rPvTGpump';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const ANSEM_POOL = 'FnzKY6x7entQ1eR3D225dQyT7ybfka4PskBMQhb8L3CC';
const SOL_POOL = 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE';
const FAKE_POOL = '8VRxtBjtdA4t4WxqWVHqpoQTGLSLSPcGWtLw2P2XX7kj';
const MONERO = 'H5Ga3XaFqXbB1DD13Bhq3TDCNRf1JcACBrPwWpYxpump';
const ANSEM_DEV = 'yHCxHBEaJW5tbndqC8JciSThr7U1cqLpdcsvHcx6PRe';

const cgCalls: { path: string; query: Record<string, unknown> }[] = [];
const jupCalls: { path: string; query: Record<string, string> }[] = [];

const poolBody = (address: string, base: string, quote: string, o: { baseLiq: string; quoteLiq: string; reserve: string; locked: string | null; netH1: string; netH24: string }) => ({
  id: `solana_${address}`,
  type: 'pool',
  attributes: {
    address,
    name: 'X / Y',
    reserve_in_usd: o.reserve,
    locked_liquidity_percentage: o.locked,
    base_token_liquidity_usd: o.baseLiq,
    quote_token_liquidity_usd: o.quoteLiq,
    net_buy_volume_usd: { m5: '0', h1: o.netH1, h6: '0', h24: o.netH24 },
    buy_volume_usd: { h24: '1000' },
    sell_volume_usd: { h24: '900' },
    transactions: { h24: { buys: 10, sells: 10, buyers: 5, sellers: 5, unique_traders: 500 } },
  },
  relationships: { base_token: { data: { id: `solana_${base}` } }, quote_token: { data: { id: `solana_${quote}` } }, dex: { data: { id: 'pumpswap' } } },
});

const fakeCgGet = async (path: string, query: Record<string, unknown> = {}): Promise<unknown> => {
  cgCalls.push({ path, query });
  if (path.endsWith(`/tokens/${ANSEM}/info`)) {
    return {
      data: {
        attributes: {
          mint_authority: 'no',
          freeze_authority: 'yes',
          is_honeypot: 'unknown',
          developer_holding_percentage: '0.0',
          developer_address: ANSEM_DEV,
          gt_category_ids: ['pump-fun', 'meme'],
          gt_score: 90.6,
          gt_score_details: { pool: 88, transaction: 100, creation: 100, info: 100, holders: 87.5 },
          launchpad_details: { graduation_percentage: 100, completed: true, completed_at: '2026-06-16T21:05:48.000Z', migrated_destination_pool_address: ANSEM_POOL },
        },
      },
    };
  }
  if (path.endsWith(`/tokens/${SOL}/info`)) return { data: { attributes: { mint_authority: 'no', freeze_authority: 'no', developer_address: ANSEM_DEV, gt_category_ids: [], categories: [] } } };
  if (path === `/onchain/networks/solana/wallets/${ANSEM_DEV}/trades`) {
    const t = new Date(Date.now() - 86_400_000).toISOString();
    const a = { tx_hash: 'tx1', block_timestamp: t, from_token_address: ANSEM, to_token_address: SOL, from_token_amount: '1000000', to_token_amount: '400', volume_in_usd: '25000' };
    return { data: [{ id: 'tx1', type: 'trade', attributes: a }], meta: { next_cursor: null } };
  }
  if (path === `/onchain/networks/solana/wallets/${ANSEM_DEV}/transfers`) return { data: [], meta: { next_cursor: null } };
  if (path.includes('/top_holders')) {
    return {
      data: {
        attributes: {
          last_updated_at: '2026-12-08T00:00:00Z',
          holders: [
            { rank: 1, address: ANSEM_POOL, label: null, percentage: '5', value: '400000' },
            { rank: 2, address: 'u6PJ8DtQuPFnfmwHbGFULQ4u4EgjDiyYKjVEsynXq2w', label: 'LP', percentage: '4', value: '300000' },
            { rank: 3, address: '28RWPC6XPxSxUVjd27KiNRtcHVxKtd6cjms7eBcxiqdV', label: null, percentage: '3', value: '500000', unrealized_pnl_usd: '1000' },
            { rank: 4, address: 'yHCxHBEaJW5tbndqC8JciSThr7U1cqLpdcsvHcx6PRe', label: null, percentage: '2', value: '200000', unrealized_pnl_usd: '-5' },
          ],
        },
      },
    };
  }
  if (path.startsWith('/onchain/networks/solana/pools/multi/')) {
    const want = path.split('/').pop()?.split(',') ?? [];
    const all = [
      poolBody(ANSEM_POOL, ANSEM, SOL, { baseLiq: '380000', quoteLiq: '380000', reserve: '760000', locked: '99.4', netH1: '-30000', netH24: '50000' }),
      poolBody(SOL_POOL, SOL, USDC, { baseLiq: '12000000', quoteLiq: '2300000', reserve: '14300000', locked: null, netH1: '1000', netH24: '-1000' }),
    ];
    return { data: all.filter((p) => want.includes(p.attributes.address)) };
  }
  throw new Error(`unexpected path ${path}`);
};

const fakeJupGet = async (path: string, query: Record<string, string> = {}): Promise<unknown> => {
  jupCalls.push({ path, query });
  if (path === '/tokens/v2/search') {
    return [
      { id: SOL, symbol: 'SOL', audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 0.6 }, organicScore: 99, organicScoreLabel: 'high', liquidity: 7e8 },
      { id: ANSEM, symbol: 'ANSEM', audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 57.9 }, organicScore: 88, launchpad: 'pump.fun', liquidity: 700000 },
      // Fuzzy hit for a mint we did not ask for: must be dropped
      { id: MONERO, symbol: 'ANSEM2', audit: { isSus: true } },
    ];
  }
  if (path === '/price/v3') return { [SOL]: { usdPrice: 60, blockId: 1, liquidity: 7e8 } };
  throw new Error(`unexpected jupiter path ${path}`);
};

const realClient = await import('../coingecko/client.ts');
mock.module('../coingecko/client.ts', () => ({ ...realClient, cgGet: fakeCgGet, assertCreditFloor: async () => null }));
const realJup = await import('../jupiter/client.ts');
mock.module('../jupiter/client.ts', () => ({ ...realJup, jupGet: fakeJupGet }));
mock.module('../prisma.ts', () => ({ prismaQuery: { apiCache: { findUnique: async () => null, upsert: async () => ({}) } } }));

const lr = await import('./liveRisk.ts');
const { parseJupToken } = await import('../jupiter/tokens.ts');
const { worstCaseOf } = await import('./exitWorstCase.ts');
const { parsePoolsMulti } = await import('./poolsMulti.ts');
const cache = await import('../coingecko/cache.ts');

type PoolSummary = import('./liquidity.ts').PoolSummary;
const summary = (address: string, base: string, quote: string, traders: number, reserve = 1e6): PoolSummary => ({
  address,
  name: null,
  dex: 'x',
  baseMint: base,
  quoteMint: quote,
  reserveUsd: reserve,
  volume24hUsd: 1,
  tx24h: 1,
  uniqueTraders24h: traders,
  createdAt: null,
});

const pools = parsePoolsMulti({ data: [poolBody(ANSEM_POOL, ANSEM, SOL, { baseLiq: '380000', quoteLiq: '380000', reserve: '760000', locked: '99.4', netH1: '-30000', netH24: '50000' })] });

beforeEach(() => {
  cgCalls.length = 0;
  jupCalls.length = 0;
  cache._resetMemoryCache();
  lr._resetLiveRisk();
});

describe('Jupiter parsing', () => {
  test('organic share and isSus presence', () => {
    const t = parseJupToken({ id: BONK, stats24h: { buyVolume: 764_000, sellVolume: 236_000, buyOrganicVolume: 10_000, sellOrganicVolume: 10_000 } });
    expect(t?.isSus).toBe(false);
    expect(t?.h24?.organicShare).toBeCloseTo(0.02, 12);
    expect(parseJupToken({ id: BONK, audit: { isSus: true } })?.isSus).toBe(true);
    expect(parseJupToken({ symbol: 'no id' })).toBeNull();
  });

  test('worst case uses otherAmountThreshold over outAmount', () => {
    const w = worstCaseOf({ outAmount: '1000', otherAmountThreshold: '990', slippageBps: 100, inUsdValue: 100, outUsdValue: 99 });
    expect(w.minOutUsd).toBeCloseTo(98.01, 10);
    expect(w.worstHaircut).toBeCloseTo(0.0199, 10);
    expect(w.slippageBps).toBe(100);
    expect(worstCaseOf({ outAmount: '1000', inUsdValue: 100, outUsdValue: 99 }).worstHaircut).toBeNull();
    // Live 2026-12-08: taker-less orders return slippageBps 0 and threshold == outAmount
    const flat = worstCaseOf({ outAmount: '910607936', otherAmountThreshold: '910607936', slippageBps: 0, inUsdValue: 1000, outUsdValue: 999 });
    expect(flat.worstHaircut).toBeNull();
    expect(flat.thresholdApplied).toBe(false);
  });
});

describe('liquidity panel', () => {
  test('credible pools drop fake quote-side pools and thin pools', () => {
    const c = lr.credibleExitPools(SOL, [summary(FAKE_POOL, MONERO, SOL, 160, 1.9e9), summary(SOL_POOL, SOL, USDC, 542), summary(ANSEM_POOL, ANSEM, SOL, 10)]);
    expect(c.map((p) => p.address)).toEqual([SOL_POOL]);
    expect(lr.credibleExitPools(SOL, [summary(SOL_POOL, USDC, SOL, 542)]).map((p) => p.address)).toEqual([SOL_POOL]);
  });

  test('exit side is the non-collateral side, capped at reserve', () => {
    expect(lr.exitSideUsd(pools[0], ANSEM)).toBe(380_000);
    expect(lr.exitSideUsd({ ...pools[0], quoteLiquidityUsd: 2e6 }, ANSEM)).toBe(760_000);
    expect(lr.exitSideUsd(pools[0], BONK)).toBeNull();
  });

  test('sums, locked share and sell pressure sign', () => {
    const p = lr.buildLiquidityPanel(ANSEM, [pools[0], { ...pools[0], address: 'b', lockedLiquidityPct: 0, quoteLiquidityUsd: 120_000, h1: { ...pools[0].h1, netBuyUsd: -10_000 } }], 700_000);
    expect(p.exitLiquidityUsd).toBe(500_000);
    expect(p.lockedShare).toBeCloseTo((380_000 * 0.994) / 500_000, 10);
    expect(p.netBuyUsd.h1).toBe(-40_000);
    expect(p.sellPressure.h1).toBeCloseTo(0.08, 12);
    expect(p.sellPressure.h24).toBeCloseTo(-0.2, 12);
  });
});

describe('holder overhang', () => {
  const holders = [
    { rank: 1, address: ANSEM_POOL, label: null, pct: 5, valueUsd: 400_000, unrealizedPnlUsd: null },
    { rank: 2, address: 'a', label: 'LP', pct: 4, valueUsd: 300_000, unrealizedPnlUsd: null },
    { rank: 3, address: 'b', label: 'Pool Authority', pct: 1, valueUsd: 100_000, unrealizedPnlUsd: null },
    { rank: 4, address: 'c', label: null, pct: 3, valueUsd: 600_000, unrealizedPnlUsd: 1000 },
    { rank: 5, address: 'd', label: 'Wallet 3', pct: 2, valueUsd: 200_000, unrealizedPnlUsd: -5 },
    { rank: 6, address: 'e', label: null, pct: 1, valueUsd: 50_000, unrealizedPnlUsd: null },
  ];

  test('excludes pools, sums in-profit holders, rates the overhang', () => {
    const o = lr.holderOverhang(holders, new Set([ANSEM_POOL]), { usd: 400_000, basis: 'coingecko-pools' });
    expect(o.excludedPoolHolders).toBe(3);
    expect(o.holdersConsidered).toBe(3);
    expect(o.topValueUsd).toBe(850_000);
    expect(o.inProfitValueUsd).toBe(600_000);
    expect(o.unknownPnlValueUsd).toBe(50_000);
    expect(o.overhangRatio).toBeCloseTo(1.5, 12);
    expect(o.level).toBe('elevated');
    expect(o.largestHolder?.address).toBe('c');
    expect(o.largestHolderImpact).toBeCloseTo(1 - 0.4 ** 2, 12);
  });

  test('exit liquidity basis takes the larger estimate', () => {
    expect(lr.overhangExitLiquidity(130_000, 5_400_000)).toEqual({ usd: 2_700_000, basis: 'jupiter-half-liquidity' });
    expect(lr.overhangExitLiquidity(500_000, 700_000)).toEqual({ usd: 500_000, basis: 'coingecko-pools' });
    expect(lr.overhangExitLiquidity(null, null)).toEqual({ usd: null, basis: null });
  });
});

const ansemInfo = lr.parseTokenInfoLive(await fakeCgGet(`/x/tokens/${ANSEM}/info`));
cgCalls.length = 0;

describe('class hint', () => {
  const info = ansemInfo;
  test('launchpad from Coingecko and Jupiter facts, compared with the model cohort', () => {
    const h = lr.classHintFor(ANSEM, info, null, 'launchpad/mid');
    expect(h.hint).toBe('launchpad');
    expect(h.sources).toEqual(['coingecko launchpad_details', 'coingecko gt_category_ids: pump-fun']);
    expect(h.graduatedAt).toBe('2026-06-16T21:05:48.000Z');
    expect(h.agreesWithModel).toBe(true);
    expect(lr.classHintFor(ANSEM, info, null, 'other/low').agreesWithModel).toBe(false);
  });
  test('majors are core regardless of categories', () => {
    expect(lr.classHintFor(SOL, null, null, null).hint).toBe('core');
    expect(lr.classHintFor(BONK, null, null, null).hint).toBe('other');
    expect(lr.classHintFor(SOL, null, null, 'major').agreesWithModel).toBe(true);
    expect(lr.classHintFor(BONK, null, null, 'unknown').agreesWithModel).toBeNull();
  });
});

describe('liveGate', () => {
  const none = { exempt: { authority: false, distribution: false }, jup: null, jupPriceReturned: true, info: null, liquidity: null, overhang: null, classHint: null };
  const jup = parseJupToken({ id: BONK, audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true }, organicScore: 85, organicScoreLabel: 'high' });
  const info = lr.parseTokenInfoLive({ data: { attributes: { mint_authority: 'no', freeze_authority: 'no' } } });

  test('clean when nothing fires', () => {
    expect(lr.liveGate({ ...none, jup, info })).toEqual({ gate: 'clean', reasons: [] });
  });

  test('Jupiter isSus blocks', () => {
    const g = lr.liveGate({ ...none, jup: parseJupToken({ id: BONK, audit: { isSus: true } }), info });
    expect(g.gate).toBe('block');
    expect(g.reasons[0].code).toBe('jupiter_sus');
  });

  test('freeze authority blocks unless exempt; source disagreement cautions', () => {
    const frozen = lr.parseTokenInfoLive({ data: { attributes: { mint_authority: 'no', freeze_authority: 'yes' } } });
    const g = lr.liveGate({ ...none, jup, info: frozen });
    expect(g.gate).toBe('block');
    expect(g.reasons.map((r) => r.code)).toEqual(['freeze_authority', 'authority_sources_disagree']);
    expect(lr.liveGate({ ...none, jup, info: frozen, exempt: { authority: true, distribution: true } }).gate).toBe('clean');
  });

  test('missing Jupiter price cautions, and blocks with no exit liquidity', () => {
    expect(lr.liveGate({ ...none, jup, info, jupPriceReturned: false }).reasons.map((r) => r.code)).toEqual(['no_jupiter_price']);
    const empty = lr.buildLiquidityPanel(BONK, [], null);
    const g = lr.liveGate({ ...none, jup, info, jupPriceReturned: false, liquidity: empty });
    expect(g.gate).toBe('block');
    expect(g.reasons[0].code).toBe('no_price_no_exit');
  });

  test('sell pressure, low organic score and unlocked launchpad LP caution', () => {
    const liq = lr.buildLiquidityPanel(ANSEM, [{ ...pools[0], lockedLiquidityPct: 10 }], null);
    const lowOrg = parseJupToken({ id: ANSEM, organicScore: 12, organicScoreLabel: 'low' });
    const g = lr.liveGate({ ...none, jup: lowOrg, info, liquidity: liq, classHint: 'launchpad' });
    expect(g.gate).toBe('caution');
    expect(g.reasons.map((r) => r.code).sort()).toEqual(['low_organic_score', 'sell_pressure_h1', 'unlocked_liquidity']);
    expect(g.reasons.every((r) => !r.message.includes('--'))).toBe(true);
  });

  test('majors skip sell pressure gating but keep the ratio', () => {
    const liq = lr.buildLiquidityPanel(ANSEM, pools, null);
    expect(liq.sellPressure.h1).toBeGreaterThan(0.05);
    expect(lr.liveGate({ ...none, jup, info, liquidity: liq, exempt: { authority: true, distribution: true } }).gate).toBe('clean');
  });

  test('majors skip distribution signals', () => {
    const conc = parseJupToken({ id: SOL, audit: { topHoldersPercentage: 90 }, organicScore: 5 });
    expect(lr.liveGate({ ...none, jup: conc, exempt: { authority: true, distribution: true } }).gate).toBe('clean');
    expect(lr.liveGate({ ...none, jup: conc }).reasons.map((r) => r.code).sort()).toEqual(['concentrated_holders', 'low_organic_score']);
  });

  test('no data at all is a caution, not clean', () => {
    expect(lr.liveGate({ ...none, jupPriceReturned: null }).reasons[0].code).toBe('live_data_unavailable');
  });

  test('skipped signals make the gate partial, never clean', () => {
    const g = lr.liveGate({ ...none, jup, info, missing: ['top holders'] });
    expect(g.gate).toBe('partial');
    expect(g.reasons.map((r) => r.code)).toEqual(['live_data_partial']);
    const c = lr.liveGate({ ...none, jup: parseJupToken({ id: BONK, organicScore: 5 }), info, missing: ['exit liquidity'] });
    expect(c.gate).toBe('caution');
    expect(c.reasons.map((r) => r.code)).toEqual(['low_organic_score', 'live_data_partial']);
  });

  test('unknown exit liquidity does not block', () => {
    const unknown = { ...lr.buildLiquidityPanel(BONK, [], null), exitUnknown: true };
    const g = lr.liveGate({ ...none, jup, info, jupPriceReturned: false, liquidity: unknown });
    expect(g.gate).toBe('caution');
    expect(g.reasons.map((r) => r.code)).toEqual(['no_jupiter_price']);
  });
});

describe('getLiveRisk', () => {
  test('batches Jupiter and pools/multi, flags omitted prices, caches per mint', async () => {
    const out = await lr.getLiveRisk([ANSEM, SOL], {
      pools: { [ANSEM]: [summary(ANSEM_POOL, ANSEM, SOL, 1500)], [SOL]: [summary(FAKE_POOL, MONERO, SOL, 160, 1.9e9), summary(SOL_POOL, SOL, USDC, 542)] },
      cohorts: { [ANSEM]: 'launchpad/mid', [SOL]: 'core/high' },
    });
    expect(jupCalls.map((c) => c.path)).toEqual(['/tokens/v2/search', '/price/v3']);
    const multi = cgCalls.filter((c) => c.path.includes('/pools/multi/'));
    expect(multi).toHaveLength(1);
    expect(multi[0].path).toContain(`${SOL_POOL},${ANSEM_POOL}`);
    expect(multi[0].query).toEqual({ include_volume_breakdown: true, include_composition: true });
    expect(cgCalls.find((c) => c.path.includes('/top_holders'))?.query).toEqual({ holders: 40, include_pnl_details: true });

    const a = out[ANSEM];
    expect(a.timing).toBe('current_only');
    expect(a.jupiter.priceReturned).toBe(false);
    expect(a.gate).toBe('block');
    expect(a.reasons.map((r) => r.code)).toContain('freeze_authority');
    expect(a.reasons.map((r) => r.code)).toContain('no_jupiter_price');
    expect(a.liquidity?.exitLiquidityUsd).toBe(380_000);
    expect(a.overhang?.excludedPoolHolders).toBe(2);
    expect(a.classHint.hint).toBe('launchpad');
    expect(a.provenance.some((p) => p.source === 'coingecko' && p.endpoint.includes('/pools/multi/'))).toBe(true);
    expect(a.provenance.some((p) => p.source === 'jupiter')).toBe(true);

    // Dev wallet: launchpad mint fetched and gated, majors skipped without spending credits
    const devCalls = cgCalls.filter((c) => c.path.includes('/wallets/'));
    expect(devCalls.map((c) => c.path.split('/').pop()).sort()).toEqual(['trades', 'transfers']);
    expect(devCalls.every((c) => c.query.token === ANSEM)).toBe(true);
    expect(a.devWallet.status).toBe('ok');
    expect(a.devWallet.d7?.sells).toEqual({ count: 1, usd: 25_000, tokens: 1_000_000 });
    expect(a.devWallet.dumpingWindow).toBe('7d');
    expect(a.reasons.find((r) => r.code === 'dev_selling')?.severity).toBe('caution');
    expect(a.provenance.some((p) => p.endpoint.endsWith('/trades'))).toBe(true);

    const s = out[SOL];
    expect(s.devWallet.status).toBe('exempt');
    expect(s.gate).toBe('clean');
    expect(s.jupiter.priceUsd).toBe(60);
    expect(s.liquidity?.pools.map((p) => p.address)).toEqual([SOL_POOL]);
    expect(s.liquidity?.exitLiquidityUsd).toBe(2_300_000);

    const n = cgCalls.length + jupCalls.length;
    await lr.getLiveRisk([SOL, ANSEM]);
    expect(cgCalls.length + jupCalls.length).toBe(n);
  });

  test('upstream failures degrade to errors, never throw', async () => {
    const out = await lr.getLiveRisk([BONK], { pools: { [BONK]: [] } });
    expect(out[BONK].errors.length).toBeGreaterThan(0);
    expect(['caution', 'block']).toContain(out[BONK].gate);
  });
});
