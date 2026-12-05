import { describe, expect, test } from 'bun:test';
import { DEFAULT_BEHAVIOUR, makeDefaultRule } from '../model/behaviour.ts';
import { mulberry32, randn } from '../model/math.ts';
import { recoveryFactor, solveBreakEvenApy } from '../model/pricing.ts';
import type { Overlay } from '../market/overlays.ts';
import { cardPrincipalBucket, createRugGate, fallbackRugIntensity, haircutAtSize, isRugFallback, ModelWarmingError, modelNotes, termSim, type HaircutResult, type MintContext } from './engine.ts';

// Synthetic context: 90 days of hourly returns at ~100% annual vol, small rug intensity (BONK-like)
const rng = mulberry32(7);
const hourly = Array.from({ length: 2160 }, () => (1 / Math.sqrt(8760)) * randn(rng));
const ctx = (perYear: number, mint = 'SyntheticMint111111111111111111111111111111'): MintContext =>
  ({
    mint,
    day: '2026-12-08',
    builtAt: perYear,
    returns: hourly,
    history: { barHours: 1, historyDays: 90 },
    rug: { perYear, cohortSigma: null },
  }) as unknown as MintContext;

describe('termSim prices the uw-v1.1 weighted rug mixture', () => {
  test('growth carries scenario weights when rug intensity is positive', () => {
    const s = termSim(ctx(0.01), 7);
    expect(s.scenarios.weights).not.toBeNull();
    expect(s.growth).toHaveProperty('w');
    expect(s.info.rugMode).toBe('conditional');
    expect(s.info.rugMaxJumpCount).toBeGreaterThanOrEqual(1);
  });

  test('no rug: plain equal-weight growth', () => {
    const s = termSim(ctx(0), 7);
    expect(s.growth).toBeInstanceOf(Float64Array);
  });

  test('break-even at low LTV does not fall with term on low-rug collateral', () => {
    const c = ctx(0.009);
    const k = recoveryFactor(0.001);
    const be = [1, 3, 7, 14, 30].map((d) =>
      solveBreakEvenApy(termSim(c, d).growth, 0.2, d, k, makeDefaultRule(DEFAULT_BEHAVIOUR, { principalUsd: 1000, days: d }), 0.0346)
    );
    for (let i = 1; i < be.length; i++) {
      // short terms carry a higher inattention floor, so compare only across the same floor regime (>= 7d)
      if ([7, 14, 30].includes([1, 3, 7, 14, 30][i]) && [7, 14].includes([1, 3, 7, 14, 30][i - 1])) expect(be[i] as number).toBeGreaterThanOrEqual((be[i - 1] as number) - 1e-6);
    }
  });
});

describe('modelNotes', () => {
  test('uncalibrated note until a final backtest for this config is loaded', () => {
    const [note] = modelNotes({ calibrated: false });
    expect(note).toContain('Uncalibrated estimate');
    expect(note).toContain('mean PD 0.064 vs 0.045 observed');
    expect(note).not.toContain('APY point');
    expect(modelNotes({ calibrated: true })).toEqual([]);
  });
});

test('rug fallback is detected for non-exempt mints only', () => {
  const bonk = fallbackRugIntensity('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', null);
  expect(isRugFallback(bonk)).toBe(true);
  expect(isRugFallback(fallbackRugIntensity('So11111111111111111111111111111111111111112', null))).toBe(false);
  expect(isRugFallback({ basis: 'cohort other/mid', cohort: 'other/mid' })).toBe(false);
});

test('an overlay with no observed signals cannot zero the fallback rug rate', () => {
  const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
  const failed = { rugScore: 0, signalCount: 0, reasons: [] } as unknown as Overlay;
  expect(fallbackRugIntensity(BONK, failed).perYear).toBe(1);
  expect(fallbackRugIntensity(BONK, null).perYear).toBe(1);
  const scored = { rugScore: 0.2, signalCount: 4, reasons: [] } as unknown as Overlay;
  expect(fallbackRugIntensity(BONK, scored).perYear).toBeCloseTo(0.4, 12);
});

