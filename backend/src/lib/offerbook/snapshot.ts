/**
 * Offline Offerbook snapshot: raw program account bytes as gzip JSON, replayed through the normal sync path
 * when FIXTURES=1. A judge can compare any terminal loan byte for byte with mainnet getAccountInfo.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { z } from 'zod';
import { FIXTURE_MODE, FIXTURES_DIR } from '../coingecko/fixtures.ts';
import { ACCOUNT_SIZE, DISCRIMINATOR_HEX, discriminatorBytes, type AccountKind } from './layout.ts';
import type { RawAccount } from './rpc.ts';

export const SNAPSHOT_PATH = path.join(FIXTURES_DIR, 'chain', 'offerbook-snapshot.json.gz');
export const ENRICHMENT_PATH = path.join(FIXTURES_DIR, 'chain', 'ob-loan-enrichment.json.gz');
export const ACCOUNT_KINDS = Object.keys(DISCRIMINATOR_HEX) as AccountKind[];

export const isReplay = (): boolean => FIXTURE_MODE === 'replay';

const digits = z.string().regex(/^\d+$/);
const pubkeyStr = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const sha = z.string().regex(/^[0-9a-f]{64}$/);

const sectionSchema = z.object({
  slot: digits,
  count: z.number().int().nonnegative(),
  sha256: sha,
  accounts: z.array(z.object({ pubkey: pubkeyStr, data: z.string() })),
});

const snapshotSchema = z.object({
  version: z.literal(1),
  programId: pubkeyStr,
  commitment: z.enum(['confirmed', 'finalized']),
  fetchedAt: z.string(),
  /** Block time of the Loan read; replay uses it as "now" so active loans never drift to overdue. */
  asOfSec: z.number().int().positive(),
  sections: z.object(Object.fromEntries(ACCOUNT_KINDS.map((k) => [k, sectionSchema])) as Record<AccountKind, typeof sectionSchema>),
  mintDecimals: z.record(pubkeyStr, z.number().int().min(0).max(255)),
  offerFunding: z.record(pubkeyStr, z.boolean().nullable()),
});

export type SnapshotFile = z.infer<typeof snapshotSchema>;

export interface LoadedSnapshot {
  programId: string;
  fetchedAt: string;
  asOfSec: number;
  slots: Record<AccountKind, bigint>;
  accounts: Record<AccountKind, RawAccount[]>;
  mintDecimals: Map<string, number>;
  offerFunding: Map<string, boolean | null>;
}

/** Order-independent digest of a section so a truncated or edited file is rejected. */
export const sectionSha256 = (accounts: { pubkey: string; data: string }[]): string => {
  const h = createHash('sha256');
  for (const a of [...accounts].sort((x, y) => (x.pubkey < y.pubkey ? -1 : x.pubkey > y.pubkey ? 1 : 0))) h.update(`${a.pubkey}:${a.data}\n`);
  return h.digest('hex');
};

export interface SnapshotInput {
  programId: string;
  commitment: 'confirmed' | 'finalized';
  fetchedAt: string;
  asOfSec: number;
  reads: Record<AccountKind, { slot: bigint; accounts: RawAccount[] }>;
  mintDecimals: Map<string, number>;
  offerFunding: Map<string, boolean | null>;
}

