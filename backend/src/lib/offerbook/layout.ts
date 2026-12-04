/**
 * Jupiter Offerbook account layouts (fixed-offset repr(C) zero-copy structs behind an 8-byte Anchor discriminator).
 * Offsets come from the on-chain IDL; see underwriter/OFFERBOOK_DECODING.md. Do not use a Borsh decoder here.
 */
import { getAddressDecoder } from '@solana/kit';

export const DISCRIMINATOR_HEX = {
  Loan: '14c34675a5e3b601',
  Offer: 'd7583c47aaa249e5',
  User: '9f755fe3ef973aec',
  Config: '9b0caae01efacc82',
  YieldMarket: '8c77d206ed15f4e3',
} as const;

export type AccountKind = keyof typeof DISCRIMINATOR_HEX;

export const ACCOUNT_SIZE: Record<AccountKind, number> = {
  Loan: 808,
  Offer: 1224,
  User: 208,
  Config: 536,
  YieldMarket: 464,
};

export const LOAN_STATUS = ['Active', 'Repaid', 'Defaulted'] as const;
export const LOAN_TYPE = ['Classic', 'Leverage'] as const;
export const OFFER_SIDE = ['Principal', 'Collateral'] as const;
export const OFFER_STATUS = ['Active', 'PartiallyFilled', 'Fulfilled', 'Cancelled'] as const;
export const ASSET_KIND = ['None', 'Token', 'ClassicNft', 'ProgrammableNft', 'CoreNft'] as const;
export const FILTER_KIND = ['NoFilter', 'Collection', 'FirstVerifiedCreator', 'CollectionWithAttribute'] as const;

export type LoanStatus = (typeof LOAN_STATUS)[number];
export type LoanType = (typeof LOAN_TYPE)[number];
export type OfferSide = (typeof OFFER_SIDE)[number];
export type OfferStatus = (typeof OFFER_STATUS)[number];
export type AssetKind = (typeof ASSET_KIND)[number];
export type FilterKind = (typeof FILTER_KIND)[number];
export type LoanOutcome = 'repaid' | 'defaulted_claimed' | 'overdue_unclaimed' | 'active';

export const YEAR_SECONDS = 31_536_000n;
const BPS = 10_000n;

export const discriminatorBytes = (kind: AccountKind): Uint8Array => Uint8Array.from(Buffer.from(DISCRIMINATOR_HEX[kind], 'hex'));

export interface Asset {
  kind: AssetKind;
  /** Token/NFT mint, or the Metaplex Core asset address for CoreNft. Null for None. */
  mint: string | null;
  /** Null for CoreNft and None. */
  tokenProgram: string | null;
}

export interface DecodedLoan {
  pubkey: string;
  lender: string;
  borrower: string;
  /** Taker who filled the offer (not the offer maker). */
  taker: string;
  offer: string;
  status: LoanStatus;
  loanType: LoanType;
  fillIndex: bigint;
  principal: Asset;
  collateral: Asset;
  apyBps: number;
  durationS: number;
  principalAmount: bigint;
  collateralAmount: bigint;
  interest: bigint;
  createdAt: number;
  expiredAt: number;
  updatedAt: number;
  extendable: boolean;
  extensionCount: number;
  repaidPrincipal: bigint;
  outcome: LoanOutcome;
}

export interface DecodedOffer {
  pubkey: string;
  creator: string;
  side: OfferSide;
  status: OfferStatus;
  principal: Asset;
  collateral: Asset;
  filter: { kind: FilterKind; key: string | null };
  principalAmount: bigint;
  remainingPrincipal: bigint;
  collateralAmount: bigint;
  remainingCollateral: bigint;
  apyBps: number;
  durationS: number;
  createdAt: number;
  expiredAt: number;
  updatedAt: number;
  minFillAmount: bigint;
  fillCounter: bigint;
  allowPartialFill: boolean;
  allowExtend: boolean;
  counteredOffer: string | null;
  whitelistedTaker: string | null;
}

