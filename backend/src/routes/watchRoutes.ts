import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { TELEGRAM_BOT_TOKEN } from '../config/main-config.ts';
import { CreditFloorError } from '../lib/coingecko/client.ts';
import { ACTIVE_LOAN_DEFINITIONS } from '../lib/offerbook/definitions.ts';
import { prismaQuery } from '../lib/prisma.ts';
import { engineError, invalid, ok } from '../lib/underwriter/http.ts';
import { MODEL_LABEL } from '../lib/underwriter/engine.ts';
import { setsRawTelegram, SubscribeBody, TELEGRAM_LINK_REQUIRED, WalletParams } from '../lib/underwriter/validation.ts';
import { ensureSnapshot, LIKELY_DEFAULT_HEALTH, LIKELY_DEFAULT_HOURS, summarize, walletHealth } from '../lib/underwriter/watch.ts';
import { authMiddleware } from '../middlewares/authMiddleware.ts';
import { handleDatabaseError, handleError, handleForbiddenError } from '../utils/errorHandler.ts';
import { createRateLimiter } from '../utils/rateLimit.ts';

const readLimit = createRateLimiter(30, 60_000);
const subLimit = createRateLimiter(10, 60_000);

const RULE = `likely default = health < ${LIKELY_DEFAULT_HEALTH} within ${LIKELY_DEFAULT_HOURS}h of maturity (or overdue)`;
const NOTE = 'Prices: Coingecko on-chain simple price (GeckoTerminal), refreshed every minute. PD is an Underwriter model estimate, not financial advice.';

/** Loan watch. Register with prefix /watch. */
export const watchRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/loans/:wallet', { preHandler: readLimit.preHandler }, async (request: FastifyRequest, reply: FastifyReply) => {
    const p = WalletParams.safeParse(request.params);
    if (!p.success) return invalid(reply, p.error);
    try {
      const r = await walletHealth(p.data.wallet);
      return ok(reply, { wallet: p.data.wallet, ...r, rule: RULE, label: MODEL_LABEL, note: NOTE });
    } catch (err) {
      return engineError(reply, err, { route: 'watch/loans' });
    }
  });

  app.get('/summary', { preHandler: readLimit.preHandler }, async (_request: FastifyRequest, reply: FastifyReply) => {
    let s;
    try {
      s = await ensureSnapshot();
    } catch (err) {
      if (err instanceof CreditFloorError) return engineError(reply, err, { route: 'watch/summary' });
      return handleError(reply, 503, 'Loan watch has not run yet', 'WATCH_NOT_READY', err instanceof Error ? err : new Error(String(err)));
    }
    return ok(reply, { ...summarize(s), updatedAt: new Date(s.at).toISOString(), definitions: { activeLoans: ACTIVE_LOAN_DEFINITIONS.watch }, rule: RULE, label: MODEL_LABEL, note: NOTE });
  });

  // Before auth: the refusal depends only on the body, and callers learn where to go even without a token
  const refuseRawTelegram = async (request: FastifyRequest, reply: FastifyReply) => {
    if (setsRawTelegram(request.body)) return handleError(reply, 400, TELEGRAM_LINK_REQUIRED, 'TELEGRAM_LINK_REQUIRED');
  };

  app.post('/subscribe', { preHandler: [subLimit.preHandler, refuseRawTelegram, authMiddleware] }, async (request: FastifyRequest, reply: FastifyReply) => {
    const b = SubscribeBody.safeParse(request.body);
    if (!b.success) return invalid(reply, b.error);
    const user = request.user;
    if (!user) return handleError(reply, 401, 'User not authenticated', 'USER_NOT_AUTHENTICATED');
    // Only the signed-in wallet can subscribe itself
    if (b.data.wallet !== user.walletAddress) return handleForbiddenError(reply, 'You can only subscribe your own wallet');
    try {
      const sub = await prismaQuery.alertSub.upsert({
        where: { userId_wallet: { userId: user.id, wallet: b.data.wallet } },
        // The chat comes only from the link flow, so subscribing never sets or clears it
        create: { userId: user.id, wallet: b.data.wallet },
        update: {},
        select: { wallet: true, telegram: true },
      });
      return ok(reply, { wallet: sub.wallet, telegram: sub.telegram, alertsEnabled: TELEGRAM_BOT_TOKEN.length > 0 && sub.telegram !== null, rule: RULE });
    } catch (err) {
      return handleDatabaseError(reply, 'save alert subscription', err as Error);
    }
  });

  done();
};
