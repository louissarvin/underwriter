import { describe, expect, test } from 'bun:test';
import type { FeeProfileInfo } from '../offerbook/feeProfiles.ts';
import { loanFeeTag, offerFeeTag, type FeeContext } from './feeTag.ts';

const LENDER = '5BweK3qKxXjuSqKuoJ3hFHz5bUUAHqXfaEpwnJrNRyAg';
const BORROWER = 'E1cD7vYyx8W8w8QfTfJbAv2zMyYVYpqNcEP1ZcTWAPxt';
const OTHER = 'yHCxHBEaJW5tbndqC8JciSThr7U1cqLpdcsvHcx6PRe';
const prof = (wallet: string, o: number, r: number, l: number): FeeProfileInfo => ({ wallet, userPda: wallet, originationFeeBps: o, repayFeeBps: r, liquidationFeeBps: l });
const ctx: FeeContext = {
  info: new Map([
    [LENDER, prof(LENDER, 0, 1000, 10)],
    [BORROWER, prof(BORROWER, 500, 2000, 10)],
  ]),
  config: { originationFeeBps: 2500, repayFeeBps: 1000, liquidationFeeBps: 10 },
};

describe('fee profile tags', () => {
  test('lend offer: creator is the lender; the unknown taker side falls back to Config', () => {
    const t = offerFeeTag('lend', LENDER, ctx);
    expect(t.feeProfile).toBe(true);
    expect(t.feeProfileReason).toBe('Creator (lender) has an admin-set fee profile (origination 0%, repay 10%, liquidation 0.1%); the model assumes the global Config fees');
    expect(t.feeRates).toEqual({ originationFeeBps: 2500, repayFeeBps: 1000, liquidationFeeBps: 10, borrowerProfile: false, lenderProfile: true });
  });

  test('borrow offer: creator is the borrower, so origination uses its rate', () => {
    const t = offerFeeTag('borrow', BORROWER, ctx);
    expect(t.feeProfileReason).toContain('Creator (borrower)');
    expect(t.feeRates).toMatchObject({ originationFeeBps: 500, repayFeeBps: 1000, borrowerProfile: true, lenderProfile: false });
  });

  test('no profile: false with Config rates', () => {
    const t = offerFeeTag('lend', OTHER, ctx);
    expect(t.feeProfile).toBe(false);
    expect(t.feeProfileReason).toBeNull();
    expect(t.feeRates?.repayFeeBps).toBe(1000);
  });

  test('loan: origination from the borrower profile, repay and liquidation from the lender profile', () => {
    expect(loanFeeTag(LENDER, OTHER, ctx).feeProfileReason).toBe('Lender has an admin-set fee profile (repay 10%, liquidation 0.1%); the model assumes the global Config fees');
    const b = loanFeeTag(OTHER, BORROWER, ctx);
    expect(b.feeProfileReason).toBe('Borrower has an admin-set fee profile (origination 5%); the model assumes the global Config fees');
    expect(b.feeRates).toMatchObject({ originationFeeBps: 500, repayFeeBps: 1000, liquidationFeeBps: 10 });
    expect(loanFeeTag(LENDER, BORROWER, ctx).feeRates).toMatchObject({ originationFeeBps: 500, repayFeeBps: 1000 });
    expect(loanFeeTag(OTHER, OTHER, ctx).feeProfile).toBe(false);
  });

  test('unreadable profile set is unknown, never a false negative', () => {
    expect(offerFeeTag('lend', LENDER, null)).toEqual({ feeProfile: null, feeProfileReason: null, feeRates: null });
    expect(loanFeeTag(LENDER, BORROWER, null).feeProfile).toBeNull();
  });
});
