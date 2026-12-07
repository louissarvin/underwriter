/**
 * Re-signs persisted v2 ratings with a new expiry, keeping the same asof and claim: `bun scripts/ratings-resign.ts --ttl-days=D [--mints=a,b] [--dry-run]`.
 * No market data is fetched. Each payload must match what is on chain now, so a stale or edited DB row is never signed.
 */
import '../dotenv.ts';
import type { Address } from '@solana/kit';
import { SAS_CLUSTER } from '../src/config/main-config.ts';
import { prismaQuery } from '../src/lib/prisma.ts';
import { publishRatingV2, ratingV2InputSchema, SCHEMAS, verifyRating, type RatingV2Input } from '../src/lib/solana/attest.ts';
import { isPubkey } from '../src/utils/solanaUtils.ts';

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

// Public devnet RPC rate limits bursts of reads
const withRetry = async <T>(fn: () => Promise<T>, tries = 5): Promise<T> => {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= tries || !/429/.test((err as Error).message)) throw err;
      await Bun.sleep(2000 * i);
    }
  }
};

const sameClaim = (a: RatingV2Input, b: Record<string, unknown>): boolean =>
  (Object.keys(a) as (keyof RatingV2Input)[]).every((k) => k === 'mint' || a[k] === b[k]);

const main = async (): Promise<void> => {
  const ttlDays = Number(arg('ttl-days'));
  if (!Number.isFinite(ttlDays) || ttlDays <= 0) throw new Error('--ttl-days is required');
  const ttlSec = Math.round(ttlDays * 86_400);
  const mints = arg('mints')?.split(',').map((m) => m.trim());
  if (mints?.some((m) => !isPubkey(m))) throw new Error('--mints must be comma separated base58 mints');
  const dryRun = process.argv.includes('--dry-run');

  const rows = await prismaQuery.attestationRecord.findMany({
    where: { schemaName: SCHEMAS.ratingV2.name, cluster: SAS_CLUSTER, ...(mints ? { nonce: { in: mints } } : {}) },
    orderBy: { nonce: 'asc' },
  });
  const out: Record<string, unknown>[] = [];
  for (const row of rows) {
    const { expiry: _expiry, ...payload } = row.data as Record<string, unknown>;
    const parsed = ratingV2InputSchema.safeParse(payload);
    if (!parsed.success || parsed.data.mint !== row.nonce) {
      out.push({ mint: row.nonce, status: 'skipped', reason: 'bad payload' });
      continue;
    }
    const d = parsed.data;
    const live = await withRetry(() => verifyRating(d.mint as Address));
    await Bun.sleep(400);
    if (!live?.valid || !live.rating || !sameClaim(d, live.rating as unknown as Record<string, unknown>)) {
      out.push({ mint: d.mint, status: 'skipped', reason: 'payload does not match the valid on-chain rating' });
      continue;
    }
    if (dryRun) {
      out.push({ mint: d.mint, status: 'dry-run', expiry: new Date((d.asof_unix + ttlSec) * 1000).toISOString() });
      continue;
    }
    try {
      const res = await withRetry(() => publishRatingV2(d, { force: true, ttlSec }), 3);
      out.push({ mint: d.mint, status: res.status, expiry: new Date(res.expiry * 1000).toISOString(), tx: res.signature });
    } catch (err) {
      out.push({ mint: d.mint, status: 'failed', reason: (err as Error).message.slice(0, 160) });
    }
  }
  console.log(JSON.stringify(out));
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'ratings-resign', err: (e as Error).message }));
    process.exitCode = 1;
  })
  .finally(() => prismaQuery.$disconnect());
