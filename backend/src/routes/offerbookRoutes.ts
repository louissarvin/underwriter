import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { handleError, handleNotFoundError } from '../utils/errorHandler.ts';
import { isPubkey } from '../utils/solanaUtils.ts';
import {
  getCollateralDetail,
  getCollateralLeaderboard,
  getHeadlineStats,
  getLoan,
  getOpenOffers,
  getWalletLoans,
} from '../lib/offerbook/stats.ts';
import { newOfferUrl } from '../lib/offerbook/links.ts';
import { ACTIVE_LOAN_DEFINITIONS } from '../lib/offerbook/definitions.ts';
import { getReconciliation } from '../lib/offerbook/reconcile.ts';
import { TtlCache } from '../lib/underwriter/limits.ts';

const pubkey = z.string().trim().refine(isPubkey, 'invalid pubkey');
const intParam = (min: number, max: number, def: number) => z.coerce.number().int().min(min).max(max).default(def);

const leaderboardQuery = z.object({
  sort: z.enum(['loans', 'volume', 'default_rate']).default('loans'),
  minLoans: intParam(1, 10_000, 5),
  limit: intParam(1, 200, 50),
});
const collateralQuery = z.object({ recent: intParam(0, 100, 25) });
const offersQuery = z.object({
  side: z.enum(['lend', 'borrow']).optional(),
  mint: pubkey.optional(),
  limit: intParam(1, 200, 50),
});
const walletQuery = z.object({ limit: intParam(1, 200, 50), offset: intParam(0, 10_000, 0) });
const mintParams = z.object({ mint: pubkey });
const walletParams = z.object({ wallet: pubkey });
const loanParams = z.object({ pubkey });

// Aggregates change at most every sync (2 min): one query per key at a time, and stale rows are served while one refresh runs
const AGG_TTL_MS = 30_000;
const AGG_STALE_MS = 120_000;
const aggregates = new TtlCache<unknown>(AGG_TTL_MS, 500);
// One entry per wallet: its newest WALLET_WINDOW loans, sliced per request. Separate from the shared aggregates so
// wallet lookups cannot evict them; ~200 rows x WALLET_CACHE_MAX bounds memory at a few tens of MB.
const WALLET_WINDOW = 200;
const WALLET_CACHE_MAX = 200;
const walletWindows = new TtlCache<Awaited<ReturnType<typeof getWalletLoans>>>(AGG_TTL_MS, WALLET_CACHE_MAX);

/** A wallet page: from the cached newest-200 window when it fits, else straight from Postgres (rare deep paging). */
export const walletPage = async (
  wallet: string,
  q: { limit: number; offset: number },
  load: typeof getWalletLoans = getWalletLoans,
  cache: TtlCache<Awaited<ReturnType<typeof getWalletLoans>>> = walletWindows
): Promise<Awaited<ReturnType<typeof getWalletLoans>>> => {
  if (q.offset + q.limit > WALLET_WINDOW) return load(wallet, q);
  const w = await cache.getStale(wallet, () => load(wallet, { limit: WALLET_WINDOW, offset: 0 }), AGG_STALE_MS, logRefreshError);
  return { ...w, loans: w.loans.slice(q.offset, q.offset + q.limit) };
};
const MAX_RECENT = 100;

const logRefreshError = (err: unknown): void =>
  console.warn(JSON.stringify({ level: 'warn', mod: 'offerbookRoutes', msg: 'background refresh failed', err: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) }));

const cached = <T>(key: string, fn: () => Promise<T>): Promise<T> => aggregates.getStale(key, fn, AGG_STALE_MS, logRefreshError) as Promise<T>;

const ok = (reply: FastifyReply, data: unknown): FastifyReply => reply.code(200).send({ success: true, error: null, data });

const invalid = (reply: FastifyReply, error: z.ZodError): Promise<FastifyReply> =>
  handleError(reply, 400, 'Invalid request parameters', 'VALIDATION_ERROR', null, {
    fields: error.issues.map((i) => i.path.join('.')),
  });

