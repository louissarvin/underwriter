/**
 * Snapshot Offerbook Loan/Offer accounts into Postgres. Idempotent: rows are upserted by pubkey and only
 * rewritten when a decoded field changed. Loan accounts are never closed on chain; closed offers vanish.
 */
import { z } from 'zod';
import { Prisma } from '../../../prisma/generated/client.js';
import { prismaQuery } from '../prisma.ts';
import { syncFeeProfiles } from './feeProfiles.ts';
import { decodeLoan, decodeOffer, type Asset, type DecodedLoan, type DecodedOffer } from './layout.ts';
import {
  checkOfferFunding,
  fetchLoanAccounts,
  fetchMintDecimals,
  fetchOfferAccounts,
  heliusEnabled,
  type RawAccount,
} from './rpc.ts';
import { isReplay, readEnrichment, replaySnapshot, type EnrichmentRow } from './snapshot.ts';

export const SYNC_KEY = 'offerbook';
const CHUNK = 500;
// Incremental (Helius changedSinceSlot) runs still do a full loan read this often, as a safety net.
const FULL_RESYNC_MS = 6 * 60 * 60 * 1000;

const syncStateSchema = z.object({
  loanSlot: z.string().regex(/^\d+$/).optional(),
  offerSlot: z.string().regex(/^\d+$/).optional(),
  lastFullAt: z.string().optional(),
  lastRunAt: z.string().optional(),
  /** Chain time the data reflects: wall clock for RPC reads, the snapshot block time in replay. */
  asOf: z.string().optional(),
  source: z.enum(['rpc', 'snapshot']).optional(),
});
type SyncStateValue = z.infer<typeof syncStateSchema>;

export interface SyncResult {
  loanSlot: string;
  offerSlot: string;
  incremental: boolean;
  loansFetched: number;
  loansChanged: number;
  loansOverdueFlipped: number;
  offersFetched: number;
  offersChanged: number;
  offersClosed: number;
  openOffers: number;
  fundedOffers: number;
  decodeErrors: number;
  source: 'rpc' | 'snapshot';
  asOf: string;
  enrichmentApplied: number;
  feeProfiles: number | null;
  durationMs: number;
}

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'offerbook.sync', msg, ...extra, ts: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

// Decimals never change for a mint, so cache them for the process lifetime.
const decimalsCache = new Map<string, number>();

const resolveDecimals = async (mints: string[]): Promise<void> => {
  const missing = [...new Set(mints)].filter((m) => !decimalsCache.has(m));
  if (missing.length === 0) return;
  const fetched = await fetchMintDecimals(missing);
  for (const [mint, d] of fetched) if (d !== null) decimalsCache.set(mint, d);
};

const decodeAll = <T>(accounts: RawAccount[], decode: (a: RawAccount) => T, kind: string): { rows: T[]; errors: number } => {
  const rows: T[] = [];
  let errors = 0;
  for (const a of accounts) {
    try {
      rows.push(decode(a));
    } catch (e) {
      errors++;
      // A new on-chain layout must not silently drop data: surface every failure.
      log('error', 'decode failed', { kind, pubkey: a.pubkey, err: (e as Error).message });
    }
  }
  return { rows, errors };
};

const chunks = <T>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

// NFTs are single units (amount 1), so decimals are 0; None (filter offers) has no mint.
const assetDecimals = (a: Asset): number | null => {
  if (a.kind === 'None' || !a.mint) return null;
  if (a.kind !== 'Token') return 0;
  return decimalsCache.get(a.mint) ?? null;
};

