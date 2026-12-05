import { createHash } from 'node:crypto';
import {
  SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS,
  SchemaDataType,
  decodeAttestation,
  deserializeAttestationData,
  fetchMaybeAttestation,
  getAttestationDecoder,
  fetchMaybeCredential,
  fetchMaybeSchema,
  fetchSchema,
  findAttestationPda,
  findCredentialPda,
  findSchemaPda,
  getChangeAuthorizedSignersInstruction,
  getCloseAttestationInstruction,
  getCreateAttestationInstruction,
  getCreateCredentialInstruction,
  getCreateSchemaInstruction,
  serializeAttestationData,
  type Schema,
} from '@solana/attestation';
import {
  createClient,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  fetchEncodedAccount,
  getAddressDecoder,
  nonDivisibleSequentialInstructionPlan,
  type Address,
  type Base58EncodedBytes,
  type KeyPairSigner,
} from '@solana/kit';
import { solanaRpc } from '@solana/kit-plugin-rpc';
import { payer } from '@solana/kit-plugin-signer';
import { z } from 'zod';
import { ATTESTER_SIGNER_SECRET_KEY, SAS_CLUSTER, SAS_CREDENTIAL_AUTHORITY, SAS_RPC_URL } from '../../config/main-config.ts';
import { prismaQuery } from '../prisma.ts';
import { TtlCache } from '../underwriter/limits.ts';
import { isPubkey } from '../../utils/solanaUtils.ts';

export const CREDENTIAL_NAME = 'underwriter';
export const SCHEMA_VERSION = 1;
/** SAS account discriminator for Attestation; the TS decoder does not check it. */
export const ATTESTATION_DISCRIMINATOR = 2;

type FieldDef = readonly [name: string, type: SchemaDataType];

interface SchemaDef {
  name: string;
  description: string;
  fields: readonly FieldDef[];
}

export const SCHEMAS = {
  prereg: {
    name: 'uw-model-prereg-v1',
    description: 'Underwriter model pre-registration: config, eval plan and results hashes',
    fields: [
      ['model', SchemaDataType.String],
      ['config_sha256', SchemaDataType.String],
      ['eval_plan_sha256', SchemaDataType.String],
      ['results_sha256', SchemaDataType.String],
      ['phase', SchemaDataType.String],
      ['created', SchemaDataType.String],
    ],
  },
  rating: {
    name: 'uw-collateral-rating-v1',
    description: 'Underwriter daily collateral rating: 7d PD, max LTV, break-even APY',
    fields: [
      ['mint', SchemaDataType.String],
      ['model', SchemaDataType.String],
      ['day', SchemaDataType.String],
      ['pd7_bps', SchemaDataType.U32],
      ['max_ltv7_bps', SchemaDataType.U32],
      ['break_even_apy7_bps', SchemaDataType.U32],
      ['inputs_sha256', SchemaDataType.String],
    ],
  },
  // Fixed-width fields first so programs read them at constant offsets; nonce = collateral mint
  ratingV2: {
    name: 'uw-collateral-rating-v2',
    description:
      'Underwriter latest collateral rating, nonce = collateral mint. PD in ppm; LTV, APY, haircut in bps; break-even 4294967295 = none',
    fields: [
      ['asof_unix', SchemaDataType.I64],
      ['pd7_ppm', SchemaDataType.U32],
      ['max_ltv7_bps', SchemaDataType.U32],
      ['break_even_apy7_bps', SchemaDataType.U32],
      ['pd30_ppm', SchemaDataType.U32],
      ['max_ltv30_bps', SchemaDataType.U32],
      ['break_even_apy30_bps', SchemaDataType.U32],
      ['haircut_bps', SchemaDataType.U32],
      ['ref_ltv_bps', SchemaDataType.U32],
      ['calibrated', SchemaDataType.Bool],
      ['config_sha256', SchemaDataType.VecU8],
      ['inputs_sha256', SchemaDataType.VecU8],
      ['model', SchemaDataType.String],
    ],
  },
} as const satisfies Record<string, SchemaDef>;

export type SchemaKey = keyof typeof SCHEMAS;

/** v2 ratings lapse after 36h so a missed daily run fails closed for consumers. */
export const RATING_V2_TTL_SEC = 36 * 3600;
/** A still-valid rating older than this is flagged stale to readers; validity is unaffected. */
export const RATING_V2_STALE_SEC = 48 * 3600;
/** Upper bound for a per-batch TTL override, so a stale rating cannot outlive two weeks. */
export const RATING_V2_MAX_TTL_SEC = 14 * 86_400;
/** Skip a same-claim refresh while the live attestation still has this much life left. */
export const RATING_V2_MIN_REMAINING_SEC = 24 * 3600;
/** Sentinel for "no APY up to the model max breaks even" (u32 max). */
export const NO_BREAK_EVEN_BPS = 4_294_967_295;

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const u32 = z.number().int().min(0).max(4_294_967_295);
const bps = u32.max(10_000);
const ppm = u32.max(1_000_000);
const shortStr = z.string().min(1).max(64);

