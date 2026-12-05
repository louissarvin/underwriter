import { describe, expect, test } from 'bun:test';
import Fastify, { type FastifyRequest, type preHandlerHookHandler } from 'fastify';
import { createTelegramRoutes } from '../../routes/telegramRoutes.ts';
import { pollLoop } from '../../workers/telegramBot.ts';
import { CHAT_MAX_PER_HOUR, createTelegramClient, TelegramError, type TelegramClient, type TgUpdate } from './api.ts';
import { createLinkToken, handleUpdate, hashToken, LINK_TOKEN_TTL_MS, type LinkStore, type TelegramLinkRow } from './link.ts';
import { runOfferAlerts, selectOfferAlerts, type OfferCandidate } from './offerAlerts.ts';

const WALLET = 'CJ1gd8RAMfbrCqEGjU4yJ7K64N3ecAho1PCtuCviCc8W';
const MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const USER = { id: 'user1', walletAddress: WALLET };

/** In-memory LinkStore with the same contract as prismaLinkStore. */
const memStore = (opts: { notMigrated?: boolean } = {}) => {
  const tokens = new Map<string, { userId: string; wallet: string; expiresAt: Date; usedAt: Date | null }>();
  const links = new Map<string, TelegramLinkRow>();
  const subs = new Map<string, string | null>();
  const sentLog = new Set<string>();
  let offset: number | null = null;
  const guard = () => {
    if (opts.notMigrated) throw Object.assign(new Error('table missing'), { code: 'P2021' });
  };
  const store: LinkStore = {
    createToken: async (t) => {
      guard();
      for (const v of tokens.values()) if (v.userId === t.userId && !v.usedAt) v.usedAt = new Date();
      tokens.set(t.tokenHash, { userId: t.userId, wallet: t.wallet, expiresAt: t.expiresAt, usedAt: null });
    },
    consumeToken: async (h, now) => {
      const t = tokens.get(h);
      if (!t || t.usedAt || t.expiresAt <= now) return null;
      t.usedAt = now;
      return { userId: t.userId, wallet: t.wallet };
    },
    saveLink: async (l) => {
      links.set(l.userId, { userId: l.userId, wallet: l.wallet, chatId: l.chatId, linkedAt: l.now, offerAlerts: links.get(l.userId)?.offerAlerts ?? false, offerAlertsSince: null });
      subs.set(`${l.userId}:${l.wallet}`, l.chatId);
    },
    getLink: async (u) => (guard(), links.get(u) ?? null),
    deleteLink: async (u) => {
      const l = links.get(u) ?? null;
      links.delete(u);
      if (l) subs.set(`${u}:${l.wallet}`, null);
      return l;
    },
    deleteLinksForChat: async (c) => {
      const hit = [...links.values()].filter((l) => l.chatId === c);
      for (const l of hit) links.delete(l.userId);
      return hit.map((l) => l.wallet);
    },
    setOfferAlerts: async (u, on, now) => {
      const l = links.get(u);
      if (!l) return null;
      Object.assign(l, { offerAlerts: on, offerAlertsSince: on ? now : null });
      return l;
    },
    offerAlertLinks: async () => [...links.values()].filter((l) => l.offerAlerts),
    wasSent: async (c, k) => sentLog.has(`${c}|${k}`),
    markSent: async (c, k) => void sentLog.add(`${c}|${k}`),
    getOffset: async () => offset,
    setOffset: async (o) => void (offset = o),
  };
  return { store, tokens, links, subs, sentLog, offset: () => offset };
};

/** Fake Bot API client: records messages, no network. */
const fakeClient = (enabled = true, username: string | null = 'underwriter_test_bot') => {
  const sent: { chatId: string; text: string }[] = [];
  const client: TelegramClient = {
    enabled,
    getMe: async () => ({ username }),
    getUpdates: async () => [],
    sendMessage: async (chatId, text) => (sent.push({ chatId: String(chatId), text }), true),
  };
  return { client, sent };
};

const startUpdate = (text: string, chat: { id: number; type: string } = { id: 4242, type: 'private' }, id = 1): TgUpdate => ({ update_id: id, message: { message_id: id, chat, text } });

