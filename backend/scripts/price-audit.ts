/** Price audit, reporting only. Usage: DATABASE_URL=<backtest cache db> bun scripts/price-audit.ts [--dry-run] [--budget=700] [--from-cache] */
import '../dotenv.ts';
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { cacheKey, cgCached, dbKeyFor, IMMUTABLE_TTL, SOURCE_BASE, type Cached } from '../src/lib/coingecko/cache.ts';
import { errorStatus, getKeyUsage, liveCallCount } from '../src/lib/coingecko/client.ts';
import { FIXTURE_MODE } from '../src/lib/coingecko/fixtures.ts';
import type { Provenance } from '../src/lib/coingecko/provenance.ts';
import { getHourlyCandles } from '../src/lib/market/history.ts';
import { loadPins, PIN_FILE_REL, setPinMode } from '../src/lib/market/poolPins.ts';
import {
  aggByHour,
  chunkRanges,
  GAP_THRESHOLDS,
  gapStats,
  matchHours,
  PRICE_AUDIT_FILE,
  PRICE_AUDIT_VERSION,
  PROVISIONAL_SEC,
  type GapStats,
} from '../src/lib/market/priceAudit.ts';
import { mapLimit } from '../src/lib/underwriter/limits.ts';

const MAX_BUDGET = 700;
const HOUR = 3600;
const DAY = 86_400;
const LOOKBACK_DAYS = 90; // eval-plan-v1.1 pointInTime.lookbackDays
const ROOT = path.resolve(import.meta.dir, '..');
const BACKTEST_REPORT = 'reports/backtest-692b9df2.json';
const EVAL_PLAN = 'reports/eval-plan-v1.1.json';

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const DRY = process.argv.includes('--dry-run');
const FROM_CACHE = process.argv.includes('--from-cache');
const BUDGET = Math.min(MAX_BUDGET, Number(arg('budget') ?? MAX_BUDGET));

const log = (msg: string, extra: Record<string, unknown> = {}): void => console.log(JSON.stringify({ mod: 'price-audit', msg, ...extra }));
const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex');
const isoMin = (unix: number): string => new Date(unix * 1000).toISOString().slice(0, 16);
const errMsg = (err: unknown): string => (err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200));

class BudgetError extends Error {}

let spent0 = 0;
const spent = (): number => liveCallCount() - spent0;
const ensureBudget = (need: number): void => {
  if (spent() + need > BUDGET) throw new BudgetError(`credit budget ${BUDGET} would be exceeded (${spent()} spent, ${need} more needed)`);
};

interface LoanWindow {
  mint: string;
  minCreated: number;
  maxExpired: number;
  loans: number;
}

/** Per-mint loan dates, read-only, mirroring the backtest's token-loan set (collateralKind Token). */
const loanWindows = async (): Promise<Map<string, LoanWindow>> => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    // Columns are UTC timestamps without zone; epoch avoids node-pg reading them as local time
    const r = await client.query<{ mint: string; min_created: string; max_expired: string; n: string }>(
      `SELECT "collateralMint" AS mint, EXTRACT(EPOCH FROM MIN("createdAt")) AS min_created, EXTRACT(EPOCH FROM MAX("expiredAt")) AS max_expired, COUNT(*) AS n
       FROM "ObLoan" WHERE "collateralKind" = 'Token' AND "collateralMint" IS NOT NULL GROUP BY 1`
    );
    await client.query('ROLLBACK');
    return new Map(
      r.rows.map((x) => [x.mint, { mint: x.mint, minCreated: Math.floor(Number(x.min_created)), maxExpired: Math.floor(Number(x.max_expired)), loans: Number(x.n) }])
    );
  } finally {
    await client.end();
  }
};

interface CoinRow {
  id: string;
  platforms?: Record<string, string | null> | null;
}

let pgc: pg.Client | null = null;

type Row<T> = { key: string; body: T; sha256: string; fetched_ms: string };
const SELECT = 'SELECT key, body, sha256, EXTRACT(EPOCH FROM "fetchedAt") * 1000 AS fetched_ms FROM "ApiCache"';

