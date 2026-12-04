/**
 * Read-only mainnet reads for Offerbook accounts. Never builds or signs transactions.
 */
import {
  address,
  createSolanaRpc,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Decoder,
  getProgramDerivedAddress,
  isSolanaError,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  type Address,
  type Base64EncodedBytes,
} from '@solana/kit';
import { z } from 'zod';
import { HELIUS_API_KEY, SOLANA_RPC_URL } from '../../config/main-config.ts';
import { getEarnTokens } from '../jupiter/lendRate.ts';
import { OFFERBOOK_PROGRAM_ID } from '../../utils/solanaUtils.ts';
import { ACCOUNT_SIZE, discriminatorBytes, type AccountKind, type Asset, type DecodedOffer } from './layout.ts';
import { isReplay, replaySnapshot } from './snapshot.ts';

export const ASSOCIATED_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const HELIUS_URL = 'https://mainnet.helius-rpc.com/';
const REQUEST_TIMEOUT_MS = 90_000;
const MAX_ATTEMPTS = 6;
const BATCH = 100;
const HELIUS_PAGE = 5_000;
// 100 pages x 5,000 is far above any Offerbook account count; stops a cursor that never ends
const HELIUS_MAX_PAGES = 100;

export interface RawAccount {
  pubkey: string;
  data: Uint8Array;
}

export type ReadCommitment = 'confirmed' | 'finalized';

export interface ProgramAccountsResult {
  /** Slot the snapshot was read at; feed back as changedSinceSlot. */
  slot: bigint;
  accounts: RawAccount[];
  /** True when only accounts changed since a slot were returned. */
  incremental: boolean;
}

let rpcSingleton: ReturnType<typeof createSolanaRpc> | null = null;
export const getRpc = (): ReturnType<typeof createSolanaRpc> => (rpcSingleton ??= createSolanaRpc(SOLANA_RPC_URL));

export const heliusEnabled = (): boolean => HELIUS_API_KEY.length > 0;

class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs: number | null
  ) {
    super(`HTTP ${status}`);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const retryAfter = (headers: Headers | undefined): number | null => {
  const v = headers?.get('retry-after');
  const s = v ? Number(v) : NaN;
  return Number.isFinite(s) && s >= 0 ? Math.min(s * 1000, 60_000) : null;
};

const transientInfo = (e: unknown): { transient: boolean; waitMs: number | null } => {
  if (isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    const { statusCode, headers } = e.context;
    return { transient: statusCode === 429 || statusCode >= 500, waitMs: retryAfter(headers) };
  }
  if (e instanceof HttpStatusError) return { transient: e.status === 429 || e.status >= 500, waitMs: e.retryAfterMs };
  // fetch network failures and our own timeouts
  if (e instanceof TypeError) return { transient: true, waitMs: null };
  if (e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError')) return { transient: true, waitMs: null };
  return { transient: false, waitMs: null };
};

/** Retries 429/5xx/network errors with exponential backoff and jitter. */
export const withRetry = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const { transient, waitMs } = transientInfo(e);
      if (!transient || attempt >= MAX_ATTEMPTS) throw e;
      const backoff = waitMs ?? Math.min(1000 * 2 ** (attempt - 1), 20_000) + Math.floor(Math.random() * 500);
      console.warn(JSON.stringify({ level: 'warn', mod: 'offerbook.rpc', msg: 'retry', label, attempt, backoffMs: backoff }));
      await sleep(backoff);
    }
  }
};

const programAddress = (): Address => address(OFFERBOOK_PROGRAM_ID);

const b64ToBytes = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'));

