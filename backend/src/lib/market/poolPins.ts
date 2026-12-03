import { createHash } from 'node:crypto';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { FIXTURE_MODE, FIXTURES_DIR } from '../coingecko/fixtures.ts';
import { isPubkey } from '../../utils/solanaUtils.ts';

/** History pool chosen for a mint. pool null = no usable pool, use token OHLCV. */
export interface PoolPin {
  pool: string | null;
  pinnedAt: string;
  reason: string;
}

export type PinMap = Record<string, PoolPin>;

const PinSchema = z.record(
  z.string().refine(isPubkey, 'invalid mint'),
  z.object({ pool: z.string().refine(isPubkey, 'invalid pool').nullable(), pinnedAt: z.string(), reason: z.string() })
);

let pinFile = path.join(FIXTURES_DIR, 'chain', 'history-pools.json');
let cache: { mtimeMs: number; pins: PinMap; sha256: string } | null = null;
let writeChain: Promise<unknown> = Promise.resolve();

export type PinMode = 'write' | 'readonly';
// readonly: unpinned mints are picked per call but never written (backtest final runs keep the pin file sha fixed)
let pinMode: PinMode = process.env.HISTORY_PIN_MODE === 'readonly' ? 'readonly' : 'write';

export const getPinMode = (): PinMode => pinMode;

/** Tests only. */
export const setPinMode = (m: PinMode): void => {
  pinMode = m;
};

/** Repo-relative location recorded in provenance. */
export const PIN_FILE_REL = 'fixtures/chain/history-pools.json';

export const getPinFilePath = (): string => pinFile;

/** Tests only: point the store at another file. */
export const setPinFilePath = (p: string): void => {
  pinFile = p;
  cache = null;
};

/** Stable bytes: sorted mints, 2-space indent, trailing newline, so the sha256 only changes when pins change. */
export const serializePins = (pins: PinMap): string => {
  const sorted = Object.fromEntries(Object.keys(pins).sort().map((k) => [k, { pool: pins[k].pool, pinnedAt: pins[k].pinnedAt, reason: pins[k].reason }]));
  return `${JSON.stringify(sorted, null, 2)}\n`;
};

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Current pins and the sha256 of the file bytes; a missing file is an empty map with sha256 null. */
export const loadPins = async (): Promise<{ pins: PinMap; sha256: string | null }> => {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(pinFile)).mtimeMs;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { pins: {}, sha256: null };
    throw err;
  }
  if (cache && cache.mtimeMs === mtimeMs) return cache;
  const text = await readFile(pinFile, 'utf8');
  // A corrupt pin file must fail loudly: silently re-picking pools breaks reproducibility
  const pins = PinSchema.parse(JSON.parse(text));
  cache = { mtimeMs, pins, sha256: sha(text) };
  return cache;
};

export const getPin = async (mint: string): Promise<PoolPin | null> => (await loadPins()).pins[mint] ?? null;

/**
 * Write-through pin. Never replaces an existing pin unless overwrite is set (repin script only).
 * Re-reads the file under a per-process write lock so pins added by other processes are kept. Returns the pin in force.
 * In fixture replay mode nothing is written; in readonly pin mode it throws (callers must not try).
 */
export const pinPool = (mint: string, pin: PoolPin, opts: { overwrite?: boolean } = {}): Promise<PoolPin> => {
  if (!isPubkey(mint) || (pin.pool !== null && !isPubkey(pin.pool))) return Promise.reject(new Error('pinPool: invalid mint or pool'));
  if (pinMode === 'readonly') return Promise.reject(new Error('pinPool: HISTORY_PIN_MODE=readonly'));
  const run = async (): Promise<PoolPin> => {
    const { pins } = await loadPins();
    const existing = pins[mint];
    if (existing && !opts.overwrite) return existing;
    if (FIXTURE_MODE === 'replay') return pin;
    const next = { ...pins, [mint]: pin };
    const text = serializePins(next);
    const tmp = `${pinFile}.${process.pid}.tmp`;
    await writeFile(tmp, text);
    await rename(tmp, pinFile);
    cache = { mtimeMs: (await stat(pinFile)).mtimeMs, pins: next, sha256: sha(text) };
    return pin;
  };
  const p = writeChain.then(run, run);
  writeChain = p.catch(() => undefined);
  return p;
};