/** Live: read-through cache. --from-cache: stored row regardless of TTL (or a stored range with the same end, earlier start); misses throw. */
const cgFetch = async <T>(p: string, query: Record<string, string | boolean>, ttl: number): Promise<Pick<Cached<T>, 'body' | 'provenance'>> => {
  if (!FROM_CACHE) return cgCached<T>(p, query, ttl);
  const db = pgc as pg.Client;
  const key = cacheKey('coingecko', p, query);
  let row = (await db.query<Row<T>>(`${SELECT} WHERE key = $1`, [dbKeyFor('coingecko', key)])).rows[0];
  let params = Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)]).sort(([a], [b]) => (a < b ? -1 : 1)));
  if (!row && typeof query.from === 'string' && typeof query.to === 'string') {
    const tail = `&${new URLSearchParams({ to: query.to, vs_currency: String(query.vs_currency) }).toString()}`;
    const rows = (await db.query<Row<T>>(`${SELECT} WHERE key LIKE $1 AND right(key, $2) = $3`, [`coingecko:${p}?from=%`, tail.length, tail])).rows;
    const fromOf = (k: string) => new URLSearchParams(k.slice(k.indexOf('?') + 1)).get('from') ?? '';
    const want = Date.parse(`${query.from}Z`);
    const end = Date.parse(`${query.to}Z`);
    // Same end, earlier start, still within the hourly-granularity span
    row = rows
      .filter((r) => Date.parse(`${fromOf(r.key)}Z`) <= want && end - Date.parse(`${fromOf(r.key)}Z`) <= 89 * DAY * 1000)
      .sort((a, b) => (fromOf(a.key) < fromOf(b.key) ? 1 : -1))[0];
    if (row) params = { ...params, from: fromOf(row.key) };
  }
  if (!row) throw new Error(`--from-cache: no stored response for ${key}`);
  return { body: row.body, provenance: { source: 'coingecko', endpoint: `${SOURCE_BASE.coingecko}${p}`, params, sha256: row.sha256, fetchedAt: new Date(Number(row.fetched_ms)).toISOString() } };
};

const provOf = (p: Provenance) => ({ endpoint: p.endpoint, params: p.params, sha256: p.sha256, fetchedAt: p.fetchedAt });

interface MintResult {
  mint: string;
  coingeckoId: string | null;
  status: 'audited' | 'not_listed' | 'no_pool_history' | 'no_aggregated_data' | 'error';
  error: string | null;
  pin: { pool: string | null; reason: string };
  loans: number;
  window: { from: string; to: string } | null;
  /** pagesFetchedAfterBacktest: pages whose bytes were fetched after the backtest finished, so not the exact bytes it saw. */
  pool: { candlesInWindow: number; poolSourceHours: number; tokenSourceHours: number; pages: number; pagesSha256: string | null; pagesFetchedAfterBacktest: number };
  aggregated: { points: number; calls: number };
  matchedHours: number;
  provisionalHours: number;
  coverage: { ofPoolCandles: number | null; ofAggregatedHours: number | null };
  stats: GapStats | null;
  statsPoolSegmentOnly: GapStats | null;
  provenance: ReturnType<typeof provOf>[];
}