const sortedEntries = <V>(m: Map<string, V>): [string, V][] => [...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

export const buildSnapshot = (input: SnapshotInput): SnapshotFile => {
  const sections = {} as SnapshotFile['sections'];
  for (const kind of ACCOUNT_KINDS) {
    const accounts = input.reads[kind].accounts
      .map((a) => ({ pubkey: a.pubkey, data: Buffer.from(a.data).toString('base64') }))
      .sort((x, y) => (x.pubkey < y.pubkey ? -1 : 1));
    sections[kind] = { slot: input.reads[kind].slot.toString(), count: accounts.length, sha256: sectionSha256(accounts), accounts };
  }
  return {
    version: 1,
    programId: input.programId,
    commitment: input.commitment,
    fetchedAt: input.fetchedAt,
    asOfSec: input.asOfSec,
    sections,
    mintDecimals: Object.fromEntries(sortedEntries(input.mintDecimals)),
    offerFunding: Object.fromEntries(sortedEntries(input.offerFunding)),
  };
};

export const encodeSnapshot = (s: SnapshotFile): Buffer => gzipSync(JSON.stringify(s), { level: 9 });

/** Parses and verifies a gzip snapshot: schema, per-section count and sha256, account size and discriminator. */
export const decodeSnapshot = (gz: Buffer): LoadedSnapshot => {
  const parsed = snapshotSchema.safeParse(JSON.parse(gunzipSync(gz).toString('utf8')));
  if (!parsed.success) throw new Error(`offerbook snapshot: invalid format (${parsed.error.issues.length} issues)`);
  const s = parsed.data;
  const slots = {} as Record<AccountKind, bigint>;
  const accounts = {} as Record<AccountKind, RawAccount[]>;
  for (const kind of ACCOUNT_KINDS) {
    const sec = s.sections[kind];
    if (sec.accounts.length !== sec.count) throw new Error(`offerbook snapshot: ${kind} count ${sec.accounts.length}, manifest ${sec.count}`);
    if (sectionSha256(sec.accounts) !== sec.sha256) throw new Error(`offerbook snapshot: ${kind} sha256 mismatch`);
    const disc = discriminatorBytes(kind);
    accounts[kind] = sec.accounts.map((a) => {
      const data = new Uint8Array(Buffer.from(a.data, 'base64'));
      if (data.length !== ACCOUNT_SIZE[kind] || disc.some((b, i) => data[i] !== b)) {
        throw new Error(`offerbook snapshot: ${kind} ${a.pubkey} is not a ${kind} account`);
      }
      return { pubkey: a.pubkey, data };
    });
    slots[kind] = BigInt(sec.slot);
  }
  return {
    programId: s.programId,
    fetchedAt: s.fetchedAt,
    asOfSec: s.asOfSec,
    slots,
    accounts,
    mintDecimals: new Map(Object.entries(s.mintDecimals)),
    offerFunding: new Map(Object.entries(s.offerFunding)),
  };
};

let loaded: LoadedSnapshot | null = null;

/** The committed snapshot, decompressed and verified once per process. */
export const replaySnapshot = (): LoadedSnapshot => {
  if (loaded) return loaded;
  if (!existsSync(SNAPSHOT_PATH)) throw new Error('offerbook snapshot missing: run bun scripts/snapshot-offerbook.ts without FIXTURES=1');
  loaded = decodeSnapshot(readFileSync(SNAPSHOT_PATH));
  return loaded;
};

const enrichmentRowSchema = z.object({
  pubkey: pubkeyStr,
  priceAtOpen: z.number().finite(),
  ltvAtOpen: z.number().finite().nullable(),
  priceAtExpiry: z.number().finite().nullable(),
  priceSource: z.string().max(200).nullable(),
});
const enrichmentSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string(),
  count: z.number().int().nonnegative(),
  sha256: sha,
  rows: z.array(enrichmentRowSchema),
});

export type EnrichmentRow = z.infer<typeof enrichmentRowSchema>;
export type EnrichmentFile = z.infer<typeof enrichmentSchema>;

const rowsSha256 = (rows: EnrichmentRow[]): string => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

export const buildEnrichment = (rows: EnrichmentRow[], exportedAt: string): EnrichmentFile => {
  const sorted = [...rows].sort((a, b) => (a.pubkey < b.pubkey ? -1 : 1));
  return { version: 1, exportedAt, count: sorted.length, sha256: rowsSha256(sorted), rows: sorted };
};

export const decodeEnrichment = (gz: Buffer): EnrichmentFile => {
  const parsed = enrichmentSchema.safeParse(JSON.parse(gunzipSync(gz).toString('utf8')));
  if (!parsed.success) throw new Error(`loan enrichment: invalid format (${parsed.error.issues.length} issues)`);
  const f = parsed.data;
  if (f.rows.length !== f.count || rowsSha256(f.rows) !== f.sha256) throw new Error('loan enrichment: count or sha256 mismatch');
  return f;
};

/** Point-in-time price enrichment exported from the backtest DB; null when no sidecar is committed. */
export const readEnrichment = (file: string = ENRICHMENT_PATH): EnrichmentFile | null =>
  existsSync(file) ? decodeEnrichment(readFileSync(file)) : null;

/** Atomic write so a crashed recorder never leaves a half file that replay would reject. */
export const writeGzAtomic = async (file: string, gz: Buffer): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, gz);
  await rename(tmp, file);
};