export const preregDataSchema = z
  .object({
    model: shortStr,
    config_sha256: sha256Hex,
    eval_plan_sha256: sha256Hex,
    // Empty before the final run
    results_sha256: z.union([sha256Hex, z.literal('')]),
    phase: z.enum(['pre', 'post', 'test']),
    created: z.iso.datetime(),
  })
  .strict();
export type PreregData = z.infer<typeof preregDataSchema>;

export const ratingDataSchema = z
  .object({
    mint: z.string().refine(isPubkey),
    model: shortStr,
    day: z.iso.date(),
    pd7_bps: bps,
    max_ltv7_bps: bps,
    break_even_apy7_bps: u32,
    inputs_sha256: sha256Hex,
  })
  .strict();
export type RatingData = z.infer<typeof ratingDataSchema>;

export const ratingV2InputSchema = z
  .object({
    mint: z.string().refine(isPubkey),
    asof_unix: z.number().int().min(1_600_000_000).max(4_102_444_800),
    pd7_ppm: ppm,
    max_ltv7_bps: bps,
    break_even_apy7_bps: u32,
    pd30_ppm: ppm,
    max_ltv30_bps: bps,
    break_even_apy30_bps: u32,
    haircut_bps: bps,
    ref_ltv_bps: bps,
    calibrated: z.boolean(),
    config_sha256: sha256Hex,
    inputs_sha256: sha256Hex,
    model: shortStr,
  })
  .strict();
export type RatingV2Input = z.infer<typeof ratingV2InputSchema>;

const hexToBytes = (hex: string): number[] => Array.from(Buffer.from(hex, 'hex'));
const bytesToHex = (b: unknown): string => Buffer.from(b as number[]).toString('hex');

/** Schema-codec shape of a v2 rating (mint lives in the nonce, not the data). */
export const toRatingV2Onchain = (d: RatingV2Input): Record<string, unknown> => {
  const { mint: _mint, ...rest } = d;
  return {
    ...rest,
    asof_unix: BigInt(d.asof_unix),
    config_sha256: hexToBytes(d.config_sha256),
    inputs_sha256: hexToBytes(d.inputs_sha256),
  };
};

export interface RatingV2Decoded extends Omit<RatingV2Input, 'mint'> {
  /** Null when the model found no break-even APY up to its max. */
  break_even_apy7: number | null;
  break_even_apy30: number | null;
}

/** Inverse of toRatingV2Onchain, with hashes as hex and sentinels decoded. */
export const fromRatingV2Onchain = (raw: Record<string, unknown>): RatingV2Decoded => {
  const be = (v: unknown): number | null => (Number(v) === NO_BREAK_EVEN_BPS ? null : Number(v) / 10_000);
  return {
    asof_unix: Number(raw.asof_unix),
    pd7_ppm: Number(raw.pd7_ppm),
    max_ltv7_bps: Number(raw.max_ltv7_bps),
    break_even_apy7_bps: Number(raw.break_even_apy7_bps),
    pd30_ppm: Number(raw.pd30_ppm),
    max_ltv30_bps: Number(raw.max_ltv30_bps),
    break_even_apy30_bps: Number(raw.break_even_apy30_bps),
    haircut_bps: Number(raw.haircut_bps),
    ref_ltv_bps: Number(raw.ref_ltv_bps),
    calibrated: Boolean(raw.calibrated),
    config_sha256: bytesToHex(raw.config_sha256),
    inputs_sha256: bytesToHex(raw.inputs_sha256),
    model: String(raw.model),
    break_even_apy7: be(raw.break_even_apy7_bps),
    break_even_apy30: be(raw.break_even_apy30_bps),
  };
};

/** Deterministic nonce: sha256(seed) read as a 32-byte address, so anyone can re-derive the attestation PDA. */
export const deriveNonce = (seed: string): Address =>
  getAddressDecoder().decode(createHash('sha256').update(seed, 'utf8').digest());

export const preregNonceSeed = (d: Pick<PreregData, 'phase' | 'config_sha256'>): string =>
  `prereg:${d.phase}:${d.config_sha256}`;
export const ratingNonceSeed = (d: Pick<RatingData, 'model' | 'mint' | 'day'>): string =>
  `rating:${d.model}:${d.mint}:${d.day}`;

export const explorerUrl = (kind: 'address' | 'tx', value: string, cluster: string = SAS_CLUSTER): string =>
  `https://explorer.solana.com/${kind}/${value}${cluster === 'mainnet' ? '' : `?cluster=${cluster}`}`;

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, scope: 'sas', msg, cluster: SAS_CLUSTER, ...extra, ts: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
};

const nowSec = (): number => Math.floor(Date.now() / 1000);

