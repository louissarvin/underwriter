import { getConfigFeeRates, getFeeProfileInfo, loanFeeRates, type FeeProfileInfo, type FeeRates, type LoanFeeRates } from '../offerbook/feeProfiles.ts';

export interface FeeTag {
  /** true: a party has an admin-set fee profile; null: the profile set could not be read. */
  feeProfile: boolean | null;
  feeProfileReason: string | null;
  /** Rates each fee is billed at, profile first then Config; null when the profile set could not be read. */
  feeRates: LoanFeeRates | null;
}

export interface FeeContext {
  info: ReadonlyMap<string, FeeProfileInfo>;
  config: FeeRates | null;
}

const MODEL_NOTE = 'the model assumes the global Config fees';
const pct = (b: number): string => `${Number((b / 100).toFixed(2))}%`;
const rates = (p: FeeProfileInfo): string => `origination ${pct(p.originationFeeBps)}, repay ${pct(p.repayFeeBps)}, liquidation ${pct(p.liquidationFeeBps)}`;

const log = (msg: string, err: unknown): void =>
  console.warn(JSON.stringify({ level: 'warn', mod: 'feeTag', msg, err: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160), ts: new Date().toISOString() }));

/** Profile set and Config rates, read once per request; null when unreadable (tags become unknown, never a false "no profile"). */
export const loadFeeProfiles = async (): Promise<FeeContext | null> => {
  try {
    const [info, config] = await Promise.all([getFeeProfileInfo(), getConfigFeeRates()]);
    return { info, config };
  } catch (err) {
    log('fee profiles unavailable', err);
    return null;
  }
};

export const UNKNOWN_TAG: FeeTag = { feeProfile: null, feeProfileReason: null, feeRates: null };
// Stands in for the unknown taker of an open offer, so that side falls back to Config
const UNKNOWN_PARTY = '';

/** Open offer: only the creator is known (lender for lend offers, borrower for borrow offers). */
export const offerFeeTag = (side: 'lend' | 'borrow', creator: string, ctx: FeeContext | null): FeeTag => {
  if (!ctx) return UNKNOWN_TAG;
  const parties = side === 'lend' ? { lender: creator, borrower: UNKNOWN_PARTY } : { lender: UNKNOWN_PARTY, borrower: creator };
  const feeRates = loanFeeRates(parties, ctx.info, ctx.config);
  const p = ctx.info.get(creator);
  if (!p) return { feeProfile: false, feeProfileReason: null, feeRates };
  const role = side === 'lend' ? 'lender' : 'borrower';
  return { feeProfile: true, feeProfileReason: `Creator (${role}) has an admin-set fee profile (${rates(p)}); ${MODEL_NOTE}`, feeRates };
};

/** Active loan: origination bills at the borrower's profile, repay and liquidation at the lender's. */
export const loanFeeTag = (lender: string, borrower: string, ctx: FeeContext | null): FeeTag => {
  if (!ctx) return UNKNOWN_TAG;
  const r = loanFeeRates({ lender, borrower }, ctx.info, ctx.config);
  if (!r.lenderProfile && !r.borrowerProfile) return { feeProfile: false, feeProfileReason: null, feeRates: r };
  const who = r.lenderProfile && r.borrowerProfile ? 'Lender and borrower have' : r.lenderProfile ? 'Lender has' : 'Borrower has';
  const parts = [
    r.borrowerProfile && r.originationFeeBps !== null ? `origination ${pct(r.originationFeeBps)}` : null,
    r.lenderProfile && r.repayFeeBps !== null ? `repay ${pct(r.repayFeeBps)}` : null,
    r.lenderProfile && r.liquidationFeeBps !== null ? `liquidation ${pct(r.liquidationFeeBps)}` : null,
  ].filter(Boolean);
  return { feeProfile: true, feeProfileReason: `${who} an admin-set fee profile (${parts.join(', ')}); ${MODEL_NOTE}`, feeRates: r };
};
