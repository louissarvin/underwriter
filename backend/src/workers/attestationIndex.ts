/**
 * Keeps the /attestations index in step with chain: at boot and every 6 h, in any live process, one at a time through
 * an advisory lock. Read-only devnet reads, no signer (see lib/solana/attestationIndex.ts). Never runs in replay.
 */
import { FIXTURE_MODE } from '../lib/coingecko/fixtures.ts';
import { prismaIndexDeps, syncAttestationIndex } from '../lib/solana/attestationIndex.ts';
import { logger } from '../utils/logger.ts';
import { withAdvisoryLock } from './leader.ts';

const LOCK_KEY = '7430118003';
const EVERY_MS = 6 * 3600_000;
const log = logger.child({ mod: 'attestationIndex' });

let running = false;

export const runAttestationIndexSync = async (): Promise<void> => {
  if (running || FIXTURE_MODE === 'replay' || FIXTURE_MODE === 'fill') return;
  running = true;
  const t0 = Date.now();
  try {
    const r = await withAdvisoryLock(LOCK_KEY, 'attestation-index', () => syncAttestationIndex(prismaIndexDeps));
    if (r.acquired) log.info({ ...r.value, ms: Date.now() - t0 }, 'attestation index synced from chain');
  } catch (err) {
    log.warn({ err }, 'attestation index sync failed; /attestations keeps its current rows');
  } finally {
    running = false;
  }
};

export const startAttestationIndexSync = (): void => {
  if (FIXTURE_MODE === 'replay' || FIXTURE_MODE === 'fill') return;
  void runAttestationIndexSync();
  setInterval(() => void runAttestationIndexSync(), EVERY_MS).unref();
};
