/**
 * Cohort rug intensities, point in time (BUILD_SPEC 4.3, DEEP_RESEARCH 2.6 B and 2.7).
 * Universe: every Offerbook token collateral mint, at risk from its first loan (no survivorship before listing).
 * Rug event: close falls >= 90% below the prior 24h median within 72h, with no close above 30% of that level for 14 days.
 * Cohort = class (core | launchpad | other) x liquidity band; rates shrunk across cohorts by Gamma-Poisson empirical Bayes.
 */
import { assertCreditFloor, errorStatus } from '../coingecko/client.ts';
import { fillGaps, getFourHourCandles, type Candle } from '../market/history.ts';
import { assertMint } from '../market/liquidity.ts';
import { rugScore, type Overlay } from '../market/overlays.ts';
import { prismaQuery } from '../prisma.ts';

const HOUR = 3600;
const DAY = 86_400;
const YEAR_DAYS = 365;
const BAR = 4 * HOUR;

export const RUG_RULE = {
  fallFrac: 0.9,
  fallWindowHours: 72,
  recoveryFrac: 0.3,
  recoveryWindowDays: 14,
  priorMedianHours: 24,
} as const;

export const COHORT_RULE = {
  barHours: 4,
  featureWindowDays: 30,
  /** 30d annualized vol below this marks a pegged asset (stables, yield-bearing stables). */
  peggedVolMax: 0.15,
  minReturnsForVol: 30,
  /** Median daily USD volume of the history pool over 30 days. */
  bandHighUsd: 1_000_000,
  bandMidUsd: 100_000,
  /** Vanity suffixes fixed at mint creation: pump.fun and letsbonk.fun. */
  launchpadSuffixes: ['pump', 'bonk'],
  /** xStocks (Backed) prefix and Ondo Global Markets suffix: tokenized equities. */
  rwaPrefixes: ['Xs'],
  rwaSuffixes: ['ondo'],
  /** SOL, LSTs, BTC/ETH wrappers and Solana infra tokens; identity, not lookahead. */
  majors: [
    'So11111111111111111111111111111111111111112', // wSOL
    'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', // JUP
    'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', // JitoSOL
    'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v', // jupSOL
    'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', // mSOL
    'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1', // bSOL
    '5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm', // INF
    'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij', // cbBTC
    '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', // WBTC (Wormhole)
    '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // WETH (Wormhole)
    'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', // JTO
    'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', // PYTH
    '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', // RAY
  ],
  /** Fewer mints than this in a cohort: cohort sigma falls back to the class median. */
  minMintsForSigma: 3,
} as const;

/** The heuristic rug score is uncalibrated, so it may at most double the cohort rate and never lowers it. */
export const OVERLAY_RULE = { maxExtra: 1.0 } as const;

export type CohortClass = 'core' | 'launchpad' | 'other';
export type LiquidityBand = 'high' | 'mid' | 'low';

export interface PricePoint {
  t: number;
  c: number;
}

export interface RugEvent {
  /** Bar where the fall started (the prior level is the median of the 24h ending here). */
  start: number;
  trough: number;
  priorLevel: number;
  troughPrice: number;
  /** trough + 14d: the earliest time the event is known. */
  confirmedAt: number;
}

const median = (xs: number[]): number => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const h = s.length >> 1;
  return s.length % 2 ? s[h] : 0.5 * (s[h - 1] + s[h]);
};

/**
 * First rug event in an ascending close series, or null. observedUntil bounds the 14-day recovery check:
 * falls whose window is not fully observed are not events yet. Time windows, so gaps need no filling.
 */
export const detectRugEvent = (points: PricePoint[], observedUntil: number, startFrom = -Infinity, rule = RUG_RULE): RugEvent | null => {
  const fallSec = rule.fallWindowHours * HOUR;
  const recSec = rule.recoveryWindowDays * DAY;
  const priorSec = rule.priorMedianHours * HOUR;
  let lo = 0;
  for (let i = 0; i < points.length; i++) {
    const t0 = points[i].t;
    while (points[lo].t < t0 - priorSec) lo++;
    if (t0 < startFrom) continue;
    const prior = median(points.slice(lo, i + 1).map((p) => p.c));
    if (!(prior > 0)) continue;
    const floor = (1 - rule.fallFrac) * prior;
    let j = -1;
    for (let k = i + 1; k < points.length && points[k].t <= t0 + fallSec; k++) {
      if (points[k].c <= floor) {
        j = k;
        break;
      }
    }
    if (j < 0) continue;
    const trough = points[j].t;
    if (trough + recSec > observedUntil) return null;
    const cap = rule.recoveryFrac * prior;
    let recovered = false;
    for (let k = j + 1; k < points.length && points[k].t <= trough + recSec; k++) {
      if (points[k].c >= cap) {
        recovered = true;
        break;
      }
    }
    if (!recovered) return { start: t0, trough, priorLevel: prior, troughPrice: points[j].c, confirmedAt: trough + recSec };
  }
  return null;
};

