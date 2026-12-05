import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  beats,
  cohortClass,
  groupCis,
  groupStats,
  LENDER_RETURNS_VERSION,
  ltvBand,
  median,
  readLenderReturns,
  realizedReturn,
  termBand,
  weightedMean,
  type ReturnInput,
  type ReturnRow,
} from './lenderReturns.ts';

// P = 1000, 36.5 days (tau = 0.1), offered 10% APY, so I = 1000 x 0.1 x 0.1 = 10
const loan: ReturnInput = {
  principalUsd: 1000,
  interestUsd: 10,
  days: 36.5,
  defaulted: false,
  collateralUsdAtExpiry: null,
  haircut: 0.03,
  repayFeeBps: 1000,
  liquidationFeeBps: 10,
};

describe('realizedReturn', () => {
  test('repaid: interest net of the 10% repay fee', () => {
    const r = realizedReturn(loan);
    expect(r.recoveryUsd).toBeNull();
    expect(r.pnlUsd).toBeCloseTo(9, 12);
    expect(r.termReturn).toBeCloseTo(0.009, 12);
    expect(r.apy).toBeCloseTo(0.09, 12);
    expect(r.apyCapped).toBeCloseTo(0.09, 12);
  });

  test('repaid under a zero-fee profile keeps all interest', () => {
    expect(realizedReturn({ ...loan, repayFeeBps: 0 }).apy).toBeCloseTo(0.1, 12);
  });

  test('in-the-money default: whole claim, capped variant stops at the repaid amount', () => {
    // 2000 x 0.999 x 0.97 = 1938.06
    const r = realizedReturn({ ...loan, defaulted: true, collateralUsdAtExpiry: 2000 });
    expect(r.recoveryUsd).toBeCloseTo(1938.06, 9);
    expect(r.pnlUsd).toBeCloseTo(938.06, 9);
    expect(r.apy).toBeCloseTo(9.3806, 9);
    // min(1938.06, 1000 + 9) - 1000 = 9
    expect(r.pnlUsdCapped).toBeCloseTo(9, 9);
    expect(r.apyCapped).toBeCloseTo(0.09, 9);
  });

  test('underwater default: loss after liquidation fee and haircut', () => {
    // 500 x 0.999 x 0.9 = 449.55
    const r = realizedReturn({ ...loan, defaulted: true, collateralUsdAtExpiry: 500, haircut: 0.1 });
    expect(r.recoveryUsd).toBeCloseTo(449.55, 9);
    expect(r.pnlUsd).toBeCloseTo(-550.45, 9);
    expect(r.termReturn).toBeCloseTo(-0.55045, 12);
    expect(r.apy).toBeCloseTo(-5.5045, 9);
    expect(r.apyCapped).toBeCloseTo(-5.5045, 9);
  });

  test('worthless collateral loses all principal', () => {
    const r = realizedReturn({ ...loan, defaulted: true, collateralUsdAtExpiry: 0, days: 365 });
    expect(r.pnlUsd).toBe(-1000);
    expect(r.apy).toBe(-1);
  });

  test('rejects bad input', () => {
    expect(() => realizedReturn({ ...loan, defaulted: true })).toThrow('collateralUsdAtExpiry');
    expect(() => realizedReturn({ ...loan, defaulted: true, collateralUsdAtExpiry: NaN })).toThrow();
    expect(() => realizedReturn({ ...loan, principalUsd: 0 })).toThrow('principalUsd');
    expect(() => realizedReturn({ ...loan, days: 0 })).toThrow('days');
    expect(() => realizedReturn({ ...loan, haircut: 1 })).toThrow('haircut');
    expect(() => realizedReturn({ ...loan, repayFeeBps: 10_001 })).toThrow('repayFeeBps');
    expect(() => realizedReturn({ ...loan, liquidationFeeBps: 1.5 })).toThrow('liquidationFeeBps');
  });
});

