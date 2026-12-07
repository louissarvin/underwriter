/**
 * Manage history pool pins (fixtures/chain/history-pools.json).
 *   bun scripts/pin-history-pools.ts --list
 *   bun scripts/pin-history-pools.ts --seed-from=<postgres url>   adds pins from ObLoan.priceSource (read-only), never overwrites
 *   bun scripts/pin-history-pools.ts --repin=<mint,mint>          re-picks from today's pools and overwrites (spends credits)
 */
import '../dotenv.ts';
import pg from 'pg';
import { chooseHistoryPool } from '../src/lib/market/history.ts';
import { getPinFilePath, getPinMode, loadPins, pinPool, type PoolPin } from '../src/lib/market/poolPins.ts';
import { FIXTURE_MODE } from '../src/lib/coingecko/fixtures.ts';
import { isPubkey } from '../src/utils/solanaUtils.ts';

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const SOURCE_RE = /^coingecko:(pool|token):([1-9A-HJ-NP-Za-km-z]{32,44}):(1h|4h)$/;

const seed = async (url: string): Promise<void> => {
  const dbName = new URL(url).pathname.slice(1) || 'db';
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  let rows: { mint: string; src: string }[];
  try {
    await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    await client.query('BEGIN READ ONLY');
    const r = await client.query<{ mint: string; src: string }>(
      `SELECT "collateralMint" AS mint, "priceSource" AS src FROM "ObLoan"
       WHERE "collateralMint" IS NOT NULL AND "priceSource" LIKE 'coingecko:%' GROUP BY 1, 2`
    );
    rows = r.rows;
    await client.query('ROLLBACK');
  } finally {
    await client.end();
  }

  const byMint = new Map<string, { pools: Set<string>; token: boolean }>();
  for (const { mint, src } of rows) {
    const m = SOURCE_RE.exec(src);
    if (!m || !isPubkey(mint)) throw new Error(`Unrecognised priceSource for ${mint}: ${src}`);
    const e = byMint.get(mint) ?? { pools: new Set<string>(), token: false };
    if (m[1] === 'pool') e.pools.add(m[2]);
    else e.token = true;
    byMint.set(mint, e);
  }

  const pinnedAt = new Date().toISOString();
  const reason = `seed: final backtest ObLoan.priceSource (${dbName})`;
  let added = 0;
  const kept: string[] = [];
  for (const [mint, e] of [...byMint.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (e.pools.size > 1) throw new Error(`${mint} used ${e.pools.size} pools in the source run; resolve manually`);
    const pin: PoolPin = { pool: e.pools.size ? [...e.pools][0] : null, pinnedAt, reason: e.pools.size ? reason : `${reason}, token OHLCV only` };
    const inForce = await pinPool(mint, pin);
    if (inForce === pin) added++;
    else if (inForce.pool !== pin.pool) kept.push(`${mint}: kept ${inForce.pool} (${inForce.reason}), source run used ${pin.pool}`);
  }
  console.log(`seed: ${byMint.size} mints in source, ${added} pins added`);
  for (const k of kept) console.log(`  conflict ${k}`);
};

const repin = async (mints: string[]): Promise<void> => {
  for (const mint of mints) {
    if (!isPubkey(mint)) throw new Error(`invalid mint ${mint}`);
    const before = (await loadPins()).pins[mint];
    const choice = await chooseHistoryPool(mint);
    await pinPool(mint, { ...choice, pinnedAt: new Date().toISOString(), reason: `repin: ${choice.reason}` }, { overwrite: true });
    console.log(`repin ${mint}: ${before?.pool ?? 'unpinned'} -> ${choice.pool}`);
  }
};

const main = async (): Promise<void> => {
  if (FIXTURE_MODE === 'replay') throw new Error('FIXTURES=1 is read-only for pins; unset it');
  if (getPinMode() === 'readonly' && (arg('seed-from') || arg('repin'))) throw new Error('HISTORY_PIN_MODE=readonly; run with HISTORY_PIN_MODE=write to change pins');
  const seedUrl = arg('seed-from');
  const repinArg = arg('repin');
  if (seedUrl) await seed(seedUrl);
  if (repinArg) await repin(repinArg.split(',').filter(Boolean));
  const { pins, sha256 } = await loadPins();
  const n = Object.values(pins);
  console.log(`${getPinFilePath()}: ${n.length} pins (${n.filter((p) => p.pool === null).length} token-only), sha256 ${sha256}`);
};

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('pin-history-pools failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
