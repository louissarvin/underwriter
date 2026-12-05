import { beforeAll, describe, expect, test } from 'bun:test';
import { generateKeyPair, getAddressEncoder, getAddressFromPublicKey, signBytes } from '@solana/kit';
import { createSignInMessage } from '@solana/wallet-standard-util';
import { buildSignInInput, checkSignIn, parseStoredInput, verifyBodySchema, type StoredSignInInput, type VerifyBody } from './siws.ts';

const DOMAIN = 'underwriter.test';
const NONCE = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345';
const b64 = (u: Uint8Array): string => Buffer.from(u).toString('base64');

let keys: CryptoKeyPair;
let address: string;

beforeAll(async () => {
  keys = await generateKeyPair();
  address = await getAddressFromPublicKey(keys.publicKey);
});

// What a wallet does: render the SIWS message from the input and sign it
const walletSign = async (input: StoredSignInInput, signAs = keys): Promise<VerifyBody> => {
  const signedMessage = createSignInMessage(input);
  const signature = await signBytes(signAs.privateKey, signedMessage);
  return verifyBodySchema.parse({
    input: { ...input },
    output: {
      account: { address, publicKey: b64(getAddressEncoder().encode(address as never) as Uint8Array) },
      signature: b64(signature),
      signedMessage: b64(signedMessage),
    },
  });
};

describe('SIWS verify', () => {
  test('valid signature verifies', async () => {
    const input = buildSignInInput(address, DOMAIN, NONCE);
    const body = await walletSign(input);
    expect(checkSignIn(input, NONCE, body, DOMAIN)).toBe(true);
  });

  test('stored input round-trips through JSON (as in User.siwsInput)', async () => {
    const input = buildSignInInput(address, DOMAIN, NONCE);
    const body = await walletSign(input);
    const stored = parseStoredInput(JSON.parse(JSON.stringify(input)));
    expect(checkSignIn(stored, NONCE, body, DOMAIN)).toBe(true);
  });

  test('tampered message fails', async () => {
    const input = buildSignInInput(address, DOMAIN, NONCE);
    const body = await walletSign(input);
    const msg = Buffer.from(body.output.signedMessage, 'base64').toString('utf8').replace('does not move', 'does move');
    const tampered = { ...body, output: { ...body.output, signedMessage: b64(new TextEncoder().encode(msg)) } };
    expect(checkSignIn(input, NONCE, tampered, DOMAIN)).toBe(false);
  });

  test('flipped signature byte fails', async () => {
    const input = buildSignInInput(address, DOMAIN, NONCE);
    const body = await walletSign(input);
    const sig = Buffer.from(body.output.signature, 'base64');
    sig[0] ^= 1;
    expect(checkSignIn(input, NONCE, { ...body, output: { ...body.output, signature: sig.toString('base64') } }, DOMAIN)).toBe(false);
  });

  test('signature by a different key fails', async () => {
    const other = await generateKeyPair();
    const input = buildSignInInput(address, DOMAIN, NONCE);
    expect(checkSignIn(input, NONCE, await walletSign(input, other), DOMAIN)).toBe(false);
  });

  test('wrong domain fails (signed for another site)', async () => {
    const input = buildSignInInput(address, 'evil.example', NONCE);
    const body = await walletSign(input);
    expect(checkSignIn(input, NONCE, body, DOMAIN)).toBe(false);
  });

  test('message signed for another domain against our stored input fails', async () => {
    const ours = buildSignInInput(address, DOMAIN, NONCE);
    const body = await walletSign({ ...ours, domain: 'evil.example' });
    expect(checkSignIn(ours, NONCE, body, DOMAIN)).toBe(false);
  });

  test('expired input fails', async () => {
    const issued = new Date(Date.now() - 11 * 60 * 1000);
    const input = buildSignInInput(address, DOMAIN, NONCE, issued);
    const body = await walletSign(input);
    expect(checkSignIn(input, NONCE, body, DOMAIN)).toBe(false);
    expect(checkSignIn(input, NONCE, body, DOMAIN, new Date(issued.getTime() + 1000))).toBe(true);
  });

  test('reused nonce fails once the stored nonce is cleared', async () => {
    const input = buildSignInInput(address, DOMAIN, NONCE);
    const body = await walletSign(input);
    expect(checkSignIn(input, NONCE, body, DOMAIN)).toBe(true);
    expect(checkSignIn(null, null, body, DOMAIN)).toBe(false);
    expect(checkSignIn(input, null, body, DOMAIN)).toBe(false);
  });

  test('replay of an old signature after a new nonce was issued fails', async () => {
    const old = buildSignInInput(address, DOMAIN, NONCE);
    const body = await walletSign(old);
    const fresh = buildSignInInput(address, DOMAIN, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ');
    expect(checkSignIn(fresh, fresh.nonce, body, DOMAIN)).toBe(false);
  });

  test('client-supplied nonce must match the stored one', async () => {
    const input = buildSignInInput(address, DOMAIN, NONCE);
    const body = await walletSign(input);
    const forged = { ...body, input: { ...body.input, nonce: 'ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ' } };
    expect(checkSignIn(input, NONCE, forged, DOMAIN)).toBe(false);
  });

  test('malformed byte lengths are rejected', async () => {
    const input = buildSignInInput(address, DOMAIN, NONCE);
    const body = await walletSign(input);
    const short = { ...body, output: { ...body.output, signature: b64(new Uint8Array(10)) } };
    expect(checkSignIn(input, NONCE, short, DOMAIN)).toBe(false);
  });

  test('schema rejects plain-array bytes and bad addresses', () => {
    expect(verifyBodySchema.safeParse({ input: {}, output: {} }).success).toBe(false);
    expect(
      verifyBodySchema.safeParse({
        input: { address: 'not-a-key', nonce: NONCE },
        output: { account: { address: 'x', publicKey: [1, 2] }, signature: [], signedMessage: [] },
      }).success
    ).toBe(false);
  });

  test('stored input with unexpected fields is rejected', () => {
    const input = buildSignInInput('11111111111111111111111111111111', DOMAIN, NONCE);
    expect(parseStoredInput({ ...input, resources: ['x'] })).toBeNull();
    expect(parseStoredInput(null)).toBeNull();
  });
});
