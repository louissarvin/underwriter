import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';

// Fake upstream: dense hourly BONK candles, close = 1 + t/1e9; records every requested cursor.
const HOUR = 3600;
const MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const POOL = '5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9';
const HISTORY_START = 1_790_000_000 - (1_790_000_000 % HOUR);
const OTHER_POOL = 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE';
const calls: { path: string; query: Record<string, unknown> }[] = [];
// Pool Coingecko ranks first today
let marketPool = POOL;
// Pool OHLCV starts here; token OHLCV (other pools) has history from HISTORY_START
let poolStart = HISTORY_START;
// Pool has no trades in [gapFrom, gapTo)
let gap: [number, number] | null = null;
// Token OHLCV price multiple vs the pool (a different pool for the same token)
let tokenMult = 1.05;

const fakeCgGet = async (path: string, query: Record<string, unknown> = {}): Promise<unknown> => {
  calls.push({ path, query });
  if (path.endsWith(`/tokens/${MINT}`)) {
    return {
      data: { attributes: { address: MINT, symbol: 'Bonk', decimals: 5, price_usd: '0.0000019' } },
      included: [{ type: 'pool', attributes: { address: marketPool, reserve_in_usd: '186412.5', transactions: { h24: { buys: 10, sells: 10, unique_traders: 3143 } } }, relationships: { dex: { data: { id: 'orca' } }, base_token: { data: { id: `solana_${MINT}` } } } }],
    };
  }
  if (path.includes('/ohlcv/hour')) {
    const cursor = Number(query.before_timestamp);
    const limit = Number(query.limit);
    const rows: number[][] = [];
    // The candle containing before_timestamp is included (C2)
    const isPool = path.includes('/pools/');
    // Upstream returns at most `limit` intervals of time, so quiet stretches give short or empty pages
    for (let t = Math.floor(cursor / HOUR) * HOUR; t >= (isPool ? poolStart : HISTORY_START) && t > cursor - limit * HOUR; t -= HOUR) {
      if (isPool && gap && t >= gap[0] && t < gap[1]) continue;
      const c = (isPool ? 1 : tokenMult) * (1 + t / 1e9);
      rows.push([t, c, c, c, c, 10]);
    }
    return { data: { attributes: { ohlcv_list: rows } } };
  }
  throw new Error(`unexpected path ${path}`);
};

const realClient = await import('../coingecko/client.ts');
mock.module('../coingecko/client.ts', () => ({ ...realClient, cgGet: fakeCgGet, assertCreditFloor: async () => null }));
mock.module('../prisma.ts', () => ({
  prismaQuery: { apiCache: { findUnique: async () => null, upsert: async () => ({}) } },
}));

const history = await import('./history.ts');
const pins = await import('./poolPins.ts');
const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const pinDir = await mkdtemp(join(tmpdir(), 'uw-pins-'));
const PIN_FILE = join(pinDir, 'history-pools.json');
pins.setPinFilePath(PIN_FILE);
afterAll(() => rm(pinDir, { recursive: true, force: true }));
const liquidity = await import('./liquidity.ts');
const overlays = await import('./overlays.ts');
const regime = await import('./regime.ts');
const cache = await import('../coingecko/cache.ts');

beforeEach(async () => {
  await rm(PIN_FILE, { force: true });
  pins.setPinFilePath(PIN_FILE);
  pins.setPinMode('write');
  marketPool = POOL;
  calls.length = 0;
  poolStart = HISTORY_START;
  gap = null;
  tokenMult = 1.05;
  cache._resetMemoryCache();
});

const candle = (t: number, c: number) => ({ t, o: c, h: c, l: c, c, v: 1 });

