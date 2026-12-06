// Spawned with FIXTURES=1 by src/lib/market/poolScreen.replay.test.ts. Counts any non-local fetch (there must be none).
let fetches = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return realFetch(input as never, init);
  fetches++;
  throw new Error(`network blocked: ${url.host}`);
}) as typeof fetch;

const { listFixtureFiles, readFixtureFile } = await import('../src/lib/coingecko/fixtures.ts');
const { getTokenMarket } = await import('../src/lib/market/liquidity.ts');
const { getPoolScreen, tokenMarketFromBody, verifiedPoolPrice } = await import('../src/lib/market/poolScreen.ts');
const { createAggregatedPricer, getAggregatedPrices, priceCheckFor } = await import('../src/lib/market/priceCheck.ts');
const { planBatch } = await import('../src/lib/coingecko/batchReplay.ts');
const { cgCached } = await import('../src/lib/coingecko/cache.ts');

const TOKEN = /^\/onchain\/networks\/solana\/tokens\/([1-9A-HJ-NP-Za-km-z]{32,44})$/;
let compared = 0;
const mismatches: string[] = [];
for (const file of await listFixtureFiles('coingecko')) {
  const f = await readFixtureFile(file);
  const m = TOKEN.exec(f.path);
  if (!m || JSON.stringify(f.query) !== JSON.stringify({ include: 'top_pools' })) continue;
  const pinned = await getTokenMarket(m[1]);
  const mine = tokenMarketFromBody(m[1], f.body, pinned.fetchedAt, pinned.provenance).market;
  compared++;
  if (JSON.stringify(pinned) !== JSON.stringify(mine)) mismatches.push(m[1]);
}

const SOL = 'So11111111111111111111111111111111111111112';
const screen = await getPoolScreen(SOL);
const agg = await getAggregatedPrices([SOL]);
// Real replay planner and cache over a fixed collateral set (the DB is unreachable here)
const replayPricer = createAggregatedPricer({
  loadUniverse: async () => [SOL],
  plan: (ids) => planBatch({ source: 'coingecko', path: '/simple/token_price/solana', param: 'contract_addresses', query: { vs_currencies: 'usd', include_last_updated_at: true } }, ids, 515),
  fetch: (call) => cgCached(call.path, call.query, 120),
  assertFloor: async () => null,
  now: Date.now,
});
const replayAgg = await replayPricer([SOL]);
const poolPrice = verifiedPoolPrice(screen);
const check = await priceCheckFor(SOL, poolPrice);
console.log(
  JSON.stringify({ compared, mismatches, fetches, composition: screen.composition, widened: screen.widened, suspect: screen.suspectPools, ranked: screen.ranked.length, top: screen.ranked[0]?.name ?? null, poolPrice, aggUnavailable: agg.unavailable, replayAggUnavailable: replayAgg.unavailable, check })
);
process.exit(0);
