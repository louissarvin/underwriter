import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CREDIT_FLOOR } from '../config/main-config.ts';
import { nowSec } from '../lib/clock.ts';
import { COLD_COST } from '../lib/coingecko/budget.ts';
import { TTL } from '../lib/coingecko/cache.ts';
import { assertCreditFloor, CreditFloorError, creditsToday, errorStatus, getKeyUsage, liveCallCount } from '../lib/coingecko/client.ts';
import { COINGECKO_ENDPOINTS, usageSnapshot } from '../lib/coingecko/usage.ts';
import { FIXTURE_MODE, FixtureMissingError } from '../lib/coingecko/fixtures.ts';
import { ProvenanceCollector } from '../lib/coingecko/provenance.ts';
import { JupiterBusyError } from '../lib/jupiter/client.ts';
import { getHurdleRate } from '../lib/jupiter/lendRate.ts';
import { getCandles, type CandleSeries } from '../lib/market/history.ts';
import { getTokenMarket, haircutCurve, interpolateHaircut, NoRouteError, usdToBaseUnits } from '../lib/market/liquidity.ts';
import { worstCaseCurve } from '../lib/market/exitWorstCase.ts';
import { getLivePrices } from '../lib/market/livePrices.ts';
import { getLiveRiskOne } from '../lib/market/liveRisk.ts';
import { getOverlay } from '../lib/market/overlays.ts';
import { readPriceAudit } from '../lib/market/priceAudit.ts';
import { ATTRIBUTION as ENGINE_ATTRIBUTION } from '../lib/underwriter/engine.ts';
import { TIMED_OUT, TtlCache, within } from '../lib/underwriter/limits.ts';
import { getPoolScreen, POOL_SCREEN_RULE, verifiedPoolPrice } from '../lib/market/poolScreen.ts';
import { priceCheckFor } from '../lib/market/priceCheck.ts';
import { guardCold } from '../middlewares/coldGuard.ts';
import { handleError } from '../utils/errorHandler.ts';
import { createRateLimiter } from '../utils/rateLimit.ts';
import { isPubkey } from '../utils/solanaUtils.ts';

const ATTRIBUTION = { coingecko: ENGINE_ATTRIBUTION.coingecko, onchain: ENGINE_ATTRIBUTION.onchain, url: ENGINE_ATTRIBUTION.url, onchainUrl: ENGINE_ATTRIBUTION.onchainUrl };

// Per-IP fixed window per route; mint lookups spend Coingecko credits, so keep them tight
const limit = (max: number) => createRateLimiter(max, 60_000).preHandler;

const DAY_SEC = 86_400;
const LIVE_WARM_MS = 2 * 60_000; // liveRisk.ts LIVE_TTL_MS
const HISTORY_WARM_MS = 60 * 60_000;
// Jupiter can queue for seconds; a page view should not wait on the optional price check
const PRICE_CHECK_TIMEOUT_MS = 4_000;
// The newest OHLCV page is cached upstream-side for TTL.ohlcvRecent, so a series cannot change faster than that.
// Concurrent misses share one build; at most HISTORY_CACHE_MAX series (~0.1 to 0.3 MB each) stay in memory.
const HISTORY_CACHE_MAX = 128;
const histories = new TtlCache<CandleSeries>(TTL.ohlcvRecent * 1000, HISTORY_CACHE_MAX);
// Coarse public usage figures: enough for a status badge, too coarse to time an attack
const coarse = (n: number | null | undefined, step: number): number | null => (typeof n === 'number' ? Math.round(n / step) * step : null);

const logKeyWarn = (err: unknown): void =>
  console.warn(JSON.stringify({ level: 'warn', mod: 'marketRoutes', msg: 'coingecko /key unavailable', err: err instanceof Error ? err.message.slice(0, 160) : 'error' }));

const ok = (reply: FastifyReply, data: unknown) => reply.code(200).send({ success: true, error: null, data });

const MintParams = z.object({ mint: z.string().refine(isPubkey, 'invalid mint') });

