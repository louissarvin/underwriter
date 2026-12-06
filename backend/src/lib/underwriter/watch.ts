import { ANON_CREDIT_FLOOR, TELEGRAM_BOT_TOKEN } from '../../config/main-config.ts';
import { isFrozenClock, nowMs } from '../clock.ts';
import { assertCreditFloor } from '../coingecko/client.ts';
import { getLivePrices, type LivePrice } from '../market/livePrices.ts';
import { briefOf, getLiveRisk, peekLiveRisk, type LiveGate, type LiveRisk, type LiveRiskBrief } from '../market/liveRisk.ts';
import { makeDefaultRule, type BehaviourParams } from '../model/behaviour.ts';
import { scenarioMean, simulateTermReturnsWithInfo } from '../model/fhs.ts';
import { hashSeed } from '../model/math.ts';
import { STABLE_MINTS } from '../offerbook/stats.ts';
import { prismaQuery } from '../prisma.ts';
import { sleep } from '../../utils/miscUtils.ts';
import { getMintContext, peekMintContext, type MintContext } from './engine.ts';
import { loadFeeProfiles, loanFeeTag, UNKNOWN_TAG, type FeeTag } from './feeTag.ts';
import { inBackground } from '../jupiter/client.ts';
import { telegram } from '../telegram/api.ts';
import { createSingleFlight, mapLimit, TtlCache } from './limits.ts';
import { loadLiveModel } from './liveModel.ts';

export const LIKELY_DEFAULT_HEALTH = 1.1;
export const LIKELY_DEFAULT_HOURS = 48;
const PD_PATHS = 1000;
const CONTEXT_MAX_AGE_MS = 2 * 3600_000;
const CREDITS_PER_COLD_MINT = 12;
const ALERT_REPEAT_MS = 6 * 3600_000;
const HOUR_MS = 3600_000;
const LIVE_DEADLINE_MS = 15_000;
// Request-driven refreshes: the overlay keeps loading in the background and the next refresh picks it up
const REQUEST_LIVE_DEADLINE_MS = 4_000;
// Replay (and fill) builds every context and waits, so results do not depend on request order
const REPLAY = isFrozenClock();

export interface LoanHealth {
  loan: string;
  lender: string;
  borrower: string;
  collateralMint: string;
  symbol: string | null;
  principalMint: string;
  owedUi: number;
  owedUsd: number | null;
  /** Outstanding principal (principal - repaid) in USD, without interest: the loan size the PD model is fitted on. */
  principalUsd: number | null;
  collateralUi: number;
  collateralUsd: number | null;
  priceUsd: number | null;
  /** Collateral value / amount owed (principal + fixed interest). */
  health: number | null;
  expiresAt: string;
  hoursToExpiry: number;
  overdue: boolean;
  /** Conditional PD from now to expiry; null until the mint's history is warm. */
  pdToExpiry: number | null;
  pdMethod: 'fhs' | 'gaussian-fallback' | 'decision-now' | null;
  likelyDefault: boolean;
  extendable: boolean;
  advice: { lender: string[]; borrower: string[] };
  /** Live gate and sell pressure for the collateral (current only, not a model input); null while it loads. */
  live: LoanLive | null;
  /** A party has an admin-set fee profile (null: unknown); PD and health assume global fees. */
  feeProfile: boolean | null;
  feeProfileReason: string | null;
  feeRates: FeeTag['feeRates'];
  updatedAt: string;
}

export type SellPressureFlag = 'sell_pressure_h1' | 'sell_pressure_h24';

export interface LoanLive extends LiveRiskBrief {
  /** Net selling as a share of exit liquidity (positive = selling). */
  sellPressure: { h1: number | null; h24: number | null; flags: SellPressureFlag[] };
  exitLiquidityUsd: number | null;
}

export const loanLiveOf = (r: LiveRisk | undefined): LoanLive | null => {
  const b = briefOf(r);
  if (!r || !b) return null;
  const flags = b.codes.filter((c): c is SellPressureFlag => c === 'sell_pressure_h1' || c === 'sell_pressure_h24');
  return { ...b, sellPressure: { h1: r.liquidity?.sellPressure.h1 ?? null, h24: r.liquidity?.sellPressure.h24 ?? null, flags }, exitLiquidityUsd: r.liquidity?.exitLiquidityUsd ?? null };
};