/** Parses a solana-keygen style JSON array of 64 bytes. Never echoes the input. */
export const parseSecretKey = (raw: string, label = 'secret key'): Uint8Array => {
  let arr: unknown;
  try {
    arr = JSON.parse(raw);
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
  if (!Array.isArray(arr) || arr.length !== 64 || !arr.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new Error(`${label} must be a JSON array of 64 bytes`);
  }
  return Uint8Array.from(arr as number[]);
};

/** Public key of the offline credential authority; only used to derive the credential PDA. */
export const credentialAuthority = (): Address => {
  if (!isPubkey(SAS_CREDENTIAL_AUTHORITY)) throw new Error('SAS_CREDENTIAL_AUTHORITY is not a valid public key');
  return SAS_CREDENTIAL_AUTHORITY as Address;
};

export const hasServerSigner = (): boolean => ATTESTER_SIGNER_SECRET_KEY.length > 0;

const buildClient = (signer: KeyPairSigner) => createClient().use(payer(signer)).use(solanaRpc({ rpcUrl: SAS_RPC_URL }));
export type AttesterClient = ReturnType<typeof buildClient>;

/** Hot server signer: an authorized signer on the credential, never its authority. */
export const loadServerSigner = (): Promise<KeyPairSigner> => {
  if (!hasServerSigner()) throw new Error('ATTESTER_SIGNER_SECRET_KEY is not set');
  return createKeyPairSignerFromBytes(parseSecretKey(ATTESTER_SIGNER_SECRET_KEY, 'ATTESTER_SIGNER_SECRET_KEY'));
};

/** @deprecated The server no longer holds the authority key; use credentialAuthority(). Returns only the address. */
export const loadAttesterSigner = async (): Promise<{ address: Address }> => ({ address: credentialAuthority() });

const assertDevnetWrites = (): void => {
  if (SAS_CLUSTER !== 'devnet') throw new Error('SAS writes are restricted to devnet');
};

let clientPromise: Promise<AttesterClient> | null = null;

/** Write client with the server signer as payer and attestation signer. Refuses mainnet writes. */
export const getAttesterClient = (): Promise<AttesterClient> => {
  assertDevnetWrites();
  if (!clientPromise) {
    clientPromise = loadServerSigner().then(buildClient);
    clientPromise.catch(() => (clientPromise = null));
  }
  return clientPromise;
};

/** Client for local admin scripts signing with the offline authority key. */
export const getAuthorityClient = (authority: KeyPairSigner): AttesterClient => {
  assertDevnetWrites();
  return buildClient(authority);
};

let readRpc: ReturnType<typeof createSolanaRpc> | null = null;
const getReadRpc = (): ReturnType<typeof createSolanaRpc> => (readRpc ??= createSolanaRpc(SAS_RPC_URL));

export const findSchemaAddress = async (credential: Address, key: SchemaKey): Promise<Address> =>
  (await findSchemaPda({ credential, name: SCHEMAS[key].name, version: SCHEMA_VERSION }))[0];

export interface SasAddresses {
  attester: Address;
  credential: Address;
  schemas: Record<SchemaKey, Address>;
}

/** Credential and schema PDAs for a credential authority (defaults to ours). */
export const getSasAddresses = async (authority: Address = credentialAuthority()): Promise<SasAddresses> => {
  const [credential] = await findCredentialPda({ authority, name: CREDENTIAL_NAME });
  const keys = Object.keys(SCHEMAS) as SchemaKey[];
  const addrs = await Promise.all(keys.map((k) => findSchemaAddress(credential, k)));
  return { attester: authority, credential, schemas: Object.fromEntries(keys.map((k, i) => [k, addrs[i]])) as Record<SchemaKey, Address> };
};

const layoutMatches = (onchain: Schema, def: SchemaDef): boolean =>
  onchain.layout.length === def.fields.length &&
  def.fields.every(([name, type], i) => onchain.fieldNames[i] === name && onchain.layout[i] === type);

export interface SetupResult extends SasAddresses {
  created: { kind: string; address: Address; signature: string }[];
}

/** Idempotent, authority-only: creates the credential and any missing schema, and fails loudly on drift. */
export const ensureCredentialAndSchemas = async (authority: KeyPairSigner): Promise<SetupResult> => {
  const client = getAuthorityClient(authority);
  const addrs = await getSasAddresses(authority.address);
  const created: SetupResult['created'] = [];

  const cred = await fetchMaybeCredential(client.rpc, addrs.credential);
  if (!cred.exists) {
    const ix = getCreateCredentialInstruction({
      payer: authority,
      credential: addrs.credential,
      authority,
      name: CREDENTIAL_NAME,
      signers: [authority.address],
    });
    const { context } = await client.sendTransaction(ix);
    created.push({ kind: 'credential', address: addrs.credential, signature: context.signature });
    log('info', 'credential created', { address: addrs.credential, signature: context.signature });
  } else if (cred.data.authority !== authority.address) {
    throw new Error('Credential exists under a different authority');
  }

  for (const key of Object.keys(SCHEMAS) as SchemaKey[]) {
    const def = SCHEMAS[key];
    const schemaAddr = addrs.schemas[key];
    const existing = await fetchMaybeSchema(client.rpc, schemaAddr);
    if (existing.exists) {
      if (!layoutMatches(existing.data, def)) throw new Error(`Schema ${def.name} exists with a different layout`);
      continue;
    }
    const ix = getCreateSchemaInstruction({
      payer: authority,
      authority,
      credential: addrs.credential,
      schema: schemaAddr,
      name: def.name,
      description: def.description,
      layout: def.fields.map(([, t]) => t),
      fieldNames: def.fields.map(([n]) => n),
    });
    const { context } = await client.sendTransaction(ix);
    created.push({ kind: `schema:${def.name}`, address: schemaAddr, signature: context.signature });
    log('info', 'schema created', { schema: def.name, address: schemaAddr, signature: context.signature });
  }

  return { ...addrs, created };
};

const SIGNERS_TTL_MS = 60_000;
const signersCache = new Map<string, { at: number; value: Promise<{ authority: Address; signers: Address[] }> }>();

const fetchAuthorizedSigners = async (addr: Address): Promise<{ authority: Address; signers: Address[] }> => {
  const cred = await fetchMaybeCredential(getReadRpc(), addr);
  if (!cred.exists) throw new Error(`Credential ${addr} not found on ${SAS_CLUSTER}`);
  return { authority: cred.data.authority, signers: [...cred.data.authorizedSigners] };
};

/** Credential authority and signer set, cached 60 s (a rotation shows within a minute); failures are not cached. */
export const getAuthorizedSigners = async (credential?: Address, opts: { fresh?: boolean } = {}): Promise<{ authority: Address; signers: Address[] }> => {
  const addr = credential ?? (await getSasAddresses()).credential;
  const hit = signersCache.get(addr);
  if (!opts.fresh && hit && Date.now() - hit.at < SIGNERS_TTL_MS) return hit.value;
  const value = fetchAuthorizedSigners(addr);
  signersCache.set(addr, { at: Date.now(), value });
  value.catch(() => {
    if (signersCache.get(addr)?.value === value) signersCache.delete(addr);
  });
  return value;
};

/** Authority-only: replaces the credential's authorized signer set. */
export const setAuthorizedSigners = async (authority: KeyPairSigner, signers: Address[]): Promise<string> => {
  if (!signers.length) throw new Error('Refusing to leave the credential with no authorized signers');
  if (!signers.every(isPubkey)) throw new Error('Invalid signer address');
  const client = getAuthorityClient(authority);
  const { credential } = await getSasAddresses(authority.address);
  const ix = getChangeAuthorizedSignersInstruction({ payer: authority, authority, credential, signers: [...new Set(signers)] });
  const { context } = await client.sendTransaction(ix);
  log('info', 'authorized signers changed', { credential, signers, signature: context.signature });
  return context.signature;
};

export interface PublishResult {
  status: 'created' | 'exists';
  address: Address;
  nonce: Address;
  nonceSeed: string;
  signature: string | null;
  explorer: string;
  persisted: boolean;
}

// `created` is a publish timestamp, not part of the attested claim, so re-publishing the same claim is a no-op
const sameData = (a: Record<string, unknown>, b: Record<string, unknown>, def: SchemaDef): boolean =>
  def.fields.every(([n]) => n === 'created' || String(a[n]) === String(b[n]));

// Creation tx is the oldest signature touching the PDA
const findCreationSignature = async (client: AttesterClient, addr: Address): Promise<string | null> => {
  try {
    const sigs = await client.rpc.getSignaturesForAddress(addr, { limit: 100 }).send();
    return sigs.length ? sigs[sigs.length - 1]!.signature : null;
  } catch (err) {
    log('warn', 'signature lookup failed', { address: addr, err: (err as Error).message });
    return null;
  }
};

// The index table is a convenience; the chain is the source of truth, so DB failure never blocks publishing
const persistRecord = async (
  schemaName: string,
  address: Address,
  nonce: Address,
  signature: string | null,
  data: Record<string, unknown>,
  mutable = false
): Promise<boolean> => {
  try {
    await prismaQuery.attestationRecord.upsert({
      where: { address },
      create: { cluster: SAS_CLUSTER, schemaName, address, nonce, signature: signature ?? '', data: data as object },
      // v2 reuses one PDA per mint, so the row tracks the latest refresh
      update: mutable ? { signature: signature ?? '', data: data as object } : signature ? { signature } : {},
    });
    return true;
  } catch (err) {
    log('warn', 'attestation record not persisted', { address, err: (err as Error).message.slice(0, 300) });
    return false;
  }
};

const loadLiveSchema = async (client: AttesterClient, key: SchemaKey, schemaAddr: Address): Promise<Schema> => {
  const def = SCHEMAS[key];
  const schema = await fetchMaybeSchema(client.rpc, schemaAddr);
  if (!schema.exists) throw new Error(`Schema ${def.name} missing on ${SAS_CLUSTER}; run scripts/sas-setup.ts`);
  if (schema.data.isPaused) throw new Error(`Schema ${def.name} is paused`);
  if (!layoutMatches(schema.data, def)) throw new Error(`Schema ${def.name} layout drifted from code`);
  return schema.data;
};

const publish = async (key: SchemaKey, data: Record<string, unknown>, nonceSeed: string): Promise<PublishResult> => {
  const def = SCHEMAS[key];
  const client = await getAttesterClient();
  const signer = client.payer;
  const { credential, schemas } = await getSasAddresses();
  const schemaAddr = schemas[key];
  const nonce = deriveNonce(nonceSeed);
  const [attestation] = await findAttestationPda({ credential, schema: schemaAddr, nonce });
  const schema = await loadLiveSchema(client, key, schemaAddr);

  const finish = async (status: PublishResult['status'], signature: string | null): Promise<PublishResult> => ({
    status,
    address: attestation,
    nonce,
    nonceSeed,
    signature,
    explorer: explorerUrl('address', attestation),
    persisted: await persistRecord(def.name, attestation, nonce, signature, data),
  });

  const checkExisting = async (): Promise<PublishResult | null> => {
    const existing = await fetchMaybeAttestation(client.rpc, attestation);
    if (!existing.exists) return null;
    const onchain = deserializeAttestationData<Record<string, unknown>>(schema, existing.data.data);
    if (!sameData(onchain, data, def)) {
      log('error', 'attestation exists with different data', { address: attestation, nonceSeed });
      throw new Error(`Attestation for ${nonceSeed} already exists with different data`);
    }
    return finish('exists', await findCreationSignature(client, attestation));
  };

  const prior = await checkExisting();
  if (prior) return prior;

  const ix = getCreateAttestationInstruction({
    payer: signer,
    authority: signer,
    credential,
    schema: schemaAddr,
    attestation,
    nonce,
    expiry: 0,
    data: serializeAttestationData(schema, data),
  });
  try {
    const { context } = await client.sendTransaction(ix);
    log('info', 'attestation created', { schema: def.name, address: attestation, signature: context.signature, nonceSeed });
    return finish('created', context.signature);
  } catch (err) {
    // A concurrent publisher may have won the race for the same PDA
    const raced = await checkExisting().catch(() => null);
    if (raced) return raced;
    log('error', 'attestation create failed', { schema: def.name, address: attestation, err: (err as Error).message });
    throw err;
  }
};

export const publishPrereg = (input: PreregData): Promise<PublishResult> => {
  const data = preregDataSchema.parse(input);
  return publish('prereg', data, preregNonceSeed(data));
};

export const publishRating = (input: RatingData): Promise<PublishResult> => {
  const data = ratingDataSchema.parse(input);
  return publish('rating', data, ratingNonceSeed(data));
};

/** v2 attestation PDA for a mint: ["attestation", credential, ratingV2 schema, mint]. */
export const ratingV2Address = async (mint: Address, addrs?: SasAddresses): Promise<Address> => {
  const { credential, schemas } = addrs ?? (await getSasAddresses());
  return (await findAttestationPda({ credential, schema: schemas.ratingV2, nonce: mint }))[0];
};

export interface RatingV2PublishResult {
  status: 'created' | 'refreshed' | 'unchanged';
  address: Address;
  mint: Address;
  signature: string | null;
  expiry: number;
  explorer: string;
  txExplorer: string | null;
  persisted: boolean;
}

/** A refresh never brings an existing expiry forward (a short-TTL batch must not undo a long one); capped at 14 days. */
export const effectiveV2Ttl = (ttlSec: number, existingExpiry: number | null, asofUnix: number): number =>
  Math.min(RATING_V2_MAX_TTL_SEC, Math.max(ttlSec, existingExpiry && existingExpiry > 0 ? existingExpiry - asofUnix : 0));

// asof moves every run, so it is not part of the claim
const sameV2Claim = (a: RatingV2Decoded, b: RatingV2Input): boolean =>
  (Object.keys(b) as (keyof RatingV2Input)[]).every((k) => k === 'mint' || k === 'asof_unix' || a[k as keyof RatingV2Decoded] === b[k]);

/**
 * Publishes the latest rating for a mint. SAS has no update instruction, so a refresh is CloseAttestation and
 * CreateAttestation in one atomic transaction: consumers never see a gap, and a failed create keeps the old rating.
 */
export const publishRatingV2 = async (
  input: RatingV2Input,
  opts: { force?: boolean; persist?: boolean; ttlSec?: number } = {}
): Promise<RatingV2PublishResult> => {
  const d = ratingV2InputSchema.parse(input);
  const ttl = opts.ttlSec ?? RATING_V2_TTL_SEC;
  if (!Number.isInteger(ttl) || ttl < 2 * 3600 || ttl > RATING_V2_MAX_TTL_SEC) throw new Error('ttlSec must be an integer in [2h, 14d]');
  const now = nowSec();
  if (d.asof_unix > now + 300) throw new Error('Rating asof is in the future');
  if (d.asof_unix + ttl <= now + 3600) throw new Error('Rating is too old to publish');

  const client = await getAttesterClient();
  const signer = client.payer;
  const addrs = await getSasAddresses();
  const schemaAddr = addrs.schemas.ratingV2;
  const mint = d.mint as Address;
  const attestation = await ratingV2Address(mint, addrs);
  const schema = await loadLiveSchema(client, 'ratingV2', schemaAddr);

  const existing = await fetchMaybeAttestation(client.rpc, attestation);
  const expiry = d.asof_unix + effectiveV2Ttl(ttl, existing.exists ? Number(existing.data.expiry) : null, d.asof_unix);
  const base = { address: attestation, mint, expiry, explorer: explorerUrl('address', attestation) };
  if (existing.exists && !opts.force) {
    const prev = fromRatingV2Onchain(deserializeAttestationData<Record<string, unknown>>(schema, existing.data.data));
    const remaining = Number(existing.data.expiry) - now;
    // After a key rotation the old signature no longer verifies, so re-sign even an unchanged claim
    if (sameV2Claim(prev, d) && remaining > RATING_V2_MIN_REMAINING_SEC && existing.data.signer === signer.address) {
      return { ...base, status: 'unchanged', expiry: Number(existing.data.expiry), signature: null, txExplorer: null, persisted: false };
    }
  }

  const create = getCreateAttestationInstruction({
    payer: signer,
    authority: signer,
    credential: addrs.credential,
    schema: schemaAddr,
    attestation,
    nonce: mint,
    expiry: BigInt(expiry),
    data: serializeAttestationData(schema, toRatingV2Onchain(d)),
  });
  const plan = existing.exists
    ? nonDivisibleSequentialInstructionPlan([
        getCloseAttestationInstruction({ payer: signer, authority: signer, credential: addrs.credential, attestation }),
        create,
      ])
    : create;

  const status: RatingV2PublishResult['status'] = existing.exists ? 'refreshed' : 'created';
  try {
    const { context } = await client.sendTransaction(plan);
    log('info', `rating v2 ${status}`, { mint, address: attestation, signature: context.signature, expiry });
    const persisted =
      opts.persist === false ? false : await persistRecord(SCHEMAS.ratingV2.name, attestation, mint, context.signature, { ...d, expiry }, true);
    return { ...base, status, signature: context.signature, txExplorer: explorerUrl('tx', context.signature), persisted };
  } catch (err) {
    log('error', `rating v2 ${status} failed`, { mint, address: attestation, err: (err as Error).message.slice(0, 300) });
    throw err;
  }
};

/** Revokes a mint's v2 rating (consumers then see no account) and returns the rent to the server signer. */
export const closeRatingV2 = async (mint: Address): Promise<string | null> => {
  const client = await getAttesterClient();
  const signer = client.payer;
  const addrs = await getSasAddresses();
  const attestation = await ratingV2Address(mint, addrs);
  const existing = await fetchMaybeAttestation(client.rpc, attestation);
  if (!existing.exists) return null;
  const ix = getCloseAttestationInstruction({ payer: signer, authority: signer, credential: addrs.credential, attestation });
  const { context } = await client.sendTransaction(ix);
  log('info', 'rating v2 closed', { mint, address: attestation, signature: context.signature });
  return context.signature;
};

export interface RatingV2Account {
  address: Address;
  mint: Address;
  signer: Address;
  expiry: number;
  /** Rent held by the account; CloseAttestation moves all of it to the payer. */
  lamports: bigint;
  /** Lapsed under our v2 rule (expiry 0 counts as lapsed, see v2ExpiryValid). */
  lapsed: boolean;
}

// Attestation layout (SAS program/src/state/attestation.rs): discriminator u8, nonce, credential, schema, ...
const ATTESTATION_CREDENTIAL_OFFSET = 1n + 32n;
const ATTESTATION_SCHEMA_OFFSET = 1n + 32n + 32n;
// base58 of the single byte 0x02
const ATTESTATION_DISCRIMINATOR_B58 = '3';

interface RawRatingV2 {
  address: Address;
  lamports: bigint;
  attestation: ReturnType<ReturnType<typeof getAttestationDecoder>['decode']>;
}

/** Read-only getProgramAccounts on the SAS program: every attestation under our credential and the v2 rating schema. */
const fetchRatingV2Accounts = async (addrs: SasAddresses): Promise<RawRatingV2[]> => {
  const res = await getReadRpc()
    .getProgramAccounts(SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS, {
      encoding: 'base64',
      filters: [
        { memcmp: { offset: 0n, bytes: ATTESTATION_DISCRIMINATOR_B58 as Base58EncodedBytes, encoding: 'base58' } },
        { memcmp: { offset: ATTESTATION_CREDENTIAL_OFFSET, bytes: addrs.credential as Base58EncodedBytes, encoding: 'base58' } },
        { memcmp: { offset: ATTESTATION_SCHEMA_OFFSET, bytes: addrs.schemas.ratingV2 as Base58EncodedBytes, encoding: 'base58' } },
      ],
    })
    .send({ abortSignal: AbortSignal.timeout(60_000) });
  const decoder = getAttestationDecoder();
  return res.map(({ pubkey, account }) => ({ address: pubkey, lamports: account.lamports, attestation: decoder.decode(new Uint8Array(Buffer.from(account.data[0], 'base64'))) }));
};

/** Read-only: every v2 rating account under our credential, via getProgramAccounts on the SAS program. */
export const listRatingV2Accounts = async (now = nowSec()): Promise<RatingV2Account[]> => {
  const addrs = await getSasAddresses();
  return (await fetchRatingV2Accounts(addrs))
    .map(({ address, lamports, attestation: a }) => ({ address, mint: a.nonce, signer: a.signer, expiry: Number(a.expiry), lamports, lapsed: !v2ExpiryValid(a.expiry, now) }))
    .sort((x, y) => x.expiry - y.expiry);
};

export interface RatingV2IndexRow {
  address: Address;
  mint: Address;
  signer: Address;
  expiry: number;
  /** Same shape the publisher stores in AttestationRecord.data: the rating fields, mint and expiry. */
  data: Record<string, unknown>;
  asofUnix: number;
  /** The signer is in the credential's current authorized set. */
  signerAuthorized: boolean;
}

/**
 * Read-only: every v2 rating under our credential, decoded with the on-chain schema. Accounts whose address is not the
 * PDA for their nonce, or whose data does not decode, are skipped. Three RPC reads in total (gPA, schema, signers).
 */
export const readRatingV2Index = async (): Promise<RatingV2IndexRow[]> => {
  const addrs = await getSasAddresses();
  const raw = await fetchRatingV2Accounts(addrs);
  if (!raw.length) return [];
  const schemaAddr = addrs.schemas.ratingV2;
  if (v2SchemaCache?.address !== schemaAddr) v2SchemaCache = { address: schemaAddr, schema: (await fetchSchema(getReadRpc(), schemaAddr)).data };
  const { signers } = await getAuthorizedSigners(addrs.credential);
  const out: RatingV2IndexRow[] = [];
  for (const { address, attestation: a } of raw) {
    if ((await ratingV2Address(a.nonce, addrs)) !== address) continue;
    let rating: RatingV2Decoded;
    try {
      rating = fromRatingV2Onchain(deserializeAttestationData<Record<string, unknown>>(v2SchemaCache.schema, a.data));
    } catch {
      continue;
    }
    const { break_even_apy7: _a, break_even_apy30: _b, ...fields } = rating;
    out.push({ address, mint: a.nonce, signer: a.signer, expiry: Number(a.expiry), asofUnix: rating.asof_unix, data: { mint: a.nonce, ...fields, expiry: Number(a.expiry) }, signerAuthorized: signers.includes(a.signer) });
  }
  return out.sort((x, y) => (x.mint < y.mint ? -1 : 1));
};

/** Read-only: the newest transaction signature touching an attestation (its create, or the latest close-and-create refresh). */
export const latestAttestationSignature = async (address: Address): Promise<string | null> => {
  const sigs = await getReadRpc().getSignaturesForAddress(address, { limit: 1 }).send({ abortSignal: AbortSignal.timeout(15_000) });
  return sigs[0]?.signature ?? null;
};

/**
 * Closes one lapsed v2 rating and returns the rent to the server signer. Re-reads the account first and refuses one that is
 * valid again (the worker re-created it), not ours, or not a v2 rating. Not atomic with that read: run outside the
 * ratings worker window (src/workers/ratings.ts SCHEDULE).
 */
export const closeLapsedRatingV2 = async (attestation: Address): Promise<{ signature: string; lamports: bigint } | null> => {
  const client = await getAttesterClient();
  const addrs = await getSasAddresses();
  const existing = await fetchMaybeAttestation(client.rpc, attestation);
  if (!existing.exists) return null;
  const a = existing.data;
  if (a.credential !== addrs.credential || a.schema !== addrs.schemas.ratingV2) throw new Error('Not an Underwriter v2 rating');
  if ((await ratingV2Address(a.nonce, addrs)) !== attestation) throw new Error('Address is not the v2 rating PDA for its nonce');
  if (v2ExpiryValid(a.expiry)) throw new Error('Rating is valid again; not closing');
  const signer = client.payer;
  const ix = getCloseAttestationInstruction({ payer: signer, authority: signer, credential: addrs.credential, attestation });
  const { context } = await client.sendTransaction(ix);
  log('info', 'lapsed rating v2 closed', { mint: a.nonce, address: attestation, signature: context.signature });
  return { signature: context.signature, lamports: existing.lamports };
};

export interface DecodedAttestation {
  address: Address;
  cluster: string;
  credential: Address;
  credentialAuthority: Address | null;
  schema: Address;
  schemaName: string;
  schemaVersion: number;
  signer: Address;
  nonce: Address;
  expiry: string;
  expired: boolean;
  data: Record<string, unknown>;
  explorer: string;
}

const jsonSafe = (v: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'bigint' ? x.toString() : x]));

