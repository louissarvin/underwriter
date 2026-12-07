/**
 * Ex-post lender returns vs Underwriter break-even: exploratory, not pre-registered.
 * Usage: DATABASE_URL=<uw_scratch_bt url> FIXTURES=0 bun scripts/lender-returns.ts
 * Read-only: no DB writes, and fetch is replaced (offline-network.ts) so a cache miss fails instead of spending credits.
 * Break-evens are recomputed with the pinned uw-v1.1 code and must reproduce the final report's rolling aggregates.
 */
import { offline } from './offline-network.ts';
import '../dotenv.ts';
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { FIXTURE_MODE } from '../src/lib/coingecko/fixtures.ts';
import { getHourlyCandles, type CandleSeries } from '../src/lib/market/history.ts';
import { loadPins } from '../src/lib/market/poolPins.ts';
import { DEFAULT_BEHAVIOUR, fitBehaviour, makeDefaultRule, type BehaviourParams } from '../src/lib/model/behaviour.ts';
import { applyCalibration, fitCalibration, type CalibrationFit, type CalibrationRow } from '../src/lib/model/calibration.ts';
import { canonicalJson, configHash, MODEL_CONFIG, MODEL_VERSION, sha256Hex } from '../src/lib/model/config.ts';
import { simulateTermReturnsWithInfo } from '../src/lib/model/fhs.ts';
import { hashSeed } from '../src/lib/model/math.ts';
import { lossMoments, priceLoan, recoveryFactor, shouldDecline, toGrowth } from '../src/lib/model/pricing.ts';
import { getConfigFeeRates, getFeeProfileInfo, loanFeeRates } from '../src/lib/offerbook/feeProfiles.ts';
import { SYNC_KEY } from '../src/lib/offerbook/sync.ts';
import { prismaQuery } from '../src/lib/prisma.ts';
import {
  categorize,
  closeBefore,
  EVAL,
  historyWindow,
  isObservable,
  rationalDefaultMask,
  relatedPartyFlags,
  scaledRule,
  type HistoryWindow,
  type LoanCategory,
} from '../src/lib/underwriter/backtest.ts';
import { getRugIntensity, warmRugUniverse, type RugIntensity } from '../src/lib/underwriter/cohort.ts';
import {
  cohortClass,
  EXPLORATORY_LABEL,
  groupCis,
  groupStats,
  LENDER_RETURNS_FILE,
  LENDER_RETURNS_VERSION,
  LTV_BANDS,
  ltvBand,
  realizedPw,
  realizedReturn,
  TERM_BANDS,
  termBand,
  type ReturnRow,
} from '../src/lib/underwriter/lenderReturns.ts';
import { verdictFor } from '../src/lib/underwriter/verdict.ts';

const HOUR = 3600;
const DAY = 86_400;
const ROOT = path.resolve(import.meta.dir, '..');
const BACKTEST_REPORT = 'reports/backtest-692b9df2.json';
const EVAL_PLAN = 'reports/eval-plan-v1.1.json';
const FORBIDDEN_DB = 'underwriter';

const log = (msg: string, extra: Record<string, unknown> = {}): void => console.log(JSON.stringify({ mod: 'lender-returns', msg, ...extra, ts: new Date().toISOString() }));
const shaBuf = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');
const toNum = (d: { toString(): string } | null): number => (d === null ? NaN : Number(d.toString()));
const iso = (t: number): string => new Date(t * 1000).toISOString();

const dbName = (url: string | undefined): string => {
  if (!url) throw new Error('DATABASE_URL is not set');
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
};

interface LoanRow {
  pubkey: string;
  lender: string;
  borrower: string;
  outcome: string;
  category: LoanCategory;
  mint: string | null;
  collTokens: number;
  principalUsd: number;
  interestUsd: number;
  apy: number;
  durationS: number;
  days: number;
  createdAt: number;
  expiredAt: number;
  updatedAt: number;
  defaulted: boolean;
  priceAtOpen: number | null;
  ltvAtOpen: number | null;
  priceAtExpiry: number | null;
  priceAtClaim: number | null;
  cover: number | null;
  coverAtClaim: number | null;
  claimAt: number | null;
}

interface OriginFit {
  label: string;
  origin: number;
  behaviour: BehaviourParams;
  calibration: CalibrationFit | null;
}

interface LoanSim {
  hw: HistoryWindow;
  rug: RugIntensity;
  haircut: number;
}

const monthStart = (ym: string): number => {
  const [y, m] = ym.split('-').map(Number);
  return Date.UTC(y, m - 1, 1) / 1000;
};
const monthEnd = (ym: string): number => {
  const [y, m] = ym.split('-').map(Number);
  return Date.UTC(y, m, 1) / 1000;
};
const monthOf = (t: number): string => new Date(t * 1000).toISOString().slice(0, 7);