const upsertLoans = async (tx: Prisma.TransactionClient, loans: DecodedLoan[]): Promise<number> => {
  let changed = 0;
  for (const c of chunks(loans, CHUNK)) {
    const col = <T>(f: (l: DecodedLoan) => T): T[] => c.map(f);
    changed += await tx.$executeRaw`
      INSERT INTO "ObLoan" (
        "pubkey","lender","borrower","taker","offer","status","outcome","loanType",
        "principalMint","principalDec","collateralKind","collateralMint","collateralDec",
        "collateralAmt","principalAmt","interestAmt","repaidPrincipal","apyBps","durationS",
        "createdAt","expiredAt","updatedAt","extensionCount","extendable","syncedAt")
      SELECT u.pubkey, u.lender, u.borrower, u.taker, u.offer, u.status, u.outcome, u.loan_type,
        u.p_mint, u.p_dec, u.c_kind, u.c_mint, u.c_dec,
        u.c_amt, u.p_amt, u.i_amt, u.r_amt, u.apy, u.dur,
        to_timestamp(u.created) AT TIME ZONE 'UTC', to_timestamp(u.expired) AT TIME ZONE 'UTC',
        to_timestamp(u.updated) AT TIME ZONE 'UTC', u.ext_count, u.extendable, now() AT TIME ZONE 'UTC'
      FROM unnest(
        ${col((l) => l.pubkey)}::text[], ${col((l) => l.lender)}::text[], ${col((l) => l.borrower)}::text[],
        ${col((l) => l.taker)}::text[], ${col((l) => l.offer)}::text[], ${col((l) => l.status)}::text[],
        ${col((l) => l.outcome)}::text[], ${col((l) => l.loanType)}::text[],
        ${col((l) => l.principal.mint ?? '')}::text[], ${col((l) => assetDecimals(l.principal))}::int[],
        ${col((l) => l.collateral.kind)}::text[], ${col((l) => l.collateral.mint)}::text[],
        ${col((l) => assetDecimals(l.collateral))}::int[],
        ${col((l) => l.collateralAmount.toString())}::numeric[], ${col((l) => l.principalAmount.toString())}::numeric[],
        ${col((l) => l.interest.toString())}::numeric[], ${col((l) => l.repaidPrincipal.toString())}::numeric[],
        ${col((l) => l.apyBps)}::int[], ${col((l) => l.durationS)}::int[],
        ${col((l) => l.createdAt)}::bigint[], ${col((l) => l.expiredAt)}::bigint[], ${col((l) => l.updatedAt)}::bigint[],
        ${col((l) => l.extensionCount)}::int[], ${col((l) => l.extendable)}::boolean[]
      ) AS u(pubkey, lender, borrower, taker, offer, status, outcome, loan_type, p_mint, p_dec, c_kind, c_mint, c_dec,
             c_amt, p_amt, i_amt, r_amt, apy, dur, created, expired, updated, ext_count, extendable)
      ON CONFLICT ("pubkey") DO UPDATE SET
        "status" = EXCLUDED."status", "outcome" = EXCLUDED."outcome", "loanType" = EXCLUDED."loanType",
        "principalDec" = COALESCE(EXCLUDED."principalDec", "ObLoan"."principalDec"),
        "collateralDec" = COALESCE(EXCLUDED."collateralDec", "ObLoan"."collateralDec"),
        "collateralAmt" = EXCLUDED."collateralAmt", "principalAmt" = EXCLUDED."principalAmt",
        "interestAmt" = EXCLUDED."interestAmt", "repaidPrincipal" = EXCLUDED."repaidPrincipal",
        "apyBps" = EXCLUDED."apyBps", "durationS" = EXCLUDED."durationS",
        "expiredAt" = EXCLUDED."expiredAt", "updatedAt" = EXCLUDED."updatedAt",
        "extensionCount" = EXCLUDED."extensionCount", "extendable" = EXCLUDED."extendable",
        "syncedAt" = EXCLUDED."syncedAt"
      WHERE ("ObLoan"."status", "ObLoan"."outcome", "ObLoan"."updatedAt", "ObLoan"."expiredAt", "ObLoan"."principalAmt",
             "ObLoan"."interestAmt", "ObLoan"."repaidPrincipal", "ObLoan"."extensionCount", "ObLoan"."extendable",
             "ObLoan"."principalDec", "ObLoan"."collateralDec")
        IS DISTINCT FROM
            (EXCLUDED."status", EXCLUDED."outcome", EXCLUDED."updatedAt", EXCLUDED."expiredAt", EXCLUDED."principalAmt",
             EXCLUDED."interestAmt", EXCLUDED."repaidPrincipal", EXCLUDED."extensionCount", EXCLUDED."extendable",
             COALESCE(EXCLUDED."principalDec", "ObLoan"."principalDec"), COALESCE(EXCLUDED."collateralDec", "ObLoan"."collateralDec"))`;
  }
  return changed;
};

