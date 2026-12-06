import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { COLD_COST } from '../lib/coingecko/budget.ts';
import { JupiterBusyError } from '../lib/jupiter/client.ts';
import { isContextLoading, peekMintContext, priceCollateral, rateCardFor } from '../lib/underwriter/engine.ts';
import { bookAnchorFor } from '../lib/underwriter/book.ts';
import { engineError, invalid, ok } from '../lib/underwriter/http.ts';
import { CardParams, CardQuery, RateQuery } from '../lib/underwriter/validation.ts';
import { guardCold } from '../middlewares/coldGuard.ts';
import { handleError } from '../utils/errorHandler.ts';
import { createRateLimiter } from '../utils/rateLimit.ts';
import { priceCheckFor } from '../lib/market/priceCheck.ts';
import { TIMED_OUT, within } from '../lib/underwriter/limits.ts';

// Jupiter can queue for seconds; the card should not wait on the optional price check
const PRICE_CHECK_TIMEOUT_MS = 4_000;

// Cold mints spend Coingecko credits and Jupiter quotes, so keep per-IP limits tight
const rateLimit = createRateLimiter(20, 60_000);
const cardLimit = createRateLimiter(10, 60_000);

// The engine's mint context is the cold build; its own cache decides warmth
const guardContext = (request: FastifyRequest, reply: FastifyReply, mint: string) =>
  guardCold(request, reply, { key: `ctx:${mint}`, mint, cost: COLD_COST.context, warmMs: 0, warm: !!peekMintContext(mint) || isContextLoading(mint) });

const pricingError = (reply: FastifyReply, err: unknown, ctx: Record<string, unknown>) => {
  if (err instanceof JupiterBusyError) {
    reply.header('Retry-After', String(Math.ceil(err.waitMs / 1000)));
    return handleError(reply, 503, 'Quote service busy, retry shortly', 'QUOTES_BUSY', err, ctx);
  }
  return engineError(reply, err, ctx);
};

/** Underwriter pricing. Register with prefix /rate. */
export const rateRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/', { preHandler: rateLimit.preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const q = RateQuery.safeParse(request.query);
    if (!q.success) return invalid(reply, q.error);
    const { mint, days, ltv, apy, principalUsd, collateralAmount } = q.data;
    if (await guardContext(request, reply, mint)) return reply;
    try {
      const result = await priceCollateral({ mint, days, ltv, apy: apy === undefined ? undefined : apy / 10_000, principalUsd, collateralAmount });
      return ok(reply, result);
    } catch (err) {
      return pricingError(reply, err, { route: 'rate', mint, days });
    }
  });

  app.get('/card/:mint', { preHandler: cardLimit.preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const p = CardParams.safeParse(request.params);
    if (!p.success) return invalid(reply, p.error);
    const q = CardQuery.safeParse(request.query);
    if (!q.success) return invalid(reply, q.error);
    if (await guardContext(request, reply, p.data.mint)) return reply;
    try {
      // The book's cached curve for this mint when warm, so a card costs no new Jupiter quotes
      const card = await rateCardFor(p.data.mint, q.data.principalUsd, { anchorUsd: bookAnchorFor(p.data.mint) });
      // Live-only, after the card so the context (and its verified pool price) is warm
      const check = await within(priceCheckFor(p.data.mint, peekMintContext(p.data.mint)?.poolPrice ?? null), PRICE_CHECK_TIMEOUT_MS);
      return ok(reply, { ...card, priceCheck: check === TIMED_OUT ? null : check });
    } catch (err) {
      return pricingError(reply, err, { route: 'rate/card', mint: p.data.mint });
    }
  });

  done();
};