export interface DecodedConfig {
  pubkey: string;
  admin: string;
  feeAuthority: string;
  operator: string;
  interestFeeBps: number;
  repayFeeBps: number;
  liquidationFeeBps: number;
  referralRewardsFeeBps: number;
  refereeRewardsFeeBps: number;
  minPrincipalAmount: bigint;
  minCollateralAmount: bigint;
  minDurationS: number;
  minExpiryS: number;
  maxApyBps: number;
  maxDurationS: number;
  maxExpiryS: number;
  isPaused: boolean;
  disableRepayment: boolean;
}

/** Per-user fee override set by the admin (set_user_fee_profile). Bps, same units as the Config rates. */
export interface UserFeeProfile {
  originationFeeBps: number;
  repayFeeBps: number;
  liquidationFeeBps: number;
}

export interface DecodedUser {
  pubkey: string;
  owner: string;
  flags: number;
  /** Null when the profile flag is clear: the Config rates apply. A set profile with 0 means no fee. */
  feeProfile: UserFeeProfile | null;
  totalLenderLoans: bigint;
  totalBorrowerLoans: bigint;
  updatedAt: number;
}

/** User.flags bit for an admin fee profile: set on exactly the 5 users with non-zero fee fields (live, slot 479064493). */
export const USER_FLAG_FEE_PROFILE = 0b10;

const DEFAULT_PUBKEY = '11111111111111111111111111111111';
const addressDecoder = getAddressDecoder();

class Reader {
  private readonly view: DataView;
  constructor(private readonly d: Uint8Array) {
    this.view = new DataView(d.buffer, d.byteOffset, d.byteLength);
  }
  u8 = (o: number): number => this.view.getUint8(o);
  u16 = (o: number): number => this.view.getUint16(o, true);
  u32 = (o: number): number => this.view.getUint32(o, true);
  u64 = (o: number): bigint => this.view.getBigUint64(o, true);
  /** Unix seconds; u64 on chain but always fits a JS number. */
  ts = (o: number): number => Number(this.view.getBigUint64(o, true));
  pk = (o: number): string => addressDecoder.decode(this.d.subarray(o, o + 32));
  optPk = (o: number): string | null => {
    const v = this.pk(o);
    return v === DEFAULT_PUBKEY ? null : v;
  };
}

const enumAt = <T extends readonly string[]>(values: T, tag: number, field: string): T[number] => {
  const v = values[tag];
  if (v === undefined) throw new Error(`offerbook: unknown ${field} tag ${tag}`);
  return v;
};

const assertAccount = (kind: AccountKind, d: Uint8Array): void => {
  if (d.length !== ACCOUNT_SIZE[kind]) throw new Error(`offerbook: ${kind} size ${d.length}, expected ${ACCOUNT_SIZE[kind]}`);
  const disc = discriminatorBytes(kind);
  for (let i = 0; i < 8; i++) {
    if (d[i] !== disc[i]) throw new Error(`offerbook: ${kind} discriminator mismatch`);
  }
};

// Asset is u8 tag + 264-byte payload; payload is always present, even for None.
const readAsset = (r: Reader, o: number): Asset => {
  const kind = enumAt(ASSET_KIND, r.u8(o), 'asset');
  if (kind === 'Token' || kind === 'ClassicNft' || kind === 'ProgrammableNft') {
    return { kind, mint: r.pk(o + 1), tokenProgram: r.pk(o + 33) };
  }
  if (kind === 'CoreNft') return { kind, mint: r.pk(o + 1), tokenProgram: null };
  return { kind, mint: null, tokenProgram: null };
};

/** Defaulted means the lender claimed; Active past expiry is overdue but still repayable until claimed. */
export const loanOutcome = (status: LoanStatus, expiredAt: number, nowSec: number): LoanOutcome => {
  if (status === 'Repaid') return 'repaid';
  if (status === 'Defaulted') return 'defaulted_claimed';
  return expiredAt < nowSec ? 'overdue_unclaimed' : 'active';
};

/** Fixed per-period interest as the program computes it. */
export const expectedInterest = (principalAmount: bigint, apyBps: number, durationS: number): bigint =>
  (principalAmount * BigInt(apyBps) * BigInt(durationS)) / (BPS * YEAR_SECONDS);