export const classOf = (mint: string, vol30: number | null, rule = COHORT_RULE): { cls: CohortClass; why: string } => {
  if ((rule.majors as readonly string[]).includes(mint)) return { cls: 'core', why: 'major or LST' };
  if (rule.rwaPrefixes.some((p) => mint.startsWith(p)) || rule.rwaSuffixes.some((s) => mint.endsWith(s))) {
    return { cls: 'core', why: 'tokenized equity (xStocks or Ondo address pattern)' };
  }
  if (vol30 !== null && vol30 < rule.peggedVolMax) return { cls: 'core', why: `pegged (30d vol ${(vol30 * 100).toFixed(1)}%)` };
  if (rule.launchpadSuffixes.some((s) => mint.endsWith(s))) return { cls: 'launchpad', why: 'launchpad mint address (pump.fun or letsbonk)' };
  return { cls: 'other', why: 'no major, pegged, RWA or launchpad marker' };
};

export const bandOf = (medianDailyUsd: number | null, rule = COHORT_RULE): LiquidityBand =>
  medianDailyUsd === null ? 'low' : medianDailyUsd >= rule.bandHighUsd ? 'high' : medianDailyUsd >= rule.bandMidUsd ? 'mid' : 'low';

export interface MintFeatures {
  vol30: number | null;
  medianDailyUsd: number | null;
  cls: CohortClass;
  band: LiquidityBand;
  cohort: string;
  why: string;
}

/** Index of the first bar with t >= x (bars ascending). */
const lowerBound = (bars: Candle[], x: number): number => {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** Features from bars fully closed before asOf over the trailing 30 days. */
export const featuresAt = (mint: string, bars: Candle[], asOf: number, rule = COHORT_RULE): MintFeatures => {
  const from = asOf - rule.featureWindowDays * DAY;
  const win = bars.slice(lowerBound(bars, from), lowerBound(bars, asOf - BAR + 1));
  let vol30: number | null = null;
  if (win.length > 1) {
    const filled = fillGaps(win, BAR);
    const r: number[] = [];
    for (let i = 1; i < filled.length; i++) r.push(Math.log(filled[i].c / filled[i - 1].c));
    if (r.length >= rule.minReturnsForVol) {
      const m = r.reduce((a, b) => a + b, 0) / r.length;
      const v = r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1);
      vol30 = Math.sqrt(v * ((YEAR_DAYS * 24) / rule.barHours));
    }
  }
  let medianDailyUsd: number | null = null;
  if (win.length > 0) {
    const days = new Array<number>(rule.featureWindowDays).fill(0);
    for (const b of win) {
      const d = Math.floor((b.t - from) / DAY);
      if (d >= 0 && d < days.length) days[d] += Number.isFinite(b.v) ? b.v : 0;
    }
    medianDailyUsd = median(days);
  }
  const { cls, why } = classOf(mint, vol30, rule);
  const band = bandOf(medianDailyUsd, rule);
  return { vol30, medianDailyUsd, cls, band, cohort: `${cls}/${band}`, why };
};

export interface CohortCount {
  cohort: string;
  events: number;
  exposureYears: number;
}

export interface CohortRate extends CohortCount {
  raw: number;
  posterior: number;
}

/**
 * Gamma-Poisson empirical Bayes: pooled rate m, between-cohort variance tau^2 by moments
 * (Var r_i = tau^2 + m / E_i), prior Gamma(m^2 / tau^2, m / tau^2), posterior (x + alpha) / (E + beta).
 */
