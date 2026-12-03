import Coingecko from '@coingecko/coingecko-typescript';
import { COINGECKO_API_KEY, CREDIT_FLOOR } from '../../config/main-config.ts';
import { sleep } from '../../utils/miscUtils.ts';
import { FIXTURE_MODE } from './fixtures.ts';
import { recordLiveCall, recordLiveError } from './usage.ts';

export const CG_BASE_URL = 'https://pro-api.coingecko.com/api/v3';
export const NETWORK = 'solana';

// baseURL: null so a stray COINGECKO_BASE_URL env var cannot conflict with environment
export const coingecko = new Coingecko({
  proAPIKey: COINGECKO_API_KEY || null,
  environment: 'pro',
  baseURL: null,
  maxRetries: 2,
  timeout: 30_000,
});

export { Coingecko };

/** Serialized token bucket; callers await take() before each request. */
export class TokenBucket {
  private tokens: number;
  private last = Date.now();
  private pausedUntil = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly perMinute: number,
    private readonly burst: number
  ) {
    this.tokens = burst;
  }

  take(): Promise<void> {
    const next = this.chain.then(async () => {
      for (;;) {
        if (this.pausedUntil > Date.now()) await sleep(this.pausedUntil - Date.now());
        const now = Date.now();
        this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) * this.perMinute) / 60_000);
        this.last = now;
        if (this.tokens >= 1) {
          this.tokens -= 1;
          return;
        }
        await sleep(Math.ceil(((1 - this.tokens) * 60_000) / this.perMinute));
      }
    });
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Holds all callers, e.g. after a 429 caused by other processes sharing the key. */
  pause(ms: number): void {
    this.tokens = 0;
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms);
  }
}

// Analyst plan allows 500/min per account, shared by every process on the key; errors count too. 400 leaves room for a
// second process or a script; a cold boot warm-up was paced at half the plan by the old 250.
const COINGECKO_RPM = Math.max(30, Math.min(500, Number(process.env.COINGECKO_RPM) || 400));
const limiter = new TokenBucket(COINGECKO_RPM, 20);
const RATE_LIMIT_PAUSE_MS = 15_000;
let liveCalls = 0;

/** Number of live Coingecko HTTP calls made by this process (1 credit each on success). */
export const liveCallCount = (): number => liveCalls;

export type Query = Record<string, string | number | boolean | undefined>;

/**
 * Raw GET through the SDK (auth header, retries, typed errors). Every endpoint goes through here so the
 * recorded path + query in provenance is exactly what was requested. Typed SDK equivalents, verified in 9.1.0:
 * onchain.networks.tokens.ohlcv.getTimeframe, onchain.networks.pools.ohlcv.getTimeframe, onchain.networks.tokens.getAddress,
 * onchain.networks.tokens.info.get, .topHolders.get, .holdersChart.get, onchain.networks.pools.liquidityEvents.get,
 * onchain.simple.networks.tokenPrice.getAddresses, global.getFearAndGreedChart, key.get.
 */
export const cgGet = async <T>(path: string, query: Query = {}): Promise<T> => {
  if (!path.startsWith('/')) throw new Error(`cgGet path must start with '/': ${path}`);
  if (!COINGECKO_API_KEY) throw new Error('COINGECKO_API_KEY is not set');
  await limiter.take();
  liveCalls++;
  recordLiveCall(path);
  try {
    return await coingecko.get<T>(path, { query });
  } catch (err) {
    recordLiveError(path);
    // SDK already retried; back off this whole process so other key holders recover too
    if (errorStatus(err) === 429) limiter.pause(RATE_LIMIT_PAUSE_MS);
    throw err;
  }
};

export interface KeyUsage {
  plan: string;
  rateLimitPerMin: number;
  monthlyCredits: number;
  used: number;
  remaining: number;
  fetchedAt: string;
}

interface KeyResponse {
  plan: string;
  rate_limit_request_per_minute: number;
  monthly_call_credit: number;
  current_total_monthly_calls: number;
  current_remaining_monthly_calls: number;
}

let usageCache: { usage: KeyUsage; at: number; callsAtFetch: number } | null = null;
// First account reading of the UTC day; today's spend is measured from it
let dayBaseline: { utcDay: string; used: number; at: string } | null = null;

/** Account credits used since the first /key reading of this UTC day (this process's view; null before one). */
export const creditsToday = (): { utcDay: string; used: number; since: string } | null => {
  if (!usageCache || !dayBaseline) return null;
  const utcDay = new Date().toISOString().slice(0, 10);
  if (dayBaseline.utcDay !== utcDay) return null;
  return { utcDay, used: Math.max(0, usageCache.usage.used - dayBaseline.used), since: dayBaseline.at };
};

/** Account level credit usage from /key, memory cached. Null in fixture replay mode. */
export const getKeyUsage = async (maxAgeMs = 60_000): Promise<KeyUsage | null> => {
  if (FIXTURE_MODE === 'replay') return null;
  if (usageCache && Date.now() - usageCache.at < maxAgeMs) return usageCache.usage;
  const r = await cgGet<KeyResponse>('/key');
  const usage: KeyUsage = {
    plan: r.plan,
    rateLimitPerMin: r.rate_limit_request_per_minute,
    monthlyCredits: r.monthly_call_credit,
    used: r.current_total_monthly_calls,
    remaining: r.current_remaining_monthly_calls,
    fetchedAt: new Date().toISOString(),
  };
  usageCache = { usage, at: Date.now(), callsAtFetch: liveCalls };
  const utcDay = usage.fetchedAt.slice(0, 10);
  // A monthly reset drops `used`; restart the baseline rather than report a negative spend
  if (!dayBaseline || dayBaseline.utcDay !== utcDay || usage.used < dayBaseline.used) dayBaseline = { utcDay, used: usage.used, at: usage.fetchedAt };
  return usage;
};

export class CreditFloorError extends Error {
  constructor(
    readonly remaining: number,
    readonly floor: number
  ) {
    super(`Coingecko credits too low: ~${remaining} remaining, floor ${floor}`);
    this.name = 'CreditFloorError';
  }
}

/** Throws CreditFloorError if spending `needed` more credits would cross the floor. */
export const assertCreditFloor = async (needed = 0, floor = CREDIT_FLOOR): Promise<number | null> => {
  const usage = await getKeyUsage();
  if (!usage || !usageCache) return null;
  // /key lags a little; subtract calls this process made since the snapshot
  const remaining = usage.remaining - (liveCalls - usageCache.callsAtFetch);
  if (remaining - needed < floor) throw new CreditFloorError(remaining, floor);
  return remaining;
};

/** HTTP status from an SDK error, if any. */
export const errorStatus = (err: unknown): number | undefined =>
  err instanceof Coingecko.APIError && typeof err.status === 'number' ? err.status : undefined;
