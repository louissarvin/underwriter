import { FIXTURE_MODE } from './coingecko/fixtures.ts';
import { replaySnapshot } from './offerbook/snapshot.ts';

/**
 * Data clock. In fixture replay (and fill, which records for replay) "now" is the Offerbook snapshot block time, the
 * same value sync writes to SyncState.asOf, so results do not drift with wall time. Otherwise it is the wall clock.
 * TTLs, rate limits and log timestamps stay on the wall clock.
 */
export const isFrozenClock = (): boolean => FIXTURE_MODE === 'replay' || FIXTURE_MODE === 'fill';

export const nowMs = (): number => (isFrozenClock() ? replaySnapshot().asOfSec * 1000 : Date.now());

export const nowSec = (): number => Math.floor(nowMs() / 1000);

export const nowDate = (): Date => new Date(nowMs());
