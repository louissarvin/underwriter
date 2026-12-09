import { MODEL_CONFIG } from './config.ts';
import { logisticIrls, logit, mulberry32, type NumArray } from './math.ts';

const EV = MODEL_CONFIG.evaluation;

const checkPair = (p: NumArray, y: NumArray, fn: string): void => {
  if (p.length !== y.length) throw new Error(`${fn}: length mismatch`);
  if (p.length === 0) throw new Error(`${fn}: empty input`);
};

export const brier = (p: NumArray, y: NumArray): number => {
  checkPair(p, y, 'brier');
  let s = 0;
  for (let i = 0; i < p.length; i++) s += (p[i] - y[i]) ** 2;
  return s / p.length;
};

/** BSS = 1 - BS / BS_ref; BS_ref defaults to climatology ybar (1 - ybar) on the same sample. */
export const brierSkill = (p: NumArray, y: NumArray, refBrier?: number): number => {
  const bs = brier(p, y);
  let ybar = 0;
  for (let i = 0; i < y.length; i++) ybar += y[i];
  ybar /= y.length;
  return 1 - bs / (refBrier ?? ybar * (1 - ybar));
};

export const logLoss = (p: NumArray, y: NumArray, clip: number = EV.logLossClip): number => {
  checkPair(p, y, 'logLoss');
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const q = Math.min(1 - clip, Math.max(clip, p[i]));
    s += y[i] ? Math.log(q) : Math.log(1 - q);
  }
  return -s / p.length;
};

/** Mann-Whitney AUC: P(score of a default > score of a repaid loan), ties count 1/2 via mid-ranks. NaN if one class is empty. */
export const auc = (score: NumArray, y: NumArray): number => {
  checkPair(score, y, 'auc');
  const n = score.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => score[a] - score[b]);
  let rankSumPos = 0;
  let nPos = 0;
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && score[idx[j + 1]] === score[idx[i]]) j++;
    const midRank = (i + j) / 2 + 1;
    for (let t = i; t <= j; t++) {
      if (y[idx[t]]) {
        rankSumPos += midRank;
        nPos++;
      }
    }
    i = j + 1;
  }
  const nNeg = n - nPos;
  if (nPos === 0 || nNeg === 0) return NaN;
  return (rankSumPos - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
};

/** PR-AUC as average precision over distinct thresholds (tied scores enter together). Baseline = prevalence. */
export const prAuc = (score: NumArray, y: NumArray): number => {
  checkPair(score, y, 'prAuc');
  const n = score.length;
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => score[b] - score[a]);
  let nPos = 0;
  for (let i = 0; i < n; i++) if (y[i]) nPos++;
  if (nPos === 0) return NaN;
  let tp = 0;
  let fp = 0;
  let ap = 0;
  let prevRecall = 0;
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && score[idx[j + 1]] === score[idx[i]]) j++;
    for (let t = i; t <= j; t++) {
      if (y[idx[t]]) tp++;
      else fp++;
    }
    const recall = tp / nPos;
    ap += (recall - prevRecall) * (tp / (tp + fp));
    prevRecall = recall;
    i = j + 1;
  }
  return ap;
};

export interface CalibrationFit {
  /** a in y ~ logistic(a + b logit p); ideal 0. */
  intercept: number;
  /** b; ideal 1, below 1 means predictions are too extreme. */
  slope: number;
  /** Calibration-in-the-large: intercept with slope fixed at 1 (offset logit p); ideal 0. */
  citl: number;
  converged: boolean;
}

/** Logistic recalibration of outcomes on logit(p) by IRLS (DEEP_RESEARCH 3.2). */
export const calibrationFit = (p: NumArray, y: NumArray): CalibrationFit => {
  checkPair(p, y, 'calibrationFit');
  const lp = Array.from(p, (v) => logit(v, 1e-9));
  const joint = logisticIrls(lp.map((v) => [v]), y);
  const offsetOnly = logisticIrls(lp.map(() => []), y, { offset: lp });
  return { intercept: joint.coef[0], slope: joint.coef[1], citl: offsetOnly.coef[0], converged: joint.converged && offsetOnly.converged };
};

