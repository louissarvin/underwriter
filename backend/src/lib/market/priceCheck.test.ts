import { describe, expect, test } from 'bun:test';
import { buildPriceCheck, createAggregatedPricer, maxDeviationPct, PRICE_CHECK_RULE } from './priceCheck.ts';

test('maxDeviationPct is max/min - 1 over positive prices, null with fewer than two', () => {
  expect(maxDeviationPct([100, 103, 101])).toBe(3);
  expect(maxDeviationPct([100, null, undefined])).toBeNull();
  expect(maxDeviationPct([100, 0, -1, Number.NaN])).toBeNull();
  expect(maxDeviationPct([0.0000102, 0.00001])).toBe(2);
});

test('the flag trips strictly above the threshold', () => {
  const at = buildPriceCheck({ coingecko: 100, jupiter: 105, pool: null, notes: [] });
  expect(at.maxDeviationPct).toBe(5);
  expect(at.flag).toBe(false);
  const over = buildPriceCheck({ coingecko: 100, jupiter: 101, pool: { priceUsd: 106, pool: 'P' }, notes: [] });
  expect(over).toMatchObject({ coingecko: 100, jupiter: 101, pool: 106, poolAddress: 'P', maxDeviationPct: 6, flag: true, thresholdPct: PRICE_CHECK_RULE.flagPct });
});

test('one source only: no deviation, no flag, notes kept', () => {
  const c = buildPriceCheck({ coingecko: null, jupiter: 59.78, pool: null, notes: ['Not listed on Coingecko: no aggregated price'] });
  expect(c.maxDeviationPct).toBeNull();
  expect(c.flag).toBe(false);
  expect(c.notes.length).toBe(1);
});

describe('aggregated pricer spend is bounded by the collateral set (audit MEDIUM 1, LOW 2)', () => {
  const setup = (universe: string[]) => {
    const keys = new Set<string>();
    let fetches = 0;
    let loads = 0;
    let t = 1_000_000;
    let current = universe;
    const pricer = createAggregatedPricer({
      loadUniverse: async () => (loads++, current),
      plan: async (ids) => [{ path: '/simple/token_price/solana', query: { contract_addresses: ids.join(',') }, ids }],
      fetch: async (call) => {
        fetches++;
        keys.add(String(call.query.contract_addresses));
        return { body: Object.fromEntries(call.ids.map((id) => [id, { usd: 1 }])), provenance: {} as never };
      },
      assertFloor: async () => null,
      now: () => t,
    });
    return {
      pricer,
      keys,
      fetches: () => fetches,
      loads: () => loads,
      advance: (ms: number) => (t += ms),
      setUniverse: (u: string[]) => (current = u),
    };
  };

  test('pages in any order and mix, including mints outside the set, all hit one sorted batch key', async () => {
    const s = setup(['C', 'A', 'B']);
    for (const page of [['A', 'B'], ['B', 'C', 'A'], ['A', 'D'], ['D', 'A'], ['B', 'D'], ['D', 'B', 'C'], ['C', 'D', 'B'], ['A', 'B', 'D']]) await s.pricer(page);
    expect([...s.keys]).toEqual(['A,B,C']);
  });

  test('a mint outside the set is null with outside set, and never priced on its own', async () => {
    const s = setup(['A', 'B']);
    const r = await s.pricer(['A', 'D']);
    expect(r.prices).toEqual({ A: 1, D: null });
    expect(r.outside).toEqual(['D']);
    const onlyOutside = await s.pricer(['D']);
    expect(onlyOutside.prices).toEqual({ D: null });
    expect(s.fetches()).toBe(1);
  });

  test('missing mints nudge at most one universe reload a minute, then get priced', async () => {
    const s = setup(['A']);
    await s.pricer(['A']);
    s.setUniverse(['A', 'D']);
    for (let i = 0; i < 20; i++) await s.pricer(['D']);
    await Bun.sleep(0);
    expect(s.loads()).toBe(2);
    expect((await s.pricer(['D'])).prices).toEqual({ D: 1 });
    for (let i = 0; i < 5; i++) await s.pricer(['E']);
    expect(s.loads()).toBe(2);
    s.advance(61_000);
    await s.pricer(['E']);
    expect(s.loads()).toBe(3);
  });

  test('an unreadable collateral set prices nothing rather than the caller\'s list', async () => {
    const pricer = createAggregatedPricer({
      loadUniverse: async () => Promise.reject(new Error('db down')),
      plan: async () => Promise.reject(new Error('must not plan')),
      fetch: async () => Promise.reject(new Error('must not fetch')),
      assertFloor: async () => null,
      now: () => 0,
    });
    const r = await pricer(['A']);
    expect(r.prices).toEqual({ A: null });
    expect(r.unavailable).toContain('collateral set');
  });
});
