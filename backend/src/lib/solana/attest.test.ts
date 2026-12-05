import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { getAddressEncoder, isAddress, type Address } from '@solana/kit';
import { findAttestationPda, getAttestationDataCodec, SchemaDataType, type Schema } from '@solana/attestation';
import {
  SCHEMAS,
  deriveNonce,
  explorerUrl,
  getSasAddresses,
  parseSecretKey,
  preregDataSchema,
  preregNonceSeed,
  ratingDataSchema,
  ratingNonceSeed,
  ratingV2Address,
  ratingV2InputSchema,
  toRatingV2Onchain,
  fromRatingV2Onchain,
  NO_BREAK_EVEN_BPS,
  type RatingV2Input,
} from './attest.ts';
import { createRateLimiter } from '../../utils/rateLimit.ts';

const h = (s: string): string => createHash('sha256').update(s).digest('hex');
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const fakeSchema = (key: keyof typeof SCHEMAS): Schema => ({
  discriminator: 1,
  credential: '11111111111111111111111111111111' as Address,
  name: SCHEMAS[key].name,
  description: SCHEMAS[key].description,
  layout: SCHEMAS[key].fields.map(([, t]) => t),
  fieldNames: SCHEMAS[key].fields.map(([n]) => n),
  isPaused: false,
  version: 1,
});

describe('nonce derivation', () => {
  test('is sha256(seed) as address bytes, deterministic', () => {
    const seed = preregNonceSeed({ phase: 'pre', config_sha256: h('cfg') });
    const nonce = deriveNonce(seed);
    expect(isAddress(nonce)).toBe(true);
    expect(nonce).toBe(deriveNonce(seed));
    expect(Buffer.from(getAddressEncoder().encode(nonce)).toString('hex')).toBe(h(seed));
  });

  test('pre and post get distinct nonces (one attestation per nonce)', () => {
    const cfg = h('cfg');
    expect(deriveNonce(preregNonceSeed({ phase: 'pre', config_sha256: cfg }))).not.toBe(
      deriveNonce(preregNonceSeed({ phase: 'post', config_sha256: cfg }))
    );
  });

  test('rating seed format', () => {
    expect(ratingNonceSeed({ model: 'uw-v1', mint: USDC, day: '2026-12-08' })).toBe(`rating:uw-v1:${USDC}:2026-12-08`);
  });

  test('attestation PDA is re-derivable from public inputs', async () => {
    const attester = USDC as Address;
    const a = await getSasAddresses(attester);
    const nonce = deriveNonce('rating:uw-v1:x:2026-12-08');
    const [p1] = await findAttestationPda({ credential: a.credential, schema: a.schemas.rating, nonce });
    const [p2] = await findAttestationPda({ credential: a.credential, schema: a.schemas.rating, nonce });
    expect(p1).toBe(p2);
    expect(a.schemas.prereg).not.toBe(a.schemas.rating);
  });
});

