/**
 * Telegram bot worker, leader process only. Receives /start <token> and /stop by getUpdates long polling rather than a
 * webhook: polling needs no public HTTPS endpoint (local runs, replay demos and an undeployed API all work), and the Bot
 * API allows one consumer at a time (getUpdates fails while a webhook is set), which the worker lease already gives us.
 * The update offset is persisted in SyncState so a restart neither replays nor skips a /start.
 */
import cron from 'node-cron';
import { TELEGRAM_BOT_TOKEN } from '../config/main-config.ts';
import { inBackground } from '../lib/jupiter/client.ts';
import { getLiveRisk, peekLiveRisk, type LiveGate } from '../lib/market/liveRisk.ts';
import { prismaQuery } from '../lib/prisma.ts';
import { telegram, TelegramError, type TelegramClient, type TgUpdate } from '../lib/telegram/api.ts';
import { handleUpdate, isNotMigrated, prismaLinkStore, type LinkStore } from '../lib/telegram/link.ts';
import { runOfferAlerts, type OfferCandidate } from '../lib/telegram/offerAlerts.ts';
import { getScoredBook } from '../lib/underwriter/book.ts';
import { sleep } from '../utils/miscUtils.ts';
import { isWorkerLeader } from './leader.ts';

const POLL_TIMEOUT_SEC = 30;
const BACKOFF_MAX_MS = 60_000;
// Live gates fetched per offer-alert run for mints no request has warmed; the rest wait for a later run
const MAX_GATE_FETCHES = 5;

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'telegramBot', msg, ...extra, ts: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};
const errMsg = (err: unknown): string => (err instanceof Error ? err.message.slice(0, 200) : 'failed');

export interface PollDeps {
  client: Pick<TelegramClient, 'getUpdates'>;
  store: Pick<LinkStore, 'getOffset' | 'setOffset'>;
  handle: (u: TgUpdate) => Promise<unknown>;
  keepGoing: () => boolean;
  wait: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}

/** Long-poll loop. Offset = last update_id + 1 after every response (Bot API getUpdates notes), saved before the next call. */
export const pollLoop = async (deps: PollDeps): Promise<void> => {
  let offset = await deps.store.getOffset();
  let backoff = 0;
  while (deps.keepGoing()) {
    try {
      const updates = await deps.client.getUpdates(offset, POLL_TIMEOUT_SEC, deps.signal);
      for (const u of updates) {
        try {
          await deps.handle(u);
        } catch (err) {
          log('warn', 'update failed', { updateId: u.update_id, err: errMsg(err) });
        }
        offset = u.update_id + 1;
      }
      if (updates.length) await deps.store.setOffset(offset as number);
      backoff = 0;
    } catch (err) {
      if (!deps.keepGoing()) break;
      // 409: a webhook is set or another process is polling the same bot
      const conflict = err instanceof TelegramError && err.code === 409;
      backoff = conflict ? BACKOFF_MAX_MS : Math.min(BACKOFF_MAX_MS, Math.max(2_000, backoff * 2));
      if (err instanceof TelegramError && err.retryAfterSec) backoff = Math.max(backoff, err.retryAfterSec * 1000);
      log(conflict ? 'error' : 'warn', conflict ? 'getUpdates conflict: webhook set or another poller running' : 'getUpdates failed', { err: errMsg(err), backoffMs: backoff });
      await deps.wait(backoff);
    }
  }
};

const watchedMints = async (wallets: string[]): Promise<Map<string, Set<string>>> => {
  const rows = await prismaQuery.$queryRaw<Array<{ wallet: string; mint: string }>>`
    SELECT w.wallet, l."collateralMint" AS mint
    FROM unnest(${wallets}::text[]) AS w(wallet)
    CROSS JOIN LATERAL (
      SELECT DISTINCT "collateralMint" FROM "ObLoan"
      WHERE ("lender" = w.wallet OR "borrower" = w.wallet) AND "collateralKind" = 'Token' AND "collateralMint" IS NOT NULL
      LIMIT 50
    ) l`;
  const out = new Map<string, Set<string>>();
  for (const r of rows) out.set(r.wallet, (out.get(r.wallet) ?? new Set()).add(r.mint));
  return out;
};