const row = (o: Partial<ReturnRow>): ReturnRow => ({
  cluster: 'a',
  principalUsd: 100,
  days: 36.5,
  defaulted: false,
  offeredApy: 0.1,
  offeredNetApy: 0.09,
  realizedApy: 0.09,
  realizedApyCapped: 0.09,
  breakEvenApy: 0.05,
  breakEvenApyCal: 0.06,
  expectedNetApy: 0.07,
  ...o,
});

const rows: ReturnRow[] = [
  row({}),
  row({ cluster: 'b', principalUsd: 300, defaulted: true, offeredApy: 0.3, offeredNetApy: 0.27, realizedApy: -1, realizedApyCapped: -1, breakEvenApy: 0.2, breakEvenApyCal: null, expectedNetApy: 0.05 }),
  row({ cluster: 'b', offeredApy: 0.25, offeredNetApy: 0.225, realizedApy: 0.2, realizedApyCapped: 0.2, breakEvenApy: null, breakEvenApyCal: 0.1, expectedNetApy: 0.03 }),
];

describe('groupStats', () => {
  const s = groupStats(rows);
  const w = s.realizedApy.wholeClaim;

  test('counts', () => {
    expect(s.n).toBe(3);
    expect(s.defaults).toBe(1);
    expect(s.borrowers).toBe(2);
    expect(s.principalUsd).toBe(500);
  });

  test('realized APY: mean, median, principal-weighted', () => {
    expect(w.mean).toBeCloseTo(-0.71 / 3, 12);
    expect(w.median).toBeCloseTo(0.09, 12);
    // (100 x 0.09 + 300 x -1 + 100 x 0.2) / 500
    expect(w.principalWeighted).toBeCloseTo(-0.542, 12);
    expect(w.capitalTimeWeighted).toBeCloseTo(-0.542, 12);
  });

  test('break-even skips loans without one', () => {
    expect(s.breakEvenApy.mean).toBeCloseTo(0.125, 12);
    expect(s.breakEvenApy.principalWeighted).toBeCloseTo(0.1625, 12);
    expect(s.breakEvenApy.none).toBe(1);
    expect(s.breakEvenApyCal.none).toBe(1);
  });

  test('share beating break-even; a missing break-even is never beaten', () => {
    expect(w.shareBeatBreakEven).toBeCloseTo(1 / 3, 12);
    expect(w.shareBeatBreakEvenCal).toBeCloseTo(2 / 3, 12);
  });

  test('offered, drag and excess over break-even', () => {
    expect(s.offeredApy.principalWeighted).toBeCloseTo(0.25, 12);
    expect(s.offeredApy.netPrincipalWeighted).toBeCloseTo(0.225, 12);
    expect(w.defaultDragPrincipalWeighted).toBeCloseTo(0.767, 12);
    // rows with a break-even: realized (9 - 300) / 400 = -0.7275, break-even 0.1625
    expect(w.minusBreakEvenPrincipalWeighted).toBeCloseTo(-0.89, 12);
    expect(s.modelExpectedNetApyPrincipalWeighted).toBeCloseTo(0.05, 12);
  });

  test('capped variant uses realizedApyCapped', () => {
    // an in-the-money default: whole claim 5.0, capped at the net contract rate 0.27
    const itm = [row({}), row({ cluster: 'b', principalUsd: 300, defaulted: true, offeredNetApy: 0.27, realizedApy: 5, realizedApyCapped: 0.27, breakEvenApy: 0.3 })];
    const t = groupStats(itm);
    expect(t.realizedApy.wholeClaim.principalWeighted).toBeCloseTo((9 + 1500) / 400, 12);
    expect(t.realizedApy.capped.principalWeighted).toBeCloseTo((9 + 81) / 400, 12);
    expect(t.realizedApy.wholeClaim.shareBeatBreakEven).toBe(1);
    expect(t.realizedApy.capped.shareBeatBreakEven).toBe(0.5);
    expect(t.realizedApy.capped.defaultDragPrincipalWeighted).toBeCloseTo(0, 12);
  });

  test('capital-time weighting differs from principal weighting when terms differ', () => {
    const t = groupStats([row({ days: 365, realizedApy: 0.1 }), row({ days: 36.5, realizedApy: -0.9 })]).realizedApy.wholeClaim;
    expect(t.principalWeighted).toBeCloseTo(-0.4, 12);
    // weights 100 x 1 and 100 x 0.1
    expect(t.capitalTimeWeighted).toBeCloseTo((0.1 - 0.09) / 1.1, 12);
  });
});