const isExpired = (expiry: bigint, now = nowSec()): boolean => expiry !== 0n && BigInt(now) >= expiry;

/** v2 ratings must carry an expiry: SAS treats 0 as never expiring, which a price-based rating cannot honour. */
export const v2ExpiryValid = (expiry: bigint, now = nowSec()): boolean => expiry > 0n && BigInt(now) < expiry;

/** Read-only decode of any SAS attestation account. Null if missing, not owned by SAS, or not an attestation. */
export const readAttestation = async (addr: Address): Promise<DecodedAttestation | null> => {
  const rpc = getReadRpc();
  const encoded = await fetchEncodedAccount(rpc, addr);
  if (!encoded.exists || encoded.programAddress !== SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS) return null;
  if (encoded.data[0] !== ATTESTATION_DISCRIMINATOR) return null;

  let att;
  try {
    att = decodeAttestation(encoded);
  } catch {
    return null;
  }
  // PDA check proves this is an attestation account, not a credential or schema decoded as one
  const [expected] = await findAttestationPda({ credential: att.data.credential, schema: att.data.schema, nonce: att.data.nonce });
  if (expected !== addr) return null;
  const schema = await fetchSchema(rpc, att.data.schema);
  const cred = await fetchMaybeCredential(rpc, att.data.credential);
  const raw = deserializeAttestationData<Record<string, unknown>>(schema.data, att.data.data);
  const data = schema.data.name === SCHEMAS.ratingV2.name ? (fromRatingV2Onchain(raw) as unknown as Record<string, unknown>) : raw;
  const expiry = att.data.expiry;

  return {
    address: addr,
    cluster: SAS_CLUSTER,
    credential: att.data.credential,
    credentialAuthority: cred.exists ? cred.data.authority : null,
    schema: att.data.schema,
    schemaName: schema.data.name,
    schemaVersion: schema.data.version,
    signer: att.data.signer,
    nonce: att.data.nonce,
    expiry: expiry.toString(),
    expired: schema.data.name === SCHEMAS.ratingV2.name ? !v2ExpiryValid(expiry) : isExpired(expiry),
    data: jsonSafe(data),
    explorer: explorerUrl('address', addr),
  };
};

