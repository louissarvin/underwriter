import type { FastifyError, FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import type { Address } from '@solana/kit';
import { DATA_SOURCE_HEADER, dataSourceValue } from '../config/httpCache.ts';
import { PUBLIC_BASE_URL, SAS_CLUSTER, WEB_BASE_URL } from '../config/main-config.ts';
import { COLD_COST, coldGuard } from '../lib/coingecko/budget.ts';
import { getJupTokens } from '../lib/jupiter/tokens.ts';
import { MODEL_CONFIG } from '../lib/model/config.ts';
import { offerTakeUrl } from '../lib/offerbook/links.ts';
import { readOffer } from '../lib/offerbook/offerSource.ts';
import { explorerUrl, ratingV2Address, verifyRatingCached, type RatingVerification } from '../lib/solana/attest.ts';
import { attestedLine, offerDescription, type LiveEstimate } from '../lib/underwriter/actionText.ts';
import { InsufficientHistoryError, isContextLoading, ModelWarmingError, peekMintContext, priceCollateral } from '../lib/underwriter/engine.ts';
import { TIMED_OUT, within } from '../lib/underwriter/limits.ts';
import { RATING_REF } from '../lib/underwriter/ratings.ts';
import { logger } from '../utils/logger.ts';
import { clientKey, createRateLimiter } from '../utils/rateLimit.ts';
import { isPubkey } from '../utils/solanaUtils.ts';

// Each GET costs one mainnet read, three devnet reads and, without a valid attestation, a guarded engine estimate
const offerLimiter = createRateLimiter(30, 60_000);
const staticLimiter = createRateLimiter(120, 60_000);

/** Offerbook offers live on mainnet; CAIP-2 id from @solana/actions BLOCKCHAIN_IDS. */
export const BLOCKCHAIN_ID_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const ACTION_VERSION = '2.4';

// Mirrors ACTIONS_CORS_HEADERS in @solana/actions constants.ts; required on every action endpoint and on actions.json
export const ACTIONS_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids',
  'Access-Control-Expose-Headers': 'X-Action-Version, X-Blockchain-Ids',
} as const;

export const ACTION_META_HEADERS = { 'X-Action-Version': ACTION_VERSION, 'X-Blockchain-Ids': BLOCKCHAIN_ID_MAINNET } as const;

const CORS_HEADERS = { ...ACTIONS_CORS_HEADERS, ...ACTION_META_HEADERS };

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" rx="48" fill="#0f172a"/>' +
  '<path d="M64 72v64a64 64 0 0 0 128 0V72" fill="none" stroke="#38bdf8" stroke-width="24" stroke-linecap="round"/></svg>';

/** ActionError body ({ message }) with the Actions headers; used for every action failure, 429 included. */
const actionError = (reply: FastifyReply, code: number, message: string) => reply.code(code).headers(CORS_HEADERS).send({ message });

/** Per-IP limit whose 429 is an ActionError, so Blink clients can show it. */
const actionLimit = (limiter: ReturnType<typeof createRateLimiter>) => async (request: FastifyRequest, reply: FastifyReply) => {
  const retryAfter = limiter.hit(`${request.routeOptions.url ?? request.url}|${clientKey(request.ip)}`);
  if (retryAfter > 0) {
    reply.header('Retry-After', String(retryAfter));
    return actionError(reply, 429, 'Too many requests, try again in a minute.');
  }
};

// Blink clients wait on GET; a cold estimate keeps computing in the background and fills the engine cache
const ESTIMATE_TIMEOUT_MS = 6_000;
const SYMBOL_TIMEOUT_MS = 2_000;

const symbolFor = async (mint: string): Promise<string | null> => {
  const ctx = peekMintContext(mint);
  if (ctx?.symbol) return ctx.symbol;
  try {
    const r = await within(getJupTokens([mint]), SYMBOL_TIMEOUT_MS);
    return r === TIMED_OUT ? null : (r.tokens[mint]?.symbol ?? null);
  } catch {
    return null;
  }
};

type VerifyOutcome = { kind: 'checked'; v: RatingVerification | null } | { kind: 'unreachable' };

/** null from verifyRating means no account; a thrown read means we do not know, which must not read as "no rating". */
const verifyOutcome = async (mint: string): Promise<VerifyOutcome> => {
  try {
    return { kind: 'checked', v: await verifyRatingCached(mint as Address) };
  } catch (err) {
    logger.warn({ err, mint }, 'actions: rating verification failed');
    return { kind: 'unreachable' };
  }
};

