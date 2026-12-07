/**
 * Run the daily ratings job now: `bun scripts/ratings-once.ts [N] [--mints=a,b,c | --open-offers] [--ttl-hours=H] [--no-publish]`.
 * N = top N token collaterals by Offerbook volume (default 30). --open-offers rates every token collateral of funded, open lender offers.
 * --ttl-hours sets the v2 expiry for this batch (default RATING_V2_TTL_HOURS); existing longer expiries are kept. Attests on devnet unless --no-publish.
 */
import '../dotenv.ts';
import { RATING_V2_TTL_HOURS } from '../src/config/main-config.ts';
import { liveCallCount } from '../src/lib/coingecko/client.ts';
import { prismaQuery } from '../src/lib/prisma.ts';
import { openOfferCollateralMints, runRatings } from '../src/lib/underwriter/ratings.ts';
import { isPubkey } from '../src/utils/solanaUtils.ts';

const main = async (): Promise<void> => {
  const nArg = process.argv.slice(2).find((a) => /^\d+$/.test(a));
  const n = nArg ? Math.min(100, Math.max(1, Number(nArg))) : 30;
  const mintsArg = process.argv.find((a) => a.startsWith('--mints='))?.slice('--mints='.length);
  const mints = mintsArg?.split(',').map((m) => m.trim()).filter(Boolean);
  if (mints?.some((m) => !isPubkey(m))) throw new Error('--mints must be comma separated base58 mints');
  const publish = !process.argv.includes('--no-publish');
  const ttlArg = process.argv.find((a) => a.startsWith('--ttl-hours='))?.slice('--ttl-hours='.length);
  const v2TtlSec = ttlArg === undefined ? RATING_V2_TTL_HOURS * 3600 : Number(ttlArg) * 3600;
  if (!Number.isInteger(v2TtlSec)) throw new Error('--ttl-hours must be a number');
  const openOffers = process.argv.includes('--open-offers');
  if (openOffers && mints) throw new Error('--open-offers and --mints are exclusive');

  const out = await runRatings({ mints: openOffers ? await openOfferCollateralMints() : mints, n, publish, v2TtlSec });
  const pct = (x: number | null | undefined): string => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(2)}%`);
  console.table(
    out.map((o) => {
      const t7 = o.rating?.terms.find((t) => t.days === 7);
      const t30 = o.rating?.terms.find((t) => t.days === 30);
      return {
        mint: o.mint.slice(0, 8),
        token: o.symbol,
        pd7: pct(t7?.pd),
        be7: pct(t7?.breakEvenApy),
        maxLtv7: pct(t7?.maxLtv),
        pd30: pct(t30?.pd),
        be30: pct(t30?.breakEvenApy),
        changed: o.changed,
        attestation: o.attestationStatus,
        address: o.attestation,
        v2: o.v2Status,
        v2Address: o.v2Attestation,
        error: o.error,
      };
    })
  );
  console.log(`Coingecko live calls: ${liveCallCount()}`);
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'ratings-once', err: (e as Error).message }));
    process.exitCode = 1;
  })
  .finally(() => prismaQuery.$disconnect());
