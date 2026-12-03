import { beforeEach, describe, expect, test } from 'bun:test';
import { _resetUsage, COINGECKO_ENDPOINTS, endpointPattern, recordCacheHit, recordLiveCall, recordLiveError, usageSnapshot } from './usage.ts';

const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const WIF = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';

describe('endpointPattern', () => {
  test('addresses, address lists and timeframes collapse', () => {
    expect(endpointPattern(`/onchain/networks/solana/tokens/${BONK}`)).toBe('/onchain/networks/solana/tokens/:address');
    expect(endpointPattern(`/onchain/networks/solana/tokens/${BONK}/ohlcv/hour`)).toBe('/onchain/networks/solana/tokens/:address/ohlcv/:timeframe');
    expect(endpointPattern(`/onchain/simple/networks/solana/token_price/${BONK},${WIF}`)).toBe('/onchain/simple/networks/solana/token_price/:addresses');
    expect(endpointPattern(`/onchain/simple/networks/solana/token_price/${BONK}`)).toBe('/onchain/simple/networks/solana/token_price/:addresses');
    expect(endpointPattern(`/onchain/networks/solana/pools/multi/${BONK},${WIF}`)).toBe('/onchain/networks/solana/pools/multi/:addresses');
    expect(endpointPattern('/key')).toBe('/key');
  });

  test('every catalogued pattern is what its live path collapses to', () => {
    const patterns = new Set(COINGECKO_ENDPOINTS.map((e) => e.pattern));
    for (const p of [
      `/onchain/networks/solana/tokens/${BONK}/pools`,
      `/onchain/networks/solana/pools/${BONK}/ohlcv/hour`,
      `/onchain/networks/solana/tokens/${BONK}/info`,
      `/onchain/networks/solana/tokens/${BONK}/top_holders`,
      `/onchain/networks/solana/tokens/${BONK}/holders_chart`,
      `/onchain/networks/solana/pools/${BONK}/liquidity_events`,
      `/onchain/networks/solana/wallets/${BONK}/trades`,
      `/onchain/networks/solana/wallets/${BONK}/transfers`,
      '/global/fear_and_greed_chart',
    ]) {
      expect(patterns.has(endpointPattern(p))).toBe(true);
    }
    for (const e of COINGECKO_ENDPOINTS) expect(e.doc.startsWith('https://docs.coingecko.com/reference/')).toBe(true);
  });
});

describe('usageSnapshot', () => {
  beforeEach(() => _resetUsage());
  test('counts live calls, errors and cache hits per pattern and for today', () => {
    recordLiveCall(`/onchain/networks/solana/tokens/${BONK}`);
    recordLiveCall(`/onchain/networks/solana/tokens/${WIF}`);
    recordLiveError(`/onchain/networks/solana/tokens/${WIF}`);
    recordCacheHit(`/onchain/networks/solana/tokens/${BONK}`);
    const s = usageSnapshot();
    expect(s.endpoints).toEqual([{ pattern: '/onchain/networks/solana/tokens/:address', live: 2, errors: 1, cacheHits: 1, fixtureHits: 0, hitRate: 1 / 3 }]);
    expect(s.today).toMatchObject({ liveCalls: 2, errors: 1, cacheHits: 1 });
  });
});

test('fixture hits are counted as cache hits and separately (replay)', () => {
  _resetUsage();
  recordCacheHit(`/onchain/networks/solana/tokens/${BONK}`, true);
  recordCacheHit(`/onchain/networks/solana/tokens/${BONK}`);
  const s = usageSnapshot();
  expect(s.endpoints[0]).toMatchObject({ cacheHits: 2, fixtureHits: 1 });
  expect(s.today).toMatchObject({ cacheHits: 2, fixtureHits: 1, liveCalls: 0 });
});
