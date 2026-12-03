import type { FastifyReply, FastifyRequest } from 'fastify';
import { coldGuard, type ColdGuard, type ColdRequest } from '../lib/coingecko/budget.ts';
import { handleError } from '../utils/errorHandler.ts';
import { optionalUserId } from './authMiddleware.ts';

/**
 * Runs the cold-spend guard for one upstream build. Returns true after sending the refusal.
 * A boolean, not the reply: FastifyReply is thenable, so awaiting it yields undefined and the handler would run on.
 */
export const guardCold = async (
  request: FastifyRequest,
  reply: FastifyReply,
  req: Omit<ColdRequest, 'userId'>,
  guard: ColdGuard = coldGuard
): Promise<boolean> => {
  const denial = await guard.admit({ ...req, userId: optionalUserId(request) });
  if (!denial) return false;
  if (denial.retryAfterSec) reply.header('Retry-After', String(denial.retryAfterSec));
  void handleError(reply, denial.status, denial.message, denial.code, null, { mint: req.mint, key: req.key });
  return true;
};