const LINK_TARGETS = ['offerbook', 'explorer', 'analysis'] as const;
type LinkTarget = (typeof LINK_TARGETS)[number];

/** external-link actions POST to href and get the URL back (ExternalLinkResponse); every URL is built server-side. */
export const actionLinks = (offerId: string, mint: string | null) => [
  { type: 'external-link' as const, href: `/api/actions/offer/${offerId}?to=offerbook`, label: 'Open on Offerbook' },
  ...(mint ? [{ type: 'external-link' as const, href: `/api/actions/offer/${offerId}?to=explorer&mint=${mint}`, label: 'Verify on Explorer' }] : []),
  { type: 'external-link' as const, href: `/api/actions/offer/${offerId}?to=analysis`, label: 'View full analysis' },
];

const externalLinkFor = async (to: LinkTarget, offerId: string, mint: string | undefined): Promise<{ url: string; message: string } | null> => {
  if (to === 'offerbook') return { url: offerTakeUrl(offerId), message: 'Opens the offer on Jupiter Offerbook.' };
  if (to === 'analysis') return { url: `${WEB_BASE_URL}/offer/${offerId}`, message: 'Opens the full Underwriter analysis of this offer.' };
  if (!mint || !isPubkey(mint)) return null;
  return { url: explorerUrl('address', await ratingV2Address(mint as Address)), message: `Opens the rating attestation account on Solana Explorer (${SAS_CLUSTER}).` };
};

const unavailable = (reason: string): LiveEstimate => ({ kind: 'unavailable', reason });

/** Live engine estimate at the rating reference terms, behind the same anonymous cold-spend guard as /rate. */
const liveEstimate = async (mint: string, offerDays: number): Promise<LiveEstimate> => {
  const days = Math.min(MODEL_CONFIG.limits.maxDays, Math.max(MODEL_CONFIG.limits.minDays, offerDays));
  try {
    const warm = !!peekMintContext(mint) || isContextLoading(mint);
    const denial = await coldGuard.admit({ key: `ctx:${mint}`, mint, cost: COLD_COST.context, warmMs: 0, warm, userId: null });
    if (denial) return unavailable('A live estimate is not available right now; try again later.');
    const p = priceCollateral({ mint, days, ltv: RATING_REF.ltv, principalUsd: RATING_REF.principalUsd });
    p.catch(() => undefined);
    const r = await within(p, ESTIMATE_TIMEOUT_MS);
    if (r === TIMED_OUT) return unavailable('A live estimate is being computed; refresh in a minute.');
    return { kind: 'estimate', days, ltv: r.inputs.ltv, pd: r.pd, maxLtv: r.maxLtv, breakEvenApy: r.breakEvenApy, asOf: r.asOf };
  } catch (err) {
    if (err instanceof InsufficientHistoryError) return unavailable('Not enough price history for a live estimate.');
    if (err instanceof ModelWarmingError) return unavailable('The risk model is warming up after a restart; refresh in a minute.');
    logger.warn({ err, mint }, 'actions: live estimate failed');
    return unavailable('A live estimate is not available right now; try again later.');
  }
};

/**
 * Read-only Solana Action: shows the attested rating for an Offerbook offer's collateral (or a labelled live estimate) and links out to Offerbook.
 * It never builds or signs a transaction. Register without a prefix so /actions.json sits at the domain root.
 */