export interface WilsonInterval {
  p: number;
  lo: number;
  hi: number;
}

/** Wilson score interval for k successes in n trials. */
export const wilson = (k: number, n: number, z: number = EV.wilsonZ): WilsonInterval => {
  if (n <= 0) return { p: NaN, lo: 0, hi: 1 };
  const ph = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = ph + z2 / (2 * n);
  const half = z * Math.sqrt((ph * (1 - ph)) / n + z2 / (4 * n * n));
  return { p: ph, lo: Math.max(0, (center - half) / denom), hi: Math.min(1, (center + half) / denom) };
};

export interface ReliabilityRow {
  p: number;
  y: number;
  predictedLossUsd?: number;
  realizedLossUsd?: number;
}

export interface ReliabilityBin {
  n: number;
  defaults: number;
  pMin: number;
  pMax: number;
  pMean: number;
  observed: number;
  lo: number;
  hi: number;
  predictedLossUsd: number;
  realizedLossUsd: number;
}

/** Equal-count bins sorted by p, observed rate with Wilson CI, plus dollar calibration totals per bin. */
export const reliabilityBins = (rows: ReliabilityRow[], nBins: number = EV.reliabilityBins): ReliabilityBin[] => {
  if (rows.length === 0) return [];
  const sorted = rows.map((r, i) => ({ r, i })).sort((a, b) => a.r.p - b.r.p || a.i - b.i).map((x) => x.r);
  const bins = Math.min(nBins, sorted.length);
  const out: ReliabilityBin[] = [];
  for (let b = 0; b < bins; b++) {
    const slice = sorted.slice(Math.floor((b * sorted.length) / bins), Math.floor(((b + 1) * sorted.length) / bins));
    let ps = 0;
    let d = 0;
    let pl = 0;
    let rl = 0;
    for (const r of slice) {
      ps += r.p;
      d += r.y ? 1 : 0;
      pl += r.predictedLossUsd ?? 0;
      rl += r.realizedLossUsd ?? 0;
    }
    const w = wilson(d, slice.length);
    out.push({
      n: slice.length,
      defaults: d,
      pMin: slice[0].p,
      pMax: slice[slice.length - 1].p,
      pMean: ps / slice.length,
      observed: w.p,
      lo: w.lo,
      hi: w.hi,
      predictedLossUsd: pl,
      realizedLossUsd: rl,
    });
  }
  return out;
};

export interface BootstrapResult {
  estimate: number;
  lo: number;
  hi: number;
  se: number;
  reps: number;
  validReps: number;
  nClusters: number;
}

/** Cluster (e.g. borrower) bootstrap: resample whole clusters with replacement, percentile CI (DEEP_RESEARCH 3.3). */
export const clusterBootstrap = <T>(
  items: T[],
  clusterKey: (t: T) => string,
  statFn: (sample: T[]) => number,
  reps: number = EV.bootstrapReps,
  seed = 1,
  alpha: number = EV.bootstrapAlpha,
): BootstrapResult => {
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const k = clusterKey(it);
    const g = groups.get(k);
    if (g) g.push(it);
    else groups.set(k, [it]);
  }
  const clusters = [...groups.values()];
  const G = clusters.length;
  const estimate = statFn(items);
  if (G === 0) return { estimate, lo: NaN, hi: NaN, se: NaN, reps, validReps: 0, nClusters: 0 };
  const rng = mulberry32(seed);
  const stats: number[] = [];
  for (let r = 0; r < reps; r++) {
    const sample: T[] = [];
    for (let g = 0; g < G; g++) for (const it of clusters[Math.floor(rng() * G)]) sample.push(it);
    const s = statFn(sample);
    if (Number.isFinite(s)) stats.push(s);
  }
  if (stats.length === 0) return { estimate, lo: NaN, hi: NaN, se: NaN, reps, validReps: 0, nClusters: G };
  stats.sort((a, b) => a - b);
  const q = (p: number): number => {
    const h = (stats.length - 1) * p;
    const lo = Math.floor(h);
    return stats[lo] + (h - lo) * (stats[Math.min(lo + 1, stats.length - 1)] - stats[lo]);
  };
  const m = stats.reduce((a, b) => a + b, 0) / stats.length;
  const se = Math.sqrt(stats.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, stats.length - 1));
  return { estimate, lo: q(alpha / 2), hi: q(1 - alpha / 2), se, reps, validReps: stats.length, nClusters: G };
};

