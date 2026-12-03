/**
 * Audit of the backtest's price inputs: Coingecko aggregated hourly price (coins contract market_chart/range) against
 * the pinned pool hourly closes the uw-v1.1 backtest used. Reporting only; it changes no prediction.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Candle, SeriesSegment } from './history.ts';

export const PRICE_AUDIT_FILE = path.resolve(import.meta.dir, '../../../reports/price-audit.json');
export const PRICE_AUDIT_VERSION = 'uw-price-audit-v1';

const HOUR = 3600;
/** Coingecko says values can be revised for up to 2 days, so newer hours are reported but not scored. */
export const PROVISIONAL_SEC = 2 * 86_400;
export const GAP_THRESHOLDS = { warn: 0.05, high: 0.1 } as const;

export interface MatchedHour {
  /** Candle close time (unix s, on the hour). */
  t: number;
  pool: number;
  agg: number;
  source: 'pool' | 'token';
}

/** Nearest hour boundary for each aggregated point; the closest point wins when two map to the same hour. */
export const aggByHour = (prices: [number, number][]): Map<number, number> => {
  const best = new Map<number, { d: number; p: number }>();
  for (const [ms, p] of prices) {
    if (!(p > 0) || !Number.isFinite(ms)) continue;
    const s = ms / 1000;
    const b = Math.round(s / HOUR) * HOUR;
    const d = Math.abs(s - b);
    const cur = best.get(b);
    if (!cur || d < cur.d) best.set(b, { d, p });
  }
  return new Map([...best].map(([b, v]) => [b, v.p]));
};

/** Pairs each traded pool candle (close at t + 1h) with the aggregated price at that hour; empty hours are not filled. */
export const matchHours = (candles: Candle[], segments: Pick<SeriesSegment, 'source' | 'from' | 'to'>[], agg: Map<number, number>, from: number, to: number): MatchedHour[] => {
  const out: MatchedHour[] = [];
  for (const c of candles) {
    const close = c.t + HOUR;
    if (close < from || close > to || !(c.c > 0)) continue;
    const a = agg.get(close);
    if (a === undefined) continue;
    const seg = segments.find((g) => c.t >= g.from && c.t < g.to);
    out.push({ t: close, pool: c.c, agg: a, source: seg?.source ?? 'pool' });
  }
  return out;
};

const quantile = (sorted: number[], q: number): number | null => {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
};

export interface GapStats {
  hours: number;
  /** |agg / pool - 1|. */
  medianAbsGap: number | null;
  p99AbsGap: number | null;
  maxAbsGap: number | null;
  maxGapAt: string | null;
  /** Median of agg / pool - 1; positive means the pool traded below the aggregate. */
  medianSignedGap: number | null;
  hoursOver5pct: number;
  hoursOver10pct: number;
  /** When the >10% hours happened: first, last and the longest consecutive run of matched hours. */
  over10pct: { first: string | null; last: string | null; longestRunHours: number };
}

export const gapStats = (rows: MatchedHour[]): GapStats => {
  const signed = rows.map((r) => r.agg / r.pool - 1);
  const abs = signed.map(Math.abs);
  let iMax = -1;
  abs.forEach((x, i) => {
    if (iMax < 0 || x > abs[iMax]) iMax = i;
  });
  const sortedAbs = [...abs].sort((a, b) => a - b);
  const hi = rows.filter((_, i) => abs[i] > GAP_THRESHOLDS.high);
  let run = 0;
  let longest = 0;
  rows.forEach((r, i) => {
    run = abs[i] > GAP_THRESHOLDS.high ? (i > 0 && r.t - rows[i - 1].t === HOUR && run > 0 ? run + 1 : 1) : 0;
    longest = Math.max(longest, run);
  });
  return {
    hours: rows.length,
    medianAbsGap: quantile(sortedAbs, 0.5),
    p99AbsGap: quantile(sortedAbs, 0.99),
    maxAbsGap: iMax >= 0 ? abs[iMax] : null,
    maxGapAt: iMax >= 0 ? new Date(rows[iMax].t * 1000).toISOString() : null,
    medianSignedGap: quantile([...signed].sort((a, b) => a - b), 0.5),
    hoursOver5pct: abs.filter((x) => x > GAP_THRESHOLDS.warn).length,
    hoursOver10pct: hi.length,
    over10pct: {
      first: hi.length ? new Date(hi[0].t * 1000).toISOString() : null,
      last: hi.length ? new Date(hi[hi.length - 1].t * 1000).toISOString() : null,
      longestRunHours: longest,
    },
  };
};

/** ≤90-day chunks on a grid anchored at `end`, so reruns ask for byte-identical ranges (hourly granularity needs ≤90 days). */
export const chunkRanges = (start: number, end: number, chunkDays = 89): { from: number; to: number }[] => {
  const step = chunkDays * 86_400;
  const out: { from: number; to: number }[] = [];
  for (let to = end; to > start; to -= step) out.push({ from: Math.max(start, to - step), to });
  return out.reverse();
};

export interface PriceAuditReport {
  version: string;
  generatedAt: string;
  [k: string]: unknown;
}

let cache: { mtimeMs: number; report: PriceAuditReport } | null = null;

/** The last written report, re-read only when the file changes; null when it has not been generated. */
export const readPriceAudit = async (file = PRICE_AUDIT_FILE): Promise<PriceAuditReport | null> => {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(file)).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  if (cache && cache.mtimeMs === mtimeMs && file === PRICE_AUDIT_FILE) return cache.report;
  const report = JSON.parse(await readFile(file, 'utf8')) as PriceAuditReport;
  if (report?.version !== PRICE_AUDIT_VERSION) throw new Error('price audit report has an unexpected version');
  if (file === PRICE_AUDIT_FILE) cache = { mtimeMs, report };
  return report;
};
