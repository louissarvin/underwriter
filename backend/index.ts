import './dotenv.ts';

import { APP_PORT, FIXTURES, NODE_ENV, TELEGRAM_STANDALONE, WORKERS_ENABLED } from './src/config/main-config.ts';
import { buildApp } from './src/app.ts';
import { prismaQuery } from './src/lib/prisma.ts';
import { logger } from './src/utils/logger.ts';
import { isFrozenClock } from './src/lib/clock.ts';
import { ensureSnapshot } from './src/lib/underwriter/watch.ts';
import { getScoredBook } from './src/lib/underwriter/book.ts';
import { warmUniverseFor } from './src/lib/underwriter/engine.ts';
import { recordedTokens } from './src/lib/market/recordedSymbols.ts';
import { releaseWorkerLease, startWorkersWhenLeader } from './src/workers/leader.ts';

// Workers
import { startLoanWatchWorker } from './src/workers/loanWatch.ts';
import { startRatingsWorker } from './src/workers/ratings.ts';
import { startMarketRefreshWorker } from './src/workers/marketRefresh.ts';
import { startOfferbookSyncWorker } from './src/workers/offerbookSync.ts';
import { bookWarm, startBookKeepWarmWorker } from './src/workers/bookWarm.ts';
import { startErrorLogCleanupWorker } from './src/workers/errorLogCleanup.ts';
import { startApiCacheCleanupWorker } from './src/workers/apiCacheCleanup.ts';
import { startTelegramWorker, stopTelegramWorker } from './src/workers/telegramBot.ts';
import { startAttestationIndexSync } from './src/workers/attestationIndex.ts';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const app = buildApp();

const startWorkers = (): void => {
  startErrorLogCleanupWorker();
  startApiCacheCleanupWorker();
  startOfferbookSyncWorker();
  startMarketRefreshWorker();
  startLoanWatchWorker();
  startRatingsWorker();
  startBookKeepWarmWorker();
  startTelegramWorker();
};

let shuttingDown = false;
const shutdown = async (signal: string): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  const hardExit = setTimeout(() => {
    logger.error('shutdown timed out, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  hardExit.unref();
  try {
    bookWarm.stop();
    stopTelegramWorker();
    await releaseWorkerLease();
    // New requests get 503 while in-flight ones finish
    await app.close();
    await prismaQuery.$disconnect();
    logger.info('shutdown complete');
    process.exit(0);
  } catch (err) {
    logger.error({ err }, 'shutdown failed');
    process.exit(1);
  }
};

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'unhandled rejection'));

const start = async (): Promise<void> => {
  try {
    await app.listen({ port: APP_PORT, host: '0.0.0.0' });
    logger.info({ port: APP_PORT, env: NODE_ENV, fixtures: FIXTURES, workers: WORKERS_ENABLED }, 'server started');
    // Read-only devnet: fills /attestations from chain on a fresh database (seed has only the prereg rows)
    startAttestationIndexSync();

    // Local fixture files only (no network): names the tokens on /backtest/cases without a 1.7 s first request
    recordedTokens().catch((err) => logger.warn({ err }, 'recorded token index failed'));

    // Every API process prices on request and holds its own in-memory rug cohort: build it now, not on the first
    // request (a cold build fetches 4h history for every collateral mint, minutes), and roll to each new UTC day hourly
    const rewarm = (): void => void warmUniverseFor().catch((err) => logger.error({ err }, 'rug universe build failed'));
    rewarm();
    // cohort.ts serves yesterday's universe only through 00:59 UTC, so start each new day's build right after midnight;
    // the hourly pass is a safety net after a failed build
    const msToMidnight = 86_400_000 - (Date.now() % 86_400_000) + 30_000;
    setTimeout(() => {
      rewarm();
      setInterval(rewarm, 86_400_000).unref();
    }, msToMidnight).unref();
    setInterval(rewarm, 3_600_000).unref();

    // Replay spends nothing, so score the book and build the loan-watch snapshot now instead of on first request (5 to 6 s cold)
    if (!WORKERS_ENABLED && isFrozenClock()) {
      void (async () => {
        for (const side of ['lend', 'borrow'] as const) await getScoredBook({ side }).catch((err) => logger.warn({ err, side }, 'replay book warm-up failed'));
        await ensureSnapshot().catch((err) => logger.warn({ err }, 'replay loan-watch warm-up failed'));
      })();
    }

    if (!WORKERS_ENABLED && TELEGRAM_STANDALONE) startTelegramWorker({ standalone: true });

    if (WORKERS_ENABLED) {
      startWorkersWhenLeader(startWorkers);
      // Not gated on the worker lease: during a deploy the old process still holds it; a separate lock prevents double spend
      void bookWarm.startBoot();
    }
  } catch (err) {
    logger.fatal({ err }, 'server failed to start');
    process.exit(1);
  }
};

void start();
