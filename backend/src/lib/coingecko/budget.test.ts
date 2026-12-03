import { describe, expect, test } from 'bun:test';
import { createColdGuard, type ColdGuardDeps, type ColdRequest } from './budget.ts';
import { CreditFloorError } from './client.ts';

const OB = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const OTHER = 'Vote111111111111111111111111111111111111111';
const PINNED = '1zJX5gRnjLgmTpq5sVwkq69mNDQkCemqoasyjaPW6jm';
const HOUR = 3_600_000;

const setup = (over: Partial<ColdGuardDeps> = {}) => {
  let t = 10 * HOUR + 1_000;
  const floors: Array<[number, number]> = [];
  const deps: ColdGuardDeps = {
    creditsPerHour: 30,
    userColdPerHour: 2,
    floor: 100,
    anonFloor: 500,
    replay: false,
    loadUniverse: async () => new Set([OB]),
    assertFloor: async (needed, floor) => {
      floors.push([needed, floor]);
    },
    now: () => t,
    ...over,
  };
  const guard = createColdGuard(deps);
  return { guard, floors, advance: (ms: number) => (t += ms) };
};

const req = (o: Partial<ColdRequest> = {}): ColdRequest => ({ key: `ctx:${o.mint ?? OB}`, mint: OB, cost: 12, warmMs: 60_000, userId: null, ...o });

describe('cold guard', () => {
  test('anonymous callers are limited to the Offerbook universe', async () => {
    const { guard } = setup();
    expect(await guard.admit(req())).toBeNull();
    const d = await guard.admit(req({ mint: OTHER }));
    expect(d?.status).toBe(403);
    expect(d?.code).toBe('MINT_NOT_ALLOWED');
  });

  test('signed-in users may price other mints up to their hourly cap', async () => {
    const { guard } = setup({ creditsPerHour: 1_000 });
    expect(await guard.admit(req({ mint: OTHER, key: 'a', userId: 'u1' }))).toBeNull();
    expect(await guard.admit(req({ mint: OTHER, key: 'b', userId: 'u1' }))).toBeNull();
    const d = await guard.admit(req({ mint: OTHER, key: 'c', userId: 'u1' }));
    expect(d?.code).toBe('USER_COLD_LIMIT');
    expect(d?.retryAfterSec).toBeGreaterThan(0);
    // Universe mints do not count against the per-user cap
    expect(await guard.admit(req({ key: 'd', userId: 'u1' }))).toBeNull();
    expect(await guard.admit(req({ mint: OTHER, key: 'e', userId: 'u2' }))).toBeNull();
  });

  test('global hourly budget returns 429 with Retry-After and resets next hour', async () => {
    const { guard, advance } = setup();
    expect(await guard.admit(req({ key: 'k1' }))).toBeNull();
    expect(await guard.admit(req({ key: 'k2' }))).toBeNull();
    const d = await guard.admit(req({ key: 'k3' }));
    expect(d?.status).toBe(429);
    expect(d?.code).toBe('COLD_BUDGET_EXHAUSTED');
    expect(d?.retryAfterSec).toBe(3599);
    advance(HOUR);
    expect(await guard.admit(req({ key: 'k3' }))).toBeNull();
  });

  test('repeats inside warmMs and warm requests are not charged', async () => {
    const { guard, advance } = setup({ creditsPerHour: 12 });
    expect(await guard.admit(req())).toBeNull();
    expect(await guard.admit(req())).toBeNull();
    expect(await guard.admit(req({ key: 'other', warm: true }))).toBeNull();
    expect(guard.stats().spent).toBe(12);
    advance(61_000);
    expect((await guard.admit(req()))?.code).toBe('COLD_BUDGET_EXHAUSTED');
  });

  test('concurrent cold requests cannot overshoot the budget', async () => {
    const { guard } = setup({ creditsPerHour: 12 });
    const res = await Promise.all([guard.admit(req({ key: 'x' })), guard.admit(req({ key: 'y' }))]);
    expect(res.filter((r) => r === null)).toHaveLength(1);
    expect(res.find((r) => r !== null)?.code).toBe('COLD_BUDGET_EXHAUSTED');
  });

  test('anonymous callers use the higher floor, signed-in callers the worker floor', async () => {
    const { guard, floors } = setup({ creditsPerHour: 1_000 });
    await guard.admit(req({ key: 'a' }));
    await guard.admit(req({ key: 'b', userId: 'u' }));
    expect(floors).toEqual([
      [12, 500],
      [12, 100],
    ]);
  });

  test('floor breach is 503 and refunds the reservation', async () => {
    const { guard } = setup({
      assertFloor: async (n, f) => {
        throw new CreditFloorError(f + n - 1, f);
      },
    });
    const d = await guard.admit(req());
    expect(d?.status).toBe(503);
    expect(d?.code).toBe('CREDIT_FLOOR');
    expect(guard.stats().spent).toBe(0);
    // Also enforced on warm requests
    expect((await guard.admit(req({ warm: true })))?.code).toBe('CREDIT_FLOOR');
  });

  test('an unverifiable floor fails closed for cold requests and open for warm ones', async () => {
    const { guard } = setup({
      assertFloor: async () => {
        throw new Error('key endpoint down');
      },
    });
    expect((await guard.admit(req()))?.code).toBe('BUDGET_CHECK_FAILED');
    expect(await guard.admit(req({ warm: true }))).toBeNull();
  });

  test('replay mode spends nothing and is never blocked', async () => {
    const { guard } = setup({ replay: true, creditsPerHour: 0 });
    expect(await guard.admit(req({ mint: OTHER }))).toBeNull();
  });

  test('a failed universe load falls back to the pin file', async () => {
    const { guard } = setup({
      loadUniverse: async () => {
        throw new Error('db down');
      },
    });
    expect(await guard.admit(req({ mint: PINNED, key: 'p' }))).toBeNull();
    expect((await guard.admit(req({ mint: OTHER, key: 'q' })))?.code).toBe('MINT_NOT_ALLOWED');
  });
});
