import { z } from 'zod';
import { nonceBodySchema, verifyBodySchema } from '../lib/solana/siws.ts';
import { BookCsvQuery, BookQuery, CardParams, CardQuery, RateQuery, SubscribeBody, WalletParams } from '../lib/underwriter/validation.ts';
import { RESPONSES } from './responseSchemas.ts';

/**
 * OpenAPI metadata attached to routes at registration (index.ts onRoute hook). Handlers still validate with their own
 * zod schemas; these drive /docs only. Route-local schemas that are not exported are mirrored here for docs.
 */
export interface RouteDoc {
  tags: string[];
  summary: string;
  description?: string;
  querystring?: z.ZodType;
  params?: z.ZodType;
  body?: z.ZodType;
  /** Docs only; app.ts pairs it with a JSON.stringify serializer so no field is dropped. */
  response?: Record<number, z.ZodType>;
  security?: Array<Record<string, string[]>>;
}

const pubkey = z.string().describe('base58 Solana public key');
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);
const bearer = [{ bearerAuth: [] }];
const COLD_NOTE =
  'Uncached mints spend market-data credits: anonymous callers may price Offerbook collateral only (403 MINT_NOT_ALLOWED otherwise); a SIWS bearer token allows other mints. A global hourly budget answers 429 COLD_BUDGET_EXHAUSTED with Retry-After.';

const MintParams = z.object({ mint: pubkey });

