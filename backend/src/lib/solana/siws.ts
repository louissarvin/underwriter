import { verifySignIn } from '@solana/wallet-standard-util';
import { z } from 'zod';
import { isPubkey } from '../../utils/solanaUtils.ts';

export type SignInInput = Parameters<typeof verifySignIn>[0];
export type SignInOutput = Parameters<typeof verifySignIn>[1];

export const SIWS_STATEMENT = 'Sign in to Underwriter. This does not move funds.';
export const SIWS_TTL_MS = 10 * 60 * 1000;
// Wallets may stamp issuedAt slightly ahead of our clock
const CLOCK_SKEW_MS = 60 * 1000;
const MAX_SIGNED_MESSAGE_BYTES = 2048;

/** Issued sign-in input, persisted verbatim in User.siwsInput. */
export interface StoredSignInInput {
  domain: string;
  address: string;
  statement: string;
  nonce: string;
  issuedAt: string;
  expirationTime: string;
  version: string;
  chainId: string;
}

export const buildSignInInput = (
  address: string,
  domain: string,
  nonce: string,
  now: Date = new Date()
): StoredSignInInput => ({
  domain,
  address,
  statement: SIWS_STATEMENT,
  nonce,
  issuedAt: now.toISOString(),
  expirationTime: new Date(now.getTime() + SIWS_TTL_MS).toISOString(),
  version: '1',
  chainId: 'mainnet',
});

const b64 = z.base64().max(4096);

export const nonceBodySchema = z.object({ walletAddress: z.string().refine(isPubkey) }).strict();

// Byte fields arrive base64 encoded because JSON cannot carry Uint8Array
export const verifyBodySchema = z.object({
  input: z.object({ address: z.string().refine(isPubkey), nonce: z.string().min(16).max(64) }).passthrough(),
  output: z.object({
    account: z.object({ address: z.string().refine(isPubkey), publicKey: b64 }).passthrough(),
    signature: b64,
    signedMessage: b64,
    signatureType: z.literal('ed25519').optional(),
  }),
});
export type VerifyBody = z.infer<typeof verifyBodySchema>;

const storedInputSchema = z.object({
  domain: z.string(),
  address: z.string(),
  statement: z.string(),
  nonce: z.string(),
  issuedAt: z.string(),
  expirationTime: z.string(),
  version: z.string(),
  chainId: z.string(),
});

export const parseStoredInput = (v: unknown): StoredSignInInput | null => {
  const r = storedInputSchema.strict().safeParse(v);
  return r.success ? r.data : null;
};

/** Decodes base64 output fields into the Uint8Arrays verifySignIn requires. Null on malformed sizes. */
export const decodeSignInOutput = (output: VerifyBody['output']): SignInOutput | null => {
  const publicKey = new Uint8Array(Buffer.from(output.account.publicKey, 'base64'));
  const signature = new Uint8Array(Buffer.from(output.signature, 'base64'));
  const signedMessage = new Uint8Array(Buffer.from(output.signedMessage, 'base64'));
  if (publicKey.length !== 32 || signature.length !== 64) return null;
  if (signedMessage.length === 0 || signedMessage.length > MAX_SIGNED_MESSAGE_BYTES) return null;
  return {
    account: { address: output.account.address, publicKey, chains: [], features: [] },
    signature,
    signedMessage,
    signatureType: 'ed25519',
  };
};

/**
 * Full SIWS check against the server-issued input. verifySignIn does not check time,
 * nonce freshness or our domain, so those are enforced here.
 */
export const checkSignIn = (
  stored: StoredSignInInput | null,
  storedNonce: string | null,
  body: VerifyBody,
  expectedDomain: string,
  now: Date = new Date()
): boolean => {
  if (!stored || !storedNonce) return false;
  if (stored.nonce !== storedNonce || body.input.nonce !== storedNonce) return false;
  if (stored.address !== body.input.address || stored.address !== body.output.account.address) return false;
  if (stored.domain !== expectedDomain) return false;

  const exp = Date.parse(stored.expirationTime);
  const iat = Date.parse(stored.issuedAt);
  if (!Number.isFinite(exp) || !Number.isFinite(iat)) return false;
  if (now.getTime() >= exp || iat > now.getTime() + CLOCK_SKEW_MS) return false;

  const output = decodeSignInOutput(body.output);
  if (!output) return false;
  try {
    return verifySignIn(stored, output);
  } catch {
    return false;
  }
};