export interface RateGroup {
  key: string;
  defaults: number;
  n: number;
}

export interface ShrunkRate extends RateGroup {
  raw: number;
  posterior: number;
  lo: number;
  hi: number;
}

/**
 * Beta-binomial empirical Bayes per collateral (DEEP_RESEARCH 2.7): pooled mean m, strength kappa by method of moments
 * on the Pearson statistic (E[Q] ~ (G - 1) + rho (N - G), rho = 1 / (kappa + 1)); posterior (x + m kappa) / (n + kappa).
 */
export const empiricalBayesRates = (groups: RateGroup[]): { m: number; kappa: number; rows: ShrunkRate[] } => {
  const valid = groups.filter((g) => g.n > 0);
  const N = valid.reduce((a, g) => a + g.n, 0);
  const X = valid.reduce((a, g) => a + g.defaults, 0);
  const G = valid.length;
  const m = N > 0 ? X / N : NaN;
  let kappa = Infinity;
  if (G >= 2 && m > 0 && m < 1 && N > G) {
    const Q = valid.reduce((a, g) => a + (g.n * (g.defaults / g.n - m) ** 2) / (m * (1 - m)), 0);
    const rho = (Q - (G - 1)) / (N - G);
    kappa = rho > 1e-6 ? Math.max(1e-6, 1 / Math.min(rho, 1 - 1e-6) - 1) : 1e6;
  }
  const rows = groups.map((g) => {
    const w = wilson(g.defaults, g.n);
    const posterior = Number.isFinite(kappa) && Number.isFinite(m) ? (g.defaults + m * kappa) / (g.n + kappa) : g.n > 0 ? g.defaults / g.n : m;
    return { ...g, raw: g.n > 0 ? g.defaults / g.n : NaN, posterior, lo: w.lo, hi: w.hi };
  });
  return { m, kappa, rows };
};

export interface PolicyRow {
  /** Borrower id, used for cluster CIs. */
  cluster: string;
  principalUsd: number;
  /** Fixed interest I = P r tau. */
  interestUsd: number;
  days: number;
  hurdleApy: number;
  defaulted: boolean;
  /** Realized (or mark minus haircut) USD the lender recovered on default; ignored when repaid. */
  recoveryUsd: number;
}

export interface PolicySummary {
  declinedCount: number;
  declinedUsd: number;
  declineRate: number;
  defaultsDeclined: number;
  /** Minus the sum of negative PnL on declined defaults. */
  lossesAvoidedUsd: number;
  /** 0.9 I on declined repaid loans. */
  interestForgoneUsd: number;
  /** Positive PnL on declined in-the-money defaults (not in the doc's net; reported separately). */
  surplusForgoneUsd: number;
  /** y tau P earned in escrow instead, on every declined loan. */
  hurdleIncomeUsd: number;
  /** DEEP_RESEARCH 3.5 item 4: losses avoided - interest forgone + hurdle income. */
  netUsd: number;
  /** Hurdle income minus the total PnL of declined loans (also charges forgone surplus). */
  netAllPnlUsd: number;
}

/** Lender PnL per loan: +0.9 I if repaid, recovery - P if defaulted (DEEP_RESEARCH 3.5). */
export const lenderPnl = (r: PolicyRow): number =>
  r.defaulted ? r.recoveryUsd - r.principalUsd : (1 - MODEL_CONFIG.fees.repayFeeOfInterest) * r.interestUsd;