export const shrinkRates = (counts: CohortCount[]): { pooled: number; tau2: number; alpha: number; beta: number; rows: CohortRate[] } => {
  const valid = counts.filter((c) => c.exposureYears > 0);
  const E = valid.reduce((a, c) => a + c.exposureYears, 0);
  const X = valid.reduce((a, c) => a + c.events, 0);
  const m = E > 0 ? X / E : 0;
  let tau2 = 0;
  if (valid.length >= 2 && m > 0) {
    const q = valid.reduce((a, c) => a + c.exposureYears * (c.events / c.exposureYears - m) ** 2, 0);
    const denom = E - valid.reduce((a, c) => a + c.exposureYears ** 2, 0) / E;
    tau2 = denom > 0 ? Math.max(0, (q - (valid.length - 1) * m) / denom) : 0;
  }
  const alpha = tau2 > 0 ? (m * m) / tau2 : Infinity;
  const beta = tau2 > 0 ? m / tau2 : Infinity;
  const rows = counts.map((c) => ({
    ...c,
    raw: c.exposureYears > 0 ? c.events / c.exposureYears : NaN,
    posterior: Number.isFinite(beta) ? (c.events + alpha) / (c.exposureYears + beta) : m,
  }));
  return { pooled: m, tau2, alpha, beta, rows };
};

interface UniverseMint {
  mint: string;
  firstSeen: number;
  bars: Candle[];
  event: RugEvent | null;
  /** Feature labels per UTC day index from dayZero, computed from bars before that day. */
  dayLabels: (MintFeatures | null)[];
}

interface Universe {
  before: number;
  dayZero: number;
  lookbackDays: number;
  mints: Map<string, UniverseMint>;
  errors: { mint: string; error: string }[];
  builtAt: string;
}

export interface UniverseSummary {
  before: number;
  lookbackDays: number;
  mints: number;
  failed: number;
  events: { mint: string; start: string; trough: string; drawdown: number }[];
  builtAt: string;
}

/** Retries Coingecko 429s with linear backoff; the account limit is shared with other processes. */
export const with429Retry = async <T>(fn: () => Promise<T>, attempts = 5, baseMs = 15_000): Promise<T> => {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (errorStatus(err) !== 429 || i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, baseMs * i));
    }
  }
};

const universes = new Map<number, Promise<Universe>>();
const cohortCache = new Map<string, ReturnType<typeof computeRates>>();

const dayFloor = (t: number): number => Math.floor(t / DAY) * DAY;
// Crude upper bound: token data + pool list + 4h pages
const creditsPerMint = (lookbackDays: number): number => 2 + Math.ceil((lookbackDays * 6) / 1000) + 1;

const loadFirstSeen = async (): Promise<Map<string, number>> => {
  const rows = await prismaQuery.$queryRaw<{ mint: string; first: Date }[]>`
    SELECT "collateralMint" AS mint, min("createdAt") AS first FROM "ObLoan"
    WHERE "collateralKind" = 'Token' AND "collateralMint" IS NOT NULL GROUP BY 1`;
  return new Map(rows.map((r) => [r.mint, Math.floor(r.first.getTime() / 1000)]));
};