export const ROUTE_DOCS: Record<string, RouteDoc> = {
  'GET /health': { tags: ['ops'], summary: 'Liveness probe, no dependencies' },
  'GET /ready': {
    tags: ['ops'],
    summary: 'Readiness probe',
    description: '503 when Postgres is unreachable, Offerbook is not synced, or the boot book warm-up is still running (bounded by READY_WARM_DEADLINE_SEC); data.warmup reports progress.',
  },

  'GET /offer/:offerId': {
    tags: ['offer'],
    summary: 'One Offerbook offer with pricing at its terms, rate card, live gate, fee tag, Jupiter Lend benchmark and on-chain rating',
    description: `Each section is { status, reason, data }: data is null with a reason when a source is slow or down, never a made-up 0. offerSource says whether the offer came from mainnet or the offline snapshot. ${COLD_NOTE}`,
    params: z.object({ offerId: pubkey }),
    response: RESPONSES.offer,
  },

  'GET /offerbook/stats': { tags: ['offerbook'], summary: 'Offerbook totals from the synced mainnet accounts' },
  'GET /offerbook/collateral': {
    tags: ['offerbook'],
    summary: 'Collateral leaderboard',
    querystring: z.object({ sort: z.enum(['loans', 'volume', 'default_rate']).optional(), minLoans: int(1, 10_000).optional(), limit: int(1, 200).optional() }),
  },
  'GET /offerbook/collateral/:mint': {
    tags: ['offerbook'],
    summary: 'Loan history and outcomes for one collateral mint',
    params: MintParams,
    querystring: z.object({ recent: int(0, 100).optional() }),
  },
  'GET /offerbook/offers': {
    tags: ['offerbook'],
    summary: 'Open offers',
    querystring: z.object({ side: z.enum(['lend', 'borrow']).optional(), mint: pubkey.optional(), limit: int(1, 200).optional() }),
  },
  'GET /offerbook/loans/:wallet': {
    tags: ['offerbook'],
    summary: 'Loans for a wallet (lender or borrower)',
    params: z.object({ wallet: pubkey }),
    querystring: z.object({ limit: int(1, 200).optional(), offset: int(0, 10_000).optional() }),
  },
  'GET /offerbook/reconcile': {
    tags: ['offerbook'],
    summary: 'Our chain-decoded loan outcomes vs Offerbook /metrics/outcomes, with diffs and their explanation',
  },
  'GET /offerbook/loan/:pubkey': { tags: ['offerbook'], summary: 'One loan account', params: z.object({ pubkey }) },

  'GET /market/token/:mint': {
    tags: ['market'],
    summary: 'Token market snapshot',
    description:
      'market.topPools carry suspect, suspectCodes and suspectReason from the spoofed-pool screen (include_composition plus activity rules); market.reserveUsdVerified sums non-suspect pools beside reserveUsdReported. priceCheck compares Coingecko aggregated, Jupiter and best non-suspect pool prices (flag above 5%). Both are live only.',
    params: MintParams,
  },
  'GET /market/history/:mint': {
    tags: ['market'],
    summary: 'Point in time OHLCV',
    description: `before is rounded down to a UTC day. ${COLD_NOTE}`,
    params: MintParams,
    querystring: z.object({ days: int(1, 90).optional(), interval: z.enum(['1h', '4h']).optional(), before: z.coerce.number().int().optional() }),
  },
  'GET /market/haircut/:mint': {
    tags: ['market'],
    summary: 'Exit haircut from Jupiter routes (amount in base units or usd required)',
    params: MintParams,
    querystring: z.object({ amount: z.string().optional(), usd: z.coerce.number().optional(), routers: z.enum(['all', 'no-rfq', 'metis']).optional() }),
  },
  'GET /market/hurdle': { tags: ['market'], summary: 'Jupiter Lend hurdle rate' },
  'GET /market/credits': { tags: ['market'], summary: 'Coingecko credit usage' },
  'GET /market/coingecko-usage': {
    tags: ['market'],
    summary: 'Coingecko live calls vs cache hits per endpoint since boot, today\'s credits, and the endpoints used with doc links',
  },

  'GET /rate': {
    tags: ['rate'],
    summary: 'Price a loan: PD, fair APY, max LTV and verdict',
    description: COLD_NOTE,
    querystring: RateQuery,
  },
  'GET /rate/card/:mint': { tags: ['rate'], summary: 'Rate card across terms and LTVs', description: COLD_NOTE, params: CardParams, querystring: CardQuery, response: RESPONSES.rateCard },
  'GET /book': {
    tags: ['book'],
    summary: 'Score the open order book against the model',
    description:
      'Scored rows are cached 30 s per side and mint. page.total counts rows after the verdict, mint and q filters; counts stay whole-book. Live overlay and the Jupiter Lend benchmark cover the returned page only. provenance is present only with include=provenance.',
    querystring: BookQuery,
    response: RESPONSES.book,
  },
  'GET /book.csv': { tags: ['book'], summary: 'The filtered book as CSV (same filters as /book, no paging, no live overlay)', querystring: BookCsvQuery },

  'GET /watch/loans/:wallet': { tags: ['watch'], summary: 'Live health of a wallet\'s active loans', params: WalletParams },
  'GET /watch/summary': { tags: ['watch'], summary: 'Book wide loan health summary (worker snapshot, or one shared on-demand refresh when it is missing or stale)' },
  'GET /backtest/cases': {
    tags: ['backtest'],
    summary: 'Case files: defaulted loans priced below break-even at origination (exploratory, post hoc)',
    description: 'From reports/lender-returns.json, hash-checked against the attested backtest. Largest capped loss first; aggregates for underpriced and generous defaults with the report bootstrap CIs. No network.',
    querystring: z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }),
  },
  'GET /backtest/similar': {
    tags: ['backtest'],
    summary: 'Loans like this one: base rate from resolved loans (exploratory, post hoc)',
    description:
      'From reports/lender-returns.json (hash-checked). Same mint if 30+ similar loans, else the same cohort, else all token loans; LTV within 10 points and the same term bucket. Default rate with a Wilson 95% interval, principal-weighted capped realized APY with the report bootstrap CI, verdict-at-origin groups and up to 3 worst-loss examples. No network. Also embedded as similar in GET /offer/{offerId}.',
    querystring: z.object({ mint: z.string(), ltv: z.coerce.number().min(0.01).max(2), days: z.coerce.number().gt(0).max(365), apy: z.coerce.number().min(0).max(5).optional() }),
  },
  'GET /backtest/cases/:pubkey': { tags: ['backtest'], summary: 'One loan from the lender-returns report as a case file', params: z.object({ pubkey: z.string() }) },
  'POST /watch/telegram/link': {
    tags: ['watch'],
    summary: 'One-click Telegram link: a t.me deep link with a single-use token (10 min)',
    description: 'Signed-in wallet only. 503 TELEGRAM_UNAVAILABLE when the server has no bot token, TELEGRAM_NOT_MIGRATED before migration 0002_telegram_link.',
    security: bearer,
  },
  'GET /watch/me': { tags: ['watch'], summary: 'Telegram link status, alert opt-ins and thresholds for the signed-in wallet', security: bearer },
  'PATCH /watch/me': { tags: ['watch'], summary: 'Turn new-offer alerts on or off (needs a linked chat)', body: z.object({ offerAlerts: z.boolean() }).strict(), security: bearer },
  'DELETE /watch/telegram': { tags: ['watch'], summary: 'Unlink the Telegram chat from the signed-in wallet', security: bearer },
  'POST /watch/subscribe': {
    tags: ['watch'],
    summary: 'Subscribe the signed-in wallet to alerts',
    description: 'The Telegram chat is set only by POST /watch/telegram/link. A non-null telegram field is rejected with 400 TELEGRAM_LINK_REQUIRED; telegram: null is accepted and ignored. data.telegram is the linked chat, if any.',
    body: SubscribeBody,
    security: bearer,
  },

  'GET /backtest': { tags: ['backtest'], summary: 'Latest backtest summary', querystring: z.object({ mode: z.enum(['final', 'dry-run']).optional() }) },
  'GET /backtest/full': { tags: ['backtest'], summary: 'Full backtest report', querystring: z.object({ mode: z.enum(['final', 'dry-run']).optional() }) },
  'GET /backtest/reliability': { tags: ['backtest'], summary: 'Reliability diagram data', querystring: z.object({ mode: z.enum(['final', 'dry-run']).optional() }) },
  'GET /backtest/prereg': { tags: ['backtest'], summary: 'Pre-registration records with devnet attestation links' },
  'GET /backtest/lender-returns': {
    tags: ['backtest'],
    summary: 'Exploratory ex-post lender returns (not pre-registered)',
    querystring: z.object({ view: z.enum(['summary', 'full']).optional() }),
    response: RESPONSES.lenderReturns,
  },
  'GET /backtest/lender-returns.csv': { tags: ['backtest'], summary: 'Exploratory lender returns per cohort as CSV' },

  'GET /attestations': {
    tags: ['attestations'],
    summary: 'Published attestations, newest first',
    querystring: z.object({ schema: z.string().optional(), limit: int(1, 200).optional(), offset: int(0, 100_000).optional() }),
  },
  'GET /attestations/rating/:mint': {
    tags: ['attestations'],
    summary: 'Verify the latest rating for a mint: re-derived PDA, credential, schema, signer and expiry checked on chain',
    params: MintParams,
    response: RESPONSES.rating,
  },
  'GET /attestations/:address': { tags: ['attestations'], summary: 'Decode an attestation account on chain', params: z.object({ address: pubkey }) },

  'GET /actions.json': { tags: ['actions'], summary: 'Solana Actions rules file' },
  'GET /api/actions/offer/:offerId': { tags: ['actions'], summary: 'Read-only Solana Action: attested rating for an offer\'s collateral', params: z.object({ offerId: pubkey }) },
  'POST /api/actions/offer/:offerId': {
    tags: ['actions'],
    summary: 'External link (Offerbook, Explorer attestation, or full analysis); never builds a transaction',
    params: z.object({ offerId: pubkey }),
    querystring: z.object({ to: z.enum(['offerbook', 'explorer', 'analysis']).optional(), mint: pubkey.optional() }),
  },
  'GET /api/actions/icon.svg': { tags: ['actions'], summary: 'Action icon' },

  'POST /auth/nonce': { tags: ['auth'], summary: 'Sign In With Solana: issue a nonce', body: nonceBodySchema },
  'POST /auth/verify': { tags: ['auth'], summary: 'Sign In With Solana: verify the signed message, returns a JWT', body: verifyBodySchema },
  'GET /auth/me': { tags: ['auth'], summary: 'Current user', security: bearer },
};

/** Looks up docs for a registered route; trailing slashes from prefixed '/' routes are ignored. */
export const routeDoc = (method: string, url: string): RouteDoc | undefined =>
  ROUTE_DOCS[`${method} ${url.length > 1 ? url.replace(/\/+$/, '') : url}`];
