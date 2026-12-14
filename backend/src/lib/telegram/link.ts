/**
 * One-click Telegram linking. A signed-in wallet gets a single-use token (128 random bits, base64url, sha256 at rest,
 * 10 min TTL) inside a t.me deep link; the bot receives "/start <token>" in a private chat and links that chat to the
 * wallet. Linking also points the wallet's AlertSub at the chat, so the existing likely-default alerts reach it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { prismaQuery } from '../prisma.ts';
import type { TelegramClient, TgUpdate } from './api.ts';

export const LINK_TOKEN_TTL_MS = 10 * 60_000;
// 16 random bytes in base64url: 22 characters from the deep-link alphabet (A-Z a-z 0-9 _ -, at most 64)
const TOKEN_BYTES = 16;
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const START_RE = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?\s*$/;
const STOP_RE = /^\/stop(?:@[A-Za-z0-9_]+)?\s*$/;

export interface TelegramLinkRow {
  userId: string;
  wallet: string;
  chatId: string;
  linkedAt: Date;
  offerAlerts: boolean;
  offerAlertsSince: Date | null;
}

export interface LinkStore {
  /** Invalidates the user's unused tokens, then stores the new one. */
  createToken: (t: { tokenHash: string; userId: string; wallet: string; expiresAt: Date }) => Promise<void>;
  /** Atomic single use: marks the token used only if it is unused and unexpired. */
  consumeToken: (tokenHash: string, now: Date) => Promise<{ userId: string; wallet: string } | null>;
  /** Stores the link and points the wallet's alert subscription at the chat. */
  saveLink: (l: { userId: string; wallet: string; chatId: string; now: Date }) => Promise<void>;
  getLink: (userId: string) => Promise<TelegramLinkRow | null>;
  /** Removes the link and clears the chat from the user's alert subscriptions; returns the removed link. */
  deleteLink: (userId: string) => Promise<TelegramLinkRow | null>;
  /** /stop from the chat: unlinks every wallet linked to it. */
  deleteLinksForChat: (chatId: string) => Promise<string[]>;
  setOfferAlerts: (userId: string, on: boolean, now: Date) => Promise<TelegramLinkRow | null>;
  offerAlertLinks: () => Promise<TelegramLinkRow[]>;
  wasSent: (chatId: string, key: string) => Promise<boolean>;
  markSent: (chatId: string, key: string) => Promise<void>;
  getOffset: () => Promise<number | null>;
  setOffset: (offset: number) => Promise<void>;
}

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex');

export const shortWallet = (w: string): string => `${w.slice(0, 4)}...${w.slice(-4)}`;

/** Prisma P2021: the 0002_telegram_link migration has not been applied to this database. */
export const isNotMigrated = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'P2021';

export const createLinkToken = async (store: LinkStore, user: { id: string; walletAddress: string }, now = new Date()): Promise<{ token: string; expiresAt: Date }> => {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  const expiresAt = new Date(now.getTime() + LINK_TOKEN_TTL_MS);
  await store.createToken({ tokenHash: hashToken(token), userId: user.id, wallet: user.walletAddress, expiresAt });
  return { token, expiresAt };
};

export const deepLink = (botUsername: string, token: string): string => `https://t.me/${encodeURIComponent(botUsername)}?start=${token}`;

export type UpdateOutcome = 'ignored' | 'linked' | 'invalid_token' | 'not_private' | 'help' | 'stopped';

const HELP = 'Open the Telegram link on Underwriter (Alerts page, after signing in with your wallet) to connect alerts to this chat.';

/** Handles one update from getUpdates; replies in the chat. Never throws for a bad token. */
export const handleUpdate = async (u: TgUpdate, deps: { store: LinkStore; client: TelegramClient; now?: () => Date }): Promise<UpdateOutcome> => {
  const msg = u.message;
  const text = msg?.text?.trim();
  if (!msg || !text) return 'ignored';
  const chatId = String(msg.chat.id);
  const start = START_RE.exec(text);
  const isStop = STOP_RE.test(text);
  if (!start && !isStop) return 'ignored';
  // Alerts name wallets and loans, so they only go to one person's private chat
  if (msg.chat.type !== 'private') return 'not_private';

  if (isStop) {
    const wallets = await deps.store.deleteLinksForChat(chatId);
    await deps.client.sendMessage(chatId, wallets.length ? `Unlinked ${wallets.map(shortWallet).join(', ')}. No more Underwriter alerts here.` : 'No wallet is linked to this chat.');
    return 'stopped';
  }
  const token = start?.[1];
  if (!token) {
    await deps.client.sendMessage(chatId, HELP);
    return 'help';
  }
  const now = (deps.now ?? (() => new Date()))();
  const hit = TOKEN_RE.test(token) ? await deps.store.consumeToken(hashToken(token), now) : null;
  if (!hit) {
    await deps.client.sendMessage(chatId, `This link is invalid, already used or expired (links last 10 minutes). ${HELP}`);
    return 'invalid_token';
  }
  await deps.store.saveLink({ userId: hit.userId, wallet: hit.wallet, chatId, now });
  await deps.client.sendMessage(
    chatId,
    `Linked wallet ${shortWallet(hit.wallet)} to this chat. You will get Underwriter likely-default alerts for its loans; new-offer alerts can be turned on from the Alerts page. Send /stop to unlink.`
  );
  return 'linked';
};

