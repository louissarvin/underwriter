import { MODEL_CONFIG } from './config.ts';
import { mulberry32, randn, randPoisson, stdev, type NumArray, type Rng } from './math.ts';

const CFG = MODEL_CONFIG.fhs;

export interface FhsInput {
  /** Chronological log returns per bar, all closed before the pricing time. */
  hourlyLogReturns: NumArray;
  termHours: number;
  seed: number;
  M?: number;
  /** EWMA decay per hour; converted to lambda^barHours per bar. */
  lambda?: number;
  meanBlock?: number;
  rugIntensityPerYear?: number;
  rugLogSize?: number;
  rugLogSd?: number;
  /** Annualized cohort volatility used as the shrinkage target (2.7). */
  cohortSigmaPrior?: number;
  /** Days of price history, n in w = n / (n + 30). Defaults to returns * barHours / 24. */
  historyDays?: number;
  /** Bar length in hours (4 for 4-hour candles on gappy tokens). */
  barHours?: number;
  drift?: 'martingale' | 'historical';
  rugMode?: 'conditional' | 'sampled';
}

/** Term log-return scenarios with probability weights; weights null means equal weights. */
export interface TermScenarios {
  returns: Float64Array;
  weights: Float64Array | null;
}

export interface FhsInfo {
  method: 'fhs' | 'gaussian-fallback';
  nReturns: number;
  nDropped: number;
  termSteps: number;
  sigmaToken: number | null;
  sigmaCohort: number | null;
  sigmaPost: number;
  shrinkWeight: number;
  residualSd: number | null;
  rugMeanJumps: number;
  rugMode: 'conditional' | 'sampled';
  /** Largest jump count K in the conditional mixture (0 without rug). */
  rugMaxJumpCount: number;
}

export interface FhsResult {
  /** M equal-weight paths with a per-path sampled rug (uw-v1 semantics, kept for compatibility). */
  returns: Float64Array;
  /** What pricing should use: weighted conditional rug mixture, or `returns` in sampled mode. */
  scenarios: TermScenarios;
  info: FhsInfo;
}

/** Empirical Bayes vol shrinkage on the log scale: ln s_post = w ln s_token + (1 - w) ln s_cohort, w = n / (n + n0). */
export const shrinkSigma = (sigmaToken: number, sigmaCohort: number, historyDays: number, n0 = CFG.shrinkN0Days): { sigma: number; w: number } => {
  const w = Math.max(0, historyDays) / (Math.max(0, historyDays) + n0);
  return { sigma: Math.exp(w * Math.log(sigmaToken) + (1 - w) * Math.log(sigmaCohort)), w };
};

const addRug = (rng: Rng, meanJumps: number, a: number, d: number): number => {
  const n = randPoisson(rng, meanJumps);
  return n === 0 ? 0 : n * a + Math.sqrt(n) * d * randn(rng);
};

/**
 * Conditional rug mixture: scenario (n, j) = diffusion path j plus n jumps, weight Poisson(n; mean) / M,
 * with P(N > K) lumped into K. Jump-size draws use their own stream so the diffusion paths match sampled mode.
 */
const conditionalScenarios = (diff: Float64Array, meanJumps: number, a: number, d: number, seed: number): { s: TermScenarios; K: number } => {
  const M = diff.length;
  if (!(meanJumps > 0)) return { s: { returns: diff, weights: null }, K: 0 };
  const pmf: number[] = [Math.exp(-meanJumps)];
  let cdf = pmf[0];
  while (pmf.length <= CFG.rugMaxJumps && (pmf.length < 2 || 1 - cdf >= CFG.rugTailMass)) {
    const n = pmf.length;
    pmf.push((pmf[n - 1] * meanJumps) / n);
    cdf += pmf[n];
  }
  pmf[pmf.length - 1] += Math.max(0, 1 - cdf);
  const K = pmf.length - 1;
  const rng = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const returns = new Float64Array(M * (K + 1));
  const weights = new Float64Array(M * (K + 1));
  for (let n = 0; n <= K; n++) {
    const wn = pmf[n] / M;
    const sd = Math.sqrt(n) * d;
    for (let j = 0; j < M; j++) {
      returns[n * M + j] = n === 0 ? diff[j] : diff[j] + n * a + sd * randn(rng);
      weights[n * M + j] = wn;
    }
  }
  return { s: { returns, weights }, K };
};

