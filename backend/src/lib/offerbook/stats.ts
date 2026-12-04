/**
 * Aggregate reads over synced Offerbook data. Aggregates never expose per-wallet default lists;
 * wallet lookups exist only as an explicit single-wallet query.
 */
import { Prisma } from '../../../prisma/generated/client.js';
import { nowDate, nowSec } from '../clock.ts';
import { prismaQuery } from '../prisma.ts';
import { USDC_MINT } from '../../utils/solanaUtils.ts';
import { SYNC_KEY } from './sync.ts';
import { offerTakeUrl } from './links.ts';
import type { OfferSide } from './layout.ts';

export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
/** Principal mints valued at 1 USD per unit. Others are excluded from USD sums. */
export const STABLE_MINTS = [USDC_MINT, USDT_MINT];

const Z95 = 1.959963984540054;
const BAD_OUTCOMES = ['defaulted_claimed', 'overdue_unclaimed'];

export interface Interval {
  low: number;
  high: number;
}

/** Wilson score interval (95%) for k successes out of n; null when n = 0. */
export const wilsonInterval = (k: number, n: number, z: number = Z95): Interval | null => {
  if (n <= 0) return null;
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) };
};

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const round = (v: number | null, dp: number): number | null => (v === null || !Number.isFinite(v) ? null : Number(v.toFixed(dp)));

const usdExpr = Prisma.sql`("principalAmt" / power(10::numeric, "principalDec"))`;
const stableFilter = Prisma.sql`"principalMint" = ANY(${STABLE_MINTS}::text[]) AND "principalDec" IS NOT NULL`;

interface AggRow {
  loans: bigint;
  repaid: bigint;
  defaulted_claimed: bigint;
  overdue_unclaimed: bigint;
  active: bigint;
  leverage: bigint;
  extended: bigint;
  token_loans: bigint;
  nft_loans: bigint;
  distinct_collateral: bigint;
  median_apy_bps: number | null;
  median_duration_s: number | null;
  principal_usd: Prisma.Decimal | null;
  first_loan: Date | null;
  last_loan: Date | null;
}

const aggSelect = Prisma.sql`
  SELECT count(*) AS loans,
    count(*) FILTER (WHERE outcome = 'repaid') AS repaid,
    count(*) FILTER (WHERE outcome = 'defaulted_claimed') AS defaulted_claimed,
    count(*) FILTER (WHERE outcome = 'overdue_unclaimed') AS overdue_unclaimed,
    count(*) FILTER (WHERE outcome = 'active') AS active,
    count(*) FILTER (WHERE "loanType" = 'Leverage') AS leverage,
    count(*) FILTER (WHERE "extensionCount" > 0) AS extended,
    count(*) FILTER (WHERE "collateralKind" = 'Token') AS token_loans,
    count(*) FILTER (WHERE "collateralKind" <> 'Token') AS nft_loans,
    count(DISTINCT "collateralMint") FILTER (WHERE "collateralKind" = 'Token') AS distinct_collateral,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY "apyBps") AS median_apy_bps,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY "durationS") AS median_duration_s,
    sum(${usdExpr}) FILTER (WHERE ${stableFilter}) AS principal_usd,
    min("createdAt") AS first_loan,
    max("createdAt") AS last_loan
  FROM "ObLoan"`;

export interface OutcomeAggregate {
  loans: number;
  outcomes: { repaid: number; defaultedClaimed: number; overdueUnclaimed: number; active: number };
  resolved: number;
  defaults: number;
  /** (defaulted_claimed + overdue_unclaimed) / resolved loans. */
  defaultRate: number | null;
  defaultRate95: Interval | null;
  leverageLoans: number;
  extendedLoans: number;
  tokenLoans: number;
  nftLoans: number;
  distinctTokenCollateral: number;
  medianApyPct: number | null;
  medianTermDays: number | null;
  /** Sum of current-period principal on USDC/USDT loans (extensions rebase principal). */
  principalUsd: number | null;
  firstLoanAt: string | null;
  lastLoanAt: string | null;
}