export interface WatchSnapshot {
  /** Wall time of the refresh, for freshness checks. */
  at: number;
  /** Data clock time the health figures refer to (the snapshot time in replay). */
  asOf: number;
  loans: Map<string, LoanHealth>;
  stats: { active: number; priced: number; withPd: number; coldMints: number; ms: number };
}

let snapshot: WatchSnapshot | null = null;
export const getSnapshot = (): WatchSnapshot | null => snapshot;

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'loanWatch', msg, ...extra, ts: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};
const errMsg = (err: unknown): string => (err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200));

/** Pure: the likely-default flag from health and time to maturity (overdue loans count as at maturity). */
export const isLikelyDefault = (health: number | null, hoursToExpiry: number): boolean =>
  health !== null && health < LIKELY_DEFAULT_HEALTH && hoursToExpiry <= LIKELY_DEFAULT_HOURS;

export const adviceFor = (h: Pick<LoanHealth, 'health' | 'overdue' | 'likelyDefault' | 'extendable'>): LoanHealth['advice'] => {
  const lender: string[] = [];
  const borrower: string[] = [];
  if (h.overdue) {
    lender.push('Loan is past maturity: claim the collateral promptly, the borrower can still repay until you do');
    borrower.push('Loan is past maturity: repay now or the lender can claim the collateral');
  } else if (h.likelyDefault) {
    if (h.extendable) lender.push('Consider revoking extensions: an underwater borrower can roll cheaply');
    lender.push('Be ready to claim at maturity');
    borrower.push('Collateral is close to or below the amount owed near maturity');
  }
  if (h.health !== null && h.health < 1 && !h.overdue) borrower.push('Collateral is worth less than the amount owed at the live price');
  return { lender, borrower };
};

type ActiveLoan = Awaited<ReturnType<typeof loadActiveLoans>>[number];

const loadActiveLoans = (where: { wallet?: string } = {}) =>
  prismaQuery.obLoan.findMany({
    where: {
      status: 'Active',
      collateralKind: 'Token',
      collateralMint: { not: null },
      collateralDec: { not: null },
      principalDec: { not: null },
      ...(where.wallet ? { OR: [{ lender: where.wallet }, { borrower: where.wallet }] } : {}),
    },
    select: {
      pubkey: true,
      lender: true,
      borrower: true,
      principalMint: true,
      principalDec: true,
      collateralMint: true,
      collateralDec: true,
      collateralAmt: true,
      principalAmt: true,
      interestAmt: true,
      repaidPrincipal: true,
      durationS: true,
      expiredAt: true,
      extendable: true,
    },
    take: 5000,
  });

/** PD that the borrower defaults at maturity given today's cover, from a short FHS run over the remaining term. */
export const conditionalPd = (
  ctx: MintContext,
  behaviour: BehaviourParams,
  loan: string,
  cover: number,
  hoursLeft: number,
  principalUsd: number,
  termDays: number
): { pd: number; method: LoanHealth['pdMethod'] } => {
  const rule = makeDefaultRule(behaviour, { principalUsd, days: termDays });
  if (hoursLeft <= 0) return { pd: rule(cover), method: 'decision-now' };
  const { scenarios, info } = simulateTermReturnsWithInfo({
    hourlyLogReturns: ctx.returns,
    barHours: ctx.history.barHours,
    termHours: Math.max(1, hoursLeft),
    seed: hashSeed(`${loan}:${Math.floor(nowMs() / HOUR_MS)}`),
    M: PD_PATHS,
    rugIntensityPerYear: ctx.rug.perYear,
    cohortSigmaPrior: ctx.rug.cohortSigma && ctx.rug.cohortSigma > 0 ? ctx.rug.cohortSigma : undefined,
    historyDays: ctx.history.historyDays,
  });
  const pd = scenarioMean(scenarios, (r) => rule(cover * Math.exp(r)));
  return { pd, method: info.method };
};

