import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeConfig, decodeLoan, decodeOffer, expectedInterest, loanOutcome, ACCOUNT_SIZE } from './layout.ts';
import { copyTerms, newOfferUrl, offerTakeUrl } from './links.ts';

interface Fixture {
  slot: string;
  loans: { pubkey: string; data: string }[];
  offers: { pubkey: string; data: string }[];
  config: { pubkey: string; data: string };
}

const fx = JSON.parse(readFileSync(join(import.meta.dir, '../../../fixtures/chain/offerbook-accounts.json'), 'utf8')) as Fixture;
const bytes = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, 'base64'));
const loanFx = (pk: string): Uint8Array => bytes(fx.loans.find((l) => l.pubkey === pk)!.data);
const offerFx = (pk: string): Uint8Array => bytes(fx.offers.find((o) => o.pubkey === pk)!.data);
// Fixtures were fetched at slot 478861706 (2026-12-08T04:45Z); pin "now" so outcomes stay stable.
const NOW = 1_796_705_130;
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

describe('decodeLoan', () => {
  test('repaid Token loan (spec section 6 worked example)', () => {
    const l = decodeLoan('1Q7FJjKNYoezXwAEe5Ba7oqUw7328NCP6VEZJRQvC7e', loanFx('1Q7FJjKNYoezXwAEe5Ba7oqUw7328NCP6VEZJRQvC7e'), NOW);
    expect(l.lender).toBe('55mfaxV9YqByBEEQsTiPFaQt6uzsKCfBa1ZJK4h3m8HT');
    expect(l.borrower).toBe('1UctSzAktRBbHqq8dEhiZfhP7N3AgMZJzk4vQFAVXqc');
    expect(l.taker).toBe(l.borrower);
    expect(l.offer).toBe('BBtFYo7mh1DzFJFqz6XQhLjaQ7QzhYvAWfWR1L9kUsBS');
    expect(l.status).toBe('Repaid');
    expect(l.outcome).toBe('repaid');
    expect(l.loanType).toBe('Classic');
    expect(l.principal).toEqual({ kind: 'Token', mint: USDC, tokenProgram: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' });
    expect(l.collateral).toEqual({
      kind: 'Token',
      mint: '9cRCn9rGT8V2imeM2BaKs13yhMEais3ruM3rPvTGpump',
      tokenProgram: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
    });
    expect(l.apyBps).toBe(9500);
    expect(l.durationS).toBe(86400);
    expect(l.principalAmount).toBe(615_178_179n);
    expect(l.collateralAmount).toBe(7_170_869_066n);
    expect(l.interest).toBe(1_601_148n);
    expect(l.createdAt).toBe(1_791_555_049);
    expect(l.expiredAt - l.createdAt).toBe(l.durationS);
    expect(l.updatedAt).toBe(1_791_578_379);
  });

  test('defaulted loan maps to defaulted_claimed', () => {
    const l = decodeLoan('1PWgSNFA7YCV1UsrT7YhtqMxUCM9nVbVmzmZiKuNppU', loanFx('1PWgSNFA7YCV1UsrT7YhtqMxUCM9nVbVmzmZiKuNppU'), NOW);
    expect(l.status).toBe('Defaulted');
    expect(l.outcome).toBe('defaulted_claimed');
    expect(l.collateralAmount).toBe(8_874_193_170n);
    expect(l.fillIndex).toBe(4n);
    expect(l.taker).toBe(l.lender); // filled a borrower offer
  });

  test('active past expiry is overdue_unclaimed; NFT collateral', () => {
    const l = decodeLoan('mPinWAWkmCzBdgpgTaPLN9T9tU9eSx8csiw2Aad7SoQ', loanFx('mPinWAWkmCzBdgpgTaPLN9T9tU9eSx8csiw2Aad7SoQ'), NOW);
    expect(l.status).toBe('Active');
    expect(l.expiredAt).toBeLessThan(NOW);
    expect(l.outcome).toBe('overdue_unclaimed');
    expect(l.collateral.kind).toBe('ProgrammableNft');
    expect(l.collateralAmount).toBe(1n);
  });

  test('CoreNft has an asset address and no token program', () => {
    const l = decodeLoan('59G7EsK1vQVvt7xCGpBn82bouxqCMzFnmdeE4GHr1os', loanFx('59G7EsK1vQVvt7xCGpBn82bouxqCMzFnmdeE4GHr1os'), NOW);
    expect(l.collateral).toEqual({ kind: 'CoreNft', mint: '5p9RpM1JGHvv2XSDWgQ8iD27ADeegpa4fcsFFFWzwnuE', tokenProgram: null });
  });

  test('extended loan keeps created_at and moves expired_at', () => {
    const l = decodeLoan('5NqjTa1banBXfybJzdXYcpZapExRYYmfHTx5wYagsfs', loanFx('5NqjTa1banBXfybJzdXYcpZapExRYYmfHTx5wYagsfs'), NOW);
    expect(l.extensionCount).toBe(7);
    expect(l.extendable).toBe(true);
    expect(l.outcome).toBe('active');
    expect(l.expiredAt - l.createdAt).toBeGreaterThan(l.durationS);
  });

  test('leverage loan and partial repayment fields', () => {
    expect(decodeLoan('x', loanFx('14L822k6hMqr3C8beEFxQrxJ9r8aUL4JxoDbgfUisT9J'), NOW).loanType).toBe('Leverage');
    expect(decodeLoan('x', loanFx('121Eq3kp7euKuUaJa2wWGQE3Hx4kBJMnHCrfLLd4Rnxf'), NOW).repaidPrincipal).toBe(773_921_851n);
  });

  test('on-chain invariant: interest == floor(principal*apy*duration/(1e4*31536000)) for every fixture loan', () => {
    expect(fx.loans.length).toBeGreaterThanOrEqual(30);
    for (const { pubkey, data } of fx.loans) {
      const l = decodeLoan(pubkey, bytes(data), NOW);
      expect(l.interest).toBe((l.principalAmount * BigInt(l.apyBps) * BigInt(l.durationS)) / (10_000n * 31_536_000n));
      expect(expectedInterest(l.principalAmount, l.apyBps, l.durationS)).toBe(l.interest);
      expect(l.principal.mint).toBe(USDC);
    }
  });

  test('rejects wrong size and wrong discriminator', () => {
    const good = loanFx('1Q7FJjKNYoezXwAEe5Ba7oqUw7328NCP6VEZJRQvC7e');
    expect(() => decodeLoan('x', good.subarray(0, 800))).toThrow(/size/);
    const bad = new Uint8Array(good);
    bad[0] = bad[0]! ^ 0xff;
    expect(() => decodeLoan('x', bad)).toThrow(/discriminator/);
    expect(() => decodeOffer('x', good)).toThrow();
  });

  test('loanOutcome rule', () => {
    expect(loanOutcome('Repaid', 0, 10)).toBe('repaid');
    expect(loanOutcome('Defaulted', 100, 10)).toBe('defaulted_claimed');
    expect(loanOutcome('Active', 9, 10)).toBe('overdue_unclaimed');
    expect(loanOutcome('Active', 10, 10)).toBe('active');
  });
});

describe('decodeOffer', () => {
  test('partially filled lender offer', () => {
    const o = decodeOffer('14p75XeZDejnhr1p6JSpC7h9MXJPPFY6ANey6aUPTYWP', offerFx('14p75XeZDejnhr1p6JSpC7h9MXJPPFY6ANey6aUPTYWP'));
    expect(o.creator).toBe('9xU7i4H3pY8LZkwspeLVNaQuL8PsAvyjpex1fnr28KxH');
    expect(o.side).toBe('Principal');
    expect(o.status).toBe('PartiallyFilled');
    expect(o.collateral.mint).toBe('CARDSccUMFKoPRZxt5vt3ksUbxEFEcnZ3H2pd3dKxYjp');
    expect(o.principalAmount).toBe(40_000_000_000n);
    expect(o.remainingPrincipal).toBe(37_466_379_288n);
    expect(o.collateralAmount).toBe(301_940_950_380n);
    expect(o.remainingCollateral).toBe(282_815_854_241n);
    expect(o.apyBps).toBe(900);
    expect(o.durationS).toBe(259_200);
    expect(o.fillCounter).toBe(5n);
    expect(o.minFillAmount).toBe(10_002_669n);
    expect(o.allowPartialFill).toBe(true);
    expect(o.filter).toEqual({ kind: 'NoFilter', key: null });
    expect(o.whitelistedTaker).toBeNull();
    expect(o.counteredOffer).toBeNull();
  });

  test('collection-filter NFT offer has None collateral', () => {
    const o = decodeOffer('46YTVrpVsmosXoWe8tia5bz6XVqrrAmDYuRrTGdEc6rN', offerFx('46YTVrpVsmosXoWe8tia5bz6XVqrrAmDYuRrTGdEc6rN'));
    expect(o.collateral).toEqual({ kind: 'None', mint: null, tokenProgram: null });
    expect(o.filter).toEqual({ kind: 'Collection', key: 'SMBtHCCC6RYRutFEPb4gZqeBLUZbMNhRKaMKZZLHi7W' });
  });

  test('borrower offer and counter-offer', () => {
    expect(decodeOffer('x', offerFx('18xvqrtVjFyzZfLKGF19AuBFxDPVhwhmUsUjHe6wQJw')).side).toBe('Collateral');
    expect(decodeOffer('x', offerFx('2AV1AiDzmXnExxvyYrak38kpzPgfKARt5U4wDvxwZWb5')).counteredOffer).toBe(
      '9oYD31yobaSbHQXP8JgjqM7KVUeTiQnr5MNcZuxeV32S'
    );
  });
});

describe('decodeConfig', () => {
  test('live config values', () => {
    const data = bytes(fx.config.data);
    expect(data.length).toBe(ACCOUNT_SIZE.Config);
    const c = decodeConfig(fx.config.pubkey, data);
    expect(c.pubkey).toBe('5bjsMDacvtuRjtSD4j4ARsfP6Ras3dywyyuvsbbnXNQk');
    expect(c.admin).toBe('GpYnS3dPdR4Abj6pf3XbtU2kC8kgN6Lz5y6CuyFt4N79');
    expect(c.feeAuthority).toBe('Edt83Aw3RAELsorwJkt4DDkczrTpHsNeFGzty83TQzuy');
    expect(c.operator).toBe('4ym5kY9RSu6wppgapLVWTTM7uNz8wZZhNzwYv3QxDzQ4');
    expect([c.interestFeeBps, c.repayFeeBps, c.liquidationFeeBps]).toEqual([2500, 1000, 10]);
    expect([c.referralRewardsFeeBps, c.refereeRewardsFeeBps]).toEqual([3000, 2000]);
    expect(c.maxApyBps).toBe(50_000);
    expect(c.maxDurationS).toBe(7_776_000);
    expect(c.minDurationS).toBe(86_400);
    expect(c.minExpiryS).toBe(10_800);
    expect(c.isPaused).toBe(false);
  });
});

describe('links', () => {
  test('deep links and copy text', () => {
    expect(offerTakeUrl('14p75XeZDejnhr1p6JSpC7h9MXJPPFY6ANey6aUPTYWP')).toBe(
      'https://offerbook.jup.ag/borrow?offerId=14p75XeZDejnhr1p6JSpC7h9MXJPPFY6ANey6aUPTYWP'
    );
    expect(newOfferUrl('lend', USDC)).toBe(`https://offerbook.jup.ag/offers/new?side=lend&mint=${USDC}`);
    expect(() => newOfferUrl('lend', 'x"><script>')).toThrow();
    expect(() => offerTakeUrl('not-a-key')).toThrow();
    expect(copyTerms({ apyPct: 32, ltvPct: 50, termDays: 7 })).toBe('APY 32.00%, LTV 50.0%, term 7 days');
    expect(copyTerms({ apyPct: 9.5, ltvPct: 42.25, termDays: 1 })).toBe('APY 9.50%, LTV 42.3%, term 1 day');
    expect(() => copyTerms({ apyPct: NaN, ltvPct: 1, termDays: 1 })).toThrow();
  });
});
