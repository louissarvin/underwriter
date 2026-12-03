import { z } from 'zod';
import { cgCached, TTL } from '../coingecko/cache.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { nowSec } from '../clock.ts';

export interface FearGreed {
  value: number;
  classification: string;
  /** UTC midnight of the day used (unix s). */
  day: number;
  provenance: Provenance;
}

const DAYS = [1, 7, 14, 30, 90, 180, 365] as const;
const DAY = 86_400;
const PUBLISH_LAG = 4 * 3600;

const Response = z.object({ fear_and_greed: z.array(z.tuple([z.number(), z.number(), z.string()])) });

/** Smallest allowed `days` enum value covering the lookback. */
export const fearGreedDaysParam = (lookbackDays: number): string => String(DAYS.find((d) => d >= lookbackDays) ?? 'max');

/**
 * Fear & greed for the last UTC day already published at asOf. Day D's point (stamped D 00:00) lands ~03:00 UTC on
 * D+1 (C4), so with a 4h margin we take D = day(asOf - 4h) - 1 to avoid lookahead. Null if the series does not reach it.
 */
export const getFearGreed = async (asOf = nowSec()): Promise<FearGreed | null> => {
  const target = Math.floor((asOf - PUBLISH_LAG) / DAY) * DAY - DAY;
  // Data clock, not wall clock: the days param is part of the cache key
  const lookback = Math.ceil((nowSec() - target) / DAY) + 1;
  const r = await cgCached<unknown>('/global/fear_and_greed_chart', { days: fearGreedDaysParam(lookback) }, TTL.fearGreed);
  const points = Response.parse(r.body).fear_and_greed;
  let best: [number, number, string] | null = null;
  for (const p of points) if (p[0] / 1000 <= target && (!best || p[0] > best[0])) best = p;
  if (!best || target - best[0] / 1000 > 2 * DAY) return null;
  return { value: best[1], classification: best[2], day: best[0] / 1000, provenance: r.provenance };
};
