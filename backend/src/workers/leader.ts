import cron from 'node-cron';
import pg from 'pg';
import { DATABASE_URL } from '../config/main-config.ts';
import { logger } from '../utils/logger.ts';

// Session advisory lock key shared by every API process; only the holder runs cron workers
const LOCK_KEY = '7430118001';
const RETRY_MS = 30_000;

const log = logger.child({ mod: 'workerLeader' });

let client: pg.Client | null = null;
let leader = false;
let stopped = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

export const isWorkerLeader = (): boolean => leader;

/** Stops every node-cron task in this process. A job already running finishes on its own. */
export const stopAllCronTasks = (): void => {
  for (const task of cron.getTasks().values()) task.stop();
};

const scheduleRetry = (start: () => void): void => {
  if (stopped || retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void tryAcquire(start);
  }, RETRY_MS);
};

const tryAcquire = async (start: () => void): Promise<void> => {
  if (stopped) return;
  // Dedicated connection: a pooled one would share the session lock with unrelated queries
  const c = new pg.Client({ connectionString: DATABASE_URL, application_name: 'underwriter-worker-lease', keepAlive: true });
  const lost = (err?: unknown): void => {
    if (client !== c) return;
    client = null;
    leader = false;
    stopAllCronTasks();
    log.error({ err }, 'worker lease lost, workers stopped');
    c.end().catch(() => undefined);
    scheduleRetry(start);
  };
  c.on('error', lost);
  c.on('end', () => lost(new Error('lease connection ended')));
  try {
    await c.connect();
    const { rows } = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS ok', [LOCK_KEY]);
    if (rows[0]?.ok === true && !stopped) {
      client = c;
      leader = true;
      log.info('worker lease acquired, starting workers');
      start();
      return;
    }
    log.info('another process holds the worker lease, retrying');
  } catch (err) {
    log.warn({ err }, 'worker lease attempt failed');
  }
  await c.end().catch(() => undefined);
  scheduleRetry(start);
};

/** Runs `start` once this process holds the Postgres advisory lock; retries until stopped. */
export const startWorkersWhenLeader = (start: () => void): void => {
  stopped = false;
  void tryAcquire(start);
};

export type LockedRun<T> = { acquired: true; value: T } | { acquired: false };

/**
 * Runs fn while this process holds a session advisory lock on a dedicated connection, so at most one process in the
 * deployment runs it at a time. Resolves { acquired: false } without running fn when another session holds the lock.
 */
export const withAdvisoryLock = async <T>(key: string, name: string, fn: () => Promise<T>): Promise<LockedRun<T>> => {
  const c = new pg.Client({ connectionString: DATABASE_URL, application_name: `underwriter-${name}`, keepAlive: true });
  // A dropped lock connection must not crash the process; the run finishes and the next one re-checks the lock
  c.on('error', (err) => log.warn({ err, lock: name }, 'advisory lock connection error'));
  await c.connect();
  try {
    const { rows } = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS ok', [key]);
    if (rows[0]?.ok !== true) return { acquired: false };
    try {
      return { acquired: true, value: await fn() };
    } finally {
      await c.query('SELECT pg_advisory_unlock($1::bigint)', [key]).catch(() => undefined);
    }
  } finally {
    await c.end().catch(() => undefined);
  }
};

/** Stops workers and releases the lease (closing the session releases the lock too). */
export const releaseWorkerLease = async (): Promise<void> => {
  stopped = true;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  stopAllCronTasks();
  const c = client;
  client = null;
  leader = false;
  if (!c) return;
  await c.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK_KEY]).catch(() => undefined);
  await c.end().catch(() => undefined);
  log.info('worker lease released');
};
