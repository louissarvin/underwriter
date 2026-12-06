import cron from 'node-cron';
import { IMMUTABLE_TTL } from '../lib/coingecko/cache.ts';
import { prismaQuery } from '../lib/prisma.ts';
import { logger } from '../utils/logger.ts';

// Expired rows still serve as the stale-if-error fallback in cache.ts, so keep them a day past expiry
const GRACE_SEC = 24 * 3600;
const BATCH = 5_000;
const MAX_BATCHES = 40;

let isRunning = false;

/** Deletes ApiCache rows expired for more than GRACE_SEC; immutable rows (closed OHLCV pages) are never touched. */
export const cleanupApiCache = async (db: Pick<typeof prismaQuery, '$executeRaw'> = prismaQuery): Promise<number> => {
  let deleted = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    // Batched so one run never holds a long lock on a large table
    const n = await db.$executeRaw`
      DELETE FROM "ApiCache" WHERE "key" IN (
        SELECT "key" FROM "ApiCache"
        WHERE "ttlSec" < ${IMMUTABLE_TTL}
          AND "fetchedAt" + make_interval(secs => "ttlSec" + ${GRACE_SEC}) < now()
        LIMIT ${BATCH}
      )`;
    deleted += n;
    if (n < BATCH) break;
  }
  return deleted;
};

const run = async (): Promise<void> => {
  if (isRunning) return;
  isRunning = true;
  try {
    const deleted = await cleanupApiCache();
    logger.info({ worker: 'apiCacheCleanup', deleted }, 'expired ApiCache rows deleted');
  } catch (err) {
    logger.error({ err, worker: 'apiCacheCleanup' }, 'ApiCache cleanup failed');
  } finally {
    isRunning = false;
  }
};

export const startApiCacheCleanupWorker = (): void => {
  cron.schedule('23 * * * *', run);
  void run();
};
