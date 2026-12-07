/**
 * Exports ObLoan price enrichment (priceAtOpen, ltvAtOpen, priceAtExpiry, priceSource) for the offline fixture.
 * Read-only: runs in a READ ONLY transaction against SOURCE_DATABASE_URL (default DATABASE_URL); writes one file.
 * Usage: SOURCE_DATABASE_URL=postgresql://localhost/<backtest db> bun scripts/snapshot-enrichment.ts
 */
import '../dotenv.ts';
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { buildEnrichment, decodeEnrichment, decodeSnapshot, ENRICHMENT_PATH, SNAPSHOT_PATH, writeGzAtomic, type EnrichmentRow } from '../src/lib/offerbook/snapshot.ts';
import { gzipSync } from 'node:zlib';

interface Row {
  pubkey: string;
  priceAtOpen: number;
  ltvAtOpen: number | null;
  priceAtExpiry: number | null;
  priceSource: string | null;
}

const main = async (): Promise<void> => {
  const url = process.env.SOURCE_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('SOURCE_DATABASE_URL or DATABASE_URL required');
  const inSnapshot = new Set(decodeSnapshot(readFileSync(SNAPSHOT_PATH)).accounts.Loan.map((a) => a.pubkey));

  const client = new Client({ connectionString: url });
  await client.connect();
  let rows: Row[];
  try {
    await client.query('BEGIN READ ONLY');
    const res = await client.query<Row>(
      `SELECT "pubkey", "priceAtOpen", "ltvAtOpen", "priceAtExpiry", "priceSource" FROM "ObLoan" WHERE "priceAtOpen" IS NOT NULL`
    );
    rows = res.rows;
    await client.query('COMMIT');
  } finally {
    await client.end();
  }

  const kept: EnrichmentRow[] = rows
    .filter((r) => inSnapshot.has(r.pubkey))
    .map((r) => ({ pubkey: r.pubkey, priceAtOpen: r.priceAtOpen, ltvAtOpen: r.ltvAtOpen, priceAtExpiry: r.priceAtExpiry, priceSource: r.priceSource }));
  const file = buildEnrichment(kept, new Date().toISOString());
  const gz = gzipSync(JSON.stringify(file), { level: 9 });
  decodeEnrichment(gz);
  await writeGzAtomic(ENRICHMENT_PATH, gz);
  console.log(
    JSON.stringify({ level: 'info', mod: 'snapshot-enrichment', msg: 'done', file: ENRICHMENT_PATH, bytes: gz.length, rows: kept.length, skipped: rows.length - kept.length, snapshotLoans: inSnapshot.size })
  );
};

main().catch((e) => {
  // Message only: a connection error can echo the URL, which may carry a password.
  console.error(JSON.stringify({ level: 'error', mod: 'snapshot-enrichment', err: (e as Error).message.replace(/postgres(ql)?:\/\/\S+/g, '[db-url]') }));
  process.exitCode = 1;
});