// Mirrors backtest.ts fitAt (behaviour part) and calibrationTrainKeys, which are not exported from the pinned file
const trainAt = (rows: LoanRow[], origin: number): LoanRow[] => rows.filter((r) => r.createdAt < origin && isObservable(r.expiredAt, origin) && r.ltvAtOpen !== null);
const pitClaims = (train: LoanRow[], origin: number) => train.map((r) => ({ ...r, coverAtClaim: r.claimAt !== null && r.claimAt < origin ? r.coverAtClaim : r.cover }));

const fitAt = (rows: LoanRow[], origin: number, label: string): OriginFit => {
  const train = trainAt(rows, origin);
  const rational = rationalDefaultMask(train);
  const samples = train
    .filter((r, i) => rational.keep[i] && r.cover !== null)
    .map((r) => ({ coverRatio: r.cover as number, defaulted: r.defaulted, principalUsd: r.principalUsd, days: r.days }));
  const bf = samples.length > 0 ? fitBehaviour(samples) : null;
  return { label, origin, behaviour: bf ? bf.params : DEFAULT_BEHAVIOUR, calibration: null };
};

const calibrationTrainKeys = (fit: OriginFit, rows: LoanRow[]): Set<string> => {
  const train = trainAt(rows, fit.origin);
  const rp = relatedPartyFlags(pitClaims(train, fit.origin));
  return new Set(train.filter((_, i) => !rp.flags[i]).map((r) => r.pubkey));
};

const declineReason = (res: { maxLtv: number | null; breakEvenApy: number | null }, ltv: number, apy: number): string => {
  const a = res.maxLtv === null || ltv > res.maxLtv;
  const b = res.breakEvenApy === null || apy < res.breakEvenApy;
  return a && b ? 'both' : a ? 'maxLtv' : b ? 'breakEven' : 'none';
};

// Hourly OHLCV ApiCache rows refetched after the final run (price audit) carry Coingecko revisions, so floats drift slightly
const REPRO_REL_TOL = 1e-6;

