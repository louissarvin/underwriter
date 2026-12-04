import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { feeProfilesFromUsers, isFeeProfileLoan, loanFeeRates, type FeeProfileInfo } from './feeProfiles.ts';
import { decodeLoan, decodeUser, USER_FLAG_FEE_PROFILE } from './layout.ts';
import { decodeSnapshot, SNAPSHOT_PATH } from './snapshot.ts';

const snap = decodeSnapshot(readFileSync(SNAPSHOT_PATH));
const users = snap.accounts.User.map((a) => decodeUser(a.pubkey, a.data));
const profiles = feeProfilesFromUsers(users);
const info = new Map(profiles.map((p) => [p.wallet, p]));
const CONFIG = { originationFeeBps: 2500, repayFeeBps: 1000, liquidationFeeBps: 10 };

const u16 = (d: Uint8Array, o: number): number => new DataView(d.buffer, d.byteOffset, d.byteLength).getUint16(o, true);

describe('User fee profile decode (snapshot slot 479064493)', () => {
  test('exactly the five admin profiles, values cross-checked with Offerbook /protocol/fees?wallet=', () => {
    const byWallet = Object.fromEntries(profiles.map((p) => [p.wallet, [p.originationFeeBps, p.repayFeeBps, p.liquidationFeeBps]]));
    expect(byWallet).toEqual({
      '5BweK3et5op83y8XnLgA1qELbqKspiFEzJjNcQDsrTtY': [0, 1000, 10],
      '8VaCHVccjAyjswTnT2nop8zLiRfMP4JhZZVcD3MbWVpE': [500, 0, 10],
      E1cD7vNqWCJsucHCHjBstB4pXxZ9gU7SymnsABEE8zhd: [0, 1000, 10],
      E4hGk9HfCzRvR38KiPZGmfaVqcvww2pwiFG5fsGVxB79: [0, 2000, 10],
      ECS5PPBJcvimwjaNH1AKGp2bupoEVscwEt3fDR1rrRZz: [0, 2000, 10],
    });
  });

  test('the flag, not non-zero fee bytes, marks a profile; no unflagged user carries fee bytes', () => {
    for (const a of snap.accounts.User) {
      const flagged = (a.data[137]! & USER_FLAG_FEE_PROFILE) !== 0;
      const bytes = u16(a.data, 176) | u16(a.data, 178) | u16(a.data, 180);
      if (!flagged) expect(bytes).toBe(0);
    }
    // 0 inside a set profile means no fee at all, so it must survive decoding.
    expect(info.get('8VaCHVccjAyjswTnT2nop8zLiRfMP4JhZZVcD3MbWVpE')!.repayFeeBps).toBe(0);
  });
});

describe('fee profile loan helpers', () => {
  const p = (wallet: string, o: number, r: number, l: number): FeeProfileInfo => ({ wallet, userPda: `${wallet}pda`, originationFeeBps: o, repayFeeBps: r, liquidationFeeBps: l });
  const m = new Map([['L', p('L', 0, 2000, 10)], ['B', p('B', 500, 0, 0)]]);

  test('origination is billed at the borrower rate, repay and liquidation at the lender rate', () => {
    expect(loanFeeRates({ lender: 'L', borrower: 'B' }, m, CONFIG)).toEqual({
      originationFeeBps: 500,
      repayFeeBps: 2000,
      liquidationFeeBps: 10,
      borrowerProfile: true,
      lenderProfile: true,
    });
    // Profiles sit on the payer: the lender's origination 0 and the borrower's repay 0 do not apply here.
    expect(loanFeeRates({ lender: 'B', borrower: 'L' }, m, CONFIG)).toEqual({
      originationFeeBps: 0,
      repayFeeBps: 0,
      liquidationFeeBps: 0,
      borrowerProfile: true,
      lenderProfile: true,
    });
  });

  test('falls back to Config rates, or null when Config is unknown', () => {
    expect(loanFeeRates({ lender: 'x', borrower: 'y' }, m, CONFIG)).toMatchObject({ originationFeeBps: 2500, repayFeeBps: 1000, liquidationFeeBps: 10 });
    expect(loanFeeRates({ lender: 'L', borrower: 'y' }, m, null)).toMatchObject({ originationFeeBps: null, repayFeeBps: 2000, liquidationFeeBps: 10 });
  });

  test('isFeeProfileLoan tags either side', () => {
    expect(isFeeProfileLoan({ lender: 'L', borrower: 'y' }, m)).toBe(true);
    expect(isFeeProfileLoan({ lender: 'x', borrower: 'B' }, m)).toBe(true);
    expect(isFeeProfileLoan({ lender: 'x', borrower: 'y' }, m)).toBe(false);
  });

  test('cohort size on the snapshot: 148 loans, 73 still open', () => {
    const loans = snap.accounts.Loan.map((a) => decodeLoan(a.pubkey, a.data, snap.asOfSec)).filter((l) => isFeeProfileLoan(l, info));
    expect(loans).toHaveLength(148);
    expect(loans.filter((l) => l.status === 'Active')).toHaveLength(73);
  });
});
