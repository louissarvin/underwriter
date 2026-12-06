import cron from 'node-cron';
import { syncOfferbook } from '../lib/offerbook/sync.ts';

const SCHEDULE = '*/2 * * * *';
let isRunning = false;

const runSync = async (): Promise<void> => {
  if (isRunning) {
    console.warn(JSON.stringify({ level: 'warn', mod: 'worker.offerbookSync', msg: 'previous run still active, skipping' }));
    return;
  }
  isRunning = true;
  try {
    await syncOfferbook();
  } catch (error) {
    console.error(
      JSON.stringify({ level: 'error', mod: 'worker.offerbookSync', msg: 'sync failed', err: (error as Error).message, stack: (error as Error).stack })
    );
  } finally {
    isRunning = false;
  }
};

export const startOfferbookSyncWorker = (): void => {
  console.log(JSON.stringify({ level: 'info', mod: 'worker.offerbookSync', msg: 'scheduled', schedule: SCHEDULE }));
  cron.schedule(SCHEDULE, runSync);
  void runSync();
};