const main = async (): Promise<void> => {
  const db = dbName(process.env.DATABASE_URL);
  if (db === FORBIDDEN_DB) throw new Error(`refusing to read the ${FORBIDDEN_DB} DB; point DATABASE_URL at the backtest scratch DB`);
  if (FIXTURE_MODE !== 'off') throw new Error(`run with FIXTURES=0 (mode is ${FIXTURE_MODE}); this reads the ApiCache rows the backtest wrote`);

  const btText = await readFile(path.join(ROOT, BACKTEST_REPORT));
  const bt = JSON.parse(btText.toString('utf8')) as Record<string, any>;
  const planText = await readFile(path.join(ROOT, EVAL_PLAN));
  if (bt.configSha256 !== configHash()) throw new Error('MODEL_CONFIG hash differs from the final report; break-evens would not be the pre-registered ones');
  const { sha256: pinSha } = await loadPins();
  const plan = JSON.parse(planText.toString('utf8')) as { pointInTime: { pinnedHistoryPools: { sha256: string } } };
  if (pinSha !== plan.pointInTime.pinnedHistoryPools.sha256) throw new Error('pin file sha differs from the eval plan');

  const sync = await prismaQuery.syncState.findUnique({ where: { key: SYNC_KEY } });
  const sv = (sync?.value ?? {}) as { lastRunAt?: string; loanSlot?: string };
  if (!sv.lastRunAt) throw new Error('no Offerbook sync state in this DB');
  if (sv.lastRunAt !== bt.snapshot.at) throw new Error(`DB snapshot ${sv.lastRunAt} differs from the final report's ${bt.snapshot.at}`);
  const snapshot = Math.floor(Date.parse(sv.lastRunAt) / 1000);
  const snapshotHour = Math.floor(snapshot / HOUR) * HOUR;

  const raw = (await prismaQuery.obLoan.findMany()).sort((a, b) => (a.pubkey < b.pubkey ? -1 : 1));
  const obLoanSha = sha256Hex(
    canonicalJson(
      raw.map((l) => ({
        ...l,
        collateralAmt: l.collateralAmt.toString(),
        principalAmt: l.principalAmt.toString(),
        interestAmt: l.interestAmt.toString(),
        repaidPrincipal: l.repaidPrincipal.toString(),
        createdAt: l.createdAt.toISOString(),
        expiredAt: l.expiredAt.toISOString(),
        updatedAt: l.updatedAt.toISOString(),
        syncedAt: undefined,
      }))
    )
  );
  const rows: LoanRow[] = raw.map((l) => {
    const pDec = l.principalDec ?? 6;
    const expired = Math.floor(l.expiredAt.getTime() / 1000);
    return {
      pubkey: l.pubkey,
      lender: l.lender,
      borrower: l.borrower,
      outcome: l.outcome,
      category: categorize(
        {
          collateralKind: l.collateralKind,
          loanType: l.loanType,
          principalMint: l.principalMint,
          extensionCount: l.extensionCount,
          repaidPrincipal: toNum(l.repaidPrincipal),
          outcome: l.outcome,
          expiredAt: expired,
        },
        snapshot
      ),
      mint: l.collateralKind === 'Token' ? l.collateralMint : null,
      collTokens: l.collateralDec !== null ? toNum(l.collateralAmt) / 10 ** l.collateralDec : NaN,
      principalUsd: toNum(l.principalAmt) / 10 ** pDec,
      interestUsd: toNum(l.interestAmt) / 10 ** pDec,
      apy: l.apyBps / 1e4,
      durationS: l.durationS,
      days: l.durationS / DAY,
      createdAt: Math.floor(l.createdAt.getTime() / 1000),
      expiredAt: expired,
      updatedAt: Math.floor(l.updatedAt.getTime() / 1000),
      defaulted: (EVAL.defaultOutcomes as readonly string[]).includes(l.outcome),
      priceAtOpen: null,
      ltvAtOpen: null,
      priceAtExpiry: null,
      priceAtClaim: null,
      cover: null,
      coverAtClaim: null,
      claimAt: null,
    };
  });

  const tokenRows = rows.filter((r) => r.mint !== null && r.category !== 'nft');
  const mints = [...new Set(tokenRows.map((r) => r.mint as string))].sort();
  const minCreated = Math.min(...tokenRows.map((r) => r.createdAt));
  // Same history request as the backtest, so every read resolves to an ApiCache row it wrote
  const histLookback = Math.min(400, Math.ceil((snapshotHour - minCreated) / DAY) + EVAL.lookbackDays + 1);
  log('start', { db, loans: rows.length, mints: mints.length, histLookback, snapshot: sv.lastRunAt });

  const rugSummary = await warmRugUniverse({ before: Math.floor(snapshot / DAY) * DAY, concurrency: 6 });
  if (rugSummary.failed > 0) throw new Error(`rug universe: ${rugSummary.failed} mints failed to load from cache`);

  const series = new Map<string, CandleSeries>();
  const histErrors: string[] = [];
  for (const m of mints) {
    try {
      series.set(m, await getHourlyCandles(m, { before: snapshotHour, lookbackDays: histLookback }));
    } catch (err) {
      histErrors.push(`${m}: ${err instanceof Error ? err.message.slice(0, 120) : 'failed'}`);
    }
  }
  if (histErrors.length > 0) throw new Error(`history not in cache for ${histErrors.length} mints, e.g. ${histErrors[0]}`);
  const candlesSha = sha256Hex(canonicalJson(mints.map((m) => ({ mint: m, candles: (series.get(m) as CandleSeries).candles }))));
  log('history loaded', { mints: series.size, blocked: offline.blocked.length });

  for (const r of tokenRows) {
    const s = series.get(r.mint as string);
    if (!s || !(r.collTokens > 0)) continue;
    const open = closeBefore(s.candles, r.createdAt);
    if (!open) continue;
    r.priceAtOpen = open.price;
    r.ltvAtOpen = r.principalUsd / (r.collTokens * open.price);
    const owed = r.principalUsd + r.interestUsd;
    if (r.expiredAt < snapshot) {
      const exp = closeBefore(s.candles, r.expiredAt);
      if (exp) {
        r.priceAtExpiry = exp.price;
        r.cover = (r.collTokens * exp.price) / owed;
      }
    }
    if (r.defaulted) {
      const claimAt = r.outcome === 'defaulted_claimed' ? Math.max(r.updatedAt, r.expiredAt) : snapshot;
      r.claimAt = claimAt;
      const c = closeBefore(s.candles, claimAt) ?? (r.priceAtExpiry !== null ? { price: r.priceAtExpiry } : null);
      if (c) {
        r.priceAtClaim = c.price;
        r.coverAtClaim = (r.collTokens * c.price) / owed;
      }
    }
  }

  const headline = rows.filter((r) => r.category === 'headline');
  const priced = headline.filter((r) => r.ltvAtOpen !== null);
  const rollingStart = monthStart(EVAL.rollingMonths[0]);
  const rollingEnd = monthEnd(EVAL.rollingMonths[EVAL.rollingMonths.length - 1]);
  const inWindow = (r: LoanRow): boolean => r.createdAt >= rollingStart && r.createdAt < rollingEnd;

  const fits = new Map<string, OriginFit>();
  for (const m of EVAL.rollingMonths) fits.set(m, fitAt(priced, monthStart(m), m));
  const allFits = [...fits.values()];
  const calKeys = allFits.map((f) => calibrationTrainKeys(f, priced));
  const calRows: CalibrationRow[][] = allFits.map(() => []);

  const scenariosFor = (r: LoanRow, sm: Pick<LoanSim, 'hw' | 'rug'>) =>
    simulateTermReturnsWithInfo({
      hourlyLogReturns: sm.hw.returns,
      barHours: sm.hw.barHours,
      termHours: r.durationS / HOUR,
      seed: hashSeed(r.pubkey),
      rugIntensityPerYear: sm.rug.perYear,
      cohortSigmaPrior: EVAL.useCohortSigmaPrior ? sm.rug.cohortSigma ?? undefined : undefined,
      historyDays: sm.hw.historyDays,
    });

  const sims = new Map<string, LoanSim>();
  const simSkip = new Map<string, string>();
  for (const [idx, r] of priced.entries()) {
    if (idx % 1000 === 0) log('simulating', { done: idx, of: priced.length });
    // Loans outside every rolling fit and the window are not needed
    if (!inWindow(r) && !calKeys.some((k) => k.has(r.pubkey))) continue;
    const hw = historyWindow(series.get(r.mint as string) as CandleSeries, r.createdAt);
    if (!hw) {
      simSkip.set(r.pubkey, 'insufficientHistory');
      continue;
    }
    if (r.apy > MODEL_CONFIG.limits.maxApy) {
      simSkip.set(r.pubkey, 'apyAboveModelMax');
      continue;
    }
    const rug = await getRugIntensity({ mint: r.mint as string, asOf: r.createdAt, backtest: true });
    let sim;
    try {
      sim = scenariosFor(r, { hw, rug });
    } catch {
      simSkip.set(r.pubkey, 'fhsFailed');
      continue;
    }
    const sm: LoanSim = { hw, rug, haircut: EVAL.haircutByBand[rug.band] };
    sims.set(r.pubkey, sm);
    let growth: ReturnType<typeof toGrowth> | null = null;
    allFits.forEach((f, i) => {
      if (!calKeys[i].has(r.pubkey)) return;
      growth ??= toGrowth(sim.scenarios);
      const rule = makeDefaultRule(f.behaviour, { principalUsd: r.principalUsd, days: r.days });
      const pd = lossMoments(growth, r.ltvAtOpen as number, r.apy, r.days, recoveryFactor(sm.haircut), rule).pd;
      calRows[i].push({ pd, principalUsd: r.principalUsd, days: r.days, liquidityBand: rug.band, defaulted: r.defaulted });
    });
  }
  allFits.forEach((f, i) => {
    f.calibration = calRows[i].some((x) => x.defaulted) ? fitCalibration(calRows[i]) : null;
  });

  const [feeInfo, feeConfig, feeState] = await Promise.all([
    getFeeProfileInfo(),
    getConfigFeeRates(),
    prismaQuery.syncState.findUnique({ where: { key: 'feeProfiles' } }),
  ]);
  if (!feeConfig) throw new Error('no Offerbook Config fee rates in SyncState feeProfiles; run the fee profile sync on this DB first');

  const exclusions: Record<string, number> = {
    unpricedAtOpen: headline.filter((r) => inWindow(r) && r.ltvAtOpen === null).length,
  };
  const exclude = (why: string): void => {
    exclusions[why] = (exclusions[why] ?? 0) + 1;
  };
  const check = { n: 0, defaults: 0, pd: 0, pdCal: 0, elUsd: 0, realizedLossUsd: 0, reasons: {} as Record<string, number>, reasonsCal: {} as Record<string, number> };
  const loans: Record<string, unknown>[] = [];
  const returnRows: (ReturnRow & { cohort: string; ltv: number; verdict: string; relatedKey: string; realizedApyConfigFees: number; realizedApyCappedConfigFees: number })[] = [];

  for (const r of priced.filter(inWindow)) {
    const sm = sims.get(r.pubkey);
    if (!sm) {
      exclude(simSkip.get(r.pubkey) ?? 'notSimulated');
      continue;
    }
    const { hw, rug, haircut } = sm;
    if (hw.daily.length < 2 || hw.sigmaSample === null) {
      exclude('noBaselineVol');
      continue;
    }
    if (r.defaulted && r.priceAtClaim === null) {
      exclude('noClaimPrice');
      continue;
    }
    const fit = fits.get(monthOf(r.createdAt)) as OriginFit;
    const sim = scenariosFor(r, sm);
    const ltv = r.ltvAtOpen as number;
    const rule = makeDefaultRule(fit.behaviour, { principalUsd: r.principalUsd, days: r.days });
    const base = { termReturns: sim.scenarios, ltv, apy: r.apy, days: r.days, haircut, hurdleApy: EVAL.hurdleApy, sigmaAnnual: hw.sigmaSample };
    const res = priceLoan({ ...base, behaviour: rule });
    const pdCal = fit.calibration
      ? applyCalibration(fit.calibration.coef, { pd: res.pd, principalUsd: r.principalUsd, days: r.days, liquidityBand: rug.band })
      : res.pd;
    const resCal = priceLoan({ ...base, behaviour: scaledRule(rule, res.pd > 0 ? pdCal / res.pd : 1) });

    // Reproduction check against the pre-registered rolling aggregates
    check.n++;
    if (r.defaulted) check.defaults++;
    check.pd += res.pd;
    check.pdCal += pdCal;
    check.elUsd += res.el * r.principalUsd;
    const recClaim = r.defaulted ? recoveryFactor(haircut) * r.collTokens * (r.priceAtClaim as number) : 0;
    check.realizedLossUsd += r.defaulted ? Math.max(0, r.principalUsd - recClaim) : 0;
    const dr = declineReason(res, ltv, r.apy);
    const drCal = declineReason(resCal, ltv, r.apy);
    check.reasons[dr] = (check.reasons[dr] ?? 0) + 1;
    check.reasonsCal[drCal] = (check.reasonsCal[drCal] ?? 0) + 1;
    if (shouldDecline(res, ltv, r.apy) !== (dr !== 'none')) throw new Error('decline reason mismatch');

    if (r.defaulted && r.priceAtExpiry === null) {
      exclude('defaultNoExpiryPrice');
      continue;
    }
    const fees = loanFeeRates({ lender: r.lender, borrower: r.borrower }, feeInfo, feeConfig);
    const collateralUsdAtExpiry = r.priceAtExpiry !== null ? r.collTokens * r.priceAtExpiry : null;
    const ret = realizedReturn({
      principalUsd: r.principalUsd,
      interestUsd: r.interestUsd,
      days: r.days,
      defaulted: r.defaulted,
      collateralUsdAtExpiry,
      haircut,
      repayFeeBps: fees.repayFeeBps as number,
      liquidationFeeBps: fees.liquidationFeeBps as number,
    });
    const retCfg = realizedReturn({
      principalUsd: r.principalUsd,
      interestUsd: r.interestUsd,
      days: r.days,
      defaulted: r.defaulted,
      collateralUsdAtExpiry,
      haircut,
      repayFeeBps: feeConfig.repayFeeBps,
      liquidationFeeBps: feeConfig.liquidationFeeBps,
    });
    const tau = r.days / 365;
    const verdict = verdictFor({ apy: r.apy, breakEvenApy: res.breakEvenApy, ltv, maxLtv: res.maxLtv, lossTargetAnnual: MODEL_CONFIG.pricing.epsAnnual }).priceVerdict;
    const row = {
      cluster: r.borrower,
      principalUsd: r.principalUsd,
      days: r.days,
      defaulted: r.defaulted,
      offeredApy: r.apy,
      offeredNetApy: r.apy * (1 - (fees.repayFeeBps as number) / 1e4),
      realizedApy: ret.apy,
      realizedApyCapped: ret.apyCapped,
      breakEvenApy: res.breakEvenApy,
      breakEvenApyCal: resCal.breakEvenApy,
      expectedNetApy: (res.expectedPayoff - 1) / tau,
      cohort: cohortClass(rug.cohort),
      ltv,
      verdict,
      relatedKey: r.pubkey,
      realizedApyConfigFees: retCfg.apy,
      realizedApyCappedConfigFees: retCfg.apyCapped,
    };
    returnRows.push(row);
    loans.push({
      pubkey: r.pubkey,
      borrower: r.borrower,
      lender: r.lender,
      mint: r.mint,
      createdAt: iso(r.createdAt),
      expiredAt: iso(r.expiredAt),
      outcome: r.outcome,
      days: r.days,
      principalUsd: r.principalUsd,
      interestUsd: r.interestUsd,
      offeredApy: r.apy,
      ltvAtOpen: ltv,
      cohort: rug.cohort,
      liquidityBand: rug.band,
      haircut,
      fees: { repayFeeBps: fees.repayFeeBps, liquidationFeeBps: fees.liquidationFeeBps, lenderProfile: fees.lenderProfile },
      priceAtExpiry: r.priceAtExpiry,
      collateralUsdAtExpiry,
      recoveryUsd: ret.recoveryUsd,
      pnlUsd: ret.pnlUsd,
      realizedApy: ret.apy,
      realizedApyCapped: ret.apyCapped,
      breakEvenApy: res.breakEvenApy,
      breakEvenApyCal: resCal.breakEvenApy,
      modelExpectedNetApy: row.expectedNetApy,
      pd: res.pd,
      pdCal,
      priceVerdictAtOrigin: verdict,
    });
  }

  if (offline.blocked.length > 0) log('blocked requests (served from stale cache rows or failed)', { n: offline.blocked.length, sample: offline.blocked.slice(0, 5) });

  const roll = bt.rolling;
  const reproduction = {
    n: { ours: check.n, report: roll.n },
    defaults: { ours: check.defaults, report: roll.defaults },
    meanPdUnderwriter: { ours: check.pd / check.n, report: roll.models.underwriter.meanP },
    meanPdUnderwriterCal: { ours: check.pdCal / check.n, report: roll.models.underwriterCal.meanP },
    predictedElUsd: { ours: check.elUsd, report: roll.dollar.predictedElUsd },
    realizedLossUsd: { ours: check.realizedLossUsd, report: roll.dollar.realizedLossUsd },
    declineReasons: { ours: check.reasons, report: roll.policy.declineReasons },
    declineReasonsCal: { ours: check.reasonsCal, report: roll.policyCal.declineReasons },
  };
  const sameCounts = (a: Record<string, number>, b: Record<string, number>): boolean =>
    Object.keys({ ...a, ...b }).every((k) => (a[k] ?? 0) === (b[k] ?? 0));
  // Integer outcomes must match exactly; float aggregates within REPRO_REL_TOL (see reproduction.note)
  const relDev = (a: number, b: number): number => Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-300);
  const maxRelDeviation = Math.max(
    relDev(reproduction.meanPdUnderwriter.ours, reproduction.meanPdUnderwriter.report),
    relDev(reproduction.meanPdUnderwriterCal.ours, reproduction.meanPdUnderwriterCal.report),
    relDev(check.elUsd, roll.dollar.predictedElUsd),
    relDev(check.realizedLossUsd, roll.dollar.realizedLossUsd)
  );
  const reproduced =
    check.n === roll.n &&
    check.defaults === roll.defaults &&
    sameCounts(check.reasons, roll.policy.declineReasons) &&
    sameCounts(check.reasonsCal, roll.policyCal.declineReasons) &&
    maxRelDeviation <= REPRO_REL_TOL;
  log('reproduction', { reproduced, maxRelDeviation, ...reproduction });
  if (!reproduced) throw new Error('recomputed predictions do not reproduce the final report; refusing to write');

  const { reps, seed } = EVAL.bootstrap;
  const summarize = (rs: ReturnRow[]) => ({ ...groupStats(rs), ci: groupCis(rs, reps, seed) });
  const by = (key: (r: (typeof returnRows)[number]) => string, order?: string[]) => {
    const g = new Map<string, typeof returnRows>();
    for (const r of returnRows) {
      const k = key(r);
      const a = g.get(k);
      if (a) a.push(r);
      else g.set(k, [r]);
    }
    const keys = order ? order.filter((k) => g.has(k)).concat([...g.keys()].filter((k) => !order.includes(k)).sort()) : [...g.keys()].sort();
    return keys.map((k) => ({ key: k, ...summarize(g.get(k) as typeof returnRows) }));
  };
  const ltvOrder = LTV_BANDS.map((x) => ltvBand(x));
  const termOrder = TERM_BANDS.slice(1).map((d) => termBand(d)).concat(termBand(TERM_BANDS[TERM_BANDS.length - 1] + 1));

  // Sensitivities: related-party flags on all priced headline loans at the snapshot (descriptive, uses outcomes)
  const rpAll = relatedPartyFlags(priced);
  const flagged = new Set(priced.filter((_, i) => rpAll.flags[i]).map((r) => r.pubkey));
  const notFlagged = returnRows.filter((r) => !flagged.has(r.relatedKey));

  const overall = summarize(returnRows);
  const pick = (c: { estimate: number; lo: number; hi: number }) => ({ estimate: c.estimate, lo: c.lo, hi: c.hi });
  const headlineSummary = {
    basis: 'capped is the model convention behind the break-even; wholeClaim counts in-the-money abandoned collateral at full value and is dominated by a few short loans',
    loans: overall.n,
    defaults: overall.defaults,
    borrowers: overall.borrowers,
    principalUsd: overall.principalUsd,
    offeredApyPrincipalWeighted: overall.offeredApy.principalWeighted,
    offeredNetApyPrincipalWeighted: overall.offeredApy.netPrincipalWeighted,
    breakEvenApyPrincipalWeighted: overall.breakEvenApy.principalWeighted,
    modelExpectedNetApyPrincipalWeighted: overall.modelExpectedNetApyPrincipalWeighted,
    capped: {
      realizedApyPrincipalWeighted: pick(overall.ci.capped.principalWeighted),
      realizedApyMedian: pick(overall.ci.capped.median),
      realizedMinusBreakEvenPrincipalWeighted: pick(overall.ci.capped.minusBreakEvenPrincipalWeighted),
      shareBeatBreakEven: pick(overall.ci.capped.shareBeatBreakEven),
      defaultDragPrincipalWeighted: pick(overall.ci.capped.defaultDragPrincipalWeighted),
    },
    wholeClaim: {
      realizedApyPrincipalWeighted: pick(overall.ci.wholeClaim.principalWeighted),
      realizedApyMedian: pick(overall.ci.wholeClaim.median),
      shareBeatBreakEven: pick(overall.ci.wholeClaim.shareBeatBreakEven),
    },
    ciNote: 'percentile 95% CI, borrower-cluster bootstrap',
  };
  const report = {
    version: LENDER_RETURNS_VERSION,
    label: EXPLORATORY_LABEL,
    exploratory: true,
    preRegistered: false,
    generatedAt: new Date().toISOString(),
    question: 'Did Offerbook lenders earn more than the Underwriter break-even APY, ex post?',
    method: {
      sample:
        'The uw-v1.1 rolling evaluation set: headline loans (Classic, token collateral, USDC/USDT principal, no extension, no partial repay, resolved, expiredAt + 72h < snapshot) created 2026-06-01 to 2026-11-30, priced at open, minus defaults without a price at expiry.',
      realized: {
        repaid: 'P + I (1 - repayFeeBps / 10000); I is the contractual interest, so early repayment still earns the full I',
        defaultedClaimed: 'collateral tokens x priceAtExpiry x (1 - liquidationFeeBps / 10000) x (1 - haircut) - P, the whole claim (an in-the-money default can return more than was owed)',
        overdueUnclaimed: 'treated as claimed at expiry: same formula as defaultedClaimed. The lender had not claimed by the snapshot; this values the claim, it is not cash received',
        haircut: 'uw-v1.1 backtest convention: constant per point-in-time liquidity band',
        haircutByBand: EVAL.haircutByBand,
        priceAtExpiry: 'close of the last closed hourly candle before expiredAt from the pinned pools (the backtest series), at most 7 days stale',
        annualization: 'simple, over the contractual term: (PnL / P) x 365 / days, the convention of the offered APY',
        variants:
          'wholeClaim: default recovery is the whole claim (what the lender could take). capped: recovery capped at P + I (1 - repay fee), the model convention behind the break-even (creditItmSurplus = false), so in-the-money abandonments cannot lift a loan above its contract rate',
        fees: 'loanFeeRates (src/lib/offerbook/feeProfiles.ts) from SyncState feeProfiles in this DB. Origination fee is paid by the borrower and does not change lender PnL. Admin fee profiles are current (Nov 2026 upgrade) and applied to every loan; realizedApyConfigFees uses Config rates for all loans as a check',
      },
      breakEven: {
        source:
          'Per-loan predictions are not stored in the final report, so they were recomputed with the pinned uw-v1.1 code (same candles, rolling monthly fits, FHS seeds, haircuts) and checked against the final report: see reproduction',
        breakEvenApy: 'raw Underwriter break-even at origination (offered-APY units, includes the 4% hurdle); the basis of the /book verdict',
        breakEvenApyCal: 'calibrated variant (underwriterCal)',
        unitsNote:
          'Break-even is a contract rate; realized APY is net of fees. A repaid loan beats its break-even only if offered x (1 - repay fee) > break-even. At the break-even rate the model expects a net return equal to the 4% hurdle',
        noBreakEven: 'loans with no break-even up to the model max APY count as not beating it',
      },
      priceVerdictAtOrigin: 'verdictFor (src/lib/underwriter/verdict.ts) on the raw break-even at origination: the backtest-time analogue of the /book verdict, not the live /book number',
      groups: {
        cohort: 'cohort.ts class at createdAt (core, launchpad, other)',
        ltvBand: `ltvAtOpen bands [lo, hi): ${ltvOrder.join(', ')}`,
        termBand: `contract term in days (lo, hi]: ${termOrder.join(', ')}`,
      },
      bootstrap: { cluster: 'borrower', reps, seed, interval: 'percentile 95%', util: 'clusterBootstrap (src/lib/model/metrics.ts)' },
      hurdleApy: EVAL.hurdleApy,
    },
    inputs: {
      db,
      snapshot: { at: sv.lastRunAt, loanSlot: sv.loanSlot ?? null },
      backtestReport: { file: BACKTEST_REPORT, sha256: shaBuf(btText), configSha256: bt.configSha256, model: bt.model },
      evalPlan: { file: EVAL_PLAN, sha256: shaBuf(planText) },
      modelVersion: MODEL_VERSION,
      pinnedPools: { sha256: pinSha },
      obLoanRowsSha256: obLoanSha,
      historyCandlesSha256: candlesSha,
      historyMints: mints.length,
      feeProfiles: {
        sha256: feeState ? sha256Hex(canonicalJson(feeState.value)) : null,
        slot: (feeState?.value as { slot?: string } | null)?.slot ?? null,
        config: feeConfig,
        profiles: feeInfo.size,
        loansWithLenderProfile: loans.filter((l) => (l.fees as { lenderProfile: boolean }).lenderProfile).length,
      },
      credits: {
        coingeckoCreditsSpent: 0,
        mode: 'ApiCache rows only; fetch replaced so no request left the machine (scripts/offline-network.ts)',
        blockedRequests: offline.blocked.length,
        syntheticKeyChecks: offline.keyChecks,
      },
    },
    reproduction: {
      reproduced,
      rule: `n, defaults and every raw and calibrated decline reason (which embed the break-even test) equal; mean PDs, predicted EL and realized loss within ${REPRO_REL_TOL} relative`,
      maxRelDeviation,
      note: 'Small float drift is expected: hourly OHLCV ApiCache rows in this DB were refetched after the final run (price audit), and Coingecko revises candles. No break-even decision changed.',
      ...reproduction,
    },
    counts: {
      headlineCreatedInWindow: headline.filter(inWindow).length,
      excluded: exclusions,
      analysed: returnRows.length,
      defaults: returnRows.filter((r) => r.defaulted).length,
      byOutcome: loans.reduce<Record<string, number>>((c, l) => ((c[l.outcome as string] = (c[l.outcome as string] ?? 0) + 1), c), {}),
    },
    headline: headlineSummary,
    overall,
    byCohort: by((r) => r.cohort, ['core', 'launchpad', 'other']),
    byLtvBand: by((r) => ltvBand(r.ltv), ltvOrder),
    byTerm: by((r) => termBand(r.days), termOrder),
    byPriceVerdictAtOrigin: by((r) => r.verdict, ['generous', 'fair', 'underpriced']),
    sensitivity: {
      configFeesForAll: {
        note: 'Config fee rates for every loan instead of current admin fee profiles',
        realizedApyPrincipalWeighted: {
          wholeClaim: realizedPw(returnRows.map((r) => ({ ...r, realizedApy: r.realizedApyConfigFees }))),
          capped: realizedPw(returnRows.map((r) => ({ ...r, realizedApyCapped: r.realizedApyCappedConfigFees })), 'capped'),
        },
      },
      excludingRelatedPartyFlagged: {
        note: 'relatedPartyFlags (5+ default pairs, deep in-the-money repeat-pair defaults) on all priced headline loans at the snapshot',
        excluded: returnRows.length - notFlagged.length,
        ...summarize(notFlagged),
      },
    },
    loans,
  };

  const text = `${JSON.stringify(report, null, 2)}\n`;
  const tmp = `${LENDER_RETURNS_FILE}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, LENDER_RETURNS_FILE);
  log('done', {
    file: path.relative(ROOT, LENDER_RETURNS_FILE),
    sha256: shaBuf(text),
    analysed: returnRows.length,
    excluded: exclusions,
    realizedPwWholeClaim: overall.realizedApy.wholeClaim.principalWeighted,
    realizedPwCapped: overall.realizedApy.capped.principalWeighted,
    breakEvenPw: overall.breakEvenApy.principalWeighted,
  });
};

main()
  .then(async () => {
    await prismaQuery.$disconnect();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error(JSON.stringify({ mod: 'lender-returns', level: 'error', msg: err instanceof Error ? err.message.slice(0, 400) : String(err).slice(0, 400) }));
    await prismaQuery.$disconnect().catch(() => undefined);
    process.exit(1);
  });
