import { describe, expect, test } from 'bun:test';
import { countVerdicts, fairBand, FAIR_BAND_ABS, verdictFor } from './verdict.ts';
import { isLikelyDefault, adviceFor, loanLiveOf } from './watch.ts';
import { countGates, sortRows, type BookRow } from './book.ts';
import type { LiveRisk } from '../market/liveRisk.ts';
import { inputsHashOf, NO_BREAK_EVEN_BPS, toBps } from './ratings.ts';

const base = { ltv: 0.4, maxLtv: 0.6, lossTargetAnnual: 0.05 };

describe('verdictFor', () => {
  test('fair inside the band', () => {
    const v = verdictFor({ ...base, apy: 0.205, breakEvenApy: 0.2 });
    expect(v.verdict).toBe('fair');
    expect(v.edge).toBeCloseTo(0.005, 10);
    expect(v.band).toBeCloseTo(0.02, 10);
  });

  test('generous above the band, underpriced below', () => {
    expect(verdictFor({ ...base, apy: 0.25, breakEvenApy: 0.2 }).verdict).toBe('generous');
    expect(verdictFor({ ...base, apy: 0.15, breakEvenApy: 0.2 }).verdict).toBe('underpriced');
  });

  test('band floor is 1 APY point for tiny break-evens', () => {
    expect(fairBand(0.02)).toBe(FAIR_BAND_ABS);
    expect(verdictFor({ ...base, apy: 0.029, breakEvenApy: 0.02 }).verdict).toBe('fair');
    expect(verdictFor({ ...base, apy: 0.031, breakEvenApy: 0.02 }).verdict).toBe('generous');
  });

  test('band boundary is inclusive (fair)', () => {
    expect(verdictFor({ ...base, apy: 0.22, breakEvenApy: 0.2 }).verdict).toBe('fair');
    expect(verdictFor({ ...base, apy: 0.18, breakEvenApy: 0.2 }).verdict).toBe('fair');
  });

  test('no break-even is underpriced with null edge', () => {
    const v = verdictFor({ ...base, apy: 1, breakEvenApy: null });
    expect(v.verdict).toBe('underpriced');
    expect(v.priceVerdict).toBe('underpriced');
    expect(v.edge).toBeNull();
    expect(v.reasons[0]).toContain('No APY');
  });

  test('max LTV breach is over_limit, price verdict and edge stay reported', () => {
    const v = verdictFor({ ...base, ltv: 0.7, apy: 0.5, breakEvenApy: 0.2 });
    expect(v.verdict).toBe('over_limit');
    expect(v.priceVerdict).toBe('generous');
    expect(v.edge).toBeCloseTo(0.3, 10);
    expect(v.riskFlags).toEqual(['above_max_ltv']);
    expect(v.reasons.some((r) => r.includes('above max LTV'))).toBe(true);
    const cheap = verdictFor({ ...base, ltv: 0.7, apy: 0.1, breakEvenApy: 0.2 });
    expect(cheap.verdict).toBe('over_limit');
    expect(cheap.priceVerdict).toBe('underpriced');
  });

  test('LTV exactly at max LTV is within the limit', () => {
    expect(verdictFor({ ...base, ltv: 0.6, apy: 0.2, breakEvenApy: 0.2 }).verdict).toBe('fair');
  });

  test('null max LTV is over_limit', () => {
    const v = verdictFor({ ...base, maxLtv: null, apy: 0.21, breakEvenApy: 0.2 });
    expect(v.verdict).toBe('over_limit');
    expect(v.priceVerdict).toBe('fair');
    expect(v.edge).toBeCloseTo(0.01, 10);
    expect(v.riskFlags).toEqual(['no_max_ltv']);
  });

  test('over_limit takes precedence when no break-even exists', () => {
    const v = verdictFor({ ...base, maxLtv: null, apy: 1, breakEvenApy: null });
    expect(v.verdict).toBe('over_limit');
    expect(v.priceVerdict).toBe('underpriced');
    expect(v.edge).toBeNull();
  });

  test('countVerdicts includes zero buckets', () => {
    expect(countVerdicts(['fair', 'over_limit', null, 'fair'])).toEqual({ over_limit: 1, underpriced: 0, fair: 2, generous: 0 });
  });

  test('no flags inside limits', () => {
    expect(verdictFor({ ...base, apy: 0.2, breakEvenApy: 0.2 }).riskFlags).toEqual([]);
  });

  test('underwater LTV is flagged', () => {
    const v = verdictFor({ ltv: 1.2, maxLtv: 0.6, lossTargetAnnual: 0.05, apy: 0.5, breakEvenApy: null });
    expect(v.verdict).toBe('over_limit');
    expect(v.riskFlags).toEqual(['above_max_ltv', 'underwater']);
    expect(v.reasons.some((r) => r.includes('worth less than the principal'))).toBe(true);
  });

  test('rejects non-finite inputs', () => {
    expect(() => verdictFor({ ...base, apy: NaN, breakEvenApy: 0.1 })).toThrow();
  });
});