/**
 * Filtered historical simulation of term log returns (DEEP_RESEARCH 2.6 C): EWMA-filtered residuals,
 * stationary block bootstrap, rescaled to the (shrunk) current vol, drift-neutralized (config fhs.drift), plus a rug jump overlay
 * (sampled per path in `returns`; Poisson-conditioned in `scenarios` when fhs.rugMode is 'conditional').
 * Falls back to a driftless Gaussian when fewer than minReturns returns are available.
 */
export const simulateTermReturnsWithInfo = (inp: FhsInput): FhsResult => {
  const M = inp.M ?? CFG.M;
  const barHours = inp.barHours ?? 1;
  const lambdaBar = Math.pow(inp.lambda ?? CFG.lambda, barHours);
  const meanBlockBars = Math.max(1, (inp.meanBlock ?? CFG.meanBlockHours) / barHours);
  const barsPerYear = CFG.hoursPerYear / barHours;
  const rugMeanJumps = Math.max(0, inp.rugIntensityPerYear ?? 0) * (inp.termHours / CFG.hoursPerYear);
  const rugA = inp.rugLogSize ?? CFG.rugLogSize;
  const rugD = inp.rugLogSd ?? CFG.rugLogSd;
  const cohort = inp.cohortSigmaPrior;
  const rugMode = inp.rugMode ?? CFG.rugMode;

  if (!(inp.termHours > 0) || !Number.isFinite(inp.termHours)) throw new Error('simulateTermReturns: termHours must be positive');
  if (!(M >= 1) || !Number.isInteger(M)) throw new Error('simulateTermReturns: M must be a positive integer');
  if (cohort !== undefined && !(cohort > 0)) throw new Error('simulateTermReturns: cohortSigmaPrior must be positive');

  const raw = inp.hourlyLogReturns;
  const r: number[] = [];
  for (let i = 0; i < raw.length; i++) if (Number.isFinite(raw[i])) r.push(raw[i]);
  const n = r.length;
  const nDropped = raw.length - n;
  const historyDays = inp.historyDays ?? (n * barHours) / 24;
  const termSteps = Math.max(1, Math.round(inp.termHours / barHours));
  const rng = mulberry32(inp.seed);
  const out = new Float64Array(M);
  const floorVar = (CFG.sigmaFloorAnnual * CFG.sigmaFloorAnnual) / barsPerYear;

  if (n < CFG.minReturns) {
    const sampleSigma = n >= 2 ? Math.max(stdev(r) * Math.sqrt(barsPerYear), CFG.sigmaFloorAnnual) : null;
    let sigmaPost: number;
    let w = 0;
    if (cohort !== undefined) {
      if (sampleSigma !== null) ({ sigma: sigmaPost, w } = shrinkSigma(sampleSigma, cohort, historyDays));
      else sigmaPost = cohort;
    } else if (sampleSigma !== null) {
      sigmaPost = sampleSigma;
      w = 1;
    } else {
      throw new Error('simulateTermReturns: fewer than 2 returns and no cohortSigmaPrior');
    }
    const s = sigmaPost * Math.sqrt(inp.termHours / CFG.hoursPerYear);
    const diff = new Float64Array(M);
    for (let j = 0; j < M; j++) {
      diff[j] = -0.5 * s * s + s * randn(rng);
      out[j] = diff[j] + addRug(rng, rugMeanJumps, rugA, rugD);
    }
    const cond = rugMode === 'conditional' ? conditionalScenarios(diff, rugMeanJumps, rugA, rugD, inp.seed) : null;
    return {
      returns: out,
      scenarios: cond ? cond.s : { returns: out, weights: null },
      info: { method: 'gaussian-fallback', nReturns: n, nDropped, termSteps, sigmaToken: sampleSigma, sigmaCohort: cohort ?? null, sigmaPost, shrinkWeight: w, residualSd: null, rugMeanJumps, rugMode, rugMaxJumpCount: cond?.K ?? 0 },
    };
  }

  // v_t is the forecast for r_t from data up to t - 1; seeded with the mean square of the window.
  let v = 0;
  for (const x of r) v += x * x;
  v = Math.max(v / n, floorVar);
  const z = new Float64Array(n);
  for (let t = 0; t < n; t++) {
    z[t] = r[t] / Math.sqrt(v);
    v = Math.max(lambdaBar * v + (1 - lambdaBar) * r[t] * r[t], floorVar);
  }
  const vNow = v;
  const drift = inp.drift ?? CFG.drift;
  if (drift === 'martingale') {
    let zm = 0;
    for (let t = 0; t < n; t++) zm += z[t];
    zm /= n;
    for (let t = 0; t < n; t++) z[t] -= zm;
  }

  const sigmaToken = Math.sqrt(vNow * barsPerYear);
  let sigmaPost = sigmaToken;
  let w = 1;
  if (cohort !== undefined) ({ sigma: sigmaPost, w } = shrinkSigma(sigmaToken, cohort, historyDays));
  const scale = sigmaPost / Math.sqrt(barsPerYear);

  // Circular prefix sums make each geometric block O(1) (stationary bootstrap, Politis-Romano 1994).
  const P = new Float64Array(n + 1);
  for (let t = 0; t < n; t++) P[t + 1] = P[t] + z[t];
  const total = P[n];
  const blockSum = (i: number, len: number): number => {
    const full = Math.floor(len / n);
    const rem = len - full * n;
    const part = i + rem <= n ? P[i + rem] - P[i] : total - P[i] + P[i + rem - n];
    return full * total + part;
  };
  const p = 1 / meanBlockBars;
  const logQ = p < 1 ? Math.log(1 - p) : 0;

  for (let j = 0; j < M; j++) {
    let left = termSteps;
    let sum = 0;
    while (left > 0) {
      const start = Math.floor(rng() * n);
      const geo = logQ < 0 ? 1 + Math.floor(Math.log(1 - rng()) / logQ) : 1;
      const len = Math.min(geo, left);
      sum += blockSum(start, len);
      left -= len;
    }
    out[j] = scale * sum;
  }
  if (drift === 'martingale') {
    // Empirical martingale shift: a 90-day sample mean is noise of the same order as the term vol.
    let me = 0;
    for (let j = 0; j < M; j++) me += Math.exp(out[j]);
    const c = Math.log(me / M);
    for (let j = 0; j < M; j++) out[j] -= c;
  }
  const diff = out.slice();
  for (let j = 0; j < M; j++) out[j] += addRug(rng, rugMeanJumps, rugA, rugD);
  const cond = rugMode === 'conditional' ? conditionalScenarios(diff, rugMeanJumps, rugA, rugD, inp.seed) : null;

  return {
    returns: out,
    scenarios: cond ? cond.s : { returns: out, weights: null },
    info: { method: 'fhs', nReturns: n, nDropped, termSteps, sigmaToken, sigmaCohort: cohort ?? null, sigmaPost, shrinkWeight: w, residualSd: stdev(z), rugMeanJumps, rugMode, rugMaxJumpCount: cond?.K ?? 0 },
  };
};

/** Legacy equal-weight paths (sampled rug). Prefer simulateTermScenarios for pricing. */
export const simulateTermReturns = (inp: FhsInput): Float64Array => simulateTermReturnsWithInfo(inp).returns;

export const simulateTermScenarios = (inp: FhsInput): TermScenarios => simulateTermReturnsWithInfo(inp).scenarios;

/** E[f(R)] over scenarios (weighted when weights are present). */
export const scenarioMean = (s: TermScenarios, f: (r: number) => number): number => {
  const { returns, weights } = s;
  if (returns.length === 0) throw new Error('scenarioMean: empty scenarios');
  let acc = 0;
  if (weights === null) {
    for (let i = 0; i < returns.length; i++) acc += f(returns[i]);
    return acc / returns.length;
  }
  for (let i = 0; i < returns.length; i++) acc += weights[i] * f(returns[i]);
  return acc;
};
