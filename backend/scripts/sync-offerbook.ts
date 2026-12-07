/**
 * One-off Offerbook sync: `bun scripts/sync-offerbook.ts [--full]`. Read-only on chain; writes to DATABASE_URL.
 */
import '../dotenv.ts';
import { prismaQuery } from '../src/lib/prisma.ts';
import { syncOfferbook } from '../src/lib/offerbook/sync.ts';

const main = async (): Promise<void> => {
  const result = await syncOfferbook({ full: process.argv.includes('--full') });
  const [loans, outcomes, offers] = await Promise.all([
    prismaQuery.obLoan.count(),
    prismaQuery.obLoan.groupBy({ by: ['outcome'], _count: { _all: true } }),
    prismaQuery.obOffer.groupBy({ by: ['closed'], _count: { _all: true } }),
  ]);
  console.log(
    JSON.stringify(
      {
        result,
        db: {
          loans,
          outcomes: Object.fromEntries(outcomes.map((o) => [o.outcome, o._count._all])),
          offers: Object.fromEntries(offers.map((o) => [o.closed ? 'closed' : 'open', o._count._all])),
        },
      },
      null,
      2
    )
  );
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'sync-offerbook', err: (e as Error).message }));
    process.exitCode = 1;
  })
  .finally(() => prismaQuery.$disconnect());
