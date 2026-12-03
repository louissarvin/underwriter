/** Per endpoint pattern Coingecko live calls vs cache hits since boot; process-local, no secrets. */

const DOCS = 'https://docs.coingecko.com/reference';

/** Every Coingecko endpoint this backend calls, with its official reference page. */
export const COINGECKO_ENDPOINTS: ReadonlyArray<{ pattern: string; doc: string; usedFor: string }> = [
  { pattern: '/onchain/networks/solana/tokens/:address', doc: `${DOCS}/token-data-contract-address`, usedFor: 'Token data with top pools (include_composition on display routes): liquidity, pool ranking, spoofed-pool screen' },
  { pattern: '/onchain/networks/solana/tokens/:address/pools', doc: `${DOCS}/top-pools-contract-address`, usedFor: 'Top pools when the token call has too few' },
  { pattern: '/onchain/networks/solana/tokens/:address/ohlcv/:timeframe', doc: `${DOCS}/token-ohlcv-token-address`, usedFor: 'Hourly price history for volatility' },
  { pattern: '/onchain/networks/solana/pools/:address/ohlcv/:timeframe', doc: `${DOCS}/pool-ohlcv-contract-address`, usedFor: 'Pinned pool price history (reproducible backtests)' },
  { pattern: '/onchain/networks/solana/tokens/:address/info', doc: `${DOCS}/token-info-contract-address`, usedFor: 'Authorities, launchpad and holder split' },
  { pattern: '/onchain/networks/solana/tokens/:address/top_holders', doc: `${DOCS}/top-token-holders-token-address`, usedFor: 'Holder concentration and holder PnL' },
  { pattern: '/onchain/networks/solana/tokens/:address/holders_chart', doc: `${DOCS}/token-holders-chart-token-address`, usedFor: 'Holder count trend' },
  { pattern: '/onchain/networks/solana/pools/:address/liquidity_events', doc: `${DOCS}/pool-liquidity-events-contract-address`, usedFor: 'LP removals (rug signals)' },
  { pattern: '/onchain/simple/networks/solana/token_price/:addresses', doc: `${DOCS}/onchain-simple-price`, usedFor: 'Live collateral and principal prices' },
  { pattern: '/onchain/networks/solana/pools/multi/:addresses', doc: `${DOCS}/pools-addresses`, usedFor: 'Locked liquidity and buy/sell volume per pool' },
  { pattern: '/onchain/networks/solana/wallets/:address/trades', doc: `${DOCS}/wallet-trades`, usedFor: 'Developer wallet sells (live caution only)' },
  { pattern: '/onchain/networks/solana/wallets/:address/transfers', doc: `${DOCS}/wallet-token-transfers`, usedFor: 'Developer wallet transfers (live caution only)' },
  { pattern: '/global/fear_and_greed_chart', doc: `${DOCS}/global-fear-and-greed-chart`, usedFor: 'Market regime' },
  { pattern: '/simple/token_price/solana', doc: `${DOCS}/simple-token-price`, usedFor: 'Aggregated price for the price deviation check (one batched call per refresh)' },
  { pattern: '/key', doc: `${DOCS}/api-usage`, usedFor: 'Credit usage and the credit floor' },
];

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const TIMEFRAMES = new Set(['minute', 'hour', 'day']);

/** Collapses addresses and timeframes so counts group by endpoint, never by token. */
export const endpointPattern = (path: string): string => {
  const [p] = path.split('?');
  return p
    .split('/')
    .map((seg, i, all) => {
      if (seg.includes(',') && seg.split(',').every((s) => BASE58.test(s))) return ':addresses';
      if (BASE58.test(seg)) return all[i - 1] === 'token_price' || all[i - 1] === 'multi' ? ':addresses' : ':address';
      if (TIMEFRAMES.has(seg) && all[i - 1] === 'ohlcv') return ':timeframe';
      return seg;
    })
    .join('/');
};

interface Counter {
  live: number;
  errors: number;
  cacheHits: number;
  /** Cache hits answered by recorded fixtures (replay); a subset of cacheHits. */
  fixtureHits: number;
}

const MAX_PATTERNS = 200; // unknown paths still collapse; this only guards against a bug
const counters = new Map<string, Counter>();
const bootAt = new Date().toISOString();
let day = { utc: new Date().toISOString().slice(0, 10), live: 0, errors: 0, cacheHits: 0, fixtureHits: 0 };

const bump = (path: string, field: keyof Counter): void => {
  const key = endpointPattern(path);
  let c = counters.get(key);
  if (!c) {
    if (counters.size >= MAX_PATTERNS) return;
    c = { live: 0, errors: 0, cacheHits: 0, fixtureHits: 0 };
    counters.set(key, c);
  }
  c[field]++;
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day.utc) day = { utc: today, live: 0, errors: 0, cacheHits: 0, fixtureHits: 0 };
  day[field]++;
};

export const recordLiveCall = (path: string): void => bump(path, 'live');
export const recordLiveError = (path: string): void => bump(path, 'errors');
export const recordCacheHit = (path: string, fromFixture = false): void => {
  bump(path, 'cacheHits');
  if (fromFixture) bump(path, 'fixtureHits');
};

export const usageSnapshot = () => {
  const today = new Date().toISOString().slice(0, 10);
  const d = today === day.utc ? day : { utc: today, live: 0, errors: 0, cacheHits: 0, fixtureHits: 0 };
  return {
    since: bootAt,
    endpoints: [...counters.entries()]
      .map(([pattern, c]) => ({ pattern, ...c, hitRate: c.live + c.cacheHits ? c.cacheHits / (c.live + c.cacheHits) : null }))
      .sort((a, b) => b.live - a.live || b.cacheHits - a.cacheHits || (a.pattern < b.pattern ? -1 : 1)),
    today: { utcDay: d.utc, liveCalls: d.live, errors: d.errors, cacheHits: d.cacheHits, fixtureHits: d.fixtureHits },
  };
};

export const _resetUsage = (): void => {
  counters.clear();
  day = { utc: new Date().toISOString().slice(0, 10), live: 0, errors: 0, cacheHits: 0, fixtureHits: 0 };
};