export type RatingCheck = 'owner' | 'discriminator' | 'pda' | 'credential' | 'schema' | 'nonce' | 'notExpired' | 'signerAuthorized';

export interface RatingVerification {
  mint: Address;
  address: Address;
  cluster: string;
  valid: boolean;
  checks: Record<RatingCheck, boolean>;
  trusted: { credential: Address; schema: Address; authority: Address };
  signer: Address | null;
  expiry: number | null;
  rating: RatingV2Decoded | null;
  /** ISO time the rating was computed (asof_unix). */
  ratedAt: string | null;
  ageSec: number | null;
  /** Older than RATING_V2_STALE_SEC; a stale rating can still be valid until its expiry. */
  stale: boolean | null;
  explorer: string;
}

// Layout is immutable on chain, so the pinned schema is fetched once per process
let v2SchemaCache: { address: Address; schema: Schema } | null = null;

/**
 * Read-only consumer check for a mint's v2 rating, mirroring the SAS README recipe plus a live signer check.
 * Null if no account exists at the derived PDA (never issued, or closed = revoked).
 */
export const verifyRating = async (mint: Address): Promise<RatingVerification | null> => {
  const rpc = getReadRpc();
  const addrs = await getSasAddresses();
  const schemaAddr = addrs.schemas.ratingV2;
  const address = await ratingV2Address(mint, addrs);
  const encoded = await fetchEncodedAccount(rpc, address);
  if (!encoded.exists) return null;

  const checks: Record<RatingCheck, boolean> = {
    owner: encoded.programAddress === SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS,
    discriminator: encoded.data[0] === ATTESTATION_DISCRIMINATOR,
    pda: true,
    credential: false,
    schema: false,
    nonce: false,
    notExpired: false,
    signerAuthorized: false,
  };
  const out: RatingVerification = {
    mint,
    address,
    cluster: SAS_CLUSTER,
    valid: false,
    checks,
    trusted: { credential: addrs.credential, schema: schemaAddr, authority: addrs.attester },
    signer: null,
    expiry: null,
    rating: null,
    ratedAt: null,
    ageSec: null,
    stale: null,
    explorer: explorerUrl('address', address),
  };
  if (!checks.owner || !checks.discriminator) return out;

  let att;
  try {
    att = decodeAttestation(encoded).data;
  } catch {
    return out;
  }
  checks.credential = att.credential === addrs.credential;
  checks.schema = att.schema === schemaAddr;
  checks.nonce = att.nonce === mint;
  checks.notExpired = v2ExpiryValid(att.expiry);
  out.signer = att.signer;
  out.expiry = Number(att.expiry);

  // A signer rotated out of the credential stops vouching for anything it signed
  if (checks.credential) {
    const { signers } = await getAuthorizedSigners(addrs.credential);
    checks.signerAuthorized = signers.includes(att.signer);
  }
  if (checks.schema) {
    if (v2SchemaCache?.address !== schemaAddr) v2SchemaCache = { address: schemaAddr, schema: (await fetchSchema(rpc, schemaAddr)).data };
    try {
      out.rating = fromRatingV2Onchain(deserializeAttestationData<Record<string, unknown>>(v2SchemaCache.schema, att.data));
    } catch {
      out.rating = null;
    }
  }
  if (out.rating) {
    out.ratedAt = new Date(out.rating.asof_unix * 1000).toISOString();
    out.ageSec = Math.max(0, nowSec() - out.rating.asof_unix);
    out.stale = out.ageSec > RATING_V2_STALE_SEC;
  }
  out.valid = Object.values(checks).every(Boolean) && out.rating !== null;
  return out;
};

// One devnet read per mint per 30 s however many pages and Blinks ask; a close (revocation) shows within that window
const RATING_VERIFY_TTL_MS = 30_000;
const verified = new TtlCache<RatingVerification | null>(RATING_VERIFY_TTL_MS, 2_000);

/** verifyRating behind a per-mint 30 s cache with in-flight dedupe. Read failures are not cached; a cached pass is re-read once its expiry passes. */
export const verifyRatingCached = (mint: Address): Promise<RatingVerification | null> => {
  const hit = verified.peek(mint);
  const lapsed = !!hit?.checks.notExpired && hit.expiry !== null && !v2ExpiryValid(BigInt(hit.expiry));
  return verified.get(mint, () => verifyRating(mint), lapsed ? 0 : undefined);
};