const toAggregate = (r: AggRow): OutcomeAggregate => {
  const repaid = num(r.repaid);
  const defaultedClaimed = num(r.defaulted_claimed);
  const overdueUnclaimed = num(r.overdue_unclaimed);
  const defaults = defaultedClaimed + overdueUnclaimed;
  const resolved = repaid + defaults;
  const apy = numOrNull(r.median_apy_bps);
  const dur = numOrNull(r.median_duration_s);
  return {
    loans: num(r.loans),
    outcomes: { repaid, defaultedClaimed, overdueUnclaimed, active: num(r.active) },
    resolved,
    defaults,
    defaultRate: resolved ? round(defaults / resolved, 4) : null,
    defaultRate95: wilsonInterval(defaults, resolved),
    leverageLoans: num(r.leverage),
    extendedLoans: num(r.extended),
    tokenLoans: num(r.token_loans),
    nftLoans: num(r.nft_loans),
    distinctTokenCollateral: num(r.distinct_collateral),
    medianApyPct: apy === null ? null : round(apy / 100, 2),
    medianTermDays: dur === null ? null : round(dur / 86400, 2),
    principalUsd: r.principal_usd === null ? null : round(Number(r.principal_usd), 2),
    firstLoanAt: r.first_loan?.toISOString() ?? null,
    lastLoanAt: r.last_loan?.toISOString() ?? null,
  };
};

export interface HeadlineStats extends OutcomeAggregate {
  openOffers: number;
  fundedOpenOffers: number;
  lastSyncAt: string | null;
}

export const getHeadlineStats = async (): Promise<HeadlineStats> => {
  const [rows, offers, sync] = await Promise.all([
    prismaQuery.$queryRaw<AggRow[]>`${aggSelect}`,
    prismaQuery.$queryRaw<{ open: bigint; funded: bigint }[]>`
      SELECT count(*) AS open, count(*) FILTER (WHERE funded) AS funded
      FROM "ObOffer" WHERE closed = false AND "expiredAt" > (to_timestamp(${nowSec()}::bigint) AT TIME ZONE 'UTC')`,
    prismaQuery.syncState.findUnique({ where: { key: SYNC_KEY } }),
  ]);
  const value = sync?.value as { lastRunAt?: unknown } | null | undefined;
  return {
    ...toAggregate(rows[0] as AggRow),
    openOffers: num(offers[0]?.open),
    fundedOpenOffers: num(offers[0]?.funded),
    lastSyncAt: typeof value?.lastRunAt === 'string' ? value.lastRunAt : null,
  };
};

export type LeaderboardSort = 'loans' | 'volume' | 'default_rate';

export interface CollateralRow {
  mint: string;
  loans: number;
  resolved: number;
  defaults: number;
  active: number;
  defaultRate: number | null;
  defaultRate95: Interval | null;
  volumeUsd: number | null;
  medianApyPct: number | null;
  medianTermDays: number | null;
  lastLoanAt: string | null;
}

