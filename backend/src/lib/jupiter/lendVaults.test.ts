import { describe, expect, mock, test } from 'bun:test';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL = 'So11111111111111111111111111111111111111112';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const USDGO = '72puLt71H8ZqXXiZMHAJTqEiBGKZpSAGRhwfhWnJhqVj';

const vault = (id: number, supply: string, o: Partial<{ cf: string; lt: string; lml: string; rate: string; borrow: string; hidden: boolean; subMarket: string }> = {}) => ({
  id,
  address: `vault${id}`,
  supplyToken: { address: supply, symbol: 'X' },
  borrowToken: { address: o.borrow ?? USDC, symbol: 'USDC' },
  collateralFactor: o.cf ?? '800',
  liquidationThreshold: o.lt ?? '850',
  liquidationMaxLimit: o.lml ?? '900',
  liquidationPenalty: '100',
  borrowRate: o.rate ?? '445',
  metadata: { maxLeverage: false, nativeStake: false, pegged: false, hidden: o.hidden ?? false, ...(o.subMarket ? { subMarket: o.subMarket } : {}), multiply: { enabled: true, reduceFactor: 300 } },
});

let body: unknown = [];
let fail = false;
let calls = 0;
const realJup = await import('./client.ts');
mock.module('./client.ts', () => ({
  ...realJup,
  jupGet: async () => {
    calls++;
    if (fail) throw new realJup.HttpError(503, 'https://api.jup.ag/lend/v1/borrow/vaults', 'down');
    return body;
  },
}));
mock.module('../prisma.ts', () => ({ prismaQuery: { apiCache: { findUnique: async () => null, upsert: async () => ({}) } } }));

const lv = await import('./lendVaults.ts');
const cache = await import('../coingecko/cache.ts');

describe('parseVaults', () => {
  test('per mille factors and bps borrow rate become decimals', () => {
    const m = lv.parseVaults([vault(1, SOL), vault(40, JUP, { cf: '500', lt: '700', lml: '850', rate: '555' })], '2026-12-08T00:00:00Z');
    expect(m.get(SOL)).toMatchObject({ maxLtv: 0.8, liquidationThreshold: 0.85, liquidationMaxLimit: 0.9, borrowRate: 0.0445, product: 'liquidating' });
    expect(m.get(SOL)?.vault).toMatchObject({ id: 1, address: 'vault1', borrowMint: USDC });
    expect(m.get(JUP)).toMatchObject({ maxLtv: 0.5, liquidationThreshold: 0.7, borrowRate: 0.0555 });
    expect(m.get(SOL)?.label).toContain('oracle liquidates');
    // Data showed Underwriter above Jupiter (82.7% vs 50%): the copy must not claim an ordering
    expect(m.get(SOL)?.label).toContain('either can be higher');
    expect(m.get(SOL)?.label).not.toContain('expected to sit below');
  });

  test('keeps USDC debt, visible, main-market vaults; lowest id wins', () => {
    const m = lv.parseVaults(
      [vault(9, SOL, { cf: '700' }), vault(1, SOL), vault(2, JUP, { borrow: SOL }), vault(109, USDGO, { hidden: true, subMarket: 'usdgo' }), vault(110, USDGO, { subMarket: 'usdgo' })],
      'x'
    );
    expect(m.get(SOL)?.vault.id).toBe(1);
    expect(m.has(JUP)).toBe(false);
    expect(m.has(USDGO)).toBe(false);
  });

  test('a factor above its threshold or out of range is rejected, never shown', () => {
    expect(lv.parseVaults([vault(1, SOL, { cf: '900', lt: '850' })], 'x').has(SOL)).toBe(false);
    expect(() => lv.parseVaults([vault(1, SOL, { cf: '8000', lt: '9000' })], 'x')).toThrow('out of range');
  });

  test('malformed rows are skipped', () => {
    expect(lv.parseVaults([{ id: 'bad' }, vault(1, SOL)], 'x').size).toBe(1);
  });
});

describe('jupLendFor', () => {
  test('one cached GET serves every mint; unknown mints are null', async () => {
    cache._resetMemoryCache();
    lv._resetLendVaults();
    body = [vault(1, SOL)];
    fail = false;
    calls = 0;
    const r = await lv.jupLendFor([SOL, JUP]);
    await lv.jupLendFor([SOL]);
    expect(calls).toBe(1);
    expect(r.byMint[SOL]?.maxLtv).toBe(0.8);
    expect(r.byMint[JUP]).toBeNull();
    expect(r.provenance?.source).toBe('jupiter');
    expect(r.provenance?.endpoint).toBe('https://api.jup.ag/lend/v1/borrow/vaults');
    expect(r.error).toBeNull();
  });

  test('upstream failure degrades to nulls plus an error', async () => {
    cache._resetMemoryCache();
    lv._resetLendVaults();
    fail = true;
    const r = await lv.jupLendFor([SOL]);
    expect(r.byMint[SOL]).toBeNull();
    expect(r.error).toContain('jupiter lend vaults');
    fail = false;
  });
});

describe('jupLendFor stale-while-revalidate', () => {
  test('after one success, a failing upstream keeps serving the last vault list', async () => {
    cache._resetMemoryCache();
    lv._resetLendVaults();
    body = [vault(1, SOL)];
    fail = false;
    expect((await lv.jupLendFor([SOL])).byMint[SOL]?.maxLtv).toBe(0.8);
    cache._resetMemoryCache();
    fail = true;
    const r = await lv.jupLendFor([SOL]);
    expect(r.byMint[SOL]?.maxLtv).toBe(0.8);
    expect(r.error).toBeNull();
    fail = false;
  });
});
