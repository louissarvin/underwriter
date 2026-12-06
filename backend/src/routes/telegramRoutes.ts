import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import { CHAT_MAX_PER_HOUR, telegram, type TelegramClient } from '../lib/telegram/api.ts';
import { createLinkToken, deepLink, isNotMigrated, LINK_TOKEN_TTL_MS, prismaLinkStore, type LinkStore } from '../lib/telegram/link.ts';
import { OFFER_ALERT_RULE } from '../lib/telegram/offerAlerts.ts';
import { LIKELY_DEFAULT_HEALTH, LIKELY_DEFAULT_HOURS } from '../lib/underwriter/watch.ts';
import { authMiddleware } from '../middlewares/authMiddleware.ts';
import { handleError } from '../utils/errorHandler.ts';
import { createRateLimiter } from '../utils/rateLimit.ts';

const linkLimit = createRateLimiter(5, 60_000);
const meLimit = createRateLimiter(30, 60_000);

const PatchMe = z.object({ offerAlerts: z.boolean() }).strict();

const UNAVAILABLE = 'Telegram alerts are not configured on this server (TELEGRAM_BOT_TOKEN unset)';
const NOT_MIGRATED = 'Telegram linking needs database migration 0002_telegram_link';

export interface TelegramRouteDeps {
  store: LinkStore;
  client: TelegramClient;
  auth: preHandlerHookHandler;
}

const ok = (reply: FastifyReply, data: unknown) => reply.code(200).send({ success: true, error: null, data });

const fail = (reply: FastifyReply, err: unknown, code: string, message: string) =>
  isNotMigrated(err)
    ? handleError(reply, 503, NOT_MIGRATED, 'TELEGRAM_NOT_MIGRATED')
    : handleError(reply, 503, message, code, err instanceof Error ? err : new Error(String(err)));

/**
 * Signed-in Telegram linking under /watch:
 * POST /watch/telegram/link -> { url, botUsername, expiresAt } one-click t.me deep link (single use, 10 min)
 * GET /watch/me -> link status, alert opt-ins and thresholds (works with alerts unavailable)
 * PATCH /watch/me { offerAlerts } -> toggle new-offer alerts (needs a linked chat)
 * DELETE /watch/telegram -> unlink the chat
 */
export const createTelegramRoutes =
  (deps: TelegramRouteDeps): FastifyPluginCallback =>
  (app: FastifyInstance, _opts, done) => {
    app.post('/telegram/link', { preHandler: [linkLimit.preHandler, deps.auth] }, async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!user) return handleError(reply, 401, 'User not authenticated', 'USER_NOT_AUTHENTICATED');
      if (!deps.client.enabled) return handleError(reply, 503, UNAVAILABLE, 'TELEGRAM_UNAVAILABLE');
      let botUsername: string | null;
      try {
        botUsername = (await deps.client.getMe()).username;
      } catch (err) {
        return handleError(reply, 503, 'Telegram is unreachable, try again shortly', 'TELEGRAM_UNREACHABLE', err instanceof Error ? err : new Error(String(err)));
      }
      if (!botUsername) return handleError(reply, 503, 'The Telegram bot has no username', 'TELEGRAM_UNAVAILABLE');
      try {
        const { token, expiresAt } = await createLinkToken(deps.store, user);
        return ok(reply, { url: deepLink(botUsername, token), botUsername, expiresAt: expiresAt.toISOString(), expiresInSec: LINK_TOKEN_TTL_MS / 1000 });
      } catch (err) {
        return fail(reply, err, 'TELEGRAM_LINK_FAILED', 'Could not create a Telegram link');
      }
    });

    app.get('/me', { preHandler: [meLimit.preHandler, deps.auth] }, async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!user) return handleError(reply, 401, 'User not authenticated', 'USER_NOT_AUTHENTICATED');
      let reason: string | null = deps.client.enabled ? null : UNAVAILABLE;
      let botUsername: string | null = null;
      if (deps.client.enabled) botUsername = await deps.client.getMe().then((m) => m.username, () => ((reason = 'Telegram is unreachable right now'), null));
      let link = null;
      let migrated = true;
      try {
        link = await deps.store.getLink(user.id);
      } catch (err) {
        if (!isNotMigrated(err)) return fail(reply, err, 'WATCH_ME_FAILED', 'Could not read alert settings');
        migrated = false;
        reason ??= NOT_MIGRATED;
      }
      return ok(reply, {
        wallet: user.walletAddress,
        telegram: {
          available: deps.client.enabled && migrated && reason === null,
          reason,
          botUsername,
          linked: !!link,
          linkedAt: link?.linkedAt.toISOString() ?? null,
        },
        alerts: {
          likelyDefault: { enabled: !!link && deps.client.enabled, rule: `health < ${LIKELY_DEFAULT_HEALTH} within ${LIKELY_DEFAULT_HOURS}h of maturity (or overdue)` },
          offerAlerts: { enabled: !!link?.offerAlerts && deps.client.enabled, since: link?.offerAlertsSince?.toISOString() ?? null, rule: OFFER_ALERT_RULE },
        },
        thresholds: {
          likelyDefaultHealth: LIKELY_DEFAULT_HEALTH,
          likelyDefaultHours: LIKELY_DEFAULT_HOURS,
          offerVerdict: OFFER_ALERT_RULE.verdict,
          offerLiveGate: OFFER_ALERT_RULE.liveGate,
          maxMessagesPerHour: CHAT_MAX_PER_HOUR,
        },
      });
    });

    app.patch('/me', { preHandler: [meLimit.preHandler, deps.auth] }, async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!user) return handleError(reply, 401, 'User not authenticated', 'USER_NOT_AUTHENTICATED');
      const b = PatchMe.safeParse(request.body);
      if (!b.success) return handleError(reply, 400, 'Invalid request parameters', 'VALIDATION_ERROR');
      if (!deps.client.enabled) return handleError(reply, 503, UNAVAILABLE, 'TELEGRAM_UNAVAILABLE');
      try {
        const link = await deps.store.setOfferAlerts(user.id, b.data.offerAlerts, new Date());
        if (!link) return handleError(reply, 409, 'Link a Telegram chat first', 'TELEGRAM_NOT_LINKED');
        return ok(reply, { offerAlerts: link.offerAlerts, since: link.offerAlertsSince?.toISOString() ?? null });
      } catch (err) {
        return fail(reply, err, 'WATCH_ME_FAILED', 'Could not update alert settings');
      }
    });

    app.delete('/telegram', { preHandler: [meLimit.preHandler, deps.auth] }, async (request: FastifyRequest, reply: FastifyReply) => {
      const user = request.user;
      if (!user) return handleError(reply, 401, 'User not authenticated', 'USER_NOT_AUTHENTICATED');
      try {
        const removed = await deps.store.deleteLink(user.id);
        // Best effort: tell the chat it was unlinked; the unlink itself already succeeded
        if (removed && deps.client.enabled) await deps.client.sendMessage(removed.chatId, 'This chat was unlinked from Underwriter. No more alerts here.').catch(() => false);
        return ok(reply, { unlinked: !!removed });
      } catch (err) {
        return fail(reply, err, 'TELEGRAM_UNLINK_FAILED', 'Could not unlink Telegram');
      }
    });

    done();
  };

export const telegramRoutes = createTelegramRoutes({ store: prismaLinkStore, client: telegram, auth: authMiddleware as preHandlerHookHandler });
