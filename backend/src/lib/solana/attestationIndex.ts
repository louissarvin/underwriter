/**
 * Fills the AttestationRecord index from chain, so /attestations is complete on a fresh database (db:seed only adds the
 * pre-registration rows). Read-only: devnet getProgramAccounts, the schema and the signer set, plus one signature lookup
 * per new or refreshed rating, capped per run. No transactions and no signer key.
 */
import { SAS_CLUSTER } from '../../config/main-config.ts';
import { prismaQuery } from '../prisma.ts';
import { latestAttestationSignature, readRatingV2Index, SCHEMAS, type RatingV2IndexRow } from './attest.ts';
import { mapLimit } from '../underwriter/limits.ts';
import { sleep } from '../../utils/miscUtils.ts';

// devnet RPC courtesy: signature lookups per run, one at a time and spaced; 2 in flight lost 81 of 91 to rate limits
export const MAX_SIGNATURE_LOOKUPS = 120;
const SIGNATURE_CONCURRENCY = 1;
const SIGNATURE_GAP_MS = 150;
const RETRIES = [1_000, 3_000, 8_000];

/** Signature lookup with backoff on rate limits; failures are counted by kind only, since RPC errors can carry the URL. */
export const withRetry = async <T>(fn: () => Promise<T>, wait: (ms: number) => Promise<void>, retries: readonly number[] = RETRIES): Promise<T> => {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const limited = /429|rate|too many/i.test(err instanceof Error ? err.message : '');
      if (!limited || i >= retries.length) throw err;
      await wait(retries[i]);
    }
  }
};

export interface IndexedRow {
  signature: string;
  expiry: number | null;
  asofUnix: number | null;
}

export interface AttestationIndexDeps {
  read: () => Promise<RatingV2IndexRow[]>;
  existing: (addresses: string[]) => Promise<Map<string, IndexedRow>>;
  signatureOf: (address: string) => Promise<string | null>;
  upsert: (row: RatingV2IndexRow, signature: string) => Promise<void>;
  maxLookups?: number;
  /** Pause between signature lookups. */
  gap?: () => Promise<void>;
}

export interface IndexSyncResult {
  onChain: number;
  skippedUnauthorized: number;
  created: number;
  updated: number;
  unchanged: number;
  signaturesFetched: number;
  /** Lookups that still failed after retries; those rows get their signature on a later run. */
  signatureFailures: number;
}

/** One pass: upserts every authorized on-chain rating whose expiry, asof or signature differs from the index. */
export const syncAttestationIndex = async (deps: AttestationIndexDeps): Promise<IndexSyncResult> => {
  const rows = await deps.read();
  // Anyone authorized on our credential can write it, but a signer rotated out no longer vouches for its ratings
  const trusted = rows.filter((r) => r.signerAuthorized);
  const have = await deps.existing(trusted.map((r) => r.address));
  const out: IndexSyncResult = { onChain: rows.length, skippedUnauthorized: rows.length - trusted.length, created: 0, updated: 0, unchanged: 0, signaturesFetched: 0, signatureFailures: 0 };
  const todo = trusted.filter((r) => {
    const h = have.get(r.address);
    const same = h && h.expiry === r.expiry && h.asofUnix === r.asofUnix && h.signature !== '';
    if (same) out.unchanged++;
    return !same;
  });
  let budget = deps.maxLookups ?? MAX_SIGNATURE_LOOKUPS;
  await mapLimit(todo, SIGNATURE_CONCURRENCY, async (r) => {
    const h = have.get(r.address);
    // Same rating, only the signature missing, and no budget left: keep the row as it is
    let signature = h && h.expiry === r.expiry && h.asofUnix === r.asofUnix ? h.signature : '';
    if (budget > 0) {
      budget--;
      const s = await deps.signatureOf(r.address).catch(() => {
        out.signatureFailures++;
        return null;
      });
      if (s) {
        signature = s;
        out.signaturesFetched++;
      }
      await deps.gap?.();
    }
    await deps.upsert(r, signature);
    if (h) out.updated++;
    else out.created++;
  });
  return out;
};

const V2 = SCHEMAS.ratingV2.name;

export const prismaIndexDeps: AttestationIndexDeps = {
  read: readRatingV2Index,
  existing: async (addresses) => {
    const rows = await prismaQuery.attestationRecord.findMany({ where: { address: { in: addresses } }, select: { address: true, signature: true, data: true } });
    return new Map(
      rows.map((r) => {
        const d = (r.data ?? {}) as { expiry?: unknown; asof_unix?: unknown };
        return [r.address, { signature: r.signature, expiry: typeof d.expiry === 'number' ? d.expiry : null, asofUnix: typeof d.asof_unix === 'number' ? d.asof_unix : null }];
      })
    );
  },
  signatureOf: (address) => withRetry(() => latestAttestationSignature(address as never), sleep),
  gap: () => sleep(SIGNATURE_GAP_MS),
  upsert: async (r, signature) => {
    // createdAt follows the rating time, so the newest-first index orders by when each rating was computed
    const createdAt = new Date(r.asofUnix * 1000);
    await prismaQuery.attestationRecord.upsert({
      where: { address: r.address },
      create: { cluster: SAS_CLUSTER, schemaName: V2, address: r.address, nonce: r.mint, signature, data: r.data as object, createdAt },
      update: { signature, data: r.data as object, createdAt },
    });
  },
};