describe('schema data', () => {
  const prereg = {
    model: 'uw-v1',
    config_sha256: h('c'),
    eval_plan_sha256: h('p'),
    results_sha256: '',
    phase: 'pre' as const,
    created: '2026-12-08T12:00:00.000Z',
  };
  const rating = {
    mint: USDC,
    model: 'uw-v1',
    day: '2026-12-08',
    pd7_bps: 125,
    max_ltv7_bps: 3500,
    break_even_apy7_bps: 1840,
    inputs_sha256: h('i'),
  };

  test('valid payloads parse', () => {
    expect(preregDataSchema.parse(prereg)).toEqual(prereg);
    expect(ratingDataSchema.parse(rating)).toEqual(rating);
  });

  test('invalid payloads are rejected', () => {
    expect(preregDataSchema.safeParse({ ...prereg, phase: 'later' }).success).toBe(false);
    expect(preregDataSchema.safeParse({ ...prereg, config_sha256: 'abc' }).success).toBe(false);
    expect(preregDataSchema.safeParse({ ...prereg, extra: 1 }).success).toBe(false);
    expect(ratingDataSchema.safeParse({ ...rating, mint: 'nope' }).success).toBe(false);
    expect(ratingDataSchema.safeParse({ ...rating, pd7_bps: 10_001 }).success).toBe(false);
    expect(ratingDataSchema.safeParse({ ...rating, max_ltv7_bps: 1.5 }).success).toBe(false);
    expect(ratingDataSchema.safeParse({ ...rating, day: '08/12/2026' }).success).toBe(false);
  });

  test('round-trips through the SAS data codec for both layouts', () => {
    const pc = getAttestationDataCodec(fakeSchema('prereg'));
    expect(pc.decode(pc.encode(prereg))).toEqual(prereg);
    const rc = getAttestationDataCodec(fakeSchema('rating'));
    expect(rc.decode(rc.encode(rating))).toEqual(rating);
  });

  test('layouts use the expected SAS types', () => {
    expect(SCHEMAS.rating.fields.filter(([, t]) => t === SchemaDataType.U32).map(([n]) => n)).toEqual([
      'pd7_bps',
      'max_ltv7_bps',
      'break_even_apy7_bps',
    ]);
    expect(SCHEMAS.prereg.fields.every(([, t]) => t === SchemaDataType.String)).toBe(true);
  });
});

describe('helpers', () => {
  test('parseSecretKey validates shape without echoing input', () => {
    expect(parseSecretKey(JSON.stringify(Array(64).fill(7))).length).toBe(64);
    expect(() => parseSecretKey('[1,2,3]')).toThrow('64 bytes');
    expect(() => parseSecretKey('secret-ish')).toThrow('not valid JSON');
    try {
      parseSecretKey('secret-ish');
    } catch (e) {
      expect((e as Error).message).not.toContain('secret-ish');
    }
  });

  test('explorer urls', () => {
    expect(explorerUrl('address', 'X', 'devnet')).toBe('https://explorer.solana.com/address/X?cluster=devnet');
    expect(explorerUrl('tx', 'S', 'mainnet')).toBe('https://explorer.solana.com/tx/S');
  });

  test('rate limiter blocks after the limit and resets after the window', () => {
    let t = 0;
    const rl = createRateLimiter(2, 1000, () => t);
    expect(rl.hit('ip')).toBe(0);
    expect(rl.hit('ip')).toBe(0);
    expect(rl.hit('ip')).toBe(1);
    expect(rl.hit('other')).toBe(0);
    t = 1000;
    expect(rl.hit('ip')).toBe(0);
  });
});