const toHealth = (l: ActiveLoan, prices: Record<string, LivePrice>, now: number): LoanHealth => {
  const mint = l.collateralMint as string;
  const pDec = l.principalDec as number;
  const cDec = l.collateralDec as number;
  const principal = Number(l.principalAmt);
  const repaid = Number(l.repaidPrincipal);
  const owedUi = (principal - repaid + Number(l.interestAmt)) / 10 ** pDec;
  // Partial repay releases collateral pro rata; the on-chain collateral_amount is not reduced
  const collShare = principal > 0 ? Math.max(0, (principal - repaid) / principal) : 1;
  const collateralUi = (Number(l.collateralAmt) / 10 ** cDec) * collShare;
  const principalPrice = STABLE_MINTS.includes(l.principalMint) ? 1 : (prices[l.principalMint]?.priceUsd ?? null);
  const priceUsd = prices[mint]?.priceUsd ?? null;
  const owedUsd = principalPrice === null ? null : owedUi * principalPrice;
  const principalUsd = principalPrice === null ? null : ((principal - repaid) / 10 ** pDec) * principalPrice;
  const collateralUsd = priceUsd === null ? null : collateralUi * priceUsd;
  const health = owedUsd && collateralUsd !== null ? collateralUsd / owedUsd : null;
  const hoursToExpiry = (l.expiredAt.getTime() - now) / HOUR_MS;
  const base = {
    loan: l.pubkey,
    lender: l.lender,
    borrower: l.borrower,
    collateralMint: mint,
    symbol: peekMintContext(mint, Infinity)?.symbol ?? null,
    principalMint: l.principalMint,
    owedUi,
    owedUsd,
    principalUsd,
    collateralUi,
    collateralUsd,
    priceUsd,
    health,
    expiresAt: l.expiredAt.toISOString(),
    hoursToExpiry,
    overdue: hoursToExpiry < 0,
    pdToExpiry: null,
    pdMethod: null,
    likelyDefault: isLikelyDefault(health, hoursToExpiry),
    extendable: l.extendable,
    live: null,
    ...UNKNOWN_TAG,
    updatedAt: new Date(now).toISOString(),
  };
  return { ...base, advice: adviceFor(base) };
};

/** Live overlay for warm mints, bounded by a deadline so a slow upstream never stalls the watch loop. */
// The loan watch runs every minute; a live round (holders, dev wallet, pool flow) is reused for this long instead of
// being recomputed every 2 min, which was most of the leader's steady Coingecko spend. Health and prices stay per minute.
const WATCH_LIVE_MAX_AGE_MS = 10 * 60_000;

const liveFor = async (mints: string[], deadlineMs = LIVE_DEADLINE_MS): Promise<Record<string, LiveRisk>> => {
  const cached: Record<string, LiveRisk> = {};
  const warm = mints.filter((m) => {
    if (!peekMintContext(m, CONTEXT_MAX_AGE_MS)) return false;
    const hit = REPLAY ? undefined : peekLiveRisk(m, WATCH_LIVE_MAX_AGE_MS);
    if (hit) cached[m] = hit;
    return !hit;
  });
  if (!warm.length) return cached;
  const pools: Record<string, MintContext['topPools']> = {};
  const cohorts: Record<string, string> = {};
  for (const m of warm) {
    const ctx = peekMintContext(m, CONTEXT_MAX_AGE_MS) as MintContext;
    pools[m] = ctx.topPools;
    cohorts[m] = ctx.rug.cohort;
  }
  const p = getLiveRisk(warm, { pools, cohorts }).catch((err) => {
    log('warn', 'live overlay failed', { err: errMsg(err) });
    return {} as Record<string, LiveRisk>;
  });
  const fresh = await (REPLAY ? p : Promise.race([p, sleep(deadlineMs).then(() => ({}) as Record<string, LiveRisk>)]));
  return { ...cached, ...fresh };
};