const summarize = (rows: PolicyRow[], declined: ArrayLike<boolean>, total: number): PolicySummary => {
  const s = { declinedCount: 0, declinedUsd: 0, defaultsDeclined: 0, lossesAvoidedUsd: 0, interestForgoneUsd: 0, surplusForgoneUsd: 0, hurdleIncomeUsd: 0 };
  for (let i = 0; i < rows.length; i++) {
    if (!declined[i]) continue;
    const r = rows[i];
    const pnl = lenderPnl(r);
    s.declinedCount++;
    s.declinedUsd += r.principalUsd;
    s.hurdleIncomeUsd += r.hurdleApy * (r.days / 365) * r.principalUsd;
    if (r.defaulted) {
      s.defaultsDeclined++;
      if (pnl < 0) s.lossesAvoidedUsd -= pnl;
      else s.surplusForgoneUsd += pnl;
    } else {
      s.interestForgoneUsd += pnl;
    }
  }
  const netUsd = s.lossesAvoidedUsd - s.interestForgoneUsd + s.hurdleIncomeUsd;
  return { ...s, declineRate: total > 0 ? s.declinedCount / total : NaN, netUsd, netAllPnlUsd: netUsd - s.surplusForgoneUsd };
};

/** Decline the n riskiest loans by score (higher = riskier); ties broken by row order for determinism. */
export const topNDeclines = (score: NumArray, n: number): boolean[] => {
  const idx = Array.from({ length: score.length }, (_, i) => i).sort((a, b) => score[b] - score[a] || a - b);
  const out = new Array<boolean>(score.length).fill(false);
  for (let i = 0; i < Math.min(n, idx.length); i++) out[idx[i]] = true;
  return out;
};

export interface AvoidedLossReport {
  model: PolicySummary;
  /** Exact expectation over uniformly random decline sets of the same size. */
  random: PolicySummary;
  matched: { name: string; summary: PolicySummary }[];
  netCi: BootstrapResult | null;
}

/**
 * Avoided-loss study (DEEP_RESEARCH 3.5): the model's decline set versus baselines that decline the same number of loans.
 * Baseline scores rank risk (e.g. LTV, LTV minus tier cap); the bootstrap CI on the model net resamples borrowers.
 */
export const avoidedLoss = (
  rows: PolicyRow[],
  declined: ArrayLike<boolean>,
  opts: { baselines?: { name: string; score: NumArray }[]; bootstrap?: { reps?: number; seed?: number } } = {},
): AvoidedLossReport => {
  if (declined.length !== rows.length) throw new Error('avoidedLoss: declined length mismatch');
  const N = rows.length;
  const model = summarize(rows, declined, N);

  const all = summarize(rows, new Array<boolean>(N).fill(true), N);
  const f = N > 0 ? model.declinedCount / N : 0;
  const random: PolicySummary = {
    declinedCount: model.declinedCount,
    declinedUsd: all.declinedUsd * f,
    declineRate: model.declineRate,
    defaultsDeclined: all.defaultsDeclined * f,
    lossesAvoidedUsd: all.lossesAvoidedUsd * f,
    interestForgoneUsd: all.interestForgoneUsd * f,
    surplusForgoneUsd: all.surplusForgoneUsd * f,
    hurdleIncomeUsd: all.hurdleIncomeUsd * f,
    netUsd: all.netUsd * f,
    netAllPnlUsd: all.netAllPnlUsd * f,
  };

  const matched = (opts.baselines ?? []).map((b) => {
    if (b.score.length !== N) throw new Error(`avoidedLoss: baseline ${b.name} length mismatch`);
    return { name: b.name, summary: summarize(rows, topNDeclines(b.score, model.declinedCount), N) };
  });

  let netCi: BootstrapResult | null = null;
  if (opts.bootstrap) {
    const items = rows.map((r, i) => ({ r, d: declined[i] }));
    netCi = clusterBootstrap(
      items,
      (it) => it.r.cluster,
      (s) => summarize(s.map((it) => it.r), s.map((it) => it.d), s.length).netUsd,
      opts.bootstrap.reps ?? EV.bootstrapReps,
      opts.bootstrap.seed ?? 1,
    );
  }
  return { model, random, matched, netCi };
};
