/**
 * Deep links into offerbook.jup.ag. The app reads only `offerId` on /borrow and `side` + `mint` on /offers/new;
 * it accepts no APY/LTV/term params, so suggested terms are given as copyable text instead.
 */
import { isPubkey } from '../../utils/solanaUtils.ts';

export const OFFERBOOK_APP_URL = 'https://offerbook.jup.ag';

export type NewOfferSide = 'lend' | 'borrow';

/** Opens the take panel for a lender offer (borrower fills it). */
export const offerTakeUrl = (offerPubkey: string): string => {
  if (!isPubkey(offerPubkey)) throw new Error('offerTakeUrl: invalid offer pubkey');
  const url = new URL('/borrow', OFFERBOOK_APP_URL);
  url.searchParams.set('offerId', offerPubkey);
  return url.toString();
};

/** Opens the create-offer form for a collateral mint. */
export const newOfferUrl = (side: NewOfferSide, mint: string): string => {
  if (side !== 'lend' && side !== 'borrow') throw new Error('newOfferUrl: side must be lend or borrow');
  if (!isPubkey(mint)) throw new Error('newOfferUrl: invalid mint');
  const url = new URL('/offers/new', OFFERBOOK_APP_URL);
  url.searchParams.set('side', side);
  url.searchParams.set('mint', mint);
  return url.toString();
};

export interface Terms {
  /** Simple annual rate, in percent (32 = 32%). */
  apyPct: number;
  /** Loan to value at origination, in percent. */
  ltvPct: number;
  termDays: number;
}

const fmtDays = (d: number): string => {
  const v = Number.isInteger(d) ? String(d) : d.toFixed(1);
  return `${v} ${d === 1 ? 'day' : 'days'}`;
};

/** Human copy of suggested terms, e.g. "APY 32.00%, LTV 50.0%, term 7 days". */
export const copyTerms = ({ apyPct, ltvPct, termDays }: Terms): string => {
  if (![apyPct, ltvPct, termDays].every(Number.isFinite) || apyPct < 0 || ltvPct < 0 || termDays <= 0) {
    throw new Error('copyTerms: terms must be finite and non-negative, term > 0');
  }
  return `APY ${apyPct.toFixed(2)}%, LTV ${ltvPct.toFixed(1)}%, term ${fmtDays(termDays)}`;
};