/** Per token-collateral outcomes. NFT collateral is excluded: each NFT mint is unique, so per-mint rows are meaningless. */
export const getCollateralLeaderboard = async (opts: { sort: LeaderboardSort; minLoans: number; limit: number }): Promise<CollateralRow[]> => {
  const rows = await prismaQuery.$queryRaw<
    {
      mint: string;
      loans: bigint;
      defaults: bigint;
      resolved: bigint;
      active: bigint;
      volume_usd: Prisma.Decimal | null;
      median_apy_bps: number | null;
      median_duration_s: number | null;
      last_loan: Date | null;
    }[]
  >`
    SELECT "collateralMint" AS mint, count(*) AS loans,
      count(*) FILTER (WHERE outcome = ANY(${BAD_OUTCOMES}::text[])) AS defaults,
      count(*) FILTER (WHERE outcome <> 'active') AS resolved,
      count(*) FILTER (WHERE outcome = 'active') AS active,
      sum(${usdExpr}) FILTER (WHERE ${stableFilter}) AS volume_usd,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY "apyBps") AS median_apy_bps,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY "durationS") AS median_duration_s,
      max("createdAt") AS last_loan
    FROM "ObLoan"
    WHERE "collateralKind" = 'Token' AND "collateralMint" IS NOT NULL
    GROUP BY "collateralMint"
    HAVING count(*) >= ${opts.minLoans}`;

  const out: CollateralRow[] = rows.map((r) => {
    const resolved = num(r.resolved);
    const defaults = num(r.defaults);
    const apy = numOrNull(r.median_apy_bps);
    const dur = numOrNull(r.median_duration_s);
    return {
      mint: r.mint,
      loans: num(r.loans),
      resolved,
      defaults,
      active: num(r.active),
      defaultRate: resolved ? round(defaults / resolved, 4) : null,
      defaultRate95: wilsonInterval(defaults, resolved),
      volumeUsd: r.volume_usd === null ? null : round(Number(r.volume_usd), 2),
      medianApyPct: apy === null ? null : round(apy / 100, 2),
      medianTermDays: dur === null ? null : round(dur / 86400, 2),
      lastLoanAt: r.last_loan?.toISOString() ?? null,
    };
  });

  // Default-rate ranking uses the Wilson lower bound so tiny samples do not top the list.
  const key: Record<LeaderboardSort, (r: CollateralRow) => number> = {
    loans: (r) => r.loans,
    volume: (r) => r.volumeUsd ?? 0,
    default_rate: (r) => r.defaultRate95?.low ?? -1,
  };
  return out.sort((a, b) => key[opts.sort](b) - key[opts.sort](a) || b.loans - a.loans).slice(0, opts.limit);
};

export interface CollateralDetail {
  mint: string;
  aggregate: OutcomeAggregate;
  byMonth: { month: string; loans: number; defaults: number; volumeUsd: number | null }[];
  /** Recent loans without wallet or account addresses. */
  recentLoans: {
    createdAt: string;
    expiredAt: string;
    outcome: string;
    loanType: string;
    principalUi: number | null;
    collateralUi: number | null;
    apyPct: number;
    termDays: number;
    extensionCount: number;
  }[];
}

const toUi = (amount: Prisma.Decimal, dec: number | null): number | null => (dec === null ? null : Number(amount) / 10 ** dec);

export const getCollateralDetail = async (mint: string, recent: number): Promise<CollateralDetail | null> => {
  const where = Prisma.sql`WHERE "collateralMint" = ${mint}`;
  const [agg, months, loans] = await Promise.all([
    prismaQuery.$queryRaw<AggRow[]>`${aggSelect} ${where}`,
    prismaQuery.$queryRaw<{ month: string; loans: bigint; defaults: bigint; volume_usd: Prisma.Decimal | null }[]>`
      SELECT to_char(date_trunc('month', "createdAt"), 'YYYY-MM') AS month, count(*) AS loans,
        count(*) FILTER (WHERE outcome = ANY(${BAD_OUTCOMES}::text[])) AS defaults,
        sum(${usdExpr}) FILTER (WHERE ${stableFilter}) AS volume_usd
      FROM "ObLoan" ${where}
      GROUP BY 1 ORDER BY 1`,
    prismaQuery.obLoan.findMany({
      where: { collateralMint: mint },
      orderBy: { createdAt: 'desc' },
      take: recent,
      select: {
        createdAt: true,
        expiredAt: true,
        outcome: true,
        loanType: true,
        principalAmt: true,
        principalDec: true,
        collateralAmt: true,
        collateralDec: true,
        apyBps: true,
        durationS: true,
        extensionCount: true,
      },
    }),
  ]);
  const aggregate = toAggregate(agg[0] as AggRow);
  if (aggregate.loans === 0) return null;
  return {
    mint,
    aggregate,
    byMonth: months.map((m) => ({
      month: m.month,
      loans: num(m.loans),
      defaults: num(m.defaults),
      volumeUsd: m.volume_usd === null ? null : round(Number(m.volume_usd), 2),
    })),
    recentLoans: loans.map((l) => ({
      createdAt: l.createdAt.toISOString(),
      expiredAt: l.expiredAt.toISOString(),
      outcome: l.outcome,
      loanType: l.loanType,
      principalUi: toUi(l.principalAmt, l.principalDec),
      collateralUi: toUi(l.collateralAmt, l.collateralDec),
      apyPct: l.apyBps / 100,
      termDays: round(l.durationS / 86400, 4) as number,
      extensionCount: l.extensionCount,
    })),
  };
};

