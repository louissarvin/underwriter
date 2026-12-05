/**
 * Minimal Telegram Bot API client (core.telegram.org/bots/api): getMe, getUpdates, sendMessage. The bot token is part of
 * the request URL, so URLs are never logged and errors carry only Telegram's description and code.
 */
import { TELEGRAM_BOT_TOKEN } from '../../config/main-config.ts';

const API = 'https://api.telegram.org';
const REQUEST_TIMEOUT_MS = 15_000;
// Per chat: Telegram allows about one message a second; also cap alerts so a busy book cannot flood anyone
const CHAT_MIN_GAP_MS = 1_100;
export const CHAT_MAX_PER_HOUR = 20;

export class TelegramError extends Error {
  constructor(
    readonly code: number | null,
    readonly description: string,
    readonly retryAfterSec: number | null = null
  ) {
    super(`telegram: ${code ?? 'network'} ${description.slice(0, 160)}`);
    this.name = 'TelegramError';
  }
}

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel' | string;
}
export interface TgMessage {
  message_id: number;
  chat: TgChat;
  text?: string;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface TelegramClient {
  enabled: boolean;
  getMe: () => Promise<{ username: string | null }>;
  getUpdates: (offset: number | null, timeoutSec: number, signal?: AbortSignal) => Promise<TgUpdate[]>;
  /** False when the per-chat limit held the message back; throws on Telegram errors. */
  sendMessage: (chatId: string | number, text: string) => Promise<boolean>;
}

export const createTelegramClient = (token: string, fetchImpl: FetchLike = (u, i) => fetch(u, i), now: () => number = Date.now): TelegramClient => {
  const call = async <T>(method: string, body: Record<string, unknown>, timeoutMs = REQUEST_TIMEOUT_MS, signal?: AbortSignal): Promise<T> => {
    if (!token) throw new TelegramError(null, 'TELEGRAM_BOT_TOKEN is not set');
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await fetchImpl(`${API}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      // The fetch error may echo the URL; keep only its name
      throw new TelegramError(null, err instanceof Error ? err.name : 'request failed');
    }
    const json = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } } | null;
    if (!json?.ok) throw new TelegramError(json?.error_code ?? res.status, json?.description ?? 'bad response', json?.parameters?.retry_after ?? null);
    return json.result as T;
  };

  let me: { at: number; username: string | null } | null = null;
  const sent = new Map<string, number[]>();

  return {
    enabled: token.length > 0,
    getMe: async () => {
      // Bot API 10.5: getMe returns BotFullInfo; username is optional there
      if (me && now() - me.at < 3_600_000) return { username: me.username };
      const r = await call<{ username?: string }>('getMe', {});
      me = { at: now(), username: r.username ?? null };
      return { username: me.username };
    },
    getUpdates: (offset, timeoutSec, signal) =>
      call<TgUpdate[]>('getUpdates', { ...(offset !== null ? { offset } : {}), timeout: timeoutSec, allowed_updates: ['message'] }, (timeoutSec + 10) * 1000, signal),
    sendMessage: async (chatId, text) => {
      const key = String(chatId);
      const t = now();
      const recent = (sent.get(key) ?? []).filter((x) => t - x < 3_600_000);
      if (recent.length >= CHAT_MAX_PER_HOUR || (recent.length && t - recent[recent.length - 1] < CHAT_MIN_GAP_MS)) {
        sent.set(key, recent);
        return false;
      }
      await call('sendMessage', { chat_id: chatId, text: text.slice(0, 4000), link_preview_options: { is_disabled: true } });
      recent.push(t);
      sent.set(key, recent);
      if (sent.size > 10_000) for (const [k, v] of sent) if (!v.some((x) => t - x < 3_600_000)) sent.delete(k);
      return true;
    },
  };
};

export const telegram: TelegramClient = createTelegramClient(TELEGRAM_BOT_TOKEN);
