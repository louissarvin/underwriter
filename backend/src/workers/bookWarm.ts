/**
 * Book warm-up. At boot every WORKERS_ENABLED process tries a dedicated advisory lock and the holder builds the rug
 * cohort universe, warms every book mint, then builds the loan-watch snapshot, so a new Railway deploy warms during its own healthcheck even while the old deploy still holds the worker
 * lease. The worker leader then keeps the book warm on a cron. The lock means one warm pass per deployment at a time.
 */
import cron from 'node-cron';
import { BOOK_KEEP_WARM_MIN, READY_WARM_DEADLINE_SEC } from '../config/main-config.ts';
import { jupQueueWaitMs } from '../lib/jupiter/client.ts';
import { warmBookMints, warmLiveGates, warmOfferCards, type BookWarmProgress, type WarmAllOpts } from '../lib/underwriter/book.ts';
import { warmUniverseFor } from '../lib/underwriter/engine.ts';
import { ensureSnapshot } from '../lib/underwriter/watch.ts';
import { logger } from '../utils/logger.ts';
import { sleep } from '../utils/miscUtils.ts';
import { withAdvisoryLock, type LockedRun } from './leader.ts';

const WARM_LOCK_KEY = '7430118002';
const LOCK_RETRY_MS = 15_000;
// Mints in flight during warm-up. Jupiter (3 quotes a mint, one shared rate) is the floor; at 2 the Coingecko part of
// each context left the Jupiter queue idle about half the time (live smoke: 10 s a mint vs 6 s of quotes keyless)
const CONCURRENCY = 4;
// User requests fail past JUPITER_MAX_QUEUE_MS (20 s), so warming yields while the queue is longer than this
const JUP_HEADROOM_MS = 6_000;
// Book rows need a curve under 55 min and a context under 2 h; refresh well inside both
const KEEP_WARM_CURVE_MS = 25 * 60_000;
const KEEP_WARM_CONTEXT_MS = 70 * 60_000;

const log = logger.child({ mod: 'bookWarm' });

export type WarmState = 'disabled' | 'waiting_lock' | 'running' | 'done' | 'failed';

export type WarmPhase = 'rug_universe' | 'book' | 'live' | 'watch' | 'cards' | null;

export interface BookWarmStatus {
  state: WarmState;
  /** Boot step in progress: the cohort universe, the book, live gates for every book collateral, the loan-watch snapshot. */
  phase: WarmPhase;
  startedAt: string | null;
  finishedAt: string | null;
  progress: BookWarmProgress | null;
  error: string | null;
  keepWarm: { everyMin: number; lastRunAt: string | null; last: BookWarmProgress | null; note: string | null };
}

export interface ReadyGate {
  /** True while /ready should answer 503: boot warm-up still waiting or running and the deadline not reached. */
  blocking: boolean;
  deadlineAt: string | null;
  deadlinePassed: boolean;
  status: BookWarmStatus;
}

export interface BookWarmDeps {
  lock: <T>(fn: () => Promise<T>) => Promise<LockedRun<T>>;
  warm: (opts: WarmAllOpts) => Promise<BookWarmProgress>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  jupWaitMs: () => number;
  /** Boot only: runs before the book (the rug cohort universe every context needs). */
  before?: () => Promise<unknown>;
  /** Boot only: runs after the book (the loan-watch snapshot); failures are logged, not fatal. */
  after?: () => Promise<unknown>;
  /** Boot and keep-warm: live gates for every book collateral after the book; failures are logged, not fatal. */
  live?: (shouldStop: () => boolean) => Promise<unknown>;
  /** Boot (last) and keep-warm: rate cards for the offer pages of featured and largest offers; failures are logged. */
  cards?: (shouldStop: () => boolean) => Promise<unknown>;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message.slice(0, 200) : 'warm-up failed');

