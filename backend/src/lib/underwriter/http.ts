import type { FastifyReply } from 'fastify';
import type { z } from 'zod';
import { CreditFloorError, errorStatus } from '../coingecko/client.ts';
import { FixtureMissingError } from '../coingecko/fixtures.ts';
import { NoRouteError } from '../market/liquidity.ts';
import { handleError } from '../../utils/errorHandler.ts';
import { EngineInputError, InsufficientHistoryError, ModelWarmingError } from './engine.ts';

export const ok = (reply: FastifyReply, data: unknown): FastifyReply => reply.code(200).send({ success: true, error: null, data });

export const invalid = (reply: FastifyReply, error: z.ZodError): Promise<FastifyReply> =>
  handleError(reply, 400, 'Invalid request parameters', 'VALIDATION_ERROR', null, { fields: error.issues.map((i) => i.path.join('.') || '(root)') });

/** Generic client messages; details go to the error log only. */
export const engineError = (reply: FastifyReply, err: unknown, ctx: Record<string, unknown>): Promise<FastifyReply> => {
  const e = err instanceof Error ? err : new Error(String(err));
  if (err instanceof ModelWarmingError) {
    reply.header('Retry-After', String(err.retryAfterSec));
    return handleError(reply, 503, 'The risk model is warming up after a restart; retry in about 30 seconds', 'MODEL_WARMING', null, ctx);
  }
  if (err instanceof EngineInputError) return handleError(reply, 422, e.message.slice(0, 160), 'UNPRICEABLE', e, ctx);
  if (err instanceof InsufficientHistoryError) return handleError(reply, 422, 'Not enough price history for this token', 'INSUFFICIENT_HISTORY', e, ctx);
  if (err instanceof CreditFloorError) return handleError(reply, 503, 'Market data budget exhausted', 'CREDIT_FLOOR', e, ctx);
  if (err instanceof FixtureMissingError) return handleError(reply, 503, 'No recorded data for this request', 'FIXTURE_MISSING', e, ctx);
  if (err instanceof NoRouteError) return handleError(reply, 422, 'No swap route for this token', 'NO_ROUTE', e, ctx);
  if (errorStatus(err) === 404) return handleError(reply, 404, 'Token not found', 'NOT_FOUND', e, ctx);
  return handleError(reply, 502, 'Pricing failed: upstream data unavailable', 'UPSTREAM_ERROR', e, ctx);
};