const bookCandidates = async (): Promise<OfferCandidate[]> => {
  const books = await Promise.all((['lend', 'borrow'] as const).map((side) => getScoredBook({ side })));
  const rows = books.flatMap((b) => b.rows).filter((r) => r.status === 'priced' && r.verdict === 'generous');
  if (!rows.length) return [];
  const created = await prismaQuery.obOffer.findMany({ where: { pubkey: { in: rows.map((r) => r.offer) } }, select: { pubkey: true, createdAt: true } });
  const at = new Map(created.map((c) => [c.pubkey, c.createdAt]));
  return rows.map((r) => ({
    offer: r.offer,
    side: r.side,
    collateralMint: r.collateralMint,
    symbol: r.symbol,
    apy: r.apy,
    termDays: r.termDays,
    impliedLtv: r.impliedLtv,
    breakEvenApy: r.breakEvenApy,
    edge: r.edge,
    verdict: r.verdict,
    createdAt: at.get(r.offer) ?? null,
    deepLink: r.deepLink,
  }));
};

const liveGates = async (mints: string[]): Promise<Map<string, LiveGate | null>> => {
  const out = new Map<string, LiveGate | null>();
  const cold: string[] = [];
  for (const m of mints) {
    const hit = peekLiveRisk(m);
    if (hit) out.set(m, hit.gate);
    else cold.push(m);
  }
  if (cold.length) {
    // getLiveRisk checks the credit floor itself
    const fetched = await getLiveRisk(cold.slice(0, MAX_GATE_FETCHES), { maxColdMints: MAX_GATE_FETCHES }).catch(() => ({}) as Record<string, { gate: LiveGate }>);
    for (const m of cold) out.set(m, fetched[m]?.gate ?? null);
  }
  return out;
};

let stopped = true;
let abort: AbortController | null = null;
let offerRunning = false;

export const stopTelegramWorker = (): void => {
  stopped = true;
  abort?.abort();
};

/**
 * Starts polling and the 5-minute offer-alert pass; a no-op without TELEGRAM_BOT_TOKEN. `standalone` skips the worker
 * lease, for a single replay host that runs no other workers.
 */
export const startTelegramWorker = (opts: { standalone?: boolean } = {}): void => {
  if (!TELEGRAM_BOT_TOKEN) {
    log('info', 'TELEGRAM_BOT_TOKEN unset: bot worker not started');
    return;
  }
  if (!stopped) return;
  stopped = false;
  abort = new AbortController();
  const keepGoing = (): boolean => !stopped && (opts.standalone === true || isWorkerLeader());
  void pollLoop({ client: telegram, store: prismaLinkStore, handle: (u) => handleUpdate(u, { store: prismaLinkStore, client: telegram }), keepGoing, wait: sleep, signal: abort.signal })
    .catch((err) => log(isNotMigrated(err) ? 'warn' : 'error', isNotMigrated(err) ? 'telegram tables missing: apply migration 0002_telegram_link' : 'poll loop stopped', { err: errMsg(err) }))
    .finally(() => {
      stopped = true;
    });

  cron.schedule('*/5 * * * *', async () => {
    if (offerRunning || !keepGoing()) return;
    offerRunning = true;
    try {
      const sent = await inBackground(() => runOfferAlerts({ store: prismaLinkStore, client: telegram, watchedMints, candidates: bookCandidates, gates: liveGates }));
      if (sent) log('info', 'offer alerts sent', { sent });
    } catch (err) {
      if (!isNotMigrated(err)) log('warn', 'offer alerts failed', { err: errMsg(err) });
    } finally {
      offerRunning = false;
    }
  });
  log('info', 'telegram bot worker started (long polling)');
};