export interface LoanView {
  pubkey: string;
  lender: string;
  borrower: string;
  taker: string;
  offer: string;
  status: string;
  outcome: string;
  loanType: string;
  principalMint: string;
  principalDec: number | null;
  collateralKind: string;
  collateralMint: string | null;
  collateralDec: number | null;
  principalAmt: string;
  collateralAmt: string;
  interestAmt: string;
  repaidPrincipal: string;
  apyBps: number;
  durationS: number;
  createdAt: string;
  expiredAt: string;
  updatedAt: string;
  extensionCount: number;
  extendable: boolean;
  ltvAtOpen: number | null;
}

type LoanRecord = Awaited<ReturnType<typeof prismaQuery.obLoan.findFirstOrThrow>>;

const toLoanView = (l: LoanRecord): LoanView => ({
  pubkey: l.pubkey,
  lender: l.lender,
  borrower: l.borrower,
  taker: l.taker,
  offer: l.offer,
  status: l.status,
  outcome: l.outcome,
  loanType: l.loanType,
  principalMint: l.principalMint,
  principalDec: l.principalDec,
  collateralKind: l.collateralKind,
  collateralMint: l.collateralMint,
  collateralDec: l.collateralDec,
  principalAmt: l.principalAmt.toFixed(0),
  collateralAmt: l.collateralAmt.toFixed(0),
  interestAmt: l.interestAmt.toFixed(0),
  repaidPrincipal: l.repaidPrincipal.toFixed(0),
  apyBps: l.apyBps,
  durationS: l.durationS,
  createdAt: l.createdAt.toISOString(),
  expiredAt: l.expiredAt.toISOString(),
  updatedAt: l.updatedAt.toISOString(),
  extensionCount: l.extensionCount,
  extendable: l.extendable,
  ltvAtOpen: l.ltvAtOpen,
});

export const getLoan = async (pubkey: string): Promise<LoanView | null> => {
  const l = await prismaQuery.obLoan.findUnique({ where: { pubkey } });
  return l ? toLoanView(l) : null;
};

/** Loans where the wallet is lender or borrower, newest first. */
export const getWalletLoans = async (
  wallet: string,
  opts: { limit: number; offset: number }
): Promise<{ total: number; asLender: number; asBorrower: number; loans: (LoanView & { role: 'lender' | 'borrower' })[] }> => {
  const where = { OR: [{ lender: wallet }, { borrower: wallet }] };
  const [asLender, asBorrower, rows] = await Promise.all([
    prismaQuery.obLoan.count({ where: { lender: wallet } }),
    prismaQuery.obLoan.count({ where: { borrower: wallet } }),
    prismaQuery.obLoan.findMany({ where, orderBy: [{ createdAt: 'desc' }, { pubkey: 'asc' }], skip: opts.offset, take: opts.limit }),
  ]);
  return {
    total: asLender + asBorrower,
    asLender,
    asBorrower,
    loans: rows.map((l) => ({ ...toLoanView(l), role: l.lender === wallet ? 'lender' : 'borrower' })),
  };
};

