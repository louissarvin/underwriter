/**
 * Single Offerbook offer reads for the read-only judge paths (Blink GET, /offer/:id, /book). A failed mainnet read
 * falls back to the committed snapshot, always labelled source 'snapshot' with its asOf, never passed off as live.
 * Writes and attestations never use this fallback.
 */
import { fetchEncodedAccount, type Address } from '@solana/kit';
import { nowDate, nowSec } from '../clock.ts';
import { logger } from '../../utils/logger.ts';
import { OFFERBOOK_PROGRAM_ID } from '../../utils/solanaUtils.ts';
import { decodeOffer, type Asset, type DecodedOffer } from './layout.ts';
import { offerTakeUrl } from './links.ts';
import { getRpc } from './rpc.ts';
import { isReplay, replaySnapshot, type LoadedSnapshot } from './snapshot.ts';
import type { OpenOfferView } from './stats.ts';

export const OFFER_RPC_TIMEOUT_MS = 4_000;

export interface DataSource {
  /** rpc: mainnet read (or the synced DB). snapshot: committed offline snapshot. */
  source: 'rpc' | 'snapshot';
  /** Chain time the data reflects. */
  asOf: string | null;
  /** True when the live read failed and the snapshot stood in. */
  fallback: boolean;
  reason: string | null;
}

export type OfferRead =
  | { kind: 'found'; offer: DecodedOffer; source: DataSource }
  | { kind: 'not_offer'; source: DataSource }
  | { kind: 'unavailable'; reason: string };

interface RawOfferAccount {
  exists: boolean;
  programAddress?: string;
  data?: Uint8Array;
}

export interface OfferReadDeps {
  replay: boolean;
  fetchLive: (offerId: string, signal: AbortSignal) => Promise<RawOfferAccount>;
  snapshot: () => LoadedSnapshot;
  timeoutMs: number;
}

const defaultDeps: OfferReadDeps = {
  replay: isReplay(),
  fetchLive: async (offerId, abortSignal) => {
    const acc = await fetchEncodedAccount(getRpc(), offerId as Address, { abortSignal });
    return acc.exists ? { exists: true, programAddress: acc.programAddress, data: acc.data } : { exists: false };
  },
  snapshot: replaySnapshot,
  timeoutMs: OFFER_RPC_TIMEOUT_MS,
};

const SNAPSHOT_REPLAY_REASON = 'FIXTURES=1: offers are read from the recorded snapshot';
export const SNAPSHOT_FALLBACK_REASON = 'Live Solana read failed; served from the offline snapshot, not live chain state';

const indexes = new WeakMap<LoadedSnapshot, Map<string, Uint8Array>>();
const snapshotOfferData = (snap: LoadedSnapshot, offerId: string): Uint8Array | undefined => {
  let idx = indexes.get(snap);
  if (!idx) {
    idx = new Map(snap.accounts.Offer.map((a) => [a.pubkey, a.data]));
    indexes.set(snap, idx);
  }
  return idx.get(offerId);
};

export const snapshotSource = (snap: LoadedSnapshot, fallback: boolean): DataSource => ({
  source: 'snapshot',
  asOf: new Date(snap.asOfSec * 1000).toISOString(),
  fallback,
  reason: fallback ? SNAPSHOT_FALLBACK_REASON : SNAPSHOT_REPLAY_REASON,
});

const fromSnapshot = (deps: OfferReadDeps, offerId: string, fallback: boolean): OfferRead | null => {
  const snap = deps.snapshot();
  const data = snapshotOfferData(snap, offerId);
  const source = snapshotSource(snap, fallback);
  if (!data) return fallback ? null : { kind: 'not_offer', source };
  return { kind: 'found', offer: decodeOffer(offerId, data), source };
};

/** One offer account: mainnet first (bounded), the snapshot if that read fails. Replay mode reads the snapshot only. */
export const readOffer = async (offerId: string, deps: OfferReadDeps = defaultDeps): Promise<OfferRead> => {
  if (deps.replay) {
    try {
      return fromSnapshot(deps, offerId, false) ?? { kind: 'unavailable', reason: 'Offer snapshot unreadable' };
    } catch (err) {
      logger.error({ err, offerId }, 'offer read: snapshot unreadable in replay');
      return { kind: 'unavailable', reason: 'Offer snapshot unreadable' };
    }
  }
  let acc: RawOfferAccount;
  try {
    acc = await deps.fetchLive(offerId, AbortSignal.timeout(deps.timeoutMs));
  } catch (err) {
    logger.warn({ err, offerId }, 'offer read: mainnet read failed, trying the snapshot');
    try {
      const snap = fromSnapshot(deps, offerId, true);
      if (snap) return snap;
      return { kind: 'unavailable', reason: 'Live Solana read failed and the offer is not in the offline snapshot' };
    } catch (snapErr) {
      logger.error({ err: snapErr, offerId }, 'offer read: snapshot fallback failed');
      return { kind: 'unavailable', reason: 'Live Solana read failed and the offline snapshot is unreadable' };
    }
  }
  const source: DataSource = { source: 'rpc', asOf: nowDate().toISOString(), fallback: false, reason: null };
  if (!acc.exists || acc.programAddress !== OFFERBOOK_PROGRAM_ID || !acc.data) return { kind: 'not_offer', source };
  try {
    return { kind: 'found', offer: decodeOffer(offerId, acc.data), source };
  } catch {
    return { kind: 'not_offer', source };
  }
};