const buildUniverse = async (before: number, concurrency: number): Promise<Universe> => {
  const firstSeen = await loadFirstSeen();
  if (firstSeen.size === 0) throw new Error('rug universe: no token collateral in ObLoan');
  const minFirst = Math.min(...firstSeen.values());
  const lookbackDays = Math.min(400, Math.ceil((before - minFirst) / DAY) + COHORT_RULE.featureWindowDays + 1);
  await assertCreditFloor(firstSeen.size * creditsPerMint(lookbackDays));

  const dayZero = dayFloor(before - lookbackDays * DAY);
  const nDays = Math.round((before - dayZero) / DAY) + 1;
  const mints = new Map<string, UniverseMint>();
  const errors: Universe['errors'] = [];
  const queue = [...firstSeen.keys()].sort();
  const worker = async (): Promise<void> => {
    for (let mint = queue.shift(); mint; mint = queue.shift()) {
      try {
        const s = await with429Retry(() => getFourHourCandles(mint, { before, lookbackDays }));
        const bars = s.candles;
        const pts = bars.map((b) => ({ t: b.t, c: b.c }));
        const dayLabels: (MintFeatures | null)[] = [];
        for (let d = 0; d < nDays; d++) {
          const D = dayZero + d * DAY;
          dayLabels.push(bars.length && bars[0].t < D ? featuresAt(mint, bars, D) : null);
        }
        const first = firstSeen.get(mint) as number;
        mints.set(mint, { mint, firstSeen: first, bars, event: detectRugEvent(pts, s.before, first), dayLabels });
      } catch (err) {
        errors.push({ mint, error: err instanceof Error ? err.message.slice(0, 160) : 'failed' });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, 8)) }, worker));
  console.log(JSON.stringify({ level: 'info', mod: 'cohort', msg: 'rug universe built', before, lookbackDays, mints: mints.size, failed: errors.length }));
  // Sorted so float sums, and therefore report hashes, do not depend on fetch completion order
  const sorted = new Map([...mints.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
  errors.sort((a, b) => (a.mint < b.mint ? -1 : 1));
  return { before, dayZero, lookbackDays, mints: sorted, errors, builtAt: new Date().toISOString() };
};

let activeBefore: number | null = null;

/**
 * Builds (or reuses) the universe whose data ends at `before` (default: last UTC midnight). Call at startup or from a
 * worker; the first build fetches 4h history for every collateral mint. Backtests pass their snapshot.
 */
export const warmRugUniverse = async (opts: { before?: number; concurrency?: number } = {}): Promise<UniverseSummary> => {
  const before = opts.before ?? dayFloor(Date.now() / 1000);
  let p = universes.get(before);
  if (!p) {
    p = buildUniverse(before, opts.concurrency ?? 4);
    universes.set(before, p);
    p.catch(() => universes.delete(before));
    // Keep at most two universes in memory
    for (const k of universes.keys()) if (universes.size > 2 && k !== before) universes.delete(k);
  }
  const u = await p;
  activeBefore = before;
  return {
    before: u.before,
    lookbackDays: u.lookbackDays,
    mints: u.mints.size,
    failed: u.errors.length,
    events: [...u.mints.values()]
      .filter((m) => m.event)
      .map((m) => ({
        mint: m.mint,
        start: new Date((m.event as RugEvent).start * 1000).toISOString(),
        trough: new Date((m.event as RugEvent).trough * 1000).toISOString(),
        drawdown: 1 - (m.event as RugEvent).troughPrice / (m.event as RugEvent).priorLevel,
      })),
    builtAt: u.builtAt,
  };
};

const getUniverse = async (asOf: number): Promise<Universe> => {
  if (activeBefore !== null && asOf <= activeBefore + DAY) {
    const p = universes.get(activeBefore);
    if (p) return p;
  }
  await warmRugUniverse();
  return universes.get(activeBefore as number) as Promise<Universe>;
};

const push = (m: Map<string, number[]>, k: string, v: number): void => {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
};

/** Events and exposure per cohort, using only events confirmed by asOf (exposure ends 17 days before asOf). */
const computeRates = (u: Universe, asOf: number) => {
  const horizon = asOf - (RUG_RULE.recoveryWindowDays * DAY + RUG_RULE.fallWindowHours * HOUR);
  const counts = new Map<string, CohortCount>();
  const sigmas = new Map<string, number[]>();
  const classSigmas = new Map<string, number[]>();
  const asOfDay = Math.floor((Math.min(asOf, u.before) - u.dayZero) / DAY);
  const bump = (cohort: string): CohortCount => {
    let c = counts.get(cohort);
    if (!c) counts.set(cohort, (c = { cohort, events: 0, exposureYears: 0 }));
    return c;
  };
  let mintsAtRisk = 0;
  for (const m of u.mints.values()) {
    if (m.firstSeen >= asOf) continue;
    const today = m.dayLabels[asOfDay];
    if (today && today.vol30 !== null && !(m.event && m.event.confirmedAt <= asOf)) {
      push(sigmas, today.cohort, today.vol30);
      push(classSigmas, today.cls, today.vol30);
    }
    const end = Math.min(horizon, m.event ? m.event.start : Infinity);
    if (end <= m.firstSeen) continue;
    mintsAtRisk++;
    for (let d = Math.max(0, Math.ceil((m.firstSeen - u.dayZero) / DAY)); u.dayZero + d * DAY < end && d < m.dayLabels.length; d++) {
      const lab = m.dayLabels[d];
      if (lab) bump(lab.cohort).exposureYears += Math.min(DAY, end - (u.dayZero + d * DAY)) / DAY / YEAR_DAYS;
    }
    if (m.event && m.event.start >= m.firstSeen && m.event.start < horizon) {
      const lab = m.dayLabels[Math.floor((m.event.start - u.dayZero) / DAY)];
      if (lab) bump(lab.cohort).events++;
    }
  }
  return { ...shrinkRates([...counts.values()]), sigmas, classSigmas, mintsAtRisk };
};

export interface RugIntensity {
  perYear: number;
  cohort: string;
  basis: string;
  reasons: string[];
  /** Median 30d annualized vol of at-risk universe mints in the cohort (class median if too few); FHS cohortSigmaPrior. */
  cohortSigma: number | null;
  band: LiquidityBand;
  cohortRate: number;
  overlayMultiplier: number;
}

const ptOnlyScore = (o: Overlay): number =>
  rugScore({
    mintAuthority: null,
    freezeAuthority: null,
    top10Pct: null,
    developerHoldingPct: null,
    gtScore: null,
    holdersChangePct: o.holdersTrend?.changePct ?? null,
    lpRemovedShare: o.lpRemovals?.supported ? o.lpRemovals.removedShare : null,
  }).score;

/**
 * Rug jump intensity (events per year) for `mint` at `asOf` (unix s). Features and rates use only data before asOf
 * (bounded by the universe's day boundary). In backtest mode, or when the overlay is lookahead, current_only overlay
 * fields are dropped from the multiplier.
 */
export const getRugIntensity = async (input: { mint: string; asOf: number; overlay?: Overlay | null; backtest?: boolean }): Promise<RugIntensity> => {
  assertMint(input.mint);
  if (!Number.isFinite(input.asOf) || input.asOf <= 0 || input.asOf > 1e11) throw new Error('getRugIntensity: asOf must be unix seconds');
  const u = await getUniverse(input.asOf);
  const asOf = Math.min(input.asOf, u.before);

  let bars = u.mints.get(input.mint)?.bars;
  // Same params as the universe so repeat calls hit the cache
  if (!bars) bars = (await with429Retry(() => getFourHourCandles(input.mint, { before: u.before, lookbackDays: u.lookbackDays }))).candles;
  const f = featuresAt(input.mint, bars, asOf);

  const key = `${u.before}:${dayFloor(asOf)}`;
  let rates = cohortCache.get(key);
  if (!rates) {
    rates = computeRates(u, dayFloor(asOf));
    cohortCache.set(key, rates);
    if (cohortCache.size > 2000) cohortCache.delete(cohortCache.keys().next().value as string);
  }
  const row = rates.rows.find((r) => r.cohort === f.cohort);
  const cohortRate = row ? row.posterior : rates.pooled;

  const cs = rates.sigmas.get(f.cohort) ?? [];
  const ks = rates.classSigmas.get(f.cls) ?? [];
  const cohortSigma = cs.length >= COHORT_RULE.minMintsForSigma ? median(cs) : ks.length >= COHORT_RULE.minMintsForSigma ? median(ks) : null;

  const reasons = [`Class ${f.cls}: ${f.why}`, `Liquidity band ${f.band}: median daily pool volume ${f.medianDailyUsd === null ? 'unknown' : `$${Math.round(f.medianDailyUsd).toLocaleString('en-US')}`} over 30d`];
  let overlayMultiplier = 1;
  if (input.overlay) {
    const ptOnly = input.backtest || input.overlay.lookahead;
    const score = ptOnly ? ptOnlyScore(input.overlay) : input.overlay.rugScore;
    overlayMultiplier = 1 + OVERLAY_RULE.maxExtra * Math.min(1, Math.max(0, score));
    reasons.push(`Overlay rug score ${score.toFixed(2)}${ptOnly ? ' (point-in-time fields only)' : ''}: x${overlayMultiplier.toFixed(2)}`);
  }

  const basis = row
    ? `${row.events} rug events in ${row.exposureYears.toFixed(1)} token-years for ${f.cohort} before ${new Date(asOf * 1000).toISOString().slice(0, 10)}; ` +
      `pooled ${rates.pooled.toFixed(3)}/yr over ${rates.mintsAtRisk} mints, EB posterior ${cohortRate.toFixed(3)}/yr`
    : `No exposure for ${f.cohort} yet; pooled rate ${rates.pooled.toFixed(3)}/yr over ${rates.mintsAtRisk} mints`;

  return { perYear: cohortRate * overlayMultiplier, cohort: f.cohort, basis, reasons, cohortSigma, band: f.band, cohortRate, overlayMultiplier };
};

/** Cohort table at asOf for reports (aggregates only). */
export const cohortTable = async (asOf: number): Promise<{ pooled: number; tau2: number; mintsAtRisk: number; rows: CohortRate[] }> => {
  const u = await getUniverse(asOf);
  const r = computeRates(u, dayFloor(Math.min(asOf, u.before)));
  return { pooled: r.pooled, tau2: r.tau2, mintsAtRisk: r.mintsAtRisk, rows: r.rows };
};