describe('rating v2', () => {
  const v2: RatingV2Input = {
    mint: USDC,
    asof_unix: 1_796_000_000,
    pd7_ppm: 1234,
    max_ltv7_bps: 6200,
    break_even_apy7_bps: 1840,
    pd30_ppm: 25_000,
    max_ltv30_bps: 4100,
    break_even_apy30_bps: NO_BREAK_EVEN_BPS,
    haircut_bps: 150,
    ref_ltv_bps: 5000,
    calibrated: true,
    config_sha256: h('cfg'),
    inputs_sha256: h('in'),
    model: 'uw-v1.1',
  };

  test('nonce is the mint, so the PDA needs only (credential, schema, mint)', async () => {
    const a = await getSasAddresses(USDC as Address);
    const [direct] = await findAttestationPda({ credential: a.credential, schema: a.schemas.ratingV2, nonce: USDC as Address });
    expect(await ratingV2Address(USDC as Address, a)).toBe(direct);
    expect(a.schemas.ratingV2).not.toBe(a.schemas.rating);
  });

  test('fixed-width fields sit at constant offsets before the variable tail', () => {
    const codec = getAttestationDataCodec(fakeSchema('ratingV2'));
    const bytes = codec.encode(toRatingV2Onchain(v2) as Parameters<typeof codec.encode>[0]);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(dv.getBigInt64(0, true)).toBe(BigInt(v2.asof_unix));
    expect(dv.getUint32(8, true)).toBe(v2.pd7_ppm);
    expect(dv.getUint32(12, true)).toBe(v2.max_ltv7_bps);
    expect(dv.getUint32(16, true)).toBe(v2.break_even_apy7_bps);
    expect(dv.getUint32(20, true)).toBe(v2.pd30_ppm);
    expect(dv.getUint32(24, true)).toBe(v2.max_ltv30_bps);
    expect(dv.getUint32(28, true)).toBe(NO_BREAK_EVEN_BPS);
    expect(dv.getUint32(32, true)).toBe(v2.haircut_bps);
    expect(dv.getUint32(36, true)).toBe(v2.ref_ltv_bps);
    expect(bytes[40]).toBe(1);
    expect(dv.getUint32(41, true)).toBe(32);
    expect(Buffer.from(bytes.slice(45, 77)).toString('hex')).toBe(v2.config_sha256);
    expect(Buffer.from(bytes.slice(81, 113)).toString('hex')).toBe(v2.inputs_sha256);
    expect(bytes.length).toBe(113 + 4 + v2.model.length);
  });

  test('round-trips and decodes the break-even sentinel as null', () => {
    const codec = getAttestationDataCodec(fakeSchema('ratingV2'));
    const out = fromRatingV2Onchain(codec.decode(codec.encode(toRatingV2Onchain(v2) as Parameters<typeof codec.encode>[0])));
    const { mint: _m, ...rest } = v2;
    expect(out).toEqual({ ...rest, break_even_apy7: 0.184, break_even_apy30: null });
  });

  test('input validation', () => {
    expect(ratingV2InputSchema.parse(v2)).toEqual(v2);
    expect(ratingV2InputSchema.safeParse({ ...v2, pd7_ppm: 1_000_001 }).success).toBe(false);
    expect(ratingV2InputSchema.safeParse({ ...v2, max_ltv30_bps: 10_001 }).success).toBe(false);
    expect(ratingV2InputSchema.safeParse({ ...v2, config_sha256: 'xyz' }).success).toBe(false);
    expect(ratingV2InputSchema.safeParse({ ...v2, mint: 'not-a-mint' }).success).toBe(false);
    expect(ratingV2InputSchema.safeParse({ ...v2, asof_unix: 1.5 }).success).toBe(false);
    expect(ratingV2InputSchema.safeParse({ ...v2, extra: 1 }).success).toBe(false);
  });
});

describe('v2 expiry rules', () => {
  test('expiry 0 (SAS "never") is rejected, as is a past expiry', async () => {
    const { v2ExpiryValid } = await import('./attest.ts');
    expect(v2ExpiryValid(0n, 1_000)).toBe(false);
    expect(v2ExpiryValid(999n, 1_000)).toBe(false);
    expect(v2ExpiryValid(1_000n, 1_000)).toBe(false);
    expect(v2ExpiryValid(1_001n, 1_000)).toBe(true);
  });

  test('a refresh never shortens an existing expiry, capped at 14 days', async () => {
    const { effectiveV2Ttl, RATING_V2_MAX_TTL_SEC } = await import('./attest.ts');
    const asof = 1_800_000_000;
    const h36 = 36 * 3600;
    // No account yet, or an existing expiry sooner than the new one: the requested TTL wins
    expect(effectiveV2Ttl(h36, null, asof)).toBe(h36);
    expect(effectiveV2Ttl(h36, asof + 3600, asof)).toBe(h36);
    // A 192h batch is still live: a 36h refresh keeps its expiry
    expect(effectiveV2Ttl(h36, asof + 192 * 3600, asof)).toBe(192 * 3600);
    expect(asof + effectiveV2Ttl(h36, asof + 192 * 3600, asof)).toBe(asof + 192 * 3600);
    // An invalid 0 expiry carries nothing over
    expect(effectiveV2Ttl(h36, 0, asof)).toBe(h36);
    // Never past the cap
    expect(effectiveV2Ttl(h36, asof + 30 * 86_400, asof)).toBe(RATING_V2_MAX_TTL_SEC);
  });
});