describe('candle cutoff', () => {
  test('drops candles whose interval ends after before', () => {
    const before = 10 * HOUR + 1800;
    const cs = [candle(8 * HOUR, 1), candle(9 * HOUR, 1), candle(10 * HOUR, 1)];
    expect(history.dropUnclosed(cs, HOUR, before).map((c) => c.t)).toEqual([8 * HOUR, 9 * HOUR]);
    expect(history.dropUnclosed(cs, HOUR, 10 * HOUR).map((c) => c.t)).toEqual([8 * HOUR, 9 * HOUR]);
    expect(history.dropUnclosed(cs, HOUR, 11 * HOUR).length).toBe(3);
  });

  test('first page cursor is the last closed candle and pages sit on a 1000-interval grid', () => {
    const before = 1_796_702_400 + 1234;
    const p = history.firstPage(before, HOUR);
    expect(p.cursor).toBe(1_796_702_400 - 1);
    expect(p.gridStart % (1000 * HOUR)).toBe(0);
    expect(p.limit).toBe((1_796_702_400 - p.gridStart) / HOUR);
    expect(history.nextCursor(p.gridStart, p.cursor, HOUR)).toBe(p.gridStart - 1);
  });
});

describe('getHourlyCandles (mocked upstream)', () => {
  test('paginates point in time with no lookahead and no gaps', async () => {
    const before = 1_796_702_400 + 1234;
    const s = await history.getHourlyCandles(MINT, { before, lookbackDays: 60 });
    expect(s.source).toBe('pool');
    expect(s.poolAddress).toBe(POOL);
    const ts = s.candles.map((c) => c.t);
    expect(Math.max(...ts) + HOUR).toBeLessThanOrEqual(before);
    expect(Math.min(...ts)).toBeGreaterThanOrEqual(before - 60 * 86_400);
    for (let i = 1; i < ts.length; i++) expect(ts[i] - ts[i - 1]).toBe(HOUR);
    expect(ts.length).toBe(Math.floor((1_796_702_400 - (before - 60 * 86_400)) / HOUR));

    const pages = calls.filter((c) => c.path.includes('/ohlcv/'));
    expect(pages.every((c) => c.query.token === MINT && c.query.currency === 'usd')).toBe(true);
    for (const pg of pages.slice(1)) expect((Number(pg.query.before_timestamp) + 1) % (1000 * HOUR)).toBe(0);
    // 60 days = 1440 h: partial first page + 1-2 grid pages
    expect(pages.length).toBeLessThanOrEqual(3);
    expect(s.provenance.every((p) => p.source === 'coingecko' && p.sha256.length === 64)).toBe(true);
  });

  test('stops at the start of history', async () => {
    const before = HISTORY_START + 50 * HOUR;
    const s = await history.getHourlyCandles(MINT, { before, lookbackDays: 30 });
    expect(s.candles.length).toBe(50);
    expect(s.candles[0].t).toBe(HISTORY_START);
  });

  test('fills the window before a younger pool with token OHLCV', async () => {
    poolStart = HISTORY_START + 20 * 86_400;
    const before = HISTORY_START + 50 * 86_400;
    const s = await history.getHourlyCandles(MINT, { before, lookbackDays: 40 });
    const windowStart = before - 40 * 86_400;
    expect(s.source).toBe('pool');
    expect(s.spliced).toBe(true);
    expect(s.segments).toEqual([
      { source: 'token', poolAddress: null, from: windowStart, to: poolStart },
      { source: 'pool', poolAddress: POOL, from: poolStart, to: before },
    ]);
    const ts = s.candles.map((c) => c.t);
    expect(ts[0]).toBe(windowStart);
    for (let i = 1; i < ts.length; i++) expect(ts[i] - ts[i - 1]).toBe(HOUR);
    for (const c of s.candles) expect(c.c).toBeCloseTo((c.t < poolStart ? 1.05 : 1) * (1 + c.t / 1e9), 12);
    expect(history.segmentAt(s, poolStart - HOUR)?.source).toBe('token');
    expect(history.segmentAt(s, poolStart)?.source).toBe('pool');
    const tokenPages = calls.filter((c) => c.path.includes('/tokens/') && c.path.includes('/ohlcv/'));
    expect(tokenPages.every((c) => c.query.include_inactive_source === true && Number(c.query.before_timestamp) < poolStart)).toBe(true);

    const p = await history.priceAt(MINT, poolStart - 3 * HOUR + 600);
    expect(p?.source).toBe('token');
    expect(p?.poolAddress).toBeNull();
  });

  test('pages through a quiet stretch longer than one page', async () => {
    // Must stay before the real clock: getCandles clamps `before` to now
    const before = HISTORY_START + 70 * 86_400;
    gap = [HISTORY_START + 10 * 86_400, HISTORY_START + 50 * 86_400];
    const s = await history.getHourlyCandles(MINT, { before, lookbackDays: 65 });
    expect(s.spliced).toBe(false);
    expect(s.candles[0].t).toBe(before - 65 * 86_400);
    expect(s.candles.some((c) => c.t < gap![0])).toBe(true);
    expect(s.candles.some((c) => c.t >= gap![0] && c.t < gap![1])).toBe(false);
    expect(s.candles.length).toBe((65 - 40) * 24);
  });

  test('no splice when the pool covers the window', async () => {
    const s = await history.getHourlyCandles(MINT, { before: 1_796_000_000, lookbackDays: 10 });
    expect(s.spliced).toBe(false);
    expect(s.segments).toHaveLength(1);
    expect(calls.some((c) => c.path.includes('/tokens/') && c.path.includes('/ohlcv/'))).toBe(false);
  });

  test('rejects a discontinuous splice (token OHLCV on another or fake pool)', async () => {
    poolStart = HISTORY_START + 20 * 86_400;
    tokenMult = 2;
    const before = HISTORY_START + 50 * 86_400;
    const s = await history.getHourlyCandles(MINT, { before, lookbackDays: 40 });
    expect(s.spliced).toBe(false);
    expect(s.candles[0].t).toBe(poolStart);
    expect(s.segments).toEqual([{ source: 'pool', poolAddress: POOL, from: before - 40 * 86_400, to: before }]);
  });

  test('stops after consecutive empty pages', async () => {
    poolStart = HISTORY_START + 60 * 86_400;
    tokenMult = 2; // keep the splice out of this test
    const before = HISTORY_START + 70 * 86_400;
    calls.length = 0;
    await history.getHourlyCandles(MINT, { before, lookbackDays: 400 });
    const poolPages = calls.filter((c) => c.path.includes('/pools/'));
    // first page + pages down to poolStart, then MAX_EMPTY_RUN empties
    expect(poolPages.length).toBeLessThanOrEqual(1 + 1 + 3);
  });

  test('gap detection tolerance', () => {
    expect(history.hasLeadingGap(1_000_000 + 3600, 1_000_000)).toBe(false);
    expect(history.hasLeadingGap(1_000_000 + 2 * 86_400, 1_000_000)).toBe(true);
  });

  test('repeat request is served from cache', async () => {
    const opts = { before: 1_796_000_000, lookbackDays: 10 };
    await history.getHourlyCandles(MINT, opts);
    const n = calls.length;
    await history.getHourlyCandles(MINT, opts);
    expect(calls.length).toBe(n);
  });

  test('priceAt uses the last fully closed candle', async () => {
    const ts = 1_796_000_000 + 600;
    const p = await history.priceAt(MINT, ts);
    const expectedOpen = Math.floor(ts / HOUR) * HOUR - HOUR;
    expect(p?.candleOpen).toBe(expectedOpen);
    expect(p?.price).toBeCloseTo(1 + expectedOpen / 1e9, 12);
  });
});