export interface OpenOfferView {
  pubkey: string;
  creator: string;
  /** lend = lender offer (Principal side), borrow = borrower offer (Collateral side). */
  side: 'lend' | 'borrow';
  status: string;
  principalMint: string | null;
  principalDec: number | null;
  collateralKind: string;
  collateralMint: string | null;
  collateralDec: number | null;
  principalAmt: string;
  remainingAmt: string;
  collateralAmt: string;
  remainingColl: string;
  apyBps: number;
  durationS: number;
  createdAt: string;
  expiredAt: string;
  allowExtend: boolean;
  allowPartial: boolean;
  whitelisted: boolean;
  funded: boolean | null;
  /** Deep link to take a lender offer; null for borrower offers (no verified take link). */
  takeUrl: string | null;
}

const SIDE_TO_CHAIN: Record<'lend' | 'borrow', OfferSide> = { lend: 'Principal', borrow: 'Collateral' };

/** Open book: not closed, not expired. Decimals are null only when the mint account could not be read. */
export const getOpenOffers = async (opts: { side?: 'lend' | 'borrow'; mint?: string; limit: number }): Promise<OpenOfferView[]> => {
  const rows = await prismaQuery.obOffer.findMany({
    where: {
      closed: false,
      expiredAt: { gt: nowDate() },
      ...(opts.side ? { side: SIDE_TO_CHAIN[opts.side] } : {}),
      ...(opts.mint ? { collateralMint: opts.mint } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { pubkey: 'asc' }],
    take: opts.limit,
  });
  // Decimals are stored by sync; the loan lookup only covers rows synced before a mint resolved.
  const missing = [
    ...new Set(
      rows.flatMap((r) => [
        r.principalDec === null ? r.principalMint : null,
        r.collateralDec === null && r.collateralKind === 'Token' ? r.collateralMint : null,
      ])
    ),
  ].filter((m): m is string => m !== null);
  const decRows = missing.length
    ? await prismaQuery.$queryRaw<{ mint: string; dec: number | null }[]>`
        SELECT DISTINCT ON (mint) mint, dec FROM (
          SELECT "principalMint" AS mint, "principalDec" AS dec FROM "ObLoan" WHERE "principalMint" = ANY(${missing}::text[])
          UNION ALL
          SELECT "collateralMint", "collateralDec" FROM "ObLoan"
          WHERE "collateralKind" = 'Token' AND "collateralMint" = ANY(${missing}::text[])
        ) t WHERE dec IS NOT NULL ORDER BY mint`
    : [];
  const dec = new Map(decRows.map((d) => [d.mint, d.dec]));
  return rows.map((o) => ({
    pubkey: o.pubkey,
    creator: o.creator,
    side: o.side === 'Principal' ? 'lend' : 'borrow',
    status: o.status,
    principalMint: o.principalMint,
    principalDec: o.principalDec ?? (o.principalMint ? (dec.get(o.principalMint) ?? null) : null),
    collateralKind: o.collateralKind,
    collateralMint: o.collateralMint,
    collateralDec: o.collateralDec ?? (o.collateralMint ? (dec.get(o.collateralMint) ?? null) : null),
    principalAmt: o.principalAmt.toFixed(0),
    remainingAmt: o.remainingAmt.toFixed(0),
    collateralAmt: o.collateralAmt.toFixed(0),
    remainingColl: o.remainingColl.toFixed(0),
    apyBps: o.apyBps,
    durationS: o.durationS,
    createdAt: o.createdAt.toISOString(),
    expiredAt: o.expiredAt.toISOString(),
    allowExtend: o.allowExtend,
    allowPartial: o.allowPartial,
    whitelisted: o.whitelisted,
    funded: o.funded,
    takeUrl: o.side === 'Principal' ? offerTakeUrl(o.pubkey) : null,
  }));
};
