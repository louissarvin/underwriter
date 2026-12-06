import { describe, expect, test } from 'bun:test';
import { BookQuery, CardParams, RateQuery, setsRawTelegram, SubscribeBody, TELEGRAM_LINK_REQUIRED, WalletParams } from './validation.ts';
import { aggregateCandles, anchorUsd, barLogReturns, dailyLogReturns, reserveHaircut, resultKey } from './engine.ts';

const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

describe('RateQuery', () => {
  test('accepts a full query and coerces strings', () => {
    const r = RateQuery.parse({ mint: BONK, days: '7', ltv: '0.5', apy: '2500', principalUsd: '1000' });
    expect(r).toEqual({ mint: BONK, days: 7, ltv: 0.5, apy: 2500, principalUsd: 1000 });
  });

  test('days is an integer in [1, 90] (on-chain max)', () => {
    expect(RateQuery.safeParse({ mint: BONK, days: '0' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: '91' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: '7.5' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: '90' }).success).toBe(true);
  });

  test('ltv in [0.01, 1]', () => {
    expect(RateQuery.safeParse({ mint: BONK, days: 7, ltv: '0.009' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: 7, ltv: '1.01' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: 7, ltv: '1' }).success).toBe(true);
  });

  test('apy bps integer in [0, 50000]', () => {
    expect(RateQuery.safeParse({ mint: BONK, days: 7, apy: '-1' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: 7, apy: '50001' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: 7, apy: '12.5' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: 7, apy: '50000' }).success).toBe(true);
  });

  test('rejects bad mints, unknown keys and junk', () => {
    expect(RateQuery.safeParse({ mint: 'not-a-mint', days: 7 }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: '0'.repeat(44), days: 7 }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: 7, evil: '1' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: 7, principalUsd: '1e9' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: 7, collateralAmount: '-5' }).success).toBe(false);
    expect(RateQuery.safeParse({ mint: BONK, days: 7, collateralAmount: '0' }).success).toBe(false);
  });
});

describe('BookQuery', () => {
  test('defaults', () => {
    expect(BookQuery.parse({})).toEqual({ side: 'lend', limit: 50, offset: 0, sort: 'edge_desc' });
  });
  test('profit and size sorts are accepted; unknown sorts are not', () => {
    expect(BookQuery.parse({ sort: 'profit_desc' }).sort).toBe('profit_desc');
    expect(BookQuery.parse({ sort: 'size_desc' }).sort).toBe('size_desc');
    expect(BookQuery.safeParse({ sort: 'profit_asc' }).success).toBe(false);
  });
  test('paging, verdict list, search and include', () => {
    const q = BookQuery.parse({ offset: '50', verdict: 'fair, generous,fair', q: ' bon ', include: 'provenance' });
    expect(q).toMatchObject({ offset: 50, verdict: ['fair', 'generous'], q: 'bon', include: ['provenance'] });
    expect(BookQuery.parse({ verdict: '' }).verdict).toEqual([]);
    expect(BookQuery.safeParse({ offset: '5001' }).success).toBe(false);
    expect(BookQuery.safeParse({ offset: '-1' }).success).toBe(false);
    expect(BookQuery.safeParse({ verdict: 'fair,cheap' }).success).toBe(false);
    expect(BookQuery.safeParse({ include: 'secrets' }).success).toBe(false);
    expect(BookQuery.safeParse({ q: 'x'.repeat(65) }).success).toBe(false);
  });
  test('bounds', () => {
    expect(BookQuery.safeParse({ side: 'short' }).success).toBe(false);
    expect(BookQuery.safeParse({ limit: '201' }).success).toBe(false);
    expect(BookQuery.safeParse({ limit: '0' }).success).toBe(false);
    expect(BookQuery.safeParse({ side: 'borrow', mint: BONK, limit: '5', sort: 'edge_asc' }).success).toBe(true);
  });
});

describe('book gate filter param', () => {
  test('comma list of live gates; anything else is refused', () => {
    expect(BookQuery.parse({ gate: 'clean' }).gate).toEqual(['clean']);
    expect(BookQuery.parse({ gate: 'clean,caution,clean' }).gate).toEqual(['clean', 'caution']);
    expect(BookQuery.safeParse({ gate: 'green' }).success).toBe(false);
  });
});

describe('params and bodies', () => {
  test('wallet and mint params', () => {
    expect(WalletParams.safeParse({ wallet: BONK }).success).toBe(true);
    expect(WalletParams.safeParse({ wallet: 'x' }).success).toBe(false);
    expect(CardParams.safeParse({ mint: BONK }).success).toBe(true);
  });
  test('subscribe body: wallet only; raw Telegram chat ids are refused in favour of the link flow', () => {
    expect(SubscribeBody.safeParse({ wallet: BONK }).success).toBe(true);
    expect(SubscribeBody.safeParse({ wallet: BONK, telegram: null }).success).toBe(true);
    for (const raw of ['123456789', '-1001234567890', '@underwriter_alerts', 'hello <b>', 0, '']) {
      expect(SubscribeBody.safeParse({ wallet: BONK, telegram: raw }).success).toBe(false);
      expect(setsRawTelegram({ wallet: BONK, telegram: raw })).toBe(true);
    }
    expect(setsRawTelegram({ wallet: BONK })).toBe(false);
    expect(setsRawTelegram({ wallet: BONK, telegram: null })).toBe(false);
    expect(setsRawTelegram(null)).toBe(false);
    expect(TELEGRAM_LINK_REQUIRED).toContain('POST /watch/telegram/link');
    expect(SubscribeBody.safeParse({}).success).toBe(false);
  });
});

describe('engine helpers', () => {
  const H = 3600;
  const c = (t: number, close: number) => ({ t, o: close, h: close, l: close, c: close, v: 1 });

  test('4h aggregation keeps the last close per bucket', () => {
    const bars = aggregateCandles([c(0, 1), c(H, 2), c(5 * H, 3), c(7 * H, 4)], 4 * H);
    expect(bars.map((b) => [b.t, b.c])).toEqual([
      [0, 2],
      [4 * H, 4],
    ]);
  });

  test('bar returns fill empty hours flat', () => {
    const r = barLogReturns([c(0, 1), c(3 * H, Math.E)], H);
    expect(r).toHaveLength(3);
    expect(r[0]).toBe(0);
    expect(r[2]).toBeCloseTo(1, 12);
  });

  test('daily returns use complete UTC days and carry forward', () => {
    const D = 86_400;
    const r = dailyLogReturns([c(10, 1), c(D + 10, 2), c(3 * D + 10, 4), c(4 * D + 10, 8)], 4 * D + 100);
    expect(r.map((x) => Math.round(x / Math.LN2))).toEqual([1, 0, 1]);
  });

  test('anchor buckets and reserve haircut', () => {
    expect(anchorUsd(1500)).toBe(2048);
    expect(anchorUsd(0.2)).toBe(1);
    expect(reserveHaircut(1000, 2000)).toBeCloseTo(0.501, 6);
    expect(reserveHaircut(1e9, 1)).toBe(0.99);
  });

  test('result cache key distinguishes inputs', () => {
    expect(resultKey({ mint: BONK, days: 7, ltv: 0.5 })).not.toBe(resultKey({ mint: BONK, days: 7, ltv: 0.5001 }));
    expect(resultKey({ mint: BONK, days: 7, apy: 0.25 })).toBe(resultKey({ mint: BONK, days: 7, apy: 0.25000001 }));
  });
});
