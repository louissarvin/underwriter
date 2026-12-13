/**
 * Replays /book with the wall clock jumping past every cache limit in one process (no workers), printing priced counts
 * and a hash of the rows per step. Replay must keep serving the same priced rows however long the process runs.
 * Usage: FIXTURES=1 WORKERS_ENABLED=0 bun scripts/replay-aging-check.ts
 */
import '../dotenv.ts';

let offsetMs = 0;
const RealDate = Date;
class ShiftedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + offsetMs);
    else super(...(args as [string | number | Date]));
  }
  static now(): number {
    return RealDate.now() + offsetMs;
  }
}
globalThis.Date = ShiftedDate as DateConstructor;

const { createHash } = await import('node:crypto');
const { FIXTURE_MODE } = await import('../src/lib/coingecko/fixtures.ts');
if (FIXTURE_MODE !== 'replay') throw new Error('Run with FIXTURES=1');
const { canonicalJson } = await import('../src/lib/coingecko/cache.ts');
const { prismaQuery } = await import('../src/lib/prisma.ts');
const { buildApp } = await import('../src/app.ts');

// Each step lands past a different limit: ready 55 min, curve 60 min, context 2 h, stale serving 3 h, then a day
const HOURS = [0, 0.95, 1.05, 2.2, 3.5, 26];

const main = async (): Promise<void> => {
  const app = buildApp();
  await app.ready();
  const steps: Array<{ hours: number; priced: number; pending: number; sha256: string }> = [];
  for (const hours of HOURS) {
    offsetMs = hours * 3600_000;
    // Three calls: the first may be a stale copy whose re-score runs behind it; the last must be settled
    let body: { data?: { counts?: { priced: number; pending: number }; rows?: Array<{ offer: string; status: string; breakEvenApy: number | null }> } } = {};
    for (let i = 0; i < 3; i++) {
      body = (await app.inject({ method: 'GET', url: '/book?side=lend&limit=200' })).json();
      await Bun.sleep(1_000);
    }
    const rows = (body.data?.rows ?? []).map((r) => [r.offer, r.status, r.breakEvenApy]);
    steps.push({ hours, priced: body.data?.counts?.priced ?? -1, pending: body.data?.counts?.pending ?? -1, sha256: createHash('sha256').update(canonicalJson(rows)).digest('hex') });
  }
  await app.close();
  console.log(`REPLAY_AGING ${JSON.stringify({ steps })}`);
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'replay-aging-check', err: (e as Error).message.slice(0, 300) }));
    process.exitCode = 1;
  })
  .finally(async () => {
    await prismaQuery.$disconnect();
    process.exit();
  });