describe('link tokens', () => {
  test('128-bit base64url token, only its sha256 stored, 10 min TTL, a new token voids the old one', async () => {
    const m = memStore();
    const now = new Date('2026-12-10T12:00:00Z');
    const a = await createLinkToken(m.store, USER, now);
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(m.tokens.has(a.token)).toBe(false);
    expect(m.tokens.get(hashToken(a.token))?.expiresAt.getTime()).toBe(now.getTime() + LINK_TOKEN_TTL_MS);
    const b = await createLinkToken(m.store, USER, now);
    expect(m.tokens.get(hashToken(a.token))?.usedAt).not.toBeNull();
    expect(m.tokens.get(hashToken(b.token))?.usedAt).toBeNull();
  });
});

describe('/start handling', () => {
  test('a valid token links the private chat once and confirms the shortened wallet', async () => {
    const m = memStore();
    const { client, sent } = fakeClient();
    const { token } = await createLinkToken(m.store, USER);
    expect(await handleUpdate(startUpdate(`/start ${token}`), { store: m.store, client })).toBe('linked');
    expect(m.links.get('user1')?.chatId).toBe('4242');
    expect(m.subs.get(`user1:${WALLET}`)).toBe('4242');
    expect(sent[0].text).toContain('CJ1g...Cc8W');
    expect(sent[0].text).not.toContain(WALLET);
    // Single use
    expect(await handleUpdate(startUpdate(`/start ${token}`, undefined, 2), { store: m.store, client })).toBe('invalid_token');
  });

  test('expired, malformed and group-chat starts never link', async () => {
    const m = memStore();
    const { client, sent } = fakeClient();
    const { token } = await createLinkToken(m.store, USER, new Date('2026-12-10T12:00:00Z'));
    const late = () => new Date('2026-12-10T12:10:01Z');
    expect(await handleUpdate(startUpdate(`/start ${token}`), { store: m.store, client, now: late })).toBe('invalid_token');
    expect(await handleUpdate(startUpdate('/start not-a-token!!'), { store: m.store, client })).toBe('invalid_token');
    const { token: t2 } = await createLinkToken(m.store, USER);
    expect(await handleUpdate(startUpdate(`/start@underwriter_test_bot ${t2}`, { id: -100, type: 'supergroup' }), { store: m.store, client })).toBe('not_private');
    expect(m.links.size).toBe(0);
    // The group attempt did not burn the token
    expect(await handleUpdate(startUpdate(`/start@underwriter_test_bot ${t2}`), { store: m.store, client })).toBe('linked');
    expect(sent.some((s) => s.chatId === '-100')).toBe(false);
  });

  test('bare /start explains, /stop unlinks, other text is ignored', async () => {
    const m = memStore();
    const { client, sent } = fakeClient();
    expect(await handleUpdate(startUpdate('/start'), { store: m.store, client })).toBe('help');
    expect(await handleUpdate(startUpdate('hello'), { store: m.store, client })).toBe('ignored');
    const { token } = await createLinkToken(m.store, USER);
    await handleUpdate(startUpdate(`/start ${token}`), { store: m.store, client });
    expect(await handleUpdate(startUpdate('/stop'), { store: m.store, client })).toBe('stopped');
    expect(m.links.size).toBe(0);
    expect(sent.at(-1)?.text).toContain('Unlinked CJ1g...Cc8W');
  });
});

describe('getUpdates polling', () => {
  test('offset is last update_id + 1 after each batch and survives a restart', async () => {
    const m = memStore();
    const batches: TgUpdate[][] = [[startUpdate('a', undefined, 10), startUpdate('b', undefined, 11)], [startUpdate('c', undefined, 12)]];
    const seenOffsets: (number | null)[] = [];
    const handled: number[] = [];
    let calls = 0;
    await pollLoop({
      client: { getUpdates: async (offset) => (seenOffsets.push(offset), batches.shift() ?? []) },
      store: m.store,
      handle: async (u) => void handled.push(u.update_id),
      keepGoing: () => calls++ < 3,
      wait: async () => undefined,
    });
    expect(handled).toEqual([10, 11, 12]);
    expect(seenOffsets).toEqual([null, 12, 13]);
    expect(m.offset()).toBe(13);
  });

  test('errors back off, a 409 conflict waits the maximum, and a failing update does not stall the queue', async () => {
    const m = memStore();
    const waits: number[] = [];
    let n = 0;
    const handled: number[] = [];
    await pollLoop({
      client: {
        getUpdates: async () => {
          n++;
          if (n === 1) throw new TelegramError(502, 'Bad Gateway');
          if (n === 2) throw new TelegramError(409, 'Conflict: terminated by other getUpdates request');
          return [startUpdate('x', undefined, 5), startUpdate('y', undefined, 6)];
        },
      },
      store: m.store,
      handle: async (u) => {
        if (u.update_id === 5) throw new Error('boom');
        handled.push(u.update_id);
      },
      keepGoing: () => n < 3,
      wait: async (ms) => void waits.push(ms),
    });
    expect(waits).toEqual([2_000, 60_000]);
    expect(handled).toEqual([6]);
    expect(m.offset()).toBe(7);
  });
});

