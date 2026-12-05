/**
 * Opt-in "new offer" alerts: a newly posted Offerbook offer on a collateral the wallet has borrowed or lent against,
 * priced generous by Underwriter (lender is paid clearly more than break-even) with a clean live gate. Deduped per chat
 * and offer in TelegramAlertLog, at most MAX_PER_RUN per chat per run, and the client's per-chat hourly cap on top.
 */
import type { LiveGate } from '../market/liveRisk.ts';
import type { TelegramClient } from './api.ts';
import { shortWallet, type LinkStore, type TelegramLinkRow } from './link.ts';

export const OFFER_ALERT_RULE = {
  verdict: 'generous',
  liveGate: 'clean',
  collateral: 'mints the wallet has borrowed or lent against on Offerbook (up to 50)',
  newSince: 'offers created after the alert was turned on, and in the last 24 hours',
} as const;
const MAX_PER_RUN = 3;
const LOOKBACK_MS = 24 * 3600_000;

export interface OfferCandidate {
  offer: string;
  side: 'lend' | 'borrow';
  collateralMint: string;
  symbol: string | null;
  apy: number;
  termDays: number;
  impliedLtv: number | null;
  breakEvenApy: number | null;
  edge: number | null;
  verdict: string | null;
  createdAt: Date | null;
  deepLink: string;
}

export interface OfferAlert {
  chatId: string;
  userId: string;
  offer: string;
  key: string;
  text: string;
}

const pct = (x: number | null, dp = 1): string => (x === null ? 'n/a' : `${(x * 100).toFixed(dp)}%`);

export const offerAlertText = (c: OfferCandidate, wallet: string): string =>
  [
    `Underwriter: new generous ${c.side === 'lend' ? 'lender' : 'borrower'} offer on ${c.symbol ?? shortWallet(c.collateralMint)} (a collateral of ${shortWallet(wallet)})`,
    `${pct(c.apy, 2)} APY for ${c.termDays}d at LTV ${pct(c.impliedLtv)}; Underwriter break-even ${pct(c.breakEvenApy, 2)}, edge ${c.edge === null ? 'n/a' : `+${(c.edge * 100).toFixed(1)} pts`}`,
    'Live collateral check (current only): clean',
    c.deepLink,
    'Underwriter model estimate, not financial advice.',
  ].join('\n');

/** Pure: which alerts to send now, before dedupe and rate limits. */
export const selectOfferAlerts = (
  links: TelegramLinkRow[],
  watched: Map<string, Set<string>>,
  candidates: OfferCandidate[],
  gates: Map<string, LiveGate | null>,
  now: Date
): OfferAlert[] => {
  const out: OfferAlert[] = [];
  const good = candidates.filter((c) => c.verdict === OFFER_ALERT_RULE.verdict && gates.get(c.collateralMint) === OFFER_ALERT_RULE.liveGate && c.createdAt !== null);
  for (const l of links) {
    if (!l.offerAlerts) continue;
    const mints = watched.get(l.wallet);
    if (!mints?.size) continue;
    const since = Math.max(l.offerAlertsSince?.getTime() ?? now.getTime(), now.getTime() - LOOKBACK_MS);
    for (const c of good) {
      if (!mints.has(c.collateralMint) || (c.createdAt as Date).getTime() < since) continue;
      out.push({ chatId: l.chatId, userId: l.userId, offer: c.offer, key: `offer:${c.offer}`, text: offerAlertText(c, l.wallet) });
    }
  }
  return out;
};

export interface OfferAlertDeps {
  store: LinkStore;
  client: TelegramClient;
  /** Collateral mints per wallet (Offerbook loans as lender or borrower). */
  watchedMints: (wallets: string[]) => Promise<Map<string, Set<string>>>;
  /** Scored offers from the cached book. */
  candidates: () => Promise<OfferCandidate[]>;
  /** Live gate per mint; may fetch, bounded by the caller. */
  gates: (mints: string[]) => Promise<Map<string, LiveGate | null>>;
  now?: () => Date;
}

/** One pass: returns how many alerts were sent. */
export const runOfferAlerts = async (deps: OfferAlertDeps): Promise<number> => {
  const links = await deps.store.offerAlertLinks();
  if (!links.length) return 0;
  const watched = await deps.watchedMints([...new Set(links.map((l) => l.wallet))]);
  const allWatched = new Set([...watched.values()].flatMap((s) => [...s]));
  const candidates = (await deps.candidates()).filter((c) => allWatched.has(c.collateralMint) && c.verdict === OFFER_ALERT_RULE.verdict);
  if (!candidates.length) return 0;
  const gates = await deps.gates([...new Set(candidates.map((c) => c.collateralMint))]);
  const alerts = selectOfferAlerts(links, watched, candidates, gates, (deps.now ?? (() => new Date()))());
  const perChat = new Map<string, number>();
  let sent = 0;
  for (const a of alerts) {
    if ((perChat.get(a.chatId) ?? 0) >= MAX_PER_RUN) continue;
    if (await deps.store.wasSent(a.chatId, a.key)) continue;
    if (!(await deps.client.sendMessage(a.chatId, a.text))) continue;
    await deps.store.markSent(a.chatId, a.key);
    perChat.set(a.chatId, (perChat.get(a.chatId) ?? 0) + 1);
    sent++;
  }
  return sent;
};