describe('rate limiter', () => {
  test('pause holds every caller', async () => {
    const bucket = new realClient.TokenBucket(60_000, 5);
    bucket.pause(120);
    const t0 = Date.now();
    await Promise.all([bucket.take(), bucket.take()]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(110);
  });
});

describe('history pool pinning', () => {
  const opts = { before: 1_796_000_000, lookbackDays: 10 };

  test('uses the pinned pool without asking Coingecko which pool is best', async () => {
    const text = pins.serializePins({ [MINT]: { pool: OTHER_POOL, pinnedAt: '2026-12-08T00:00:00.000Z', reason: 'seed' } });
    await writeFile(PIN_FILE, text);
    const s = await history.getHourlyCandles(MINT, opts);
    expect(s.poolAddress).toBe(OTHER_POOL);
    expect(s.poolPin).toMatchObject({ pool: OTHER_POOL, preexisting: true, reason: 'seed', file: 'fixtures/chain/history-pools.json' });
    expect(s.poolPin.fileSha256).toBe(cache.sha256Hex(text));
    expect(calls.some((c) => c.path.endsWith(`/tokens/${MINT}`))).toBe(false);
    expect(calls.every((c) => !c.path.includes('/pools/') || c.path.includes(OTHER_POOL))).toBe(true);
  });

  test('unpinned mint picks, persists, and keeps the pin when the ranking changes', async () => {
    const first = await history.getHourlyCandles(MINT, opts);
    expect(first.poolAddress).toBe(POOL);
    expect(first.poolPin.preexisting).toBe(false);
    const saved = JSON.parse(await readFile(PIN_FILE, 'utf8'));
    expect(saved[MINT].pool).toBe(POOL);
    expect(saved[MINT].reason).toContain('unique traders');
    expect(first.poolPin.fileSha256).toBe(cache.sha256Hex(await readFile(PIN_FILE, 'utf8')));

    marketPool = OTHER_POOL;
    cache._resetMemoryCache();
    const again = await history.getHourlyCandles(MINT, { ...opts, lookbackDays: 5 });
    expect(again.poolAddress).toBe(POOL);
    expect(again.poolPin.preexisting).toBe(true);
    expect(again.poolPin.status).toBe('pinned');
    expect(first.poolPin.status).toBe('new');
  });

  test('readonly mode picks per call and never writes the pin file', async () => {
    const text = pins.serializePins({ [OTHER_POOL]: { pool: null, pinnedAt: 'x', reason: 'other mint' } });
    await writeFile(PIN_FILE, text);
    pins.setPinMode('readonly');
    const s = await history.getHourlyCandles(MINT, opts);
    expect(s.poolAddress).toBe(POOL);
    expect(s.poolPin.status).toBe('unpinned');
    expect(s.poolPin.preexisting).toBe(false);
    expect(s.poolPin.fileSha256).toBe(cache.sha256Hex(text));
    expect(await readFile(PIN_FILE, 'utf8')).toBe(text);
    await expect(pins.pinPool(MINT, { pool: POOL, pinnedAt: 'y', reason: 'z' })).rejects.toThrow('readonly');
  });

  test('null pin forces token OHLCV', async () => {
    await writeFile(PIN_FILE, pins.serializePins({ [MINT]: { pool: null, pinnedAt: '2026-12-08T00:00:00.000Z', reason: 'seed: token only' } }));
    const s = await history.getHourlyCandles(MINT, opts);
    expect(s.source).toBe('token');
    expect(calls.some((c) => c.path.includes('/pools/'))).toBe(false);
  });

  test('pinPool never overwrites without the flag', async () => {
    const a = { pool: POOL, pinnedAt: 'a', reason: 'first' };
    const b = { pool: OTHER_POOL, pinnedAt: 'b', reason: 'second' };
    expect(await pins.pinPool(MINT, a)).toEqual(a);
    expect(await pins.pinPool(MINT, b)).toEqual(a);
    expect((await pins.getPin(MINT))?.pool).toBe(POOL);
    expect(await pins.pinPool(MINT, b, { overwrite: true })).toEqual(b);
    expect((await pins.getPin(MINT))?.pool).toBe(OTHER_POOL);
  });

  test('corrupt pin file fails loudly', async () => {
    await writeFile(PIN_FILE, JSON.stringify({ [MINT]: { pool: 'nope', pinnedAt: 'x', reason: 'y' } }));
    await expect(history.getHourlyCandles(MINT, opts)).rejects.toThrow();
  });
});

describe('log returns', () => {
  test('close-to-close with gap counts', () => {
    const r = history.getLogReturns([candle(0, 100), candle(HOUR, 110), candle(4 * HOUR, 99)], HOUR);
    expect(r).toHaveLength(2);
    expect(r[0].r).toBeCloseTo(Math.log(1.1), 12);
    expect(r[0].gap).toBe(1);
    expect(r[1].r).toBeCloseTo(Math.log(99 / 110), 12);
    expect(r[1].gap).toBe(3);
  });

  test('skips non-positive prices', () => {
    expect(history.getLogReturns([candle(0, 1), candle(HOUR, 0), candle(2 * HOUR, 2)], HOUR)).toHaveLength(0);
  });

  test('fillGaps inserts flat candles and preserves total return', () => {
    const filled = history.fillGaps([candle(0, 100), candle(3 * HOUR, 121)], HOUR);
    expect(filled.map((c) => c.t)).toEqual([0, HOUR, 2 * HOUR, 3 * HOUR]);
    const sum = history.getLogReturns(filled, HOUR).reduce((a, x) => a + x.r, 0);
    expect(sum).toBeCloseTo(Math.log(1.21), 12);
  });

  test('emptyShare and resolution choice', () => {
    const cs = [candle(0, 1), candle(HOUR, 1)];
    expect(history.emptyShare(cs, HOUR, 0, 4 * HOUR)).toBeCloseTo(0.5, 12);
  });
});

describe('haircut interpolation', () => {
  const pts = [
    { inUsd: 100, haircut: 0.01 },
    { inUsd: 1000, haircut: 0.02 },
    { inUsd: 10000, haircut: 0.1 },
  ];
  test('exact at quoted sizes', () => {
    expect(liquidity.interpolateHaircut(pts, 1000)).toBeCloseTo(0.02, 12);
  });
  test('linear in log size', () => {
    expect(liquidity.interpolateHaircut(pts, Math.sqrt(1000 * 10000))).toBeCloseTo(0.06, 12);
  });
  test('flat below, extrapolated and clamped above', () => {
    expect(liquidity.interpolateHaircut(pts, 1)).toBeCloseTo(0.01, 12);
    expect(liquidity.interpolateHaircut(pts, 100_000)).toBeCloseTo(0.18, 12);
    expect(liquidity.interpolateHaircut(pts, 1e30)).toBe(1);
  });
  test('enforces non-decreasing haircut and ignores failed points', () => {
    const noisy = [
      { inUsd: 100, haircut: 0.03 },
      { inUsd: 1000, haircut: 0.01 },
      { inUsd: null, haircut: null },
    ];
    expect(liquidity.interpolateHaircut(noisy, 1000)).toBeCloseTo(0.03, 12);
    expect(liquidity.interpolateHaircut([], 1000)).toBeNull();
  });
  test('rankPools prefers real activity over claimed reserve', () => {
    const pool = (address: string, reserveUsd: number, uniqueTraders24h: number | null, volume24hUsd: number) => ({
      address, name: null, dex: null, baseMint: null, quoteMint: null, reserveUsd, volume24hUsd, tx24h: null, uniqueTraders24h, createdAt: null,
    });
    const ranked = liquidity.rankPools([pool('MONERO', 1.9e9, 12, 3.3e6), pool('SOLUSDC', 1.4e7, 7265, 9e7), pool('X', 1e6, null, 1e9)]);
    expect(ranked.map((p) => p.address)).toEqual(['SOLUSDC', 'MONERO', 'X']);
    const fake = { ...pool('MONERO2', 1.7e9, 122, 3.4e6), baseMint: 'FAKE', quoteMint: 'SOL' };
    const real = { ...pool('SOLUSDC', 1.4e7, 40, 9e7), baseMint: 'SOL', quoteMint: 'USDC' };
    expect(liquidity.rankPools([fake, real], 'SOL')[0].address).toBe('SOLUSDC');
  });
  test('usdToBaseUnits', () => {
    expect(liquidity.usdToBaseUnits(1000, 0.000002, 5)).toBe(50_000_000_000_000n);
    expect(liquidity.usdToBaseUnits(150, 60, 9)).toBe(2_500_000_000n);
  });
});

describe('cache key canonicalization', () => {
  test('order-insensitive, drops undefined, stringifies', () => {
    const a = cache.cacheKey('coingecko', '/x', { b: 2, a: 'z', c: undefined });
    const b = cache.cacheKey('coingecko', '/x', { a: 'z', b: '2' });
    expect(a).toBe(b);
    expect(a).toBe('coingecko:/x?a=z&b=2');
    expect(cache.cacheKey('jupiter', '/x', {})).toBe('jupiter:/x');
    expect(cache.cacheKey('coingecko', '/x', { a: 1 })).not.toBe(cache.cacheKey('jupiter', '/x', { a: 1 }));
  });
  test('long keys and paths are hashed for the DB index', () => {
    const mints = Array.from({ length: 100 }, () => MINT).join(',');
    const key = cache.cacheKey('coingecko', `/onchain/simple/networks/solana/token_price/${mints}`, {});
    const id = cache.dbKeyFor('coingecko', key);
    expect(id).toMatch(/^coingecko:sha256:[0-9a-f]{64}$/);
    expect(cache.dbKeyFor('coingecko', key)).toBe(id);
    expect(cache.dbPathFor(`/x/${mints}`).length).toBeLessThan(400);
    expect(cache.dbKeyFor('coingecko', 'coingecko:/key')).toBe('coingecko:/key');
  });
  test('canonical JSON is key-order independent', () => {
    const x = cache.canonicalJson({ b: [1, { d: 1, c: 2 }], a: null, u: undefined });
    expect(x).toBe('{"a":null,"b":[1,{"c":2,"d":1}]}');
    expect(cache.sha256Hex(x)).toBe(cache.sha256Hex(cache.canonicalJson({ a: null, b: [1, { c: 2, d: 1 }] })));
  });
  test('cached() returns provenance and caches negative 4xx', async () => {
    let n = 0;
    const fail = async () => {
      n++;
      throw Object.assign(new Error('bad'), { status: 400 });
    };
    await expect(cache.cached('jupiter', '/neg', {}, 60, fail)).rejects.toThrow('bad');
    await expect(cache.cached('jupiter', '/neg', {}, 60, fail)).rejects.toThrow('bad');
    expect(n).toBe(1);
    const r = await cache.cached('offerbook', '/ok', { q: 1 }, 60, async () => ({ v: 1 }));
    expect(r.provenance).toMatchObject({ source: 'offerbook', endpoint: 'https://api.offerbook.jup.ag/api/v1/ok', params: { q: '1' } });
    expect(r.from).toBe('live');
    expect((await cache.cached('offerbook', '/ok', { q: 1 }, 60, async () => ({ v: 2 }))).from).toBe('memory');
  });
});

describe('overlays and regime', () => {
  test('rug score is 0 with no signals, noisy-OR otherwise', () => {
    const none = { mintAuthority: false, freezeAuthority: false, top10Pct: 20, developerHoldingPct: 0, gtScore: 90, holdersChangePct: 5, lpRemovedShare: 0 };
    expect(overlays.rugScore(none).score).toBe(0);
    expect(overlays.rugScore(none).reasons).toEqual([]);
    const mintOnly = overlays.rugScore({ ...none, mintAuthority: true });
    expect(mintOnly.score).toBeCloseTo(0.3, 12);
    expect(overlays.rugScore({ ...none, mintAuthority: true, authorityExempt: true }).score).toBe(0);
    const two = overlays.rugScore({ ...none, mintAuthority: true, freezeAuthority: true });
    expect(two.score).toBeCloseTo(1 - 0.7 * 0.75, 12);
    expect(two.reasons[0]).toContain('Mint authority');
  });
  test('holders trend ignores points after asOf', () => {
    const pts: [string, number][] = [
      ['2026-11-01T00:00:00.000Z', 1000],
      ['2026-11-30T00:00:00.000Z', 900],
      ['2026-12-05T00:00:00.000Z', 2000],
    ];
    const t = overlays.holdersTrendAt(pts, Date.parse('2026-12-01T00:00:00Z') / 1000);
    expect(t?.toCount).toBe(900);
    expect(t?.changePct).toBeCloseTo(-10, 12);
  });
  test('fear and greed days enum', () => {
    expect(regime.fearGreedDaysParam(2)).toBe('7');
    expect(regime.fearGreedDaysParam(31)).toBe('90');
    expect(regime.fearGreedDaysParam(400)).toBe('max');
  });
});