const upsertOffers = async (tx: Prisma.TransactionClient, offers: DecodedOffer[], funding: Map<string, boolean | null>): Promise<number> => {
  let changed = 0;
  for (const c of chunks(offers, CHUNK)) {
    const col = <T>(f: (o: DecodedOffer) => T): T[] => c.map(f);
    changed += await tx.$executeRaw`
      INSERT INTO "ObOffer" (
        "pubkey","creator","side","status","principalMint","principalDec","collateralKind","collateralMint",
        "collateralDec","principalAmt","remainingAmt","collateralAmt","remainingColl","apyBps","durationS",
        "createdAt","expiredAt","allowExtend","allowPartial","whitelisted","funded","closed","syncedAt")
      SELECT u.pubkey, u.creator, u.side, u.status, u.p_mint, u.p_dec, u.c_kind, u.c_mint, u.c_dec,
        u.p_amt, u.p_rem, u.c_amt, u.c_rem, u.apy, u.dur,
        to_timestamp(u.created) AT TIME ZONE 'UTC', to_timestamp(u.expired) AT TIME ZONE 'UTC',
        u.allow_extend, u.allow_partial, u.whitelisted, u.funded, false, now() AT TIME ZONE 'UTC'
      FROM unnest(
        ${col((o) => o.pubkey)}::text[], ${col((o) => o.creator)}::text[], ${col((o) => o.side)}::text[],
        ${col((o) => o.status)}::text[], ${col((o) => o.principal.mint)}::text[], ${col((o) => assetDecimals(o.principal))}::int[],
        ${col((o) => o.collateral.kind)}::text[], ${col((o) => o.collateral.mint)}::text[], ${col((o) => assetDecimals(o.collateral))}::int[],
        ${col((o) => o.principalAmount.toString())}::numeric[], ${col((o) => o.remainingPrincipal.toString())}::numeric[],
        ${col((o) => o.collateralAmount.toString())}::numeric[], ${col((o) => o.remainingCollateral.toString())}::numeric[],
        ${col((o) => o.apyBps)}::int[], ${col((o) => o.durationS)}::int[],
        ${col((o) => o.createdAt)}::bigint[], ${col((o) => o.expiredAt)}::bigint[],
        ${col((o) => o.allowExtend)}::boolean[], ${col((o) => o.allowPartialFill)}::boolean[],
        ${col((o) => o.whitelistedTaker !== null)}::boolean[], ${col((o) => funding.get(o.pubkey) ?? null)}::boolean[]
      ) AS u(pubkey, creator, side, status, p_mint, p_dec, c_kind, c_mint, c_dec, p_amt, p_rem, c_amt, c_rem, apy, dur,
             created, expired, allow_extend, allow_partial, whitelisted, funded)
      ON CONFLICT ("pubkey") DO UPDATE SET
        "status" = EXCLUDED."status", "principalAmt" = EXCLUDED."principalAmt", "remainingAmt" = EXCLUDED."remainingAmt",
        "principalDec" = COALESCE(EXCLUDED."principalDec", "ObOffer"."principalDec"),
        "collateralDec" = COALESCE(EXCLUDED."collateralDec", "ObOffer"."collateralDec"),
        "collateralAmt" = EXCLUDED."collateralAmt", "remainingColl" = EXCLUDED."remainingColl",
        "apyBps" = EXCLUDED."apyBps", "durationS" = EXCLUDED."durationS", "expiredAt" = EXCLUDED."expiredAt",
        "allowExtend" = EXCLUDED."allowExtend", "allowPartial" = EXCLUDED."allowPartial",
        "whitelisted" = EXCLUDED."whitelisted", "funded" = EXCLUDED."funded", "closed" = false,
        "syncedAt" = EXCLUDED."syncedAt"
      WHERE ("ObOffer"."status", "ObOffer"."remainingAmt", "ObOffer"."remainingColl", "ObOffer"."expiredAt",
             "ObOffer"."funded", "ObOffer"."closed", "ObOffer"."whitelisted", "ObOffer"."apyBps",
             "ObOffer"."principalDec", "ObOffer"."collateralDec")
        IS DISTINCT FROM
            (EXCLUDED."status", EXCLUDED."remainingAmt", EXCLUDED."remainingColl", EXCLUDED."expiredAt",
             EXCLUDED."funded", false, EXCLUDED."whitelisted", EXCLUDED."apyBps",
             COALESCE(EXCLUDED."principalDec", "ObOffer"."principalDec"), COALESCE(EXCLUDED."collateralDec", "ObOffer"."collateralDec"))`;
  }
  return changed;
};