const failed = (reply: FastifyReply, code: string, e: unknown): Promise<FastifyReply> =>
  handleError(reply, 500, 'Failed to load Offerbook data', code, e instanceof Error ? e : new Error(String(e)));

/** Read-only Offerbook data. Register with a prefix, e.g. /offerbook. */
export const offerbookRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/stats', async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      return ok(reply, { ...(await cached('stats', getHeadlineStats)), definitions: { activeLoans: ACTIVE_LOAN_DEFINITIONS.stats } });
    } catch (e) {
      return failed(reply, 'OFFERBOOK_STATS_FAILED', e);
    }
  });

  app.get('/collateral', async (request: FastifyRequest, reply: FastifyReply) => {
    const q = leaderboardQuery.safeParse(request.query);
    if (!q.success) return invalid(reply, q.error);
    try {
      const { sort, minLoans, limit } = q.data;
      const rows = await cached(`lb:${sort}:${minLoans}:${limit}`, () => getCollateralLeaderboard(q.data));
      return ok(reply, { sort, minLoans, collateral: rows });
    } catch (e) {
      return failed(reply, 'OFFERBOOK_LEADERBOARD_FAILED', e);
    }
  });

  app.get('/collateral/:mint', async (request: FastifyRequest, reply: FastifyReply) => {
    const p = mintParams.safeParse(request.params);
    if (!p.success) return invalid(reply, p.error);
    const q = collateralQuery.safeParse(request.query);
    if (!q.success) return invalid(reply, q.error);
    try {
      // One entry per mint (unknown mints included, as null) whatever `recent` asks for
      const detail = await cached(`col:${p.data.mint}`, () => getCollateralDetail(p.data.mint, MAX_RECENT));
      if (!detail) return handleNotFoundError(reply, 'Collateral');
      return ok(reply, {
        ...detail,
        recentLoans: detail.recentLoans.slice(0, q.data.recent),
        links: { newLendOffer: newOfferUrl('lend', p.data.mint), newBorrowOffer: newOfferUrl('borrow', p.data.mint) },
      });
    } catch (e) {
      return failed(reply, 'OFFERBOOK_COLLATERAL_FAILED', e);
    }
  });

  app.get('/offers', async (request: FastifyRequest, reply: FastifyReply) => {
    const q = offersQuery.safeParse(request.query);
    if (!q.success) return invalid(reply, q.error);
    try {
      const offers = await getOpenOffers(q.data);
      return ok(reply, { count: offers.length, offers });
    } catch (e) {
      return failed(reply, 'OFFERBOOK_OFFERS_FAILED', e);
    }
  });

  app.get('/loans/:wallet', async (request: FastifyRequest, reply: FastifyReply) => {
    const p = walletParams.safeParse(request.params);
    if (!p.success) return invalid(reply, p.error);
    const q = walletQuery.safeParse(request.query);
    if (!q.success) return invalid(reply, q.error);
    try {
      const { wallet } = p.data;
      return ok(reply, { wallet, ...q.data, ...(await walletPage(wallet, q.data)) });
    } catch (e) {
      return failed(reply, 'OFFERBOOK_WALLET_LOANS_FAILED', e);
    }
  });

  app.get('/reconcile', async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      return ok(reply, { ...(await cached('reconcile', getReconciliation)), definitions: { activeLoans: ACTIVE_LOAN_DEFINITIONS.reconcile } });
    } catch (e) {
      // Upstream API down or not synced yet: a 503 tells the panel to retry, not that our data is wrong.
      return handleError(reply, 503, 'Reconciliation unavailable', 'OFFERBOOK_RECONCILE_UNAVAILABLE', e instanceof Error ? e : new Error(String(e)));
    }
  });

  app.get('/loan/:pubkey', async (request: FastifyRequest, reply: FastifyReply) => {
    const p = loanParams.safeParse(request.params);
    if (!p.success) return invalid(reply, p.error);
    try {
      const loan = await getLoan(p.data.pubkey);
      if (!loan) return handleNotFoundError(reply, 'Loan');
      return ok(reply, loan);
    } catch (e) {
      return failed(reply, 'OFFERBOOK_LOAN_FAILED', e);
    }
  });

  done();
};
