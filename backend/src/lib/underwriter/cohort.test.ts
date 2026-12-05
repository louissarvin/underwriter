import { describe, expect, test } from 'bun:test';
import type { Candle } from '../market/history.ts';
import { bandOf, classOf, detectRugEvent, featuresAt, shrinkRates, type PricePoint } from './cohort.ts';

const H = 3600;
const D = 86_400;

/** 4h closes from a function of bar index. */
const series = (n: number, f: (i: number) => number, t0 = 1_780_000_000): PricePoint[] => Array.from({ length: n }, (_, i) => ({ t: t0 + i * 4 * H, c: f(i) }));

describe('detectRugEvent', () => {
  test('fast 95% fall with no recovery is an event', () => {
    const pts = series(200, (i) => (i < 100 ? 1 : 0.05));
    const ev = detectRugEvent(pts, pts[199].t);
    expect(ev).not.toBeNull();
    expect(ev?.trough).toBe(pts[100].t);
    // Earliest bar whose 72h window reaches the trough
    expect(ev?.start).toBe(pts[100].t - 72 * H);
    expect(ev?.confirmedAt).toBe(pts[100].t + 14 * D);
  });

  test('a slow 95% decline over weeks is not an event', () => {
    // -95% spread over 100 bars (~17 days): never 90% inside 72h
    const pts = series(200, (i) => Math.exp((Math.log(0.05) * Math.min(i, 100)) / 100));
    expect(detectRugEvent(pts, pts[199].t)).toBeNull();
  });

  test('a fall that recovers above 30% within 14 days is not an event', () => {
    const pts = series(200, (i) => (i < 100 ? 1 : i < 110 ? 0.05 : 0.5));
    expect(detectRugEvent(pts, pts[199].t)).toBeNull();
  });

  test('recovery to just under 30% still counts as an event', () => {
    const pts = series(200, (i) => (i < 100 ? 1 : i < 110 ? 0.05 : 0.29));
    expect(detectRugEvent(pts, pts[199].t)).not.toBeNull();
  });

  test('an 85% fall is below the threshold', () => {
    const pts = series(200, (i) => (i < 100 ? 1 : 0.15));
    expect(detectRugEvent(pts, pts[199].t)).toBeNull();
  });

  test('a one-bar spike does not set the prior level (24h median)', () => {
    // Spike to 20 then back to 1: falls 95% from the spike but not from the 24h median
    const pts = series(200, (i) => (i === 50 ? 20 : 1));
    expect(detectRugEvent(pts, pts[199].t)).toBeNull();
  });

  test('not confirmed until 14 days after the trough are observed', () => {
    const pts = series(110, (i) => (i < 100 ? 1 : 0.05));
    expect(detectRugEvent(pts, pts[109].t)).toBeNull();
    expect(detectRugEvent(pts, pts[100].t + 14 * D)).not.toBeNull();
  });

  test('dead token with no trades after the crash is an event when the window is observed', () => {
    const pts = series(101, (i) => (i < 100 ? 1 : 0.02));
    expect(detectRugEvent(pts, pts[100].t + 20 * D)).not.toBeNull();
  });

  test('startFrom skips falls before the token entered the universe', () => {
    const pts = series(300, (i) => (i < 50 ? 1 : 0.05));
    expect(detectRugEvent(pts, pts[299].t, pts[200].t)).toBeNull();
  });
});

describe('cohort features', () => {
  test('class markers', () => {
    expect(classOf('So11111111111111111111111111111111111111112', 0.6).cls).toBe('core');
    expect(classOf('9cRCn9rGT8V2imeM2BaKs13yhMEais3ruM3rPvTGpump', 2).cls).toBe('launchpad');
    expect(classOf('XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W', 0.3).cls).toBe('core');
    expect(classOf('sUSDai6Y3GxysDEtA9BVcEFTaog6UZpYUVxJiMhAKYE', 0.02).cls).toBe('core');
    expect(classOf('DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', 0.9).cls).toBe('other');
  });

  test('liquidity bands', () => {
    expect(bandOf(2e6)).toBe('high');
    expect(bandOf(2e5)).toBe('mid');
    expect(bandOf(5e3)).toBe('low');
    expect(bandOf(null)).toBe('low');
  });

  test('features use only bars closed before asOf', () => {
    const t0 = 1_780_000_000 - (1_780_000_000 % D);
    const bars: Candle[] = Array.from({ length: 6 * 40 }, (_, i) => ({ t: t0 + i * 4 * H, o: 1, h: 1, l: 1, c: 1 + 0.001 * (i % 2), v: 1e5 }));
    const asOf = t0 + 35 * D;
    const f = featuresAt('So11111111111111111111111111111111111111112', bars, asOf);
    // 6 bars/day * $100k = $600k/day: mid band
    expect(f.band).toBe('mid');
    const spiked = bars.map((b) => (b.t >= asOf ? { ...b, v: 1e9 } : b));
    expect(featuresAt('So11111111111111111111111111111111111111112', spiked, asOf)).toEqual(f);
  });
});

describe('shrinkRates', () => {
  test('zero events everywhere gives zero', () => {
    const r = shrinkRates([{ cohort: 'a', events: 0, exposureYears: 3 }, { cohort: 'b', events: 0, exposureYears: 5 }]);
    expect(r.pooled).toBe(0);
    expect(r.rows.every((x) => x.posterior === 0)).toBe(true);
  });

  test('posterior lies between raw and pooled', () => {
    const r = shrinkRates([
      { cohort: 'core', events: 0, exposureYears: 20 },
      { cohort: 'launchpad', events: 6, exposureYears: 4 },
      { cohort: 'other', events: 1, exposureYears: 6 },
    ]);
    for (const x of r.rows) {
      const lo = Math.min(x.raw, r.pooled);
      const hi = Math.max(x.raw, r.pooled);
      expect(x.posterior).toBeGreaterThanOrEqual(lo - 1e-12);
      expect(x.posterior).toBeLessThanOrEqual(hi + 1e-12);
    }
    expect(r.pooled).toBeCloseTo(7 / 30, 12);
  });

  test('homogeneous cohorts pool fully', () => {
    const r = shrinkRates([{ cohort: 'a', events: 2, exposureYears: 10 }, { cohort: 'b', events: 2, exposureYears: 10 }]);
    expect(r.tau2).toBe(0);
    expect(r.rows[0].posterior).toBeCloseTo(0.2, 12);
  });
});
