/**
 * Replays the judge paths (/rate, /rate/card, /book, /watch, /offerbook/stats) on recorded data with the wall clock moved
 * forward, and prints one sha256 per response. Equal hashes across offsets mean results do not drift with wall time.
 * Usage: FIXTURES=1 bun scripts/replay-check.ts [--offset-days=30] [--sync]   (--sync replays the snapshot into DATABASE_URL)
 */
import '../dotenv.ts';

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const offsetDays = Number(arg('offset-days') ?? '0');
if (!Number.isFinite(offsetDays) || offsetDays < 0 || offsetDays > 3650) throw new Error('--offset-days must be in [0, 3650]');

// Shift the wall clock before any module reads it; the data clock must not follow
const OFFSET_MS = offsetDays * 86_400_000;
const RealDate = Date;
class ShiftedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + OFFSET_MS);
    else super(...(args as [string | number | Date]));
  }
  static now(): number {
    return RealDate.now() + OFFSET_MS;
  }
}
globalThis.Date = ShiftedDate as DateConstructor;

const { createHash } = await import('node:crypto');
const { FIXTURE_MODE } = await import('../src/lib/coingecko/fixtures.ts');
if (FIXTURE_MODE !== 'replay') throw new Error('Run with FIXTURES=1');
const { canonicalJson } = await import('../src/lib/coingecko/cache.ts');
const { prismaQuery } = await import('../src/lib/prisma.ts');
const { syncOfferbook } = await import('../src/lib/offerbook/sync.ts');
const { refreshSnapshot } = await import('../src/lib/underwriter/watch.ts');
const { buildApp } = await import('../src/app.ts');

const SOL = 'So11111111111111111111111111111111111111112';
const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';

const main = async (): Promise<void> => {
  if (process.argv.includes('--sync')) await syncOfferbook({ full: true });
  // Deterministic wallet with active loans on a recorded mint, so /watch/loans has rows to compare
  const loan = await prismaQuery.obLoan.findFirst({ where: { status: 'Active', collateralMint: BONK }, orderBy: { pubkey: 'asc' }, select: { borrower: true } });
  await refreshSnapshot();
  const app = buildApp();
  await app.ready();
  const urls = [
    `/rate?mint=${SOL}&days=7`,
    `/rate?mint=${BONK}&days=7&ltv=0.5&principalUsd=500`,
    `/rate/card/${SOL}`,
    '/book?side=lend&limit=200',
    '/watch/summary',
    ...(loan ? [`/watch/loans/${loan.borrower}`] : []),
    '/offerbook/stats',
  ];
  const out: Record<string, { status: number; sha256: string; asOf: string | null }> = {};
  for (const url of urls) {
    const res = await app.inject({ method: 'GET', url });
    const body = res.json() as { data?: { asOf?: string; updatedAt?: string; page?: { snapshotAt?: string } } | null };
    // When this server computed the response (wall clock by design, it ages a stale copy); everything else must match
    const data = body.data ? { ...body.data, updatedAt: undefined, page: body.data.page ? { ...body.data.page, snapshotAt: undefined } : undefined } : body.data;
    out[url] = {
      status: res.statusCode,
      sha256: createHash('sha256').update(canonicalJson({ ...body, data })).digest('hex'),
      asOf: body.data?.asOf ?? null,
    };
  }
  await app.close();
  console.log(`REPLAY_CHECK ${JSON.stringify({ offsetDays, wallClock: new Date().toISOString(), results: out })}`);
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'replay-check', err: (e as Error).message.slice(0, 300) }));
    process.exitCode = 1;
  })
  .finally(async () => {
    await prismaQuery.$disconnect();
    process.exit();
  });
