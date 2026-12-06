import cron from 'node-cron';
import { RATING_V2_TTL_HOURS, WORKERS_ENABLED } from '../config/main-config.ts';
import { liveCallCount } from '../lib/coingecko/client.ts';
import { inBackground } from '../lib/jupiter/client.ts';
import { runRatings } from '../lib/underwriter/ratings.ts';

const SCHEDULE = '0 1 * * *'; // 01:00 UTC daily
const TOP_N = 30;

let isRunning = false;

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'ratingsWorker', msg, ...extra, ts: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

const run = async (): Promise<void> => {
  if (isRunning) {
    log('warn', 'previous run still active, skipping');
    return;
  }
  isRunning = true;
  const calls = liveCallCount();
  const t0 = Date.now();
  try {
    const out = await inBackground(() => runRatings({ n: TOP_N, openOffers: true, v2TtlSec: RATING_V2_TTL_HOURS * 3600 }));
    log('info', 'ratings finished', {
      mints: out.length,
      ttlHours: RATING_V2_TTL_HOURS,
      ok: out.filter((o) => o.ok).length,
      changed: out.filter((o) => o.changed).length,
      attested: out.filter((o) => o.attestationStatus === 'created').length,
      v2Published: out.filter((o) => o.v2Status === 'created' || o.v2Status === 'refreshed').length,
      v2Failed: out.filter((o) => o.v2Status === 'failed').length,
      coingeckoCalls: liveCallCount() - calls,
      ms: Date.now() - t0,
    });
  } catch (err) {
    log('error', 'ratings failed', { err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
  } finally {
    isRunning = false;
  }
};

/** Daily 01:00 UTC: rate the top 30 plus open-offer token collaterals, attest changed v1 ratings and refresh v2 (RATING_V2_TTL_HOURS expiry) on devnet. */
export const startRatingsWorker = (): void => {
  if (!WORKERS_ENABLED) return;
  log('info', `scheduled ${SCHEDULE} UTC`);
  cron.schedule(SCHEDULE, run, { timezone: 'Etc/UTC' });
};