/** Live health for the given active loans; cold mint contexts are built up to `maxCold` per call. */
export const computeHealth = async (loans: ActiveLoan[], opts: { maxCold: number; floor?: number; liveDeadlineMs?: number }): Promise<{ rows: LoanHealth[]; coldMints: number }> => {
  const now = nowMs();
  const mints = [...new Set(loans.map((l) => l.collateralMint as string))];
  const principalMints = [...new Set(loans.map((l) => l.principalMint).filter((m) => !STABLE_MINTS.includes(m)))];
  const { prices } = mints.length ? await getLivePrices([...mints, ...principalMints]) : { prices: {} };

  const cold = mints.filter((m) => !peekMintContext(m, CONTEXT_MAX_AGE_MS));
  await mapLimit(REPLAY ? cold : cold.slice(0, opts.maxCold), 3, async (m) => {
    try {
      await assertCreditFloor(CREDITS_PER_COLD_MINT, opts.floor);
      await getMintContext(m, { maxAgeMs: CONTEXT_MAX_AGE_MS });
    } catch (err) {
      log('warn', 'context build failed', { mint: m, err: errMsg(err) });
    }
  });

  const { behaviour } = await loadLiveModel();
  const rows = loans.map((l) => {
    const h = toHealth(l, prices, now);
    const ctx = peekMintContext(h.collateralMint, CONTEXT_MAX_AGE_MS);
    if (ctx && h.health !== null && h.principalUsd !== null) {
      try {
        // The small-loan behaviour shift is fitted on principal, so interest must not push a loan over the threshold
        const { pd, method } = conditionalPd(ctx, behaviour, h.loan, h.health, h.hoursToExpiry, h.principalUsd, l.durationS / 86_400);
        h.pdToExpiry = pd;
        h.pdMethod = method;
      } catch (err) {
        log('warn', 'conditional PD failed', { loan: h.loan, err: errMsg(err) });
      }
    }
    if (ctx) h.symbol = ctx.symbol;
    return h;
  });
  const [live, fees] = await Promise.all([liveFor(mints, opts.liveDeadlineMs), loadFeeProfiles()]);
  for (const h of rows) {
    Object.assign(h, loanFeeTag(h.lender, h.borrower, fees));
    h.live = loanLiveOf(live[h.collateralMint]);
    if (h.live?.sellPressure.flags.length) h.advice.lender.push('Collateral is under net selling pressure right now: watch the price into maturity');
  }
  return { rows, coldMints: cold.filter((m) => !peekMintContext(m, CONTEXT_MAX_AGE_MS)).length };
};

const SNAPSHOT_FRESH_MS = 3 * 60_000;
// Older than this, a snapshot is not served even while a refresh runs
const SNAPSHOT_MAX_STALE_MS = 15 * 60_000;

export type RefreshOpts = { maxCold?: number; floor?: number; liveDeadlineMs?: number };

const buildSnapshot = async (opts: RefreshOpts): Promise<WatchSnapshot> => {
  const t0 = Date.now();
  // Live prices cost a credit per 100 mints; request-driven refreshes stop at the anonymous floor
  if (opts.floor !== undefined) await assertCreditFloor(1, opts.floor);
  const loans = await loadActiveLoans();
  const { rows, coldMints } = await computeHealth(loans, { maxCold: opts.maxCold ?? 8, floor: opts.floor, liveDeadlineMs: opts.liveDeadlineMs });
  snapshot = {
    at: Date.now(),
    asOf: nowMs(),
    loans: new Map(rows.map((r) => [r.loan, r])),
    stats: { active: loans.length, priced: rows.filter((r) => r.health !== null).length, withPd: rows.filter((r) => r.pdToExpiry !== null).length, coldMints, ms: Date.now() - t0 },
  };
  return snapshot;
};

/** Single-flight key: a request-driven run (no cold builds, anonymous floor) must never stand in for the worker's. */
export const refreshKey = (opts: RefreshOpts): string => `${opts.maxCold ?? 8}|${opts.floor ?? 'default'}|${opts.liveDeadlineMs ?? 'default'}`;

const refreshFlight = createSingleFlight<WatchSnapshot>();

/** Recomputes all active loans and replaces the snapshot; concurrent callers with the same options share one run. */
export const refreshSnapshot = (opts: RefreshOpts = {}): Promise<WatchSnapshot> => refreshFlight(refreshKey(opts), () => inBackground(() => buildSnapshot(opts)));

export type SnapshotState = 'fresh' | 'stale' | 'none';

export const snapshotState = (s: WatchSnapshot | null, now = Date.now()): SnapshotState =>
  !s ? 'none' : now - s.at < SNAPSHOT_FRESH_MS ? 'fresh' : now - s.at < SNAPSHOT_MAX_STALE_MS ? 'stale' : 'none';