const fetchViaKit = async (kind: AccountKind, commitment: ReadCommitment): Promise<ProgramAccountsResult> => {
  const disc = Buffer.from(discriminatorBytes(kind)).toString('base64') as Base64EncodedBytes;
  const res = await withRetry(`gPA:${kind}`, () =>
    getRpc()
      .getProgramAccounts(programAddress(), {
        encoding: 'base64',
        withContext: true,
        commitment,
        filters: [{ dataSize: BigInt(ACCOUNT_SIZE[kind]) }, { memcmp: { offset: 0n, bytes: disc, encoding: 'base64' } }],
      })
      .send({ abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  );
  return {
    slot: res.context.slot,
    incremental: false,
    accounts: res.value.map((a) => ({ pubkey: a.pubkey, data: b64ToBytes(a.account.data[0]) })),
  };
};

interface HeliusV2Page {
  context: { slot: number };
  value: { accounts: { pubkey: string; account: { data: [string, string] } }[]; paginationKey: string | null };
}

const heliusCall = async <T>(method: string, params: unknown[]): Promise<T> => {
  const url = `${HELIUS_URL}?api-key=${encodeURIComponent(HELIUS_API_KEY)}`;
  return withRetry(method, async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new HttpStatusError(res.status, retryAfter(res.headers));
    const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    // Never include the URL in errors: it carries the API key.
    if (body.error) throw new Error(`${method} failed: ${body.error.code} ${body.error.message}`);
    if (body.result === undefined) throw new Error(`${method} failed: empty result`);
    return body.result;
  });
};

/** Helius getProgramAccountsV2: 1 credit per page, paginated, optional changedSinceSlot. */
const fetchViaHelius = async (kind: AccountKind, commitment: ReadCommitment, changedSinceSlot?: bigint): Promise<ProgramAccountsResult> => {
  const disc = getBase58Decoder().decode(discriminatorBytes(kind));
  const accounts: RawAccount[] = [];
  const seen = new Set<string>();
  let paginationKey: string | null = null;
  let slot: bigint | null = null;
  let pages = 0;
  do {
    if (++pages > HELIUS_MAX_PAGES) throw new Error(`getProgramAccountsV2 ${kind}: more than ${HELIUS_MAX_PAGES} pages`);
    const cfg: Record<string, unknown> = {
      encoding: 'base64',
      commitment,
      withContext: true,
      limit: HELIUS_PAGE,
      filters: [{ dataSize: ACCOUNT_SIZE[kind] }, { memcmp: { offset: 0, bytes: disc } }],
    };
    if (paginationKey) cfg.paginationKey = paginationKey;
    if (changedSinceSlot !== undefined) cfg.changedSinceSlot = Number(changedSinceSlot);
    const page: HeliusV2Page = await heliusCall<HeliusV2Page>('getProgramAccountsV2', [OFFERBOOK_PROGRAM_ID, cfg]);
    // First page's slot is the safe lower bound for the next incremental read.
    slot ??= BigInt(page.context.slot);
    for (const a of page.value.accounts) {
      if (seen.has(a.pubkey)) continue;
      seen.add(a.pubkey);
      accounts.push({ pubkey: a.pubkey, data: b64ToBytes(a.account.data[0]) });
    }
    // Helius docs: the end is signalled by a null key or by a page with no accounts
    paginationKey = page.value.accounts.length > 0 ? page.value.paginationKey : null;
  } while (paginationKey);
  return { slot: slot ?? 0n, accounts, incremental: changedSinceSlot !== undefined };
};

/** Always hits the chain, even in replay mode; the snapshot recorder uses this. */
export const fetchProgramAccountsLive = (
  kind: AccountKind,
  opts: { commitment?: ReadCommitment; changedSinceSlot?: bigint } = {}
): Promise<ProgramAccountsResult> => {
  const commitment = opts.commitment ?? 'confirmed';
  return heliusEnabled() ? fetchViaHelius(kind, commitment, opts.changedSinceSlot) : fetchViaKit(kind, commitment);
};

/**
 * All program accounts of a kind. Uses Helius V2 when HELIUS_API_KEY is set, plain gPA otherwise.
 * changedSinceSlot is only honoured on Helius; plain gPA always returns the full set.
 * With FIXTURES=1 the committed snapshot section is returned instead, always as a full read.
 */
export const fetchProgramAccounts = async (kind: AccountKind, changedSinceSlot?: bigint): Promise<ProgramAccountsResult> => {
  if (isReplay()) {
    const snap = replaySnapshot();
    return { slot: snap.slots[kind], accounts: snap.accounts[kind], incremental: false };
  }
  return fetchProgramAccountsLive(kind, { changedSinceSlot });
};

export const fetchLoanAccounts = (changedSinceSlot?: bigint): Promise<ProgramAccountsResult> =>
  fetchProgramAccounts('Loan', changedSinceSlot);
export const fetchOfferAccounts = (): Promise<ProgramAccountsResult> => fetchProgramAccounts('Offer');
export const fetchConfigAccount = async (): Promise<RawAccount | null> => (await fetchProgramAccounts('Config')).accounts[0] ?? null;

/** getMultipleAccounts in batches of 100 with a data slice; null for missing accounts. */
const fetchSlices = async (addrs: string[], offset: number, length: number): Promise<Map<string, Uint8Array | null>> => {
  const out = new Map<string, Uint8Array | null>();
  for (let i = 0; i < addrs.length; i += BATCH) {
    const batch = addrs.slice(i, i + BATCH).map((a) => address(a));
    const res = await withRetry('getMultipleAccounts', () =>
      getRpc()
        .getMultipleAccounts(batch, { encoding: 'base64', commitment: 'confirmed', dataSlice: { offset, length } })
        .send({ abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    );
    res.value.forEach((acc, j) => out.set(batch[j] as string, acc ? b64ToBytes(acc.data[0]) : null));
  }
  return out;
};

/** SPL Token and Token-2022 mints both store decimals at byte 44. Null if the mint account is missing. */
export const fetchMintDecimals = async (mints: string[]): Promise<Map<string, number | null>> => {
  if (isReplay()) {
    const known = replaySnapshot().mintDecimals;
    return new Map([...new Set(mints)].map((m) => [m, known.get(m) ?? null]));
  }
  const slices = await fetchSlices([...new Set(mints)], 44, 1);
  const out = new Map<string, number | null>();
  for (const [mint, d] of slices) out.set(mint, d && d.length === 1 ? (d[0] as number) : null);
  return out;
};

const addressEncoder = getAddressEncoder();
const userPdaCache = new Map<string, string>();
const ataCache = new Map<string, string>();

/** Offerbook User PDA: ["user", owner]. */
export const deriveUserPda = async (owner: string): Promise<string> => {
  const hit = userPdaCache.get(owner);
  if (hit) return hit;
  const [pda] = await getProgramDerivedAddress({
    programAddress: programAddress(),
    seeds: ['user', addressEncoder.encode(address(owner))],
  });
  userPdaCache.set(owner, pda);
  return pda;
};

/** Associated token account: seeds [owner, token_program, mint] under the ATA program. */
export const deriveAta = async (owner: string, mint: string, tokenProgram: string): Promise<string> => {
  const key = `${owner}:${mint}:${tokenProgram}`;
  const hit = ataCache.get(key);
  if (hit) return hit;
  const [ata] = await getProgramDerivedAddress({
    programAddress: address(ASSOCIATED_TOKEN_PROGRAM_ID),
    seeds: [addressEncoder.encode(address(owner)), addressEncoder.encode(address(tokenProgram)), addressEncoder.encode(address(mint))],
  });
  ataCache.set(key, ata);
  return ata;
};

/** Escrow ATA for a user's asset; null where escrow is not an ATA (CoreNft) or the asset is None. */
export const deriveEscrowAta = async (owner: string, asset: Asset): Promise<string | null> => {
  if (!asset.mint || !asset.tokenProgram) return null;
  return deriveAta(await deriveUserPda(owner), asset.mint, asset.tokenProgram);
};

/** Token amount (u64 at offset 64, same for Token and Token-2022). Missing account = 0. */
export const fetchTokenBalances = async (atas: string[]): Promise<Map<string, bigint>> => {
  const slices = await fetchSlices([...new Set(atas)], 64, 8);
  const out = new Map<string, bigint>();
  for (const [ata, d] of slices) {
    out.set(ata, d && d.length === 8 ? new DataView(d.buffer, d.byteOffset, 8).getBigUint64(0, true) : 0n);
  }
  return out;
};

/** The asset and amount the maker must hold in escrow for an offer to be fillable. */
export const offerEscrowNeed = (o: DecodedOffer): { asset: Asset; amount: bigint } =>
  o.side === 'Principal' ? { asset: o.principal, amount: o.remainingPrincipal } : { asset: o.collateral, amount: o.remainingCollateral };

export interface YieldMarket {
  mint: string;
  jlMint: string;
  jlTokenProgram: string;
  /** jl share -> underlying rate as a fraction; 1/1 when the Lend API is unavailable (rate only grows). */
  totalAssets: bigint;
  totalSupply: bigint;
}

const lendTokenSchema = z.object({ address: z.string(), totalAssets: z.string().regex(/^\d+$/), totalSupply: z.string().regex(/^\d+$/) });

const fetchJlRates = async (): Promise<Map<string, { totalAssets: bigint; totalSupply: bigint }>> => {
  const out = new Map<string, { totalAssets: bigint; totalSupply: bigint }>();
  try {
    const { body } = await getEarnTokens();
    const parsed = z.array(z.unknown()).parse(body);
    for (const item of parsed) {
      const t = lendTokenSchema.safeParse(item);
      if (t.success && BigInt(t.data.totalSupply) > 0n) {
        out.set(t.data.address, { totalAssets: BigInt(t.data.totalAssets), totalSupply: BigInt(t.data.totalSupply) });
      }
    }
  } catch (e) {
    console.warn(JSON.stringify({ level: 'warn', mod: 'offerbook.rpc', msg: 'jl rates unavailable, using 1:1', err: (e as Error).message }));
  }
  return out;
};

/** Offerbook YieldMarkets (mint -> Jupiter Lend jl-token). Idle escrow of yield-enabled users sits in jl-tokens. */
export const fetchYieldMarkets = async (): Promise<Map<string, YieldMarket>> => {
  const res = await fetchProgramAccounts('YieldMarket');
  const decoder = getAddressDecoder();
  const pairs = res.accounts
    .filter((a) => a.data[392] === 0) // skip paused markets
    .map((a) => ({ mint: decoder.decode(a.data.subarray(8, 40)) as string, jlMint: decoder.decode(a.data.subarray(40, 72)) as string }));
  if (pairs.length === 0) return new Map();
  const owners = await withRetry('getMultipleAccounts:jl', () =>
    getRpc()
      .getMultipleAccounts(pairs.map((p) => address(p.jlMint)), { encoding: 'base64', dataSlice: { offset: 0, length: 0 } })
      .send({ abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  );
  const rates = await fetchJlRates();
  const out = new Map<string, YieldMarket>();
  pairs.forEach((p, i) => {
    const owner = owners.value[i]?.owner;
    if (!owner) return;
    const rate = rates.get(p.jlMint) ?? { totalAssets: 1n, totalSupply: 1n };
    out.set(p.mint, { ...p, jlTokenProgram: owner, ...rate });
  });
  return out;
};

/**
 * Whether each offer's maker escrow covers its remaining size: underlying escrow ATA plus jl-token shares
 * at the Lend exchange rate. Escrow is shared per user and mint, so several offers can each look funded
 * against the same balance. Null = not checkable (Core NFT, None).
 */
export const checkOfferFunding = async (offers: DecodedOffer[]): Promise<Map<string, boolean | null>> => {
  if (isReplay()) {
    const recorded = replaySnapshot().offerFunding;
    return new Map(offers.map((o) => [o.pubkey, recorded.get(o.pubkey) ?? null]));
  }
  const out = new Map<string, boolean | null>();
  const markets = await fetchYieldMarkets();
  const plan = new Map<string, { ata: string; jlAta: string | null; market: YieldMarket | null }>();
  for (const o of offers) {
    const { asset } = offerEscrowNeed(o);
    const ata = await deriveEscrowAta(o.creator, asset);
    if (!ata) {
      out.set(o.pubkey, null);
      continue;
    }
    const market = asset.kind === 'Token' && asset.mint ? (markets.get(asset.mint) ?? null) : null;
    const jlAta = market ? await deriveAta(await deriveUserPda(o.creator), market.jlMint, market.jlTokenProgram) : null;
    plan.set(o.pubkey, { ata, jlAta, market });
  }
  const balances = await fetchTokenBalances([...plan.values()].flatMap((p) => (p.jlAta ? [p.ata, p.jlAta] : [p.ata])));
  for (const o of offers) {
    const p = plan.get(o.pubkey);
    if (!p) continue;
    let available = balances.get(p.ata) ?? 0n;
    if (p.jlAta && p.market) available += ((balances.get(p.jlAta) ?? 0n) * p.market.totalAssets) / p.market.totalSupply;
    out.set(o.pubkey, available >= offerEscrowNeed(o).amount);
  }
  return out;
};