const main = async (): Promise<void> => {
  if (FIXTURE_MODE !== 'off') throw new Error('Run with FIXTURES=0: the audit needs the backtest cache, not recorded fixtures');
  setPinMode('readonly');
  spent0 = liveCallCount();
  const startedAt = new Date();
  const fetchNow = Math.floor(startedAt.getTime() / 1000);

  const bt = JSON.parse(await readFile(path.join(ROOT, BACKTEST_REPORT), 'utf8')) as { snapshot: { at: string }; configSha256: string; generatedAt: string };
  const btDone = Date.parse(bt.generatedAt);
  const snapshotHour = Math.floor(Date.parse(bt.snapshot.at) / 1000 / HOUR) * HOUR;
  const plan = JSON.parse(await readFile(path.join(ROOT, EVAL_PLAN), 'utf8')) as { pointInTime: { pinnedHistoryPools: { sha256: string } } };
  const { pins, sha256: pinSha } = await loadPins();
  if (pinSha !== plan.pointInTime.pinnedHistoryPools.sha256) throw new Error(`pin file sha ${pinSha} differs from the eval plan's`);
  const mints = Object.keys(pins).sort();

  const windows = await loanWindows();
  const minCreated = Math.min(...[...windows.values()].map((w) => w.minCreated));
  // Same lookback as the backtest's history fetch, so every pool page resolves to a key it already cached
  const histLookback = Math.min(400, Math.ceil((snapshotHour - minCreated) / DAY) + LOOKBACK_DAYS + 1);
  log('start', { mints: mints.length, snapshotHour: new Date(snapshotHour * 1000).toISOString(), histLookback, budget: BUDGET, dryRun: DRY });

  if (FROM_CACHE) {
    pgc = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await pgc.connect();
    await pgc.query('BEGIN READ ONLY');
  }
  const usageBefore = DRY || FROM_CACHE ? null : await getKeyUsage(0);
  const list = await cgFetch<CoinRow[]>('/coins/list', { include_platform: true }, DAY);
  const idByMint = new Map<string, string>();
  for (const c of list.body) {
    const a = c.platforms?.solana;
    if (a) idByMint.set(a, c.id);
  }

  const planFor = (mint: string) => {
    const w = windows.get(mint);
    const start = Math.floor(((w ? w.minCreated : snapshotHour - histLookback * DAY) - LOOKBACK_DAYS * DAY) / HOUR) * HOUR;
    return { start, end: snapshotHour, chunks: chunkRanges(start, snapshotHour) };
  };
  const listed = mints.filter((m) => idByMint.has(m));
  const planned = listed.reduce((s, m) => s + planFor(m).chunks.length, 0);
  log('plan', { listed: listed.length, notListed: mints.length - listed.length, marketChartCalls: planned, spentSoFar: spent() });
  ensureBudget(planned);
  if (DRY) return;

  const results = await mapLimit(mints, 4, async (mint): Promise<MintResult> => {
    const pin = pins[mint];
    const w = windows.get(mint);
    const base: MintResult = {
      mint,
      coingeckoId: idByMint.get(mint) ?? null,
      status: 'not_listed',
      error: null,
      pin: { pool: pin.pool, reason: pin.reason },
      loans: w?.loans ?? 0,
      window: null,
      pool: { candlesInWindow: 0, poolSourceHours: 0, tokenSourceHours: 0, pages: 0, pagesSha256: null, pagesFetchedAfterBacktest: 0 },
      aggregated: { points: 0, calls: 0 },
      matchedHours: 0,
      provisionalHours: 0,
      coverage: { ofPoolCandles: null, ofAggregatedHours: null },
      stats: null,
      statsPoolSegmentOnly: null,
      provenance: [],
    };
    if (!base.coingeckoId) return base;
    const p = planFor(mint);
    base.window = { from: new Date(p.start * 1000).toISOString(), to: new Date(p.end * 1000).toISOString() };
    try {
      // Pool side first: a cache miss here spends credits, so it is budgeted like any other call
      ensureBudget(p.chunks.length + 2);
      const series = await getHourlyCandles(mint, { before: snapshotHour, lookbackDays: histLookback });
      const pages = series.provenance.filter((x) => x.endpoint.includes('/ohlcv/'));
      base.pool.pages = pages.length;
      base.pool.pagesFetchedAfterBacktest = pages.filter((x) => Date.parse(x.fetchedAt) > btDone).length;
      base.pool.pagesSha256 = pages.length ? sha(pages.map((x) => x.sha256).sort().join('\n')) : null;
      const inWin = series.candles.filter((c) => c.t + HOUR >= p.start && c.t + HOUR <= p.end);
      base.pool.candlesInWindow = inWin.length;
      for (const c of inWin) {
        const seg = series.segments.find((g) => c.t >= g.from && c.t < g.to);
        if (seg?.source === 'token') base.pool.tokenSourceHours++;
        else base.pool.poolSourceHours++;
      }
      if (!inWin.length) return { ...base, status: 'no_pool_history' };

      const prices: [number, number][] = [];
      for (const ch of p.chunks) {
        ensureBudget(1);
        const ttl = ch.to <= fetchNow - PROVISIONAL_SEC ? IMMUTABLE_TTL : 300;
        try {
          const r = await cgFetch<{ prices?: [number, number][] }>(
            `/coins/solana/contract/${mint}/market_chart/range`,
            { vs_currency: 'usd', from: isoMin(ch.from), to: isoMin(ch.to) },
            ttl
          );
          base.aggregated.calls++;
          base.provenance.push(provOf(r.provenance));
          prices.push(...(r.body.prices ?? []));
        } catch (err) {
          base.aggregated.calls++;
          // A listed coin can still lack contract data for a range; keep the other chunks
          if (errorStatus(err) !== 404) throw err;
        }
      }
      const agg = aggByHour(prices);
      const inWinAgg = [...agg.keys()].filter((t) => t >= p.start && t <= p.end);
      base.aggregated.points = inWinAgg.length;
      if (!inWinAgg.length) return { ...base, status: 'no_aggregated_data' };

      const matched = matchHours(inWin, series.segments, agg, p.start, p.end);
      const cutoff = fetchNow - PROVISIONAL_SEC;
      const scored = matched.filter((m) => m.t <= cutoff);
      base.matchedHours = scored.length;
      base.provisionalHours = matched.length - scored.length;
      base.coverage = { ofPoolCandles: matched.length / inWin.length, ofAggregatedHours: matched.length / inWinAgg.length };
      base.stats = gapStats(scored);
      const poolOnly = scored.filter((m) => m.source === 'pool');
      base.statsPoolSegmentOnly = poolOnly.length === scored.length ? null : gapStats(poolOnly);
      return { ...base, status: 'audited' };
    } catch (err) {
      if (err instanceof BudgetError) throw err;
      return { ...base, status: 'error', error: errMsg(err) };
    }
  });

  const audited = results.filter((r) => r.status === 'audited' && r.stats && r.stats.hours > 0);
  const med = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
  };
  const medians = audited.map((r) => r.stats?.medianAbsGap as number);
  const totalHours = audited.reduce((s, r) => s + (r.stats?.hours ?? 0), 0);
  const over5 = audited.reduce((s, r) => s + (r.stats?.hoursOver5pct ?? 0), 0);
  const over10 = audited.reduce((s, r) => s + (r.stats?.hoursOver10pct ?? 0), 0);
  const loansAudited = audited.reduce((s, r) => s + r.loans, 0);
  if (FROM_CACHE && spent() > 0) throw new Error(`--from-cache made ${spent()} live calls`);
  const usageAfter = FROM_CACHE ? null : await getKeyUsage(0);
  const aggFetched = results.flatMap((r) => r.provenance.map((x) => x.fetchedAt)).sort();
  const counts = results.reduce<Record<string, number>>((c, r) => ((c[r.status] = (c[r.status] ?? 0) + 1), c), {});

  const report = {
    version: PRICE_AUDIT_VERSION,
    generatedAt: new Date().toISOString(),
    label:
      'Reporting-only audit of uw-v1.1 price inputs: Coingecko aggregated price vs the pinned pool hourly closes the backtest used. It changes no prediction and needs no new pre-registration.',
    method: {
      aggregated: 'GET /coins/solana/contract/{mint}/market_chart/range, vs_currency=usd, auto granularity, ranges of 89 days or less (hourly), anchored at the backtest snapshot hour',
      pool: 'getHourlyCandles(mint, before = backtest snapshot hour, same lookback), pinned pools read-only; token OHLCV splices kept as the backtest used them',
      matching: 'each aggregated point snaps to the nearest hour and is paired with the pool candle closing at that hour; hours without a pool trade are not filled',
      gap: '|aggregated / pool close - 1|; signed median = median(aggregated / pool close - 1)',
      thresholds: GAP_THRESHOLDS,
      window: `per mint: first loan createdAt - ${LOOKBACK_DAYS}d (lookback) to the snapshot hour`,
      provisional: `hours within ${PROVISIONAL_SEC / 3600}h of the fetch are counted but not scored (Coingecko revises values for up to 2 days)`,
      coverage: 'ofPoolCandles = matched / traded pool hours; ofAggregatedHours = matched / aggregated hours',
    },
    inputs: {
      backtestReport: BACKTEST_REPORT,
      backtestConfigSha256: bt.configSha256,
      snapshotHour: new Date(snapshotHour * 1000).toISOString(),
      histLookbackDays: histLookback,
      pinFile: { file: PIN_FILE_REL, sha256: pinSha },
      evalPlan: EVAL_PLAN,
      evalPlanSha256: sha(await readFile(path.join(ROOT, EVAL_PLAN))),
      coinsList: provOf(list.provenance),
    },
    summary: {
      pinnedMints: mints.length,
      listedOnCoingecko: listed.length,
      byStatus: counts,
      auditedMints: audited.length,
      auditedLoans: loansAudited,
      scoredHours: totalHours,
      provisionalHours: results.reduce((s, r) => s + r.provisionalHours, 0),
      medianOfMintMedianAbsGap: med(medians),
      maxOfMintMedianAbsGap: medians.length ? Math.max(...medians) : null,
      hoursOver5pct: over5,
      hoursOver10pct: over10,
      shareOver5pct: totalHours ? over5 / totalHours : null,
      shareOver10pct: totalHours ? over10 / totalHours : null,
      mintsWithAnyHourOver10pct: audited.filter((r) => (r.stats?.hoursOver10pct ?? 0) > 0).length,
      mintsWithMedianOver5pct: audited.filter((r) => (r.stats?.medianAbsGap ?? 0) > GAP_THRESHOLDS.warn).length,
      loansInMintsWithMedianOver5pct: audited.filter((r) => (r.stats?.medianAbsGap ?? 0) > GAP_THRESHOLDS.warn).reduce((s, r) => s + r.loans, 0),
      loansInMintsWithOver1pctHoursOver10pct: audited.filter((r) => r.stats && r.stats.hoursOver10pct > 0.01 * r.stats.hours).reduce((s, r) => s + r.loans, 0),
      worstByHoursOver10pct: [...audited]
        .sort((a, b) => (b.stats?.hoursOver10pct ?? 0) - (a.stats?.hoursOver10pct ?? 0))
        .slice(0, 10)
        .map((r) => ({ mint: r.mint, coingeckoId: r.coingeckoId, loans: r.loans, hours: r.stats?.hours, hoursOver10pct: r.stats?.hoursOver10pct, over10pct: r.stats?.over10pct })),
      worstByMedian: [...audited]
        .sort((a, b) => (b.stats?.medianAbsGap ?? 0) - (a.stats?.medianAbsGap ?? 0))
        .slice(0, 10)
        .map((r) => ({ mint: r.mint, coingeckoId: r.coingeckoId, loans: r.loans, medianAbsGap: r.stats?.medianAbsGap, maxAbsGap: r.stats?.maxAbsGap, hoursOver10pct: r.stats?.hoursOver10pct })),
      poolPagesFetchedAfterBacktest: results.reduce((s, r) => s + r.pool.pagesFetchedAfterBacktest, 0),
      credits: {
        mode: FROM_CACHE ? 'from-cache' : 'live',
        budget: BUDGET,
        liveCoingeckoCallsThisRun: spent(),
        remainingBefore: usageBefore?.remaining ?? null,
        remainingAfter: usageAfter?.remaining ?? null,
        aggregatedFetchedAt: aggFetched.length ? { first: aggFetched[0], last: aggFetched[aggFetched.length - 1] } : null,
      },
    },
    mints: results,
  };

  // Atomic: readers never see a half-written report
  const text = `${JSON.stringify(report, null, 2)}\n`;
  const tmp = `${PRICE_AUDIT_FILE}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, PRICE_AUDIT_FILE);
  await pgc?.query('ROLLBACK');
  await pgc?.end();
  log('done', { file: path.relative(ROOT, PRICE_AUDIT_FILE), sha256: sha(text), ...report.summary, worstByMedian: undefined, worstByHoursOver10pct: undefined });
};

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(JSON.stringify({ mod: 'price-audit', level: 'error', msg: errMsg(err) }));
    process.exit(1);
  });