/**
 * Snapshot for request handlers. The loan-watch worker keeps it fresh in the leader process; elsewhere (followers,
 * WORKERS_ENABLED=0, the first minute after boot) one shared on-demand refresh runs without cold context builds.
 * A stale snapshot is served while that refresh runs.
 */
export const ensureSnapshot = async (): Promise<WatchSnapshot> => {
  const current = snapshot;
  const state = snapshotState(current);
  if (current && state === 'fresh') return current;
  const p = refreshSnapshot({ maxCold: 0, floor: ANON_CREDIT_FLOOR, liveDeadlineMs: REQUEST_LIVE_DEADLINE_MS });
  if (current && state === 'stale') {
    p.catch((err) => log('warn', 'on-demand watch refresh failed', { err: errMsg(err) }));
    return current;
  }
  return p;
};

type WalletHealth = { source: 'snapshot' | 'on-demand'; asOf: string; loans: (LoanHealth & { role: 'lender' | 'borrower' })[] };

// Without a fresh snapshot each wallet is priced on its own; repeat views within 30 s reuse that result
const walletOnDemand = new TtlCache<WalletHealth>(30_000, 1_000);

/** A wallet's active loans with live health; uses the worker snapshot when fresh, else computes on demand. */
export const walletHealth = async (wallet: string): Promise<WalletHealth> => {
  const tag = (h: LoanHealth) => ({ ...h, role: (h.lender === wallet ? 'lender' : 'borrower') as 'lender' | 'borrower' });
  const current = snapshot;
  if (current && snapshotState(current) === 'fresh') {
    const loans = [...current.loans.values()].filter((h) => h.lender === wallet || h.borrower === wallet).map(tag);
    return { source: 'snapshot', asOf: new Date(current.asOf).toISOString(), loans };
  }
  return walletOnDemand.get(wallet, async () => {
    await assertCreditFloor(1, ANON_CREDIT_FLOOR);
    const { rows } = await computeHealth(await loadActiveLoans({ wallet }), { maxCold: 3, floor: ANON_CREDIT_FLOOR, liveDeadlineMs: REQUEST_LIVE_DEADLINE_MS });
    return { source: 'on-demand', asOf: new Date(nowMs()).toISOString(), loans: rows.map(tag) };
  });
};

export interface WatchSummary {
  asOf: string;
  activeLoans: number;
  priced: number;
  withPd: number;
  likelyDefault: number;
  underwater: number;
  atRisk: number;
  overdue: number;
  healthBuckets: Record<'lt1' | '1to1.1' | '1.1to1.5' | 'gte1.5', number>;
  /** Collateral and owed are summed over the same loans: those with both values priced. */
  collateralUsd: number;
  owedUsd: number;
  valuedLoans: number;
  /** Sum of PD to maturity over the withPd loans only; see pdCoverage. */
  expectedDefaults: number;
  /** withPd / activeLoans: share of loans whose model PD is in expectedDefaults. */
  pdCoverage: number | null;
  /** True when some active loans have no PD yet (their mint contexts are still being built), so expectedDefaults is a lower bound. */
  partial: boolean;
  /** Loans by live collateral gate (current only); unknown = overlay not loaded yet. */
  liveGates: Record<LiveGate | 'unknown', number>;
  sellPressure: number;
  /** Loans with an admin-set fee profile on either side. */
  feeProfile: number;
}