const OFFSET_KEY = 'telegram:updateOffset';

const linkSelect = { userId: true, wallet: true, chatId: true, linkedAt: true, offerAlerts: true, offerAlertsSince: true } as const;

export const prismaLinkStore: LinkStore = {
  createToken: async (t) => {
    await prismaQuery.$transaction([
      prismaQuery.telegramLinkToken.updateMany({ where: { userId: t.userId, usedAt: null }, data: { usedAt: new Date() } }),
      prismaQuery.telegramLinkToken.create({ data: t }),
    ]);
  },
  consumeToken: async (tokenHash, now) => {
    const r = await prismaQuery.telegramLinkToken.updateMany({ where: { tokenHash, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } });
    if (r.count !== 1) return null;
    return prismaQuery.telegramLinkToken.findUnique({ where: { tokenHash }, select: { userId: true, wallet: true } });
  },
  saveLink: async (l) => {
    await prismaQuery.$transaction([
      prismaQuery.telegramLink.upsert({
        where: { userId: l.userId },
        create: { userId: l.userId, wallet: l.wallet, chatId: l.chatId, linkedAt: l.now },
        update: { wallet: l.wallet, chatId: l.chatId, linkedAt: l.now },
      }),
      prismaQuery.alertSub.upsert({
        where: { userId_wallet: { userId: l.userId, wallet: l.wallet } },
        create: { userId: l.userId, wallet: l.wallet, telegram: l.chatId },
        update: { telegram: l.chatId },
        select: { userId: true },
      }),
    ]);
  },
  getLink: (userId) => prismaQuery.telegramLink.findUnique({ where: { userId }, select: linkSelect }),
  deleteLink: async (userId) => {
    const link = await prismaQuery.telegramLink.findUnique({ where: { userId }, select: linkSelect });
    if (!link) return null;
    await prismaQuery.$transaction([
      prismaQuery.telegramLink.delete({ where: { userId } }),
      prismaQuery.alertSub.updateMany({ where: { userId, telegram: link.chatId }, data: { telegram: null } }),
      prismaQuery.telegramLinkToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } }),
    ]);
    return link;
  },
  deleteLinksForChat: async (chatId) => {
    const links = await prismaQuery.telegramLink.findMany({ where: { chatId }, select: { userId: true, wallet: true } });
    if (!links.length) return [];
    await prismaQuery.$transaction([
      prismaQuery.telegramLink.deleteMany({ where: { chatId } }),
      prismaQuery.alertSub.updateMany({ where: { telegram: chatId }, data: { telegram: null } }),
    ]);
    return links.map((l) => l.wallet);
  },
  setOfferAlerts: async (userId, on, now) => {
    const r = await prismaQuery.telegramLink.updateMany({ where: { userId }, data: { offerAlerts: on, offerAlertsSince: on ? now : null } });
    return r.count ? prismaQuery.telegramLink.findUnique({ where: { userId }, select: linkSelect }) : null;
  },
  offerAlertLinks: () => prismaQuery.telegramLink.findMany({ where: { offerAlerts: true }, select: linkSelect, take: 1_000 }),
  wasSent: async (chatId, key) => (await prismaQuery.telegramAlertLog.findUnique({ where: { chatId_key: { chatId, key } }, select: { chatId: true } })) !== null,
  markSent: async (chatId, key) => {
    await prismaQuery.telegramAlertLog.upsert({ where: { chatId_key: { chatId, key } }, create: { chatId, key }, update: {}, select: { chatId: true } });
  },
  getOffset: async () => {
    const row = await prismaQuery.syncState.findUnique({ where: { key: OFFSET_KEY } });
    const v = (row?.value as { offset?: unknown } | null)?.offset;
    return typeof v === 'number' && Number.isInteger(v) ? v : null;
  },
  setOffset: async (offset) => {
    await prismaQuery.syncState.upsert({ where: { key: OFFSET_KEY }, create: { key: OFFSET_KEY, value: { offset } }, update: { value: { offset } } });
  },
};
