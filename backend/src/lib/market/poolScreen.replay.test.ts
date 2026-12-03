import { expect, test } from 'bun:test';
import path from 'node:path';

// Replay is read at import time, so it runs in its own process; the DB is unreachable on purpose
test('replay: parser matches the pinned getTokenMarket on every recorded token response, and nothing touches the network', () => {
  const probe = path.resolve(import.meta.dir, '../../../test/poolscreen-replay-probe.ts');
  const r = Bun.spawnSync(['bun', probe], {
    env: { ...process.env, FIXTURES: '1', NODE_ENV: 'test', WORKERS_ENABLED: '0', LOG_LEVEL: 'silent', DATABASE_URL: 'postgresql://probe@127.0.0.1:1/none' },
    stderr: 'pipe',
  });
  expect(r.exitCode).toBe(0);
  const out = JSON.parse(r.stdout.toString().trim().split('\n').pop() as string);
  expect(out.compared).toBeGreaterThan(50);
  expect(out.mismatches).toEqual([]);
  expect(out.fetches).toBe(0);
  // No composition recording: the pinned recording with activity rules still catches the three MONERO pools, and the
  // recorded volume-sorted pools list supplies real ones
  expect(out.composition).toBe(false);
  expect(out.widened).toBe(true);
  expect(out.suspect).toBeGreaterThanOrEqual(3);
  expect(out.ranked).toBeGreaterThan(0);
  expect(out.top).not.toContain('MONERO');
  expect(out.poolPrice.priceUsd).toBeGreaterThan(0);
  // No collateral set without the DB: fail closed. With one, replay has no aggregated-price recording: a note, no call
  expect(out.aggUnavailable).toContain('collateral set not loaded');
  expect(out.replayAggUnavailable).toContain('not in the recorded data set');
  expect(out.check.coingecko).toBeNull();
  expect(out.check.pool).toBe(out.poolPrice.priceUsd);
  expect(out.check.notes.join(' ')).toContain('collateral set not loaded');
}, 120_000);