/** Aggregate only: no wallets or loan ids. */
export const summarize = (s: WatchSnapshot): WatchSummary => {
  const rows = [...s.loans.values()];
  const b = { lt1: 0, '1to1.1': 0, '1.1to1.5': 0, 'gte1.5': 0 };
  let coll = 0;
  let owed = 0;
  let valued = 0;
  let expDef = 0;
  for (const r of rows) {
    if (r.health !== null) {
      if (r.health < 1) b.lt1++;
      else if (r.health < LIKELY_DEFAULT_HEALTH) b['1to1.1']++;
      else if (r.health < 1.5) b['1.1to1.5']++;
      else b['gte1.5']++;
    }
    if (r.collateralUsd !== null && r.owedUsd !== null) {
      coll += r.collateralUsd;
      owed += r.owedUsd;
      valued++;
    }
    expDef += r.pdToExpiry ?? 0;
  }
  return {
    asOf: new Date(s.asOf).toISOString(),
    activeLoans: rows.length,
    priced: s.stats.priced,
    withPd: s.stats.withPd,
    likelyDefault: rows.filter((r) => r.likelyDefault).length,
    underwater: b.lt1,
    atRisk: b.lt1 + b['1to1.1'],
    overdue: rows.filter((r) => r.overdue).length,
    healthBuckets: b,
    collateralUsd: Math.round(coll),
    owedUsd: Math.round(owed),
    valuedLoans: valued,
    expectedDefaults: Math.round(expDef * 100) / 100,
    pdCoverage: rows.length ? Math.round((s.stats.withPd / rows.length) * 1000) / 1000 : null,
    partial: s.stats.withPd < rows.length,
    liveGates: rows.reduce(
      (c, r) => (c[r.live?.gate ?? 'unknown']++, c),
      { clean: 0, partial: 0, caution: 0, block: 0, unknown: 0 } as Record<LiveGate | 'unknown', number>
    ),
    sellPressure: rows.filter((r) => (r.live?.sellPressure.flags.length ?? 0) > 0).length,
    feeProfile: rows.filter((r) => r.feeProfile === true).length,
  };
};

const alerted = new Map<string, number>();

// Shared client: per-chat spacing and hourly cap apply across likely-default and offer alerts
const sendTelegram = (chatId: string, text: string): Promise<boolean> => telegram.sendMessage(chatId, text);

const fmtUsd = (x: number | null): string => (x === null ? 'n/a' : `$${x.toLocaleString('en-US', { maximumFractionDigits: 2 })}`);

/** Telegram alerts for likely defaults; no-op unless TELEGRAM_BOT_TOKEN is set and subscriptions exist. */
export const sendAlerts = async (s: WatchSnapshot): Promise<number> => {
  if (!TELEGRAM_BOT_TOKEN) return 0;
  const flagged = [...s.loans.values()].filter((r) => r.likelyDefault);
  if (!flagged.length) return 0;
  const wallets = [...new Set(flagged.flatMap((r) => [r.lender, r.borrower]))];
  const subs = await prismaQuery.alertSub.findMany({ where: { wallet: { in: wallets }, telegram: { not: null } }, select: { wallet: true, telegram: true } });
  if (!subs.length) return 0;
  let sent = 0;
  for (const r of flagged) {
    for (const sub of subs.filter((x) => x.wallet === r.lender || x.wallet === r.borrower)) {
      const key = `${r.loan}:${sub.wallet}:${sub.telegram}`;
      if (Date.now() - (alerted.get(key) ?? 0) < ALERT_REPEAT_MS) continue;
      const role = sub.wallet === r.lender ? 'lender' : 'borrower';
      const hours = r.hoursToExpiry < 0 ? `overdue by ${Math.abs(r.hoursToExpiry).toFixed(1)}h` : `matures in ${r.hoursToExpiry.toFixed(1)}h`;
      const text = [
        `Underwriter: likely default (${role})`,
        `Loan ${r.loan}`,
        `${r.symbol ?? r.collateralMint} collateral ${fmtUsd(r.collateralUsd)} vs owed ${fmtUsd(r.owedUsd)}, health ${r.health?.toFixed(3) ?? 'n/a'}, ${hours}`,
        r.pdToExpiry !== null ? `Model PD to maturity ${(r.pdToExpiry * 100).toFixed(1)}% (Underwriter model estimate, not financial advice)` : '',
        ...r.advice[role],
        r.live && r.live.gate !== 'clean' ? `Live collateral check (current only): ${r.live.gate}. ${r.live.reasons[0] ?? ''}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      try {
        if (await sendTelegram(sub.telegram as string, text)) {
          alerted.set(key, Date.now());
          sent++;
        }
      } catch (err) {
        log('warn', 'telegram error', { err: errMsg(err).replace(TELEGRAM_BOT_TOKEN, '***') });
      }
    }
  }
  if (alerted.size > 10_000) for (const [k, t] of alerted) if (Date.now() - t > ALERT_REPEAT_MS) alerted.delete(k);
  return sent;
};