export const actionsRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  // Encapsulated hook: every response from these routes, errors from the global handler included, carries the Actions headers
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.headers(CORS_HEADERS);
    return payload;
  });

  // Framework errors (bad JSON, body too large, rate limiter) must still be ActionErrors: { message } only
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
    if (status >= 500) logger.error({ err: error, url: request.url }, 'actions: request failed');
    else request.log.debug({ err: error }, 'actions: client error');
    const message = status === 429 ? 'Too many requests, try again in a minute.' : status >= 500 ? 'Something went wrong, try again later.' : 'Invalid request.';
    return actionError(reply, status, message);
  });

  app.options('/actions.json', async (_req, reply) => reply.code(204).headers(CORS_HEADERS).send());
  app.get('/actions.json', { preHandler: [actionLimit(staticLimiter)] }, async (_req, reply) =>
    reply.headers(CORS_HEADERS).send({ rules: [{ pathPattern: '/api/actions/offer/*', apiPath: '/api/actions/offer/*' }] })
  );
  app.get('/api/actions/icon.svg', { preHandler: [actionLimit(staticLimiter)] }, async (_req, reply) =>
    reply.headers({ ...CORS_HEADERS, 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' }).send(ICON_SVG)
  );

  app.options('/api/actions/offer/:offerId', async (_req, reply) => reply.code(204).headers(CORS_HEADERS).send());

  app.get<{ Params: { offerId: string } }>(
    '/api/actions/offer/:offerId',
    { preHandler: [actionLimit(offerLimiter)] },
    async (request: FastifyRequest<{ Params: { offerId: string } }>, reply) => {
      const { offerId } = request.params;
      if (!isPubkey(offerId)) return actionError(reply, 400, 'Invalid offer address');
      // Host and proto headers are client controlled unless a trusted proxy set them
      const icon = `${PUBLIC_BASE_URL || `${request.protocol}://${request.host}`}/api/actions/icon.svg`;
      try {
        const loaded = await readOffer(offerId);
        if (loaded.kind === 'not_offer') return actionError(reply, 404, 'Not an Offerbook offer account');
        if (loaded.kind === 'unavailable') return actionError(reply, 502, 'Could not read the offer from Solana');
        const o = loaded.offer;
        const src = loaded.source;
        const days = Math.round(o.durationS / 86_400);
        const mint = o.collateral.kind === 'Token' ? o.collateral.mint : null;
        const [outcome, symbol] = mint ? await Promise.all([verifyOutcome(mint), symbolFor(mint)]) : [null, null];
        const verification = outcome?.kind === 'checked' ? outcome.v : null;
        const unreachable = outcome?.kind === 'unreachable';
        const attested = attestedLine(verification, days);
        const estimate = mint && !attested ? await liveEstimate(mint, days) : null;
        const open = o.status === 'Active' || o.status === 'PartiallyFilled';
        const lenderOffer = o.side === 'Principal';
        const reason = !mint ? 'Only token collateral is rated.' : !open ? `Offer is ${o.status}.` : !lenderOffer ? 'Only lender offers link to the take page.' : null;
        const description = offerDescription({ apyBps: o.apyBps, days, mint, symbol, attested, stale: !!verification && !attested, unreachable, cluster: SAS_CLUSTER, estimate });
        // Never pass snapshot data off as live
        const sourceNote = src.source === 'snapshot' ? ` Offer state from an offline snapshot as of ${src.asOf?.slice(0, 16)}Z, not a live chain read.` : '';
        return reply.headers({ ...CORS_HEADERS, [DATA_SOURCE_HEADER]: dataSourceValue(src) }).send({
          type: 'action',
          icon,
          title: 'Underwriter: rate this Offerbook offer',
          description: `${description}${sourceNote}`,
          label: 'Open on Offerbook',
          disabled: reason !== null,
          ...(reason ? { error: { message: reason } } : {}),
          links: { actions: actionLinks(offerId, mint) },
        });
      } catch {
        return actionError(reply, 502, 'Could not read the offer from Solana');
      }
    }
  );

  // external-link POST: nothing to sign, the client just shows the URL picked by ?to=
  app.post<{ Params: { offerId: string }; Querystring: { to?: string; mint?: string }; Body: { account?: unknown } }>(
    '/api/actions/offer/:offerId',
    { preHandler: [actionLimit(offerLimiter)] },
    async (request, reply) => {
      const { offerId } = request.params;
      if (!isPubkey(offerId)) return actionError(reply, 400, 'Invalid offer address');
      if (!isPubkey(request.body?.account)) return actionError(reply, 400, 'Invalid account');
      const to = request.query?.to ?? 'offerbook';
      if (!(LINK_TARGETS as readonly string[]).includes(to)) return actionError(reply, 400, 'Unknown link');
      try {
        const link = await externalLinkFor(to as LinkTarget, offerId, request.query?.mint);
        if (!link) return actionError(reply, 400, 'Invalid mint');
        return reply.headers(CORS_HEADERS).send({ type: 'external-link', externalLink: link.url, message: link.message });
      } catch {
        return actionError(reply, 502, 'Could not build the link');
      }
    }
  );

  // Unknown Actions paths answer with an ActionError rather than the API's error envelope
  app.route({ method: ['GET', 'POST'], url: '/api/actions/*', schema: { hide: true }, preHandler: [actionLimit(staticLimiter)], handler: async (_req, reply) => actionError(reply, 404, 'Unknown action') });

  done();
};