export const decodeLoan = (pubkey: string, data: Uint8Array, nowSec: number = Math.floor(Date.now() / 1000)): DecodedLoan => {
  assertAccount('Loan', data);
  const r = new Reader(data);
  const status = enumAt(LOAN_STATUS, r.u8(136), 'loan status');
  const expiredAt = r.ts(736);
  return {
    pubkey,
    lender: r.pk(8),
    borrower: r.pk(40),
    taker: r.pk(72),
    offer: r.pk(104),
    status,
    loanType: enumAt(LOAN_TYPE, r.u8(137), 'loan type'),
    fillIndex: r.u64(144),
    principal: readAsset(r, 152),
    collateral: readAsset(r, 424),
    apyBps: r.u32(696),
    durationS: r.u32(700),
    principalAmount: r.u64(704),
    collateralAmount: r.u64(712),
    interest: r.u64(720),
    createdAt: r.ts(728),
    expiredAt,
    updatedAt: r.ts(744),
    extendable: r.u8(754) !== 0,
    extensionCount: r.u8(755),
    repaidPrincipal: r.u64(760),
    outcome: loanOutcome(status, expiredAt, nowSec),
  };
};

export const decodeOffer = (pubkey: string, data: Uint8Array): DecodedOffer => {
  assertAccount('Offer', data);
  const r = new Reader(data);
  const filterKind = enumAt(FILTER_KIND, r.u8(592), 'offer filter');
  return {
    pubkey,
    creator: r.pk(8),
    side: enumAt(OFFER_SIDE, r.u8(40), 'offer side'),
    status: enumAt(OFFER_STATUS, r.u8(41), 'offer status'),
    principal: readAsset(r, 48),
    collateral: readAsset(r, 320),
    filter: { kind: filterKind, key: filterKind === 'NoFilter' ? null : r.pk(593) },
    principalAmount: r.u64(864),
    remainingPrincipal: r.u64(872),
    collateralAmount: r.u64(880),
    remainingCollateral: r.u64(888),
    apyBps: r.u32(904),
    durationS: r.u32(908),
    createdAt: r.ts(912),
    expiredAt: r.ts(920),
    updatedAt: r.ts(928),
    minFillAmount: r.u64(936),
    fillCounter: r.u64(944),
    allowPartialFill: r.u8(952) !== 0,
    allowExtend: r.u8(954) !== 0,
    counteredOffer: r.optPk(960),
    whitelistedTaker: r.optPk(992),
  };
};

export const decodeConfig = (pubkey: string, data: Uint8Array): DecodedConfig => {
  assertAccount('Config', data);
  const r = new Reader(data);
  return {
    pubkey,
    admin: r.pk(8),
    feeAuthority: r.pk(40),
    operator: r.pk(136),
    interestFeeBps: r.u16(80),
    repayFeeBps: r.u16(82),
    liquidationFeeBps: r.u16(84),
    referralRewardsFeeBps: r.u16(86),
    refereeRewardsFeeBps: r.u16(88),
    minPrincipalAmount: r.u64(96),
    minCollateralAmount: r.u64(104),
    minDurationS: r.u32(112),
    minExpiryS: r.u32(116),
    maxApyBps: r.u32(120),
    maxDurationS: r.u32(124),
    maxExpiryS: r.u32(128),
    isPaused: r.u8(132) !== 0,
    disableRepayment: r.u8(133) !== 0,
  };
};

export const decodeUser = (pubkey: string, data: Uint8Array): DecodedUser => {
  assertAccount('User', data);
  const r = new Reader(data);
  const flags = r.u8(137);
  return {
    pubkey,
    owner: r.pk(8),
    flags,
    feeProfile:
      flags & USER_FLAG_FEE_PROFILE ? { originationFeeBps: r.u16(176), repayFeeBps: r.u16(178), liquidationFeeBps: r.u16(180) } : null,
    totalLenderLoans: r.u64(88),
    totalBorrowerLoans: r.u64(96),
    updatedAt: r.ts(120),
  };
};