/** Maps upstream failures to generic client errors; details go to logs only. */
const upstreamError = (reply: FastifyReply, err: unknown, ctx: Record<string, unknown>) => {
  const e = err instanceof Error ? err : new Error(String(err));
  if (err instanceof CreditFloorError) return handleError(reply, 503, 'Market data budget exhausted', 'CREDIT_FLOOR', e, ctx);
  if (err instanceof FixtureMissingError) return handleError(reply, 503, 'No recorded data for this request', 'FIXTURE_MISSING', e, ctx);
  if (err instanceof NoRouteError) return handleError(reply, 422, 'No swap route for this token', 'NO_ROUTE', e, ctx);
  if (err instanceof JupiterBusyError) {
    reply.header('Retry-After', String(Math.ceil(err.waitMs / 1000)));
    return handleError(reply, 503, 'Quote service busy, retry shortly', 'QUOTES_BUSY', e, ctx);
  }
  if (errorStatus(err) === 404) return handleError(reply, 404, 'Token not found', 'NOT_FOUND', e, ctx);
  return handleError(reply, 502, 'Upstream market data unavailable', 'UPSTREAM_ERROR', e, ctx);
};

const HistoryQuery = z.object({
  days: z.coerce.number().int().min(1).max(90).default(30),
  interval: z.enum(['1h', '4h']).default('1h'),
  before: z.coerce.number().int().min(1_600_000_000).optional(),
});

const PriceAuditQuery = z.object({
  view: z.enum(['full', 'summary']).default('full'),
  mint: z.string().refine(isPubkey, 'invalid mint').optional(),
});

const HaircutQuery = z
  .object({
    amount: z.string().regex(/^[1-9]\d{0,29}$/).optional(),
    usd: z.coerce.number().positive().max(10_000_000).optional(),
    routers: z.enum(['all', 'no-rfq', 'metis']).default('all'),
  })
  .refine((q) => q.amount !== undefined || q.usd !== undefined, 'amount or usd required');

