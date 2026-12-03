import { ANON_CREDIT_FLOOR, COLD_CREDITS_PER_HOUR, CREDIT_FLOOR, USER_COLD_MINTS_PER_HOUR } from '../../config/main-config.ts';
import { logger } from '../../utils/logger.ts';
import { loadPins } from '../market/poolPins.ts';
import { prismaQuery } from '../prisma.ts';
import { assertCreditFloor, CreditFloorError } from './client.ts';
import { FIXTURE_MODE } from './fixtures.ts';

/**
 * Estimated Coingecko credits for one uncached build, from the per-path call counts. token: measured 5 before round 4b,
 * plus the include_composition token call, the widened pools list when every top pool is suspect, and the shared
 * aggregated-price batch, rounded up.
 */
export const COLD_COST = { context: 12, token: 10, history: 6, live: 5 } as const;

const HOUR_MS = 3_600_000;
const UNIVERSE_TTL_MS = 10 * 60_000;
const UNIVERSE_RETRY_MS = 30_000;

export interface ColdRequest {
  /** Identifies the upstream data the request would fetch; a repeat inside warmMs is not charged again. */
  key: string;
  mint: string;
  cost: number;
  warmMs: number;
  /** Caller knows the data is already cached or loading. */
  warm?: boolean;
  userId: string | null;
}

export interface ColdDenial {
  status: 403 | 429 | 503;
  code: 'MINT_NOT_ALLOWED' | 'COLD_BUDGET_EXHAUSTED' | 'USER_COLD_LIMIT' | 'CREDIT_FLOOR' | 'BUDGET_CHECK_FAILED';
  message: string;
  retryAfterSec?: number;
}

export interface ColdGuardDeps {
  creditsPerHour: number;
  userColdPerHour: number;
  floor: number;
  anonFloor: number;
  /** Replay mode spends no credits, so the guard steps aside. */
  replay: boolean;
  loadUniverse: () => Promise<Set<string>>;
  assertFloor: (needed: number, floor: number) => Promise<unknown>;
  now: () => number;
}

/** Collateral mints Underwriter exists to price: Offerbook loans and offers plus the history pin file. */
export const loadOfferbookUniverse = async (): Promise<Set<string>> => {
  const { pins } = await loadPins();
  const mints = new Set(Object.keys(pins));
  const rows = await prismaQuery.$queryRaw<Array<{ mint: string }>>`
    SELECT "collateralMint" AS mint FROM "ObLoan" WHERE "collateralMint" IS NOT NULL
    UNION
    SELECT "collateralMint" AS mint FROM "ObOffer" WHERE "collateralMint" IS NOT NULL`;
  for (const r of rows) mints.add(r.mint);
  return mints;
};