test('haircut follows collateral size along the cached curve', () => {
  const line = { routers: 'no-rfq', anchorUsd: 2048, haircut: 0.05, worstCaseHaircut: null, points: [{ inUsd: 200, haircut: 0.01 }, { inUsd: 2000, haircut: 0.05 }, { inUsd: 20000, haircut: 0.25 }], worstCasePoints: [] };
  const h = { sizeUsd: 2000, haircut: 0.05, basis: 'jupiter-no-rfq', worstCase: null, noRfq: line, allRouters: null, provenance: [] } as unknown as HaircutResult;
  const at = (usd: number) => haircutAtSize(h, { topPoolReserveUsd: null }, usd);
  expect(at(1250)).toBeLessThan(at(2000 / (1 - 0.1)));
  expect(at(5000)).toBeGreaterThan(at(2500));
  expect(haircutAtSize({ ...h, basis: 'stablecoin' }, { topPoolReserveUsd: null }, 1e6)).toBe(0);
});

describe('rug gate: request paths never wait minutes on the cohort universe', () => {
  const DAY = 86_400;
  const T0 = 1_796_860_800; // a UTC midnight
  const setup = (waitMs = 20) => {
    let now = T0 + 3_600;
    const builds: number[] = [];
    const pending = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
    const gate = createRugGate({
      warm: (before) => {
        builds.push(before);
        return new Promise<void>((resolve, reject) => pending.set(before, { resolve, reject }));
      },
      waitMs,
      frozen: () => false,
      now: () => now,
    });
    return { gate, builds, finish: (before: number) => pending.get(before)?.resolve(), failBuild: (before: number) => pending.get(before)?.reject(new Error('credit floor')), setNow: (t: number) => (now = t) };
  };

  test('first build since boot: bounded wait, then ModelWarmingError (no fallback cached)', async () => {
    const s = setup();
    const t = performance.now();
    await expect(s.gate.ensure(T0 + 3_600)).rejects.toBeInstanceOf(ModelWarmingError);
    expect(performance.now() - t).toBeLessThan(1_000);
    expect(s.gate.state()).toBe('building');
  });

  test('once built: ready, and no new build is started for the same day', async () => {
    const s = setup();
    const p = s.gate.warmFor();
    s.finish(T0);
    await p;
    expect(s.gate.state()).toBe('ready');
    await s.gate.ensure(T0 + 7_200);
    expect(s.builds).toEqual([T0]);
  });

  test("next UTC day: yesterday's universe serves while today's builds", async () => {
    const s = setup();
    const p = s.gate.warmFor();
    s.finish(T0);
    await p;
    // cohort.ts serves the previous universe while asOf <= before + DAY: the engine's hour-floored asOf, first hour of the day
    s.setNow(T0 + DAY);
    await s.gate.ensure(T0 + DAY);
    expect(s.gate.state()).toBe('previous_day');
    expect(s.gate.state(T0 + DAY + 3_600)).toBe('building');
    expect(s.builds).toEqual([T0, T0 + DAY]);
    s.finish(T0 + DAY);
    await Bun.sleep(0);
    expect(s.gate.state()).toBe('ready');
  });

  test('a failed build returns at once, so the caller falls back instead of waiting', async () => {
    const s = setup(5_000);
    const t = performance.now();
    const e = s.gate.ensure(T0 + 3_600);
    s.failBuild(T0);
    await e;
    expect(performance.now() - t).toBeLessThan(1_000);
    expect(s.gate.state()).toBe('cold');
  });
});

test('rate card principal buckets are powers of two within the card limits', () => {
  expect(cardPrincipalBucket(17_100)).toBe(16_384);
  expect(cardPrincipalBucket(25_000)).toBe(32_768);
  expect(cardPrincipalBucket(1)).toBe(16);
  expect(cardPrincipalBucket(1e9)).toBe(8_388_608);
});
