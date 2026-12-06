import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { DATA_SOURCE_HEADER, dataSourceValue } from '../config/httpCache.ts';
import { buildOfferView } from '../lib/underwriter/offerView.ts';
import { ok } from '../lib/underwriter/http.ts';
import { optionalUserId } from '../middlewares/authMiddleware.ts';
import { handleError, handleNotFoundError } from '../utils/errorHandler.ts';
import { createRateLimiter } from '../utils/rateLimit.ts';
import { isPubkey } from '../utils/solanaUtils.ts';

// One call fans out to mainnet, devnet, Coingecko and Jupiter; same budget as /rate
const offerLimit = createRateLimiter(20, 60_000);

/** One-call offer view for the frontend. Register with prefix /offer. */
export const offerRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get<{ Params: { offerId: string } }>('/:offerId', { preHandler: offerLimit.preHandler }, async (request: FastifyRequest<{ Params: { offerId: string } }>, reply: FastifyReply) => {
    const { offerId } = request.params;
    if (!isPubkey(offerId)) return handleError(reply, 400, 'Invalid request parameters', 'VALIDATION_ERROR', null, { fields: ['offerId'] });
    try {
      const r = await buildOfferView(offerId, { userId: optionalUserId(request) });
      if (r.kind === 'not_offer') return handleNotFoundError(reply, 'Offerbook offer');
      if (r.kind === 'unavailable') return handleError(reply, 502, 'Could not read the offer from Solana', 'UPSTREAM_ERROR', null, { offerId, reason: r.reason });
      reply.header(DATA_SOURCE_HEADER, dataSourceValue(r.view.offerSource));
      return ok(reply, r.view);
    } catch (err) {
      return handleError(reply, 500, 'Offer view failed', 'OFFER_VIEW_FAILED', err as Error, { offerId });
    }
  });

  done();
};