export const createColdGuard = (deps: ColdGuardDeps) => {
  // Every entry was charged against the hourly budget, so the map stays small
  const admitted = new Map<string, number>();
  let windowStart = 0;
  let spent = 0;
  const perUser = new Map<string, number>();

  let universe: { mints: Set<string>; at: number; ttl: number } | null = null;
  let loading: Promise<Set<string>> | null = null;

  const getUniverse = async (): Promise<Set<string>> => {
    const t = deps.now();
    if (universe && t - universe.at < universe.ttl) return universe.mints;
    loading ??= deps
      .loadUniverse()
      .then((mints) => {
        universe = { mints, at: deps.now(), ttl: UNIVERSE_TTL_MS };
        return mints;
      })
      .catch(async (err) => {
        logger.error({ err }, 'cold guard: Offerbook universe load failed, using last known set or pins');
        const fallback = universe?.mints ?? (await loadPins().then((p) => new Set(Object.keys(p.pins)), () => new Set<string>()));
        universe = { mints: fallback, at: deps.now(), ttl: UNIVERSE_RETRY_MS };
        return fallback;
      })
      .finally(() => {
        loading = null;
      });
    return loading;
  };

  const roll = (t: number): void => {
    const start = Math.floor(t / HOUR_MS) * HOUR_MS;
    if (start === windowStart) return;
    windowStart = start;
    spent = 0;
    perUser.clear();
    for (const [k, until] of admitted) if (until <= t) admitted.delete(k);
  };

  const retryAfter = (t: number): number => Math.max(1, Math.ceil((windowStart + HOUR_MS - t) / 1000));

  const floorDenial = (err: unknown): ColdDenial | null => {
    if (err instanceof CreditFloorError) return { status: 503, code: 'CREDIT_FLOOR', message: 'Market data budget exhausted' };
    return null;
  };

  /** Null when the request may proceed; otherwise the reason to refuse it. */
  const admit = async (req: ColdRequest): Promise<ColdDenial | null> => {
    if (deps.replay) return null;
    const anon = req.userId === null;
    const floor = anon ? deps.anonFloor : deps.floor;
    const t = deps.now();
    const until = admitted.get(req.key);

    if (req.warm || (until !== undefined && until > t)) {
      // Cached paths still refresh live prices, so anonymous traffic must respect its floor too
      try {
        await deps.assertFloor(1, floor);
      } catch (err) {
        const d = floorDenial(err);
        if (d) return d;
        logger.warn({ err, key: req.key }, 'cold guard: floor check failed on a warm request, allowing');
      }
      return null;
    }

    const inUniverse = (await getUniverse()).has(req.mint);
    if (anon && !inUniverse) {
      return { status: 403, code: 'MINT_NOT_ALLOWED', message: 'Anonymous pricing covers Offerbook collateral only; sign in with Solana to price other tokens' };
    }

    // Reserve synchronously so concurrent requests cannot overshoot the budget during the awaits below
    const now = deps.now();
    roll(now);
    if (spent + req.cost > deps.creditsPerHour) {
      return { status: 429, code: 'COLD_BUDGET_EXHAUSTED', message: 'Hourly budget for new market data is used up; cached tokens still work', retryAfterSec: retryAfter(now) };
    }
    const userKey = !anon && !inUniverse ? (req.userId as string) : null;
    if (userKey && (perUser.get(userKey) ?? 0) >= deps.userColdPerHour) {
      return { status: 429, code: 'USER_COLD_LIMIT', message: 'Hourly limit for tokens outside Offerbook reached', retryAfterSec: retryAfter(now) };
    }
    spent += req.cost;
    if (userKey) perUser.set(userKey, (perUser.get(userKey) ?? 0) + 1);
    admitted.set(req.key, now + req.warmMs);

    const refund = (): void => {
      spent = Math.max(0, spent - req.cost);
      if (userKey) perUser.set(userKey, Math.max(0, (perUser.get(userKey) ?? 1) - 1));
      admitted.delete(req.key);
    };
    try {
      await deps.assertFloor(req.cost, floor);
    } catch (err) {
      refund();
      const d = floorDenial(err);
      if (d) return d;
      // Fail closed: an unverifiable budget must not open the door to uncached spend
      logger.error({ err, key: req.key }, 'cold guard: credit floor check failed');
      return { status: 503, code: 'BUDGET_CHECK_FAILED', message: 'Market data temporarily unavailable' };
    }
    return null;
  };

  return {
    admit,
    stats: () => ({ windowStart, spent, admitted: admitted.size, users: perUser.size }),
  };
};

export type ColdGuard = ReturnType<typeof createColdGuard>;

export const coldGuard: ColdGuard = createColdGuard({
  creditsPerHour: COLD_CREDITS_PER_HOUR,
  userColdPerHour: USER_COLD_MINTS_PER_HOUR,
  floor: CREDIT_FLOOR,
  anonFloor: ANON_CREDIT_FLOOR,
  replay: FIXTURE_MODE === 'replay',
  loadUniverse: loadOfferbookUniverse,
  assertFloor: assertCreditFloor,
  now: Date.now,
});
