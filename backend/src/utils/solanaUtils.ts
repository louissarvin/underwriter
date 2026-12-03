import { isAddress } from '@solana/kit';

/** True for a base58 32-byte Solana public key. */
export const isPubkey = (v: unknown): v is string => typeof v === 'string' && v.length >= 32 && v.length <= 44 && isAddress(v);

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
export const OFFERBOOK_PROGRAM_ID = 'offerbkFMvVfpQhL8ZQ5iromnjct5rz3r52B9ewu3ie';