/** Applies the committed price enrichment (priceAtOpen, ltvAtOpen, priceAtExpiry, priceSource) by pubkey. */
const applyEnrichment = async (tx: Prisma.TransactionClient, rows: EnrichmentRow[]): Promise<number> => {
  let changed = 0;
  for (const c of chunks(rows, 1000)) {
    changed += await tx.$executeRaw`
      UPDATE "ObLoan" AS l SET "priceAtOpen" = u.po, "ltvAtOpen" = u.ltv, "priceAtExpiry" = u.pe, "priceSource" = u.src
      FROM unnest(${c.map((r) => r.pubkey)}::text[], ${c.map((r) => r.priceAtOpen)}::float8[], ${c.map((r) => r.ltvAtOpen)}::float8[],
                  ${c.map((r) => r.priceAtExpiry)}::float8[], ${c.map((r) => r.priceSource)}::text[]) AS u(pk, po, ltv, pe, src)
      WHERE l."pubkey" = u.pk
        AND (l."priceAtOpen", l."ltvAtOpen", l."priceAtExpiry", l."priceSource") IS DISTINCT FROM (u.po, u.ltv, u.pe, u.src)`;
  }
  return changed;
};

const readState = async (): Promise<SyncStateValue> => {
  const row = await prismaQuery.syncState.findUnique({ where: { key: SYNC_KEY } });
  const parsed = syncStateSchema.safeParse(row?.value ?? {});
  if (!parsed.success) log('warn', 'invalid sync state, starting full', { issues: parsed.error.issues.length });
  return parsed.success ? parsed.data : {};
};

/**
 * Fetches, decodes and upserts all Offerbook loans and offers. Offers missing from the snapshot are marked
 * closed. With HELIUS_API_KEY set, loans are read incrementally via changedSinceSlot between full resyncs.
 */