export const marketRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/token/:mint', { preHandler: limit(20) }, async (request, reply) => {
    const p = MintParams.safeParse(request.params);
    if (!p.success) return handleError(reply, 400, 'Invalid mint address', 'VALIDATION_ERROR');
    const { mint } = p.data;
    if (await guardCold(request, reply, { key: `token:${mint}`, mint, cost: COLD_COST.token, warmMs: TTL.tokenData * 1000 })) return reply;
    try {
      await assertCreditFloor(COLD_COST.token);
      const [screen, live, overlay] = await Promise.all([getPoolScreen(mint), getLivePrices([mint]), getOverlay(mint)]);
      const priceCheck = await within(priceCheckFor(mint, verifiedPoolPrice(screen)), PRICE_CHECK_TIMEOUT_MS);
      const prov = new ProvenanceCollector().add(screen.provenance, live.provenance, overlay.provenance);
      // Additive: topPools keep Coingecko's order but carry the spoof flags; totals sit beside the reported total
      const market = {
        ...screen.market,
        topPools: screen.pools,
        reserveUsdReported: screen.reserveUsdReported,
        reserveUsdVerified: screen.reserveUsdVerified,
        suspectPools: screen.suspectPools,
        poolScreen: { composition: screen.composition, widened: screen.widened, rule: POOL_SCREEN_RULE },
      };
      return ok(reply, {
        mint,
        market,
        live: live.prices[mint] ?? null,
        overlay,
        priceCheck: priceCheck === TIMED_OUT ? null : priceCheck,
        provenance: prov.list(),
        attribution: ATTRIBUTION,
      });
    } catch (err) {
      return upstreamError(reply, err, { mint, route: 'token' });
    }
  });

  app.get('/history/:mint', { preHandler: limit(20) }, async (request, reply) => {
    const p = MintParams.safeParse(request.params);
    const q = HistoryQuery.safeParse(request.query);
    if (!p.success || !q.success) return handleError(reply, 400, 'Invalid mint or query', 'VALIDATION_ERROR');
    const { mint } = p.data;
    // Data clock, so fixture replay asks for the recorded window rather than wall time
    const now = nowSec();
    // Clamp to now, then a day grid: caps distinct cache keys per mint, since arbitrary hours miss the cache every time
    const before = q.data.before === undefined ? null : Math.floor(Math.min(q.data.before, now) / DAY_SEC) * DAY_SEC;
    const key = `hist:${mint}:${before ?? 'now'}:${q.data.days}:${q.data.interval}`;
    // A cached series spends nothing, so it skips the cold guard
    const hit = histories.peek(key);
    if (hit) return ok(reply, { ...hit, attribution: ATTRIBUTION });
    if (await guardCold(request, reply, { key, mint, cost: COLD_COST.history, warmMs: HISTORY_WARM_MS })) return reply;
    try {
      const s = await histories.get(key, async () => {
        await assertCreditFloor(COLD_COST.history);
        return getCandles(mint, { before: before ?? now, lookbackDays: q.data.days, aggregateHours: q.data.interval === '4h' ? 4 : 1 });
      });
      return ok(reply, { ...s, attribution: ATTRIBUTION });
    } catch (err) {
      return upstreamError(reply, err, { mint, route: 'history' });
    }
  });

  app.get('/haircut/:mint', { preHandler: limit(10) }, async (request, reply) => {
    const p = MintParams.safeParse(request.params);
    const q = HaircutQuery.safeParse(request.query);
    if (!p.success || !q.success) return handleError(reply, 400, 'Invalid mint or query (amount in base units or usd)', 'VALIDATION_ERROR');
    const { mint } = p.data;
    // Same token lookup as /token, and the allowlist keeps the shared Jupiter queue for Offerbook collateral
    if (await guardCold(request, reply, { key: `token:${mint}`, mint, cost: COLD_COST.token, warmMs: TTL.tokenData * 1000 })) return reply;
    try {
      let amount: bigint;
      const prov = new ProvenanceCollector();
      if (q.data.amount !== undefined) {
        amount = BigInt(q.data.amount);
      } else {
        const m = await getTokenMarket(mint);
        prov.add(m.provenance);
        if (m.priceUsd === null || m.decimals === null) return handleError(reply, 422, 'No price for this token', 'NO_PRICE');
        amount = usdToBaseUnits(q.data.usd as number, m.priceUsd, m.decimals);
      }
      const curve = await haircutCurve(mint, amount, { excludeRfq: q.data.routers === 'no-rfq', metisOnly: q.data.routers === 'metis' });
      prov.add(curve.provenance);
      const typicalUsd = curve.points.find((pt) => pt.multiple === 1)?.inUsd ?? q.data.usd ?? null;
      const worst = await worstCaseCurve(curve).catch(() => []);
      return ok(reply, {
        ...curve,
        haircutAtTypical: typicalUsd !== null ? interpolateHaircut(curve.points, typicalUsd) : null,
        worstCasePoints: worst,
        worstCaseAtTypical: typicalUsd !== null ? interpolateHaircut(worst.map((w) => ({ inUsd: w.inUsd, haircut: w.worstHaircut })), typicalUsd) : null,
        provenance: prov.list(),
        note: 'Haircut quotes from Jupiter Swap V2 (quote only), not Coingecko.',
      });
    } catch (err) {
      return upstreamError(reply, err, { mint, route: 'haircut' });
    }
  });

  // Live gate and signals for one collateral: current only, not a model input
  app.get('/live/:mint', { preHandler: limit(20) }, async (request, reply) => {
    const p = MintParams.safeParse(request.params);
    if (!p.success) return handleError(reply, 400, 'Invalid mint address', 'VALIDATION_ERROR');
    const { mint } = p.data;
    if (await guardCold(request, reply, { key: `live:${mint}`, mint, cost: COLD_COST.live, warmMs: LIVE_WARM_MS })) return reply;
    try {
      return ok(reply, { ...(await getLiveRiskOne(mint)), attribution: ATTRIBUTION });
    } catch (err) {
      return upstreamError(reply, err, { mint, route: 'live' });
    }
  });

  app.get('/hurdle', { preHandler: limit(30) }, async (_request, reply) => {
    try {
      return ok(reply, { ...(await getHurdleRate()), note: 'Jupiter Lend USDC earn rate (supply + rewards).' });
    } catch (err) {
      return upstreamError(reply, err, { route: 'hurdle' });
    }
  });

  // Reporting-only audit of the backtest's price inputs, generated offline by scripts/price-audit.ts
  app.get('/price-audit', { preHandler: limit(30) }, async (request, reply) => {
    const q = PriceAuditQuery.safeParse(request.query);
    if (!q.success) return handleError(reply, 400, 'Invalid query (view=full|summary, mint)', 'VALIDATION_ERROR');
    try {
      const report = await readPriceAudit();
      if (!report) return handleError(reply, 404, 'Price audit report has not been generated', 'NOT_FOUND');
      const { mints, ...rest } = report as typeof report & { mints?: { mint: string }[] };
      if (q.data.mint) {
        const row = mints?.find((m) => m.mint === q.data.mint);
        if (!row) return handleError(reply, 404, 'Mint not in the price audit', 'NOT_FOUND');
        return ok(reply, { ...rest, mints: [row] });
      }
      return ok(reply, q.data.view === 'summary' ? rest : report);
    } catch (err) {
      return handleError(reply, 500, 'Price audit report unavailable', 'REPORT_UNAVAILABLE', err instanceof Error ? err : new Error(String(err)), { route: 'price-audit' });
    }
  });

  app.get('/credits', { preHandler: limit(30) }, async (_request, reply) => {
    try {
      const usage = await getKeyUsage();
      return ok(reply, {
        fixtureMode: FIXTURE_MODE,
        monthlyCredits: usage?.monthlyCredits ?? null,
        used: coarse(usage?.used, 10_000),
        remaining: coarse(usage?.remaining, 10_000),
        creditFloor: CREDIT_FLOOR,
        liveCallsThisProcess: coarse(liveCallCount(), 100),
        fetchedAt: usage?.fetchedAt ?? null,
      });
    } catch (err) {
      return upstreamError(reply, err, { route: 'credits' });
    }
  });

  // Process-local counters plus the cached /key reading (at most one credit a minute); account figures stay coarse
  app.get('/coingecko-usage', { preHandler: limit(30) }, async (_request, reply) => {
    const u = usageSnapshot();
    let account: { monthlyCredits: number | null; remaining: number | null; todayUsed: number | null; todaySince: string | null; fetchedAt: string | null } | null = null;
    try {
      const usage = await getKeyUsage();
      const today = creditsToday();
      account = usage
        ? { monthlyCredits: usage.monthlyCredits, remaining: coarse(usage.remaining, 1_000), todayUsed: coarse(today?.used, 100), todaySince: today?.since ?? null, fetchedAt: usage.fetchedAt }
        : null;
    } catch (err) {
      logKeyWarn(err);
    }
    return ok(reply, {
      fixtureMode: FIXTURE_MODE,
      servedFrom: FIXTURE_MODE === 'replay' ? 'recorded-fixtures' : 'live',
      since: u.since,
      today: { ...u.today, accountCreditsUsed: account?.todayUsed ?? null, accountCreditsSince: account?.todaySince ?? null },
      account,
      creditFloor: CREDIT_FLOOR,
      endpoints: u.endpoints,
      catalogue: COINGECKO_ENDPOINTS,
      note:
        FIXTURE_MODE === 'replay'
          ? 'Replay (FIXTURES=1): every Coingecko answer is served from recorded fixtures and no credit is spent; fixtureHits counts them. Counts are for this API process since it started.'
          : 'Counts are for this API process since it started. Cache hits are memory or database answers that spent no credit. Account figures come from Coingecko /key, rounded.',
    });
  });

  done();
};
