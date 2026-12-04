/**
 * Admin-set per-user fee profiles (set_user_fee_profile, Nov 2026 upgrade), persisted in SyncState 'feeProfiles'.
 * Payer side [V-DOC: on-chain IDL UserFeeProfile docs and Offerbook API /protocol/fees]: the origination fee is
 * billed at the borrower's rate, the repay and liquidation fees at the lender's rate.
 */
import { z } from 'zod';
import { prismaQuery } from '../prisma.ts';
import { decodeConfig, decodeUser, type DecodedUser, type UserFeeProfile } from './layout.ts';
import { fetchProgramAccounts } from './rpc.ts';

export const FEE_PROFILES_KEY = 'feeProfiles';
// Profiles are admin actions (5 users so far); hourly is plenty and keeps User reads off the 2 min loop.
const REFRESH_MS = 60 * 60 * 1000;
const MEMORY_TTL_MS = 30_000;

const bps = z.number().int().min(0).max(10_000);
const feeRatesSchema = z.object({ originationFeeBps: bps, repayFeeBps: bps, liquidationFeeBps: bps });
const stateSchema = z.object({
  slot: z.string().regex(/^\d+$/),
  refreshedAt: z.string(),
  usersScanned: z.number().int().nonnegative(),
  config: feeRatesSchema.nullable(),
  profiles: z.array(feeRatesSchema.extend({ wallet: z.string(), userPda: z.string() })),
});
type FeeProfileState = z.infer<typeof stateSchema>;

export type FeeRates = z.infer<typeof feeRatesSchema>;

export interface FeeProfileInfo extends UserFeeProfile {
  wallet: string;
  userPda: string;
}

export interface LoanFeeRates {
  /** Paid by the borrower at fill, as a share of interest. */
  originationFeeBps: number | null;
  /** Paid by the lender out of interest at repayment. */
  repayFeeBps: number | null;
  /** Paid by the lender out of claimed Token collateral on default; NFT claims pay nothing. */
  liquidationFeeBps: number | null;
  borrowerProfile: boolean;
  lenderProfile: boolean;
}

export interface LoanParties {
  lender: string;
  borrower: string;
}

/** Owners with an admin fee profile; a set profile of 0 means no fee, not the Config rate. */
export const feeProfilesFromUsers = (users: DecodedUser[]): FeeProfileInfo[] =>
  users
    .filter((u): u is DecodedUser & { feeProfile: UserFeeProfile } => u.feeProfile !== null)
    .map((u) => ({ wallet: u.owner, userPda: u.pubkey, ...u.feeProfile }))
    .sort((a, b) => (a.wallet < b.wallet ? -1 : 1));

/** True when either party has an admin fee profile (the "admin fee profile" cohort). */
export const isFeeProfileLoan = (loan: LoanParties, info: ReadonlyMap<string, FeeProfileInfo>): boolean =>
  info.has(loan.lender) || info.has(loan.borrower);

/** Rates each fee is billed at for this loan; null where the Config rate is unknown and no profile applies. */
export const loanFeeRates = (loan: LoanParties, info: ReadonlyMap<string, FeeProfileInfo>, config: FeeRates | null): LoanFeeRates => {
  const b = info.get(loan.borrower);
  const l = info.get(loan.lender);
  return {
    originationFeeBps: b ? b.originationFeeBps : (config?.originationFeeBps ?? null),
    repayFeeBps: l ? l.repayFeeBps : (config?.repayFeeBps ?? null),
    liquidationFeeBps: l ? l.liquidationFeeBps : (config?.liquidationFeeBps ?? null),
    borrowerProfile: b !== undefined,
    lenderProfile: l !== undefined,
  };
};

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'offerbook.feeProfiles', msg, ...extra, ts: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

let memo: { at: number; state: FeeProfileState | null } | null = null;

const readState = async (): Promise<FeeProfileState | null> => {
  const row = await prismaQuery.syncState.findUnique({ where: { key: FEE_PROFILES_KEY } });
  if (!row) return null;
  const parsed = stateSchema.safeParse(row.value);
  if (!parsed.success) log('warn', 'invalid fee profile state ignored', { issues: parsed.error.issues.length });
  return parsed.success ? parsed.data : null;
};

/**
 * Reads all User accounts and the Config, then stores the profile set. Skipped within REFRESH_MS unless forced.
 * Any User decode failure aborts without writing, so a layout change never silently drops a profile.
 */
export const syncFeeProfiles = async (opts: { force?: boolean } = {}): Promise<{ refreshed: boolean; profiles: number }> => {
  const prev = await readState();
  if (!opts.force && prev && Date.now() - Date.parse(prev.refreshedAt) < REFRESH_MS) return { refreshed: false, profiles: prev.profiles.length };

  const [users, configs] = await Promise.all([fetchProgramAccounts('User'), fetchProgramAccounts('Config')]);
  const decoded = users.accounts.map((a) => decodeUser(a.pubkey, a.data));
  const cfgRaw = configs.accounts[0];
  const cfg = cfgRaw ? decodeConfig(cfgRaw.pubkey, cfgRaw.data) : null;
  const value: FeeProfileState = {
    slot: users.slot.toString(),
    refreshedAt: new Date().toISOString(),
    usersScanned: decoded.length,
    // Config interest_fee_bps is the origination fee (IDL UserFeeProfile docs).
    config: cfg ? { originationFeeBps: cfg.interestFeeBps, repayFeeBps: cfg.repayFeeBps, liquidationFeeBps: cfg.liquidationFeeBps } : null,
    profiles: feeProfilesFromUsers(decoded),
  };
  if (decoded.length === 0) throw new Error('fee profiles: User read returned no accounts');
  await prismaQuery.syncState.upsert({ where: { key: FEE_PROFILES_KEY }, create: { key: FEE_PROFILES_KEY, value }, update: { value } });
  memo = null;
  log('info', 'fee profiles refreshed', { users: decoded.length, profiles: value.profiles.length, slot: value.slot });
  return { refreshed: true, profiles: value.profiles.length };
};

const stateCached = async (): Promise<FeeProfileState | null> => {
  if (memo && Date.now() - memo.at < MEMORY_TTL_MS) return memo.state;
  const state = await readState();
  memo = { at: Date.now(), state };
  return state;
};

/** Wallet (User.owner) to its admin fee profile. Empty until the first sync stores the set. */
export const getFeeProfileInfo = async (): Promise<Map<string, FeeProfileInfo>> => {
  const s = await stateCached();
  return new Map((s?.profiles ?? []).map((p) => [p.wallet, p]));
};

/** Config fee rates captured with the profiles; null before the first sync. */
export const getConfigFeeRates = async (): Promise<FeeRates | null> => (await stateCached())?.config ?? null;
