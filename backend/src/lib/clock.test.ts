import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { nowMs } from './clock.ts';

const BACKEND = path.resolve(import.meta.dir, '../..');
// Replays write the snapshot into the DB, so this only runs against an explicit scratch database
const DB = process.env.REPLAY_TEST_DATABASE_URL ?? '';
const dbName = DB ? new URL(DB).pathname.slice(1) : '';
const PROTECTED = new Set(['underwriter', 'uw_scratch_bt']);

test('live mode follows the wall clock', () => {
  const t = Date.now();
  expect(Math.abs(nowMs() - t)).toBeLessThan(1000);
});

interface CheckOut {
  offsetDays: number;
  wallClock: string;
  results: Record<string, { status: number; sha256: string; asOf: string | null }>;
}

const replayCheck = (offsetDays: number, sync: boolean): CheckOut => {
  const args = ['scripts/replay-check.ts', `--offset-days=${offsetDays}`, ...(sync ? ['--sync'] : [])];
  const r = Bun.spawnSync(['bun', ...args], { cwd: BACKEND, env: { ...process.env, FIXTURES: '1', DATABASE_URL: DB }, stdout: 'pipe', stderr: 'pipe' });
  const line = r.stdout.toString().split('\n').find((l) => l.startsWith('REPLAY_CHECK '));
  if (r.exitCode !== 0 || !line) throw new Error(`replay-check failed (exit ${r.exitCode}): ${r.stderr.toString().slice(-500)}`);
  return JSON.parse(line.slice('REPLAY_CHECK '.length)) as CheckOut;
};

describe.skipIf(!DB || PROTECTED.has(dbName))('FIXTURES=1 replay ignores the wall clock', () => {
  test(
    '/rate, /book and /watch are identical with the wall clock at +1 and +30 days',
    () => {
      const base = replayCheck(0, true);
      const urls = Object.keys(base.results);
      expect(urls.some((u) => u.startsWith('/rate?'))).toBe(true);
      expect(urls.some((u) => u.startsWith('/book'))).toBe(true);
      expect(urls.some((u) => u.startsWith('/watch/summary'))).toBe(true);
      for (const u of urls) expect({ u, status: base.results[u].status }).toEqual({ u, status: 200 });
      for (const days of [1, 30]) {
        const shifted = replayCheck(days, false);
        expect(Date.parse(shifted.wallClock) - Date.parse(base.wallClock)).toBeGreaterThan((days - 0.5) * 86_400_000);
        expect(shifted.results).toEqual(base.results);
      }
    },
    600_000
  );
});