export const createBookWarm = (deps: BookWarmDeps, cfg: { deadlineMs: number; keepWarmMin: number }) => {
  let status: BookWarmStatus = {
    state: 'disabled',
    phase: null,
    startedAt: null,
    finishedAt: null,
    progress: null,
    error: null,
    keepWarm: { everyMin: cfg.keepWarmMin, lastRunAt: null, last: null, note: null },
  };
  let bootAt: number | null = null;
  let stopped = false;
  let keepWarmRunning = false;
  const iso = (t: number): string => new Date(t).toISOString();

  const politeJupiter = async (): Promise<void> => {
    while (!stopped && deps.jupWaitMs() > JUP_HEADROOM_MS) await deps.sleep(1_000);
  };

  /** Starts the boot warm-up in the background; resolves when it finishes, fails or is stopped. */
  const startBoot = (): Promise<void> => {
    if (bootAt !== null) return Promise.resolve();
    bootAt = deps.now();
    status = { ...status, state: 'waiting_lock', startedAt: iso(bootAt) };
    return (async () => {
      while (!stopped) {
        let run: LockedRun<BookWarmProgress>;
        try {
          run = await deps.lock(async () => {
            status = { ...status, state: 'running', phase: 'rug_universe' };
            await deps.before?.();
            status = { ...status, phase: 'book' };
            const progress = await deps.warm({
              concurrency: CONCURRENCY,
              beforeEach: politeJupiter,
              onProgress: (p) => (status = { ...status, progress: p }),
              shouldStop: () => stopped,
            });
            status = { ...status, phase: 'live' };
            await deps.live?.(() => stopped).catch((err) => log.warn({ err }, 'boot warm-up: live gates failed'));
            status = { ...status, phase: 'watch' };
            await deps.after?.().catch((err) => log.warn({ err }, 'boot warm-up: watch snapshot failed'));
            status = { ...status, phase: 'cards' };
            await deps.cards?.(() => stopped).catch((err) => log.warn({ err }, 'boot warm-up: rate cards failed'));
            return progress;
          });
        } catch (err) {
          status = { ...status, state: 'failed', phase: null, finishedAt: iso(deps.now()), error: errText(err) };
          log.error({ err }, 'boot warm-up failed');
          return;
        }
        if (run.acquired) {
          status = { ...status, state: 'done', phase: null, finishedAt: iso(deps.now()), progress: run.value };
          log.info({ ...run.value, ms: deps.now() - (bootAt as number) }, 'boot warm-up finished');
          return;
        }
        log.info('another process is warming the book, waiting for the lock');
        await deps.sleep(LOCK_RETRY_MS);
      }
    })();
  };

  const gate = (): ReadyGate => {
    const deadlineAt = bootAt === null ? null : bootAt + cfg.deadlineMs;
    const deadlinePassed = deadlineAt !== null && deps.now() >= deadlineAt;
    const pending = status.state === 'waiting_lock' || status.state === 'running';
    return { blocking: pending && !deadlinePassed, deadlineAt: deadlineAt === null ? null : iso(deadlineAt), deadlinePassed, status: { ...status } };
  };

  /** One keep-warm pass: refreshes curves and contexts before the book would show them as pending. */
  const keepWarm = async (): Promise<void> => {
    if (stopped || keepWarmRunning || status.state === 'waiting_lock' || status.state === 'running') return;
    keepWarmRunning = true;
    try {
      const run = await deps.lock(async () => {
        const progress = await deps.warm({
          concurrency: CONCURRENCY,
          refreshOlderThanMs: KEEP_WARM_CURVE_MS,
          maxCurveAgeMs: KEEP_WARM_CURVE_MS,
          contextMaxAgeMs: KEEP_WARM_CONTEXT_MS,
          beforeEach: politeJupiter,
          shouldStop: () => stopped,
        });
        await deps.live?.(() => stopped).catch((err) => log.warn({ err }, 'keep-warm: live gates failed'));
        await deps.cards?.(() => stopped).catch((err) => log.warn({ err }, 'keep-warm: rate cards failed'));
        return progress;
      });
      const at = iso(deps.now());
      status = {
        ...status,
        keepWarm: run.acquired ? { ...status.keepWarm, lastRunAt: at, last: run.value, note: null } : { ...status.keepWarm, note: `skipped at ${at}: another process holds the warm lock` },
      };
    } catch (err) {
      status = { ...status, keepWarm: { ...status.keepWarm, note: `failed: ${errText(err)}` } };
      log.warn({ err }, 'keep-warm pass failed');
    } finally {
      keepWarmRunning = false;
    }
  };

  return {
    startBoot,
    gate,
    keepWarm,
    stop: (): void => {
      stopped = true;
    },
    status: (): BookWarmStatus => ({ ...status }),
  };
};

export const bookWarm = createBookWarm(
  {
    lock: (fn) => withAdvisoryLock(WARM_LOCK_KEY, 'book-warm', fn),
    warm: warmBookMints,
    before: () => warmUniverseFor(),
    live: (shouldStop) => warmLiveGates({ shouldStop }),
    cards: (shouldStop) => warmOfferCards({ shouldStop }),
    after: () => ensureSnapshot(),
    sleep,
    now: Date.now,
    jupWaitMs: jupQueueWaitMs,
  },
  { deadlineMs: READY_WARM_DEADLINE_SEC * 1000, keepWarmMin: BOOK_KEEP_WARM_MIN }
);

/** Leader-only cron; stopAllCronTasks stops it when the worker lease is lost. */
export const startBookKeepWarmWorker = (): void => {
  if (BOOK_KEEP_WARM_MIN <= 0) {
    log.info('keep-warm disabled (BOOK_KEEP_WARM_MIN=0)');
    return;
  }
  const schedule = `*/${BOOK_KEEP_WARM_MIN} * * * *`;
  log.info({ schedule }, 'keep-warm scheduled');
  cron.schedule(schedule, () => void bookWarm.keepWarm());
};
