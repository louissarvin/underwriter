import cron from 'node-cron';
import { WORKERS_ENABLED } from '../config/main-config.ts';
import { assertCreditFloor, CreditFloorError, liveCallCount } from '../lib/coingecko/client.ts';
import { getTokenMarket, haircutCurve, usdToBaseUnits } from '../lib/market/liquidity.ts';
import { getLivePrices } from '../lib/market/livePrices.ts';
import { getOverlay } from '../lib/market/overlays.ts';
import { prismaQuery } from '../lib/prisma.ts';
import { isPubkey, USDC_MINT } from '../utils/solanaUtils.ts';

const SCHEDULE = '7 * * * *'; // hourly, off the top of the hour
const OVERLAY_EVERY_MS = 6 * 3600_000; // ~3 credits per mint; hourly would exceed the monthly budget
const MAX_MINTS = 200;
const FALLBACK_TYPICAL_USD = 1_000;
const CREDITS_PER_MINT = 5;

let isRunning = false;
const lastOverlay = new Map<string, number>();

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'marketRefresh', msg, ...extra, ts: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

/** Distinct token collateral mints behind active loans and live offers. */
export const getActiveCollateralMints = async (): Promise<string[]> => {
  const now = new Date();
  const [loans, offers] = await Promise.all([
    prismaQuery.obLoan.findMany({
      where: { status: 'Active', collateralMint: { not: null } },
      distinct: ['collateralMint'],
      select: { collateralMint: true },
    }),
    prismaQuery.obOffer.findMany({
      where: { closed: false, expiredAt: { gt: now }, collateralMint: { not: null } },
      distinct: ['collateralMint'],
      select: { collateralMint: true },
    }),
  ]);
  const mints = new Set<string>();
  for (const r of [...loans, ...offers]) if (r.collateralMint && isPubkey(r.collateralMint) && r.collateralMint !== USDC_MINT) mints.add(r.collateralMint);
  return [...mints];
};

/** Median collateral amount (base units) across active loans for a mint, or null. */
const typicalCollateral = async (mint: string): Promise<bigint | null> => {
  const rows = await prismaQuery.obLoan.findMany({
    where: { status: 'Active', collateralMint: mint },
    select: { collateralAmt: true },
    take: 500,
  });
  const amts = rows.map((r) => BigInt(r.collateralAmt.toFixed(0))).filter((a) => a > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return amts.length ? amts[Math.floor(amts.length / 2)] : null;
};

const refreshMint = async (mint: string): Promise<void> => {
  const market = await getTokenMarket(mint);
  if (Date.now() - (lastOverlay.get(mint) ?? 0) >= OVERLAY_EVERY_MS) {
    await getOverlay(mint);
    lastOverlay.set(mint, Date.now());
  }
  let typical = await typicalCollateral(mint);
  if (!typical && market.priceUsd && market.decimals !== null) typical = usdToBaseUnits(FALLBACK_TYPICAL_USD, market.priceUsd, market.decimals);
  if (typical) await haircutCurve(mint, typical);
};

const runRefresh = async (): Promise<void> => {
  if (isRunning) {
    log('warn', 'previous run still active, skipping');
    return;
  }
  isRunning = true;
  const started = Date.now();
  const callsBefore = liveCallCount();
  let done = 0;
  let failed = 0;
  try {
    const mints = (await getActiveCollateralMints()).slice(0, MAX_MINTS);
    if (mints.length === 0) {
      log('info', 'no active collateral mints');
      return;
    }
    await assertCreditFloor(Math.ceil(mints.length / 100));
    await getLivePrices(mints);
    for (const mint of mints) {
      try {
        await assertCreditFloor(CREDITS_PER_MINT);
        await refreshMint(mint);
        done++;
      } catch (err) {
        if (err instanceof CreditFloorError) throw err;
        failed++;
        log('warn', 'mint refresh failed', { mint, err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
      }
    }
  } catch (err) {
    log(err instanceof CreditFloorError ? 'warn' : 'error', 'refresh aborted', { err: err instanceof Error ? err.message.slice(0, 200) : String(err) });
  } finally {
    isRunning = false;
    log('info', 'refresh finished', { done, failed, coingeckoCalls: liveCallCount() - callsBefore, ms: Date.now() - started });
  }
};

/**
 * Opt-in (MARKET_REFRESH=1). Live smoke 2026-12-10: every cache it fills has a TTL of 2 min or less (token data, live
 * prices, Jupiter quotes at a size the engine never asks for), so an hourly pass warmed nothing a request read, yet cost
 * ~130 Coingecko credits and ~390 Jupiter quotes (~13 min of the keyless 0.5 RPS budget) an hour. Contexts, the book
 * keep-warm and the loan watch keep what requests use warm.
 */
export const startMarketRefreshWorker = (): void => {
  if (!WORKERS_ENABLED) return;
  if (process.env.MARKET_REFRESH !== '1') {
    log('info', 'disabled (set MARKET_REFRESH=1 to enable)');
    return;
  }
  log('info', `scheduled ${SCHEDULE}`);
  cron.schedule(SCHEDULE, runRefresh);
  void runRefresh();
};
