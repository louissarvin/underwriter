import { describe, expect, test } from 'bun:test';
import { readFixture } from '../coingecko/fixtures.ts';
import { buildScreen, POOL_SCREEN_RULE, screenPool, tokenMarketFromBody, verifiedPoolPrice } from './poolScreen.ts';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_KEY = `coingecko:/onchain/networks/solana/tokens/${SOL}?include=top_pools`;

// Recorded 2026-12-08: wSOL top_pools were only three "MONERO / SOL" pools ($1.7B to $1.9B reserve, ~$3.3M volume)
const recorded = await readFixture('coingecko', SOL_KEY);

type Body = { data: unknown; included: { attributes: Record<string, unknown>; relationships: unknown }[] };

const solUsdcPool = {
  id: 'solana_58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
  type: 'pool',
  attributes: {
    address: '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2',
    name: 'SOL / USDC',
    reserve_in_usd: '60000000',
    base_token_price_usd: '59.40',
    quote_token_price_usd: '1.0',
    base_token_liquidity_usd: '30000000',
    quote_token_liquidity_usd: '30000000',
    volume_usd: { h24: '200000000' },
    transactions: { h24: { buys: 40000, sells: 38000, unique_traders: 7265 } },
  },
  relationships: { dex: { data: { id: 'raydium' } }, base_token: { data: { id: `solana_${SOL}` } }, quote_token: { data: { id: `solana_${USDC}` } } },
};

/** The recorded body as include_composition would return it: SOL side small, fake side the rest, plus a real SOL/USDC pool. */
const withComposition = (b: Body): Body => ({
  ...b,
  included: [
    ...b.included.map((p) => ({
      ...p,
      attributes: { ...p.attributes, quote_token_liquidity_usd: '1500000', base_token_liquidity_usd: String(Number(p.attributes.reserve_in_usd) - 1_500_000) },
    })),
    solUsdcPool,
  ],
});

describe.if(recorded !== null)('spoofed pool screen on the recorded wSOL case', () => {
  const body = (recorded as { body: Body }).body;

  test('without composition the activity rules flag all three MONERO / SOL pools', () => {
    const { market, pools } = tokenMarketFromBody(SOL, body, '2026-12-08T04:42:10.466Z', []);
    const s = buildScreen(SOL, market, pools, false, []);
    expect(s.pools.length).toBe(3);
    expect(s.pools.every((p) => p.suspect && p.suspectCodes.includes('reserve_vs_volume'))).toBe(true);
    expect(s.pools.find((p) => p.uniqueTraders24h === 12)?.suspectCodes).toContain('few_traders');
    expect(s.ranked).toEqual([]);
    expect(s.reserveUsdVerified).toBe(0);
    expect(s.reserveUsdReported as number).toBeGreaterThan(5e9);
    expect(verifiedPoolPrice(s)).toBeNull();
  });

  test('with composition the SOL side exposes the fake reserve and SOL / USDC ranks first', () => {
    const { market, pools } = tokenMarketFromBody(SOL, withComposition(body), 't', []);
    const s = buildScreen(SOL, market, pools, true, []);
    const fakes = s.pools.filter((p) => p.name === 'MONERO / SOL');
    expect(fakes.every((p) => p.suspect && p.suspectCodes.includes('composition'))).toBe(true);
    expect(fakes[0].suspectReason).toContain('SOL/USDC/USDT side');
    const real = s.pools.find((p) => p.name === 'SOL / USDC');
    expect(real?.suspect).toBe(false);
    expect(real?.suspectReason).toBeNull();
    expect(s.ranked.map((p) => p.name)).toEqual(['SOL / USDC']);
    expect(s.reserveUsdVerified).toBe(60_000_000);
    expect(verifiedPoolPrice(s)).toEqual({ priceUsd: 59.4, pool: solUsdcPool.attributes.address });
  });
});

describe('screenPool rules', () => {
  const pool = (o: Partial<Parameters<typeof screenPool>[0]>) =>
    ({
      address: 'P', name: 'X / SOL', dex: null, baseMint: 'X', quoteMint: SOL, reserveUsd: 1_000_000, volume24hUsd: 500_000, tx24h: 1000,
      uniqueTraders24h: 400, createdAt: null, baseLiquidityUsd: 500_000, quoteLiquidityUsd: 500_000, basePriceUsd: 1, quotePriceUsd: 59, mintPriceUsd: 1, ...o,
    }) as Parameters<typeof screenPool>[0];

  test('a balanced, traded pool is clean', () => expect(screenPool(pool({})).codes).toEqual([]));

  test('an imbalanced CLMM within the multiple stays clean; past it is flagged', () => {
    // reserve 1M, SOL side 60k: verifiable 120k, ratio 8.3 < 10
    expect(screenPool(pool({ quoteLiquidityUsd: 60_000, baseLiquidityUsd: 940_000 })).codes).toEqual([]);
    expect(screenPool(pool({ quoteLiquidityUsd: 40_000, baseLiquidityUsd: 960_000 })).codes).toEqual(['composition']);
  });

  test('no verifiable side or no composition skips the composition rule', () => {
    expect(screenPool(pool({ quoteMint: 'Y', quoteLiquidityUsd: 1 })).codes).toEqual([]);
    expect(screenPool(pool({ quoteLiquidityUsd: null })).codes).toEqual([]);
  });

  test('activity rules use the documented thresholds', () => {
    expect(screenPool(pool({ reserveUsd: 20_000_000, volume24hUsd: 300_000, baseLiquidityUsd: null, quoteLiquidityUsd: null })).codes).toEqual(['reserve_vs_volume']);
    expect(screenPool(pool({ reserveUsd: 9_000_000, volume24hUsd: 1, baseLiquidityUsd: null, quoteLiquidityUsd: null })).codes).toEqual([]);
    expect(screenPool(pool({ uniqueTraders24h: POOL_SCREEN_RULE.minUniqueTraders - 1 })).codes).toEqual(['few_traders']);
    expect(screenPool(pool({ uniqueTraders24h: null })).codes).toEqual([]);
  });
});