export const isOpenStatus = (o: Pick<DecodedOffer, 'status'>): boolean => o.status === 'Active' || o.status === 'PartiallyFilled';

/** JSON-safe offer: bigints as decimal strings, unix times as ISO. */
export interface OfferJson {
  pubkey: string;
  creator: string;
  /** lend = lender offer (Principal side), borrow = borrower offer (Collateral side). */
  side: 'lend' | 'borrow';
  status: DecodedOffer['status'];
  /** Active or partially filled and not expired on the data clock. */
  open: boolean;
  principal: Asset;
  collateral: Asset;
  principalAmount: string;
  remainingPrincipal: string;
  collateralAmount: string;
  remainingCollateral: string;
  apyBps: number;
  durationS: number;
  termDays: number;
  createdAt: string;
  expiredAt: string;
  updatedAt: string;
  minFillAmount: string;
  fillCounter: string;
  allowPartialFill: boolean;
  allowExtend: boolean;
  whitelistedTaker: string | null;
  counteredOffer: string | null;
  filter: DecodedOffer['filter'];
}

const iso = (unix: number): string => new Date(unix * 1000).toISOString();

export const offerJson = (o: DecodedOffer): OfferJson => ({
  pubkey: o.pubkey,
  creator: o.creator,
  side: o.side === 'Principal' ? 'lend' : 'borrow',
  status: o.status,
  open: isOpenStatus(o) && o.expiredAt > nowSec(),
  principal: o.principal,
  collateral: o.collateral,
  principalAmount: o.principalAmount.toString(),
  remainingPrincipal: o.remainingPrincipal.toString(),
  collateralAmount: o.collateralAmount.toString(),
  remainingCollateral: o.remainingCollateral.toString(),
  apyBps: o.apyBps,
  durationS: o.durationS,
  termDays: o.durationS / 86_400,
  createdAt: iso(o.createdAt),
  expiredAt: iso(o.expiredAt),
  updatedAt: iso(o.updatedAt),
  minFillAmount: o.minFillAmount.toString(),
  fillCounter: o.fillCounter.toString(),
  allowPartialFill: o.allowPartialFill,
  allowExtend: o.allowExtend,
  whitelistedTaker: o.whitelistedTaker,
  counteredOffer: o.counteredOffer,
  filter: o.filter,
});

/** NFTs are single units, so decimals are 0; None has none. Mirrors the sync's decimals rule. */
const assetDecimals = (a: Asset, known: Map<string, number>): number | null => {
  if (a.kind === 'None' || !a.mint) return null;
  if (a.kind !== 'Token') return 0;
  return known.get(a.mint) ?? null;
};

/** Open offers from the snapshot in the same shape and filter as getOpenOffers (not closed, unexpired on the data clock). */
export const snapshotOpenOffers = (
  opts: { side?: 'lend' | 'borrow'; mint?: string; limit: number },
  snap: LoadedSnapshot = replaySnapshot()
): OpenOfferView[] => {
  const now = nowSec();
  const rows: OpenOfferView[] = [];
  for (const a of snap.accounts.Offer) {
    let o: DecodedOffer;
    try {
      o = decodeOffer(a.pubkey, a.data);
    } catch {
      continue;
    }
    const side = o.side === 'Principal' ? 'lend' : 'borrow';
    if (o.expiredAt <= now || (opts.side && side !== opts.side) || (opts.mint && o.collateral.mint !== opts.mint)) continue;
    rows.push({
      pubkey: o.pubkey,
      creator: o.creator,
      side,
      status: o.status,
      principalMint: o.principal.mint,
      principalDec: assetDecimals(o.principal, snap.mintDecimals),
      collateralKind: o.collateral.kind,
      collateralMint: o.collateral.mint,
      collateralDec: assetDecimals(o.collateral, snap.mintDecimals),
      principalAmt: o.principalAmount.toString(),
      remainingAmt: o.remainingPrincipal.toString(),
      collateralAmt: o.collateralAmount.toString(),
      remainingColl: o.remainingCollateral.toString(),
      apyBps: o.apyBps,
      durationS: o.durationS,
      createdAt: iso(o.createdAt),
      expiredAt: iso(o.expiredAt),
      allowExtend: o.allowExtend,
      allowPartial: o.allowPartialFill,
      whitelisted: o.whitelistedTaker !== null,
      funded: snap.offerFunding.get(o.pubkey) ?? null,
      takeUrl: o.side === 'Principal' ? offerTakeUrl(o.pubkey) : null,
    });
  }
  // Same order as getOpenOffers: newest first, then pubkey
  rows.sort((x, y) => (x.createdAt === y.createdAt ? (x.pubkey < y.pubkey ? -1 : 1) : x.createdAt < y.createdAt ? 1 : -1));
  return rows.slice(0, opts.limit);
};