describe('groupCis', () => {
  test('estimates equal the point stats and the CI brackets them', () => {
    const ci = groupCis(rows, 200, 1);
    const s = groupStats(rows);
    for (const v of ['wholeClaim', 'capped'] as const) {
      expect(ci[v].principalWeighted.estimate).toBeCloseTo(s.realizedApy[v].principalWeighted, 12);
      expect(ci[v].shareBeatBreakEven.estimate).toBeCloseTo(s.realizedApy[v].shareBeatBreakEven, 12);
      expect(ci[v].minusBreakEvenPrincipalWeighted.estimate).toBeCloseTo(s.realizedApy[v].minusBreakEvenPrincipalWeighted, 12);
      expect(ci[v].defaultDragPrincipalWeighted.estimate).toBeCloseTo(s.realizedApy[v].defaultDragPrincipalWeighted, 12);
      expect(ci[v].principalWeighted.nClusters).toBe(2);
      for (const c of Object.values(ci[v])) expect(c.lo).toBeLessThanOrEqual(c.hi);
    }
  });

  test('deterministic for a seed', () => {
    expect(groupCis(rows, 100, 7)).toEqual(groupCis(rows, 100, 7));
  });

  test('one borrower: every resample is the sample', () => {
    const one = rows.map((r) => ({ ...r, cluster: 'x' }));
    const ci = groupCis(one, 50, 1).wholeClaim.mean;
    expect(ci.lo).toBeCloseTo(ci.estimate, 12);
    expect(ci.hi).toBeCloseTo(ci.estimate, 12);
  });
});

describe('helpers', () => {
  test('median and weightedMean', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(median([])).toBeNaN();
    expect(weightedMean([1, 3], [1, 3])).toBe(2.5);
    expect(weightedMean([1], [0])).toBeNaN();
  });

  test('beats', () => {
    expect(beats(0.1, 0.05)).toBe(true);
    expect(beats(0.05, 0.05)).toBe(false);
    expect(beats(10, null)).toBe(false);
  });

  test('bands', () => {
    expect(ltvBand(0)).toBe('0%-25%');
    expect(ltvBand(0.25)).toBe('25%-50%');
    expect(ltvBand(0.9999)).toBe('75%-100%');
    expect(ltvBand(1)).toBe('100%+');
    expect(ltvBand(3)).toBe('100%+');
    expect(() => ltvBand(-0.1)).toThrow();
    expect(termBand(1)).toBe('0-3d');
    expect(termBand(3)).toBe('0-3d');
    expect(termBand(3.01)).toBe('3-7d');
    expect(termBand(30)).toBe('14-30d');
    expect(termBand(31)).toBe('>30d');
    expect(() => termBand(0)).toThrow();
    expect(cohortClass('launchpad/high')).toBe('launchpad');
    expect(cohortClass('')).toBe('unknown');
  });
});

describe('readLenderReturns', () => {
  test('null when missing, rejects a wrong version, reads a valid file', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lr-'));
    try {
      const f = path.join(dir, 'lender-returns.json');
      expect(await readLenderReturns(f)).toBeNull();
      await writeFile(f, JSON.stringify({ version: 'other', label: 'x' }));
      await expect(readLenderReturns(f)).rejects.toThrow('unexpected version');
      await writeFile(f, JSON.stringify({ version: LENDER_RETURNS_VERSION, label: 'x' }));
      expect((await readLenderReturns(f))?.version).toBe(LENDER_RETURNS_VERSION);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