describe('Telegram client', () => {
  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { status: 200 });

  test('getMe is cached, per-chat spacing and hourly cap hold messages back, errors never carry the token', async () => {
    let t = 1_000_000;
    const urls: string[] = [];
    const c = createTelegramClient('123:SECRET', async (url) => (urls.push(url), url.endsWith('/getMe') ? ok({ username: 'bot' }) : ok({ message_id: 1 })), () => t);
    expect(await c.getMe()).toEqual({ username: 'bot' });
    await c.getMe();
    expect(urls.filter((u) => u.endsWith('/getMe')).length).toBe(1);
    expect(await c.sendMessage(1, 'a')).toBe(true);
    expect(await c.sendMessage(1, 'b')).toBe(false);
    for (let i = 0; i < CHAT_MAX_PER_HOUR + 5; i++) {
      t += 2_000;
      await c.sendMessage(1, 'x');
    }
    expect(urls.filter((u) => u.endsWith('/sendMessage')).length).toBe(CHAT_MAX_PER_HOUR);
    const bad = createTelegramClient('123:SECRET', async () => new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), { status: 403 }));
    const err = await bad.sendMessage(7, 'x').catch((e) => e);
    expect(err).toBeInstanceOf(TelegramError);
    expect(String(err.message)).not.toContain('SECRET');
    const net = createTelegramClient('123:SECRET', async () => Promise.reject(new TypeError('fetch failed https://api.telegram.org/bot123:SECRET/getMe')));
    expect(String((await net.getMe().catch((e) => e)).message)).not.toContain('SECRET');
  });

  test('without a token nothing is sent', async () => {
    const c = createTelegramClient('', async () => {
      throw new Error('must not fetch');
    });
    expect(c.enabled).toBe(false);
    await expect(c.getMe()).rejects.toThrow('TELEGRAM_BOT_TOKEN is not set');
  });
});

describe('offer alerts', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  const cand = (offer: string, over: Partial<OfferCandidate> = {}): OfferCandidate => ({
    offer, side: 'borrow', collateralMint: MINT, symbol: 'JUP', apy: 0.38, termDays: 3, impliedLtv: 0.45, breakEvenApy: 0.049, edge: 0.331, verdict: 'generous',
    createdAt: new Date('2026-12-10T11:30:00Z'), deepLink: 'https://offerbook.jup.ag', ...over,
  });
  const link = (over: Partial<TelegramLinkRow> = {}): TelegramLinkRow => ({ userId: 'user1', wallet: WALLET, chatId: '4242', linkedAt: now, offerAlerts: true, offerAlertsSince: new Date('2026-12-10T11:00:00Z'), ...over });
  const watched = new Map([[WALLET, new Set([MINT])]]);
  const clean = new Map([[MINT, 'clean' as const]]);

  test('only generous, clean, watched, newer than the opt-in', () => {
    const picks = selectOfferAlerts(
      [link(), link({ userId: 'u2', chatId: '9', offerAlerts: false })],
      watched,
      [cand('A'), cand('B', { verdict: 'fair' }), cand('C', { createdAt: new Date('2026-12-10T10:00:00Z') }), cand('D', { collateralMint: 'Other111111111111111111111111111111111111111' })],
      clean,
      now
    );
    expect(picks.map((p) => p.offer)).toEqual(['A']);
    expect(selectOfferAlerts([link()], watched, [cand('A')], new Map([[MINT, 'caution' as const]]), now)).toEqual([]);
    expect(picks[0].text).toContain('+33.1 pts');
    expect(picks[0].text).not.toMatch(/—/);
  });

  test('deduped across runs and capped per chat per run', async () => {
    const m = memStore();
    await m.store.saveLink({ userId: 'user1', wallet: WALLET, chatId: '4242', now });
    await m.store.setOfferAlerts('user1', true, new Date('2026-12-10T11:00:00Z'));
    const { client, sent } = fakeClient();
    const deps = {
      store: m.store,
      client,
      watchedMints: async () => watched,
      candidates: async () => ['A', 'B', 'C', 'D', 'E'].map((o) => cand(o)),
      gates: async () => clean,
      now: () => now,
    };
    expect(await runOfferAlerts(deps)).toBe(3);
    expect(await runOfferAlerts(deps)).toBe(2);
    expect(await runOfferAlerts(deps)).toBe(0);
    expect(sent.map((s) => s.chatId)).toEqual(['4242', '4242', '4242', '4242', '4242']);
  });
});