describe('loan watch flag', () => {
  test('health < 1.1 within 48h', () => {
    expect(isLikelyDefault(1.05, 47)).toBe(true);
    expect(isLikelyDefault(1.05, 49)).toBe(false);
    expect(isLikelyDefault(1.1, 10)).toBe(false);
    expect(isLikelyDefault(0.5, -5)).toBe(true);
    expect(isLikelyDefault(null, 1)).toBe(false);
  });

  test('advice targets the right side', () => {
    const a = adviceFor({ health: 1.02, overdue: false, likelyDefault: true, extendable: true });
    expect(a.lender.some((s) => s.includes('revoking extensions'))).toBe(true);
    expect(adviceFor({ health: 0.9, overdue: true, likelyDefault: true, extendable: false }).lender[0]).toContain('claim');
  });
});

const row = (offer: string, status: BookRow['status'], edge: number | null): BookRow => ({ offer, status, edge }) as BookRow;

describe('sortRows', () => {
  const rows = [row('a', 'priced', 0.1), row('b', 'pending', null), row('c', 'priced', null), row('d', 'priced', -0.2), row('e', 'priced', 0.3)];
  test('edge desc: no break-even last among priced, pending at the end', () => {
    expect(sortRows(rows, 'edge_desc').map((r) => r.offer)).toEqual(['e', 'a', 'd', 'c', 'b']);
  });
  test('edge asc: no break-even first', () => {
    expect(sortRows(rows, 'edge_asc').map((r) => r.offer)).toEqual(['c', 'd', 'a', 'e', 'b']);
  });
});

describe('live gate in rows', () => {
  test('book gate counts treat a missing overlay as unknown', () => {
    const brief = (gate: 'clean' | 'partial' | 'caution' | 'block') => ({ gate, reasons: [], codes: [], errors: [], timing: 'current_only' as const });
    expect(countGates([{ live: brief('clean') }, { live: brief('block') }, { live: null }, { live: brief('block') }, { live: brief('partial') }])).toEqual({
      clean: 1,
      partial: 1,
      caution: 0,
      block: 2,
      unknown: 1,
    });
  });

  test('watch row keeps sell pressure flags and ratios', () => {
    const r = {
      gate: 'caution',
      reasons: [
        { code: 'sell_pressure_h1', severity: 'caution', source: 'coingecko', message: 'Net selling in the last hour equals 8.0% of exit liquidity' },
        { code: 'thin_exit_liquidity', severity: 'caution', source: 'coingecko', message: 'Only $10,000 of exit-side liquidity' },
      ],
      liquidity: { sellPressure: { h1: 0.08, h24: -0.1 }, exitLiquidityUsd: 10_000 },
    } as unknown as LiveRisk;
    const l = loanLiveOf(r);
    expect(l?.gate).toBe('caution');
    expect(l?.sellPressure).toEqual({ h1: 0.08, h24: -0.1, flags: ['sell_pressure_h1'] });
    expect(l?.timing).toBe('current_only');
    expect(loanLiveOf(undefined)).toBeNull();
  });
});

describe('rating encoding', () => {
  test('bps clamp and rounding', () => {
    expect(toBps(0.12345, 10_000)).toBe(1235);
    expect(toBps(1.5, 10_000)).toBe(10_000);
    expect(toBps(null, 10_000)).toBe(0);
    expect(NO_BREAK_EVEN_BPS).toBe(2 ** 32 - 1);
  });
  test('inputs hash ignores order and duplicates', () => {
    expect(inputsHashOf(['b', 'a', 'a'])).toBe(inputsHashOf(['a', 'b']));
    expect(inputsHashOf(['a'])).not.toBe(inputsHashOf(['b']));
    expect(inputsHashOf(['a'])).toMatch(/^[0-9a-f]{64}$/);
  });
});
