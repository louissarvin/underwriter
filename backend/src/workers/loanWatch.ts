import cron from 'node-cron';
import { WORKERS_ENABLED } from '../config/main-config.ts';
import { liveCallCount } from '../lib/coingecko/client.ts';
import { refreshSnapshot, sendAlerts } from '../lib/underwriter/watch.ts';

let isRunning = false;

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'loanWatch', msg, ...extra, ts: new Date().toISOString() });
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
  try {
    const s = await refreshSnapshot();
    const alerts = await sendAlerts(s);
    log('info', 'loan watch updated', { ...s.stats, alerts, coingeckoCalls: liveCallCount() - calls });
  } catch (err) {
    log('error', 'loan watch failed', { err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
  } finally {
    isRunning = false;
  }
};

/** Every minute: live health of active loans (REST live prices, 100 mints per call), PD to maturity, Telegram alerts. */
export const startLoanWatchWorker = (): void => {
  if (!WORKERS_ENABLED) return;
  log('info', 'scheduled * * * * *');
  cron.schedule('* * * * *', run);
  void run();
};