export const syncOfferbook = async (opts: { full?: boolean } = {}): Promise<SyncResult> => {
  const t0 = Date.now();
  const state = await readState();
  const lastFull = state.lastFullAt ? Date.parse(state.lastFullAt) : 0;
  const replay = isReplay();
  const incremental =
    !replay &&
    heliusEnabled() &&
    !opts.full && state.loanSlot !== undefined && Number.isFinite(lastFull) && Date.now() - lastFull < FULL_RESYNC_MS;

  const [loanRes, offerRes] = await Promise.all([
    fetchLoanAccounts(incremental ? BigInt(state.loanSlot as string) : undefined),
    fetchOfferAccounts(),
  ]);
  // Replay pins "now" to the snapshot so active loans do not drift to overdue as wall time passes.
  const nowSec = replay ? replaySnapshot().asOfSec : Math.floor(Date.now() / 1000);
  const asOf = new Date(nowSec * 1000).toISOString();
  const loans = decodeAll(loanRes.accounts, (a) => decodeLoan(a.pubkey, a.data, nowSec), 'Loan');
  const offers = decodeAll(offerRes.accounts, (a) => decodeOffer(a.pubkey, a.data), 'Offer');

  await resolveDecimals([
    ...loans.rows.flatMap((l) => [l.principal.mint, l.collateral.kind === 'Token' ? l.collateral.mint : null]),
    ...offers.rows.flatMap((o) => [o.principal.mint, o.collateral.kind === 'Token' ? o.collateral.mint : null]),
  ].filter((m): m is string => m !== null));

  const open = offers.rows.filter((o) => o.expiredAt > nowSec);
  let funding = new Map<string, boolean | null>();
  try {
    funding = await checkOfferFunding(open);
  } catch (e) {
    // Funding is advisory: store null (unknown) rather than failing the whole sync.
    log('warn', 'funding check failed', { err: (e as Error).message });
  }

  const seenOffers = offers.rows.map((o) => o.pubkey);
  // Live enrichment comes from the market layer; only replay restores it from the committed sidecar.
  const enrichment = replay ? (readEnrichment()?.rows ?? null) : null;
  const { loansChanged, offersChanged, offersClosed, overdueFlipped, enrichmentApplied } = await prismaQuery.$transaction(
    async (tx) => {
      const loansChanged = await upsertLoans(tx, loans.rows);
      // Unchanged accounts are skipped by incremental reads, so time-driven outcome changes happen here.
      const overdueFlipped = await tx.$executeRaw`
        UPDATE "ObLoan" SET "outcome" = 'overdue_unclaimed', "syncedAt" = now() AT TIME ZONE 'UTC'
        WHERE "status" = 'Active' AND "outcome" = 'active' AND "expiredAt" < (to_timestamp(${nowSec}::bigint) AT TIME ZONE 'UTC')`;
      const offersChanged = await upsertOffers(tx, offers.rows, funding);
      // An empty snapshot is far more likely an RPC fault than an empty book; never mass-close on it.
      const offersClosed =
        seenOffers.length === 0
          ? 0
          : await tx.$executeRaw`
              UPDATE "ObOffer" SET "closed" = true, "funded" = NULL, "syncedAt" = now() AT TIME ZONE 'UTC'
              WHERE "closed" = false AND NOT ("pubkey" = ANY(${seenOffers}::text[]))`;
      const enrichmentApplied = enrichment ? await applyEnrichment(tx, enrichment) : 0;
      // Backtests read lastRunAt as the data snapshot time, so replay records the snapshot time there.
      const runAt = replay ? asOf : new Date().toISOString();
      const value: SyncStateValue = {
        loanSlot: loanRes.slot.toString(),
        offerSlot: offerRes.slot.toString(),
        lastFullAt: incremental ? state.lastFullAt : runAt,
        lastRunAt: runAt,
        asOf,
        source: replay ? 'snapshot' : 'rpc',
      };
      await tx.syncState.upsert({ where: { key: SYNC_KEY }, create: { key: SYNC_KEY, value }, update: { value } });
      return { loansChanged, offersChanged, offersClosed, overdueFlipped, enrichmentApplied };
    },
    { timeout: 120_000, maxWait: 10_000 }
  );

  if (seenOffers.length === 0) log('warn', 'offer snapshot empty, skipped closing offers');

  let feeProfiles: number | null = null;
  try {
    feeProfiles = (await syncFeeProfiles({ force: replay || opts.full })).profiles;
  } catch (e) {
    // Profiles only tag a cohort; keep the previous set rather than failing the loan sync.
    log('error', 'fee profile refresh failed, keeping previous set', { err: (e as Error).message });
  }
  const fundedValues = [...funding.values()];
  const result: SyncResult = {
    loanSlot: loanRes.slot.toString(),
    offerSlot: offerRes.slot.toString(),
    incremental,
    loansFetched: loans.rows.length,
    loansChanged,
    loansOverdueFlipped: overdueFlipped,
    offersFetched: offers.rows.length,
    offersChanged,
    offersClosed,
    openOffers: open.length,
    fundedOffers: fundedValues.filter((v) => v === true).length,
    decodeErrors: loans.errors + offers.errors,
    source: replay ? 'snapshot' : 'rpc',
    asOf,
    enrichmentApplied,
    feeProfiles,
    durationMs: Date.now() - t0,
  };
  log('info', 'sync complete', { ...result });
  return result;
};

/** Time the synced Offerbook data reflects; falls back to lastRunAt for state written before asOf existed. */
export const readOfferbookAsOf = async (): Promise<{ asOf: Date; source: 'rpc' | 'snapshot' }> => {
  const s = await readState();
  const iso = s.asOf ?? s.lastRunAt;
  if (!iso) throw new Error('offerbook: not synced yet');
  return { asOf: new Date(iso), source: s.source ?? 'rpc' };
};
