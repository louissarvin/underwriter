import { describe, expect, test } from 'bun:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { aggByHour, chunkRanges, gapStats, matchHours, readPriceAudit } from './priceAudit.ts';

const H = 3600;
const T0 = 1796000400; // on the hour
const candle = (t: number, c: number) => ({ t, o: c, h: c, l: c, c, v: 1 });

describe('price audit matching', () => {
  test('aggregated points snap to the nearest hour, closest point wins', () => {
    const m = aggByHour([
      [(T0 + 120) * 1000, 1.0],
      [(T0 - 600) * 1000, 2.0],
      [(T0 + H + 1900) * 1000, 3.0],
      [(T0 + 5 * H) * 1000, 0],
    ]);
    expect(m.get(T0)).toBe(1.0);
    expect(m.get(T0 + 2 * H)).toBe(3.0);
    expect(m.has(T0 + 5 * H)).toBe(false);
  });

  test('pairs the candle closing at the hour, never fills empty hours, labels the segment', () => {
    const agg = new Map([
      [T0, 10],
      [T0 + H, 11],
      [T0 + 2 * H, 12],
    ]);
    const segs = [
      { source: 'token' as const, from: 0, to: T0 },
      { source: 'pool' as const, from: T0, to: T0 + 10 * H },
    ];
    const rows = matchHours([candle(T0 - H, 9.9), candle(T0 + H, 12.6)], segs, agg, T0 - 10 * H, T0 + 10 * H);
    expect(rows).toEqual([
      { t: T0, pool: 9.9, agg: 10, source: 'token' },
      { t: T0 + 2 * H, pool: 12.6, agg: 12, source: 'pool' },
    ]);
  });

  test('gap stats: relative gaps, thresholds, worst hour and longest run', () => {
    const rows = [1.0, 1.02, 1.07, 1.2, 1.3, 1.0].map((r, i) => ({ t: T0 + i * H, pool: 1, agg: r, source: 'pool' as const }));
    const s = gapStats(rows);
    expect(s.hours).toBe(6);
    expect(s.hoursOver5pct).toBe(3);
    expect(s.hoursOver10pct).toBe(2);
    expect(s.maxAbsGap).toBeCloseTo(0.3, 10);
    expect(s.maxGapAt).toBe(new Date((T0 + 4 * H) * 1000).toISOString());
    expect(s.medianAbsGap).toBeCloseTo(0.045, 10);
    expect(s.over10pct.longestRunHours).toBe(2);
    expect(gapStats([]).medianAbsGap).toBeNull();
  });

  test('chunks stay within 89 days and tile the window from the end', () => {
    const end = T0;
    const c = chunkRanges(end - 200 * 86_400, end);
    expect(c).toHaveLength(3);
    expect(c[c.length - 1].to).toBe(end);
    expect(c[0].from).toBe(end - 200 * 86_400);
    for (let i = 1; i < c.length; i++) expect(c[i].from).toBe(c[i - 1].to);
    expect(c.every((x) => x.to - x.from <= 89 * 86_400)).toBe(true);
  });
});

describe('readPriceAudit', () => {
  test('missing file is null, wrong version throws', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'audit-'));
    expect(await readPriceAudit(path.join(dir, 'none.json'))).toBeNull();
    const f = path.join(dir, 'bad.json');
    await writeFile(f, JSON.stringify({ version: 'x' }));
    await expect(readPriceAudit(f)).rejects.toThrow('unexpected version');
  });
});