describe('/watch telegram routes', () => {
  const build = (store: LinkStore, client: TelegramClient) => {
    const app = Fastify();
    const auth: preHandlerHookHandler = async (request: FastifyRequest) => {
      request.user = { id: USER.id, walletAddress: WALLET, nonce: null, lastSignIn: null, createdAt: new Date(), updatedAt: new Date() };
    };
    app.register(createTelegramRoutes({ store, client, auth }), { prefix: '/watch' });
    return app;
  };
  const ip = (n: number) => `10.200.0.${n}`;

  test('without a bot token: /watch/me says unavailable and linking is a 503', async () => {
    const app = build(memStore().store, fakeClient(false).client);
    const me = (await app.inject({ method: 'GET', url: '/watch/me', remoteAddress: ip(1) })).json().data;
    expect(me.telegram).toMatchObject({ available: false, linked: false });
    expect(me.telegram.reason).toContain('TELEGRAM_BOT_TOKEN');
    expect(me.alerts.likelyDefault.enabled).toBe(false);
    const link = await app.inject({ method: 'POST', url: '/watch/telegram/link', remoteAddress: ip(1) });
    expect(link.statusCode).toBe(503);
    expect(link.json().error.code).toBe('TELEGRAM_UNAVAILABLE');
    await app.close();
  });

  test('link, status, opt-in and unlink', async () => {
    const m = memStore();
    const { client, sent } = fakeClient();
    const app = build(m.store, client);
    const r = (await app.inject({ method: 'POST', url: '/watch/telegram/link', remoteAddress: ip(2) })).json().data;
    expect(r.url).toMatch(/^https:\/\/t\.me\/underwriter_test_bot\?start=[A-Za-z0-9_-]{22}$/);
    expect(r.expiresInSec).toBe(600);
    const patchBefore = await app.inject({ method: 'PATCH', url: '/watch/me', payload: { offerAlerts: true }, remoteAddress: ip(2) });
    expect(patchBefore.statusCode).toBe(409);
    await handleUpdate(startUpdate(`/start ${r.url.split('start=')[1]}`), { store: m.store, client });
    const patch = await app.inject({ method: 'PATCH', url: '/watch/me', payload: { offerAlerts: true }, remoteAddress: ip(2) });
    expect(patch.json().data.offerAlerts).toBe(true);
    expect((await app.inject({ method: 'PATCH', url: '/watch/me', payload: { offerAlerts: 'yes' }, remoteAddress: ip(2) })).statusCode).toBe(400);
    const me = (await app.inject({ method: 'GET', url: '/watch/me', remoteAddress: ip(2) })).json().data;
    expect(me.telegram).toMatchObject({ available: true, linked: true, botUsername: 'underwriter_test_bot' });
    expect(me.alerts.offerAlerts.enabled).toBe(true);
    const del = await app.inject({ method: 'DELETE', url: '/watch/telegram', remoteAddress: ip(2) });
    expect(del.json().data.unlinked).toBe(true);
    expect(sent.at(-1)?.text).toContain('unlinked');
    expect(m.subs.get(`user1:${WALLET}`)).toBeNull();
    await app.close();
  });

  test('before migration 0002: /watch/me reports it, linking is a 503 TELEGRAM_NOT_MIGRATED', async () => {
    const app = build(memStore({ notMigrated: true }).store, fakeClient().client);
    const me = (await app.inject({ method: 'GET', url: '/watch/me', remoteAddress: ip(3) })).json().data;
    expect(me.telegram.available).toBe(false);
    expect(me.telegram.reason).toContain('0002_telegram_link');
    const link = await app.inject({ method: 'POST', url: '/watch/telegram/link', remoteAddress: ip(3) });
    expect(link.json().error.code).toBe('TELEGRAM_NOT_MIGRATED');
    await app.close();
  });
});
