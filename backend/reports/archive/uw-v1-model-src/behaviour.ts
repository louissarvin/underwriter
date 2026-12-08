import { MODEL_CONFIG } from './config.ts';
import { expit, logit } from './math.ts';

/** Default probability as a function of cover = collateral value at expiry / amount owed (X / D). */
export type DefaultRule = (cover: number) => number;

export interface BehaviourParams {
  x0: number;
  s: number;
  e: number;
  qBase: number;
  qSmallLogOdds: number;
  qShortLogOdds: number;
  smallUsd: number;
  shortDays: number;
}

export const DEFAULT_BEHAVIOUR: BehaviourParams = { ...MODEL_CONFIG.behaviour };

export interface LoanContext {
  principalUsd: number;
  days: number;
}

/** Inattention floor q(size, term): base rate shifted on the log-odds scale for small and short loans (2.5, 1.2). */
export const inattentionFloor = (p: BehaviourParams, ctx: LoanContext): number => {
  let z = logit(p.qBase);
  if (ctx.principalUsd < p.smallUsd) z += p.qSmallLogOdds;
  if (ctx.days <= p.shortDays) z += p.qShortLogOdds;
  return expit(z);
};

/** pi(x) = q + (1 - q - e) / (1 + exp((x - x0) / s)), DEEP_RESEARCH 2.3. */
export const defaultProb = (x: number, x0: number, s: number, q: number, e: number): number =>
  q + (1 - q - e) * expit(-(x - x0) / s);

export const makeDefaultRule = (p: BehaviourParams, ctx: LoanContext): DefaultRule => {
  const q = inattentionFloor(p, ctx);
  const { x0, s, e } = p;
  const amp = 1 - q - e;
  return (x) => q + amp / (1 + Math.exp((x - x0) / s));
};

/** Frictionless put exercise: default iff collateral at expiry is worth less than owed. */
export const ruthlessRule: DefaultRule = (x) => (x < 1 ? 1 : 0);

export interface BehaviourSample {
  coverRatio: number;
  defaulted: boolean;
  principalUsd: number;
  days: number;
}

export interface BehaviourFit {
  params: BehaviourParams;
  logLik: number;
  n: number;
  nDefaults: number;
  fittedSmall: boolean;
  fittedShort: boolean;
}

const FIT = MODEL_CONFIG.behaviourFit;
const BD = FIT.bounds;

// Unconstrained coordinates: x0 raw, ln s, logit e, logit qBase, small shift, short shift.
type Theta = [number, number, number, number, number, number];
const LO: Theta = [BD.x0[0], Math.log(BD.s[0]), logit(BD.e[0]), logit(BD.qBase[0]), BD.shift[0], BD.shift[0]];
const HI: Theta = [BD.x0[1], Math.log(BD.s[1]), logit(BD.e[1]), logit(BD.qBase[1]), BD.shift[1], BD.shift[1]];

const toParams = (t: Theta, base: BehaviourParams): BehaviourParams => ({
  ...base,
  x0: t[0],
  s: Math.exp(t[1]),
  e: expit(t[2]),
  qBase: expit(t[3]),
  qSmallLogOdds: t[4],
  qShortLogOdds: t[5],
});

const logLikelihood = (samples: BehaviourSample[], p: BehaviourParams): number => {
  let ll = 0;
  for (const smp of samples) {
    const q = inattentionFloor(p, smp);
    const pi = Math.min(1 - 1e-12, Math.max(1e-12, defaultProb(smp.coverRatio, p.x0, p.s, q, p.e)));
    ll += smp.defaulted ? Math.log(pi) : Math.log(1 - pi);
  }
  return ll;
};

const goldenMax = (f: (x: number) => number, a: number, b: number, iters: number = FIT.goldenIters): number => {
  const g = (Math.sqrt(5) - 1) / 2;
  let c = b - g * (b - a);
  let d = a + g * (b - a);
  let fc = f(c);
  let fd = f(d);
  for (let i = 0; i < iters; i++) {
    if (fc > fd) {
      b = d;
      d = c;
      fd = fc;
      c = b - g * (b - a);
      fc = f(c);
    } else {
      a = c;
      c = d;
      fc = fd;
      d = a + g * (b - a);
      fd = f(d);
    }
  }
  return (a + b) / 2;
};

/**
 * Maximum likelihood fit of pi(x) on resolved loans: coarse grid over (x0, s), then coordinate ascent
 * with golden-section line searches. Size and term shifts are fitted only when both sides of the split have
 * minGroupLoans loans and minGroupDefaults defaults; otherwise the prior shift is kept.
 */
export const fitBehaviour = (samples: BehaviourSample[], prior: BehaviourParams = DEFAULT_BEHAVIOUR): BehaviourFit => {
  const clean = samples.filter((s) => Number.isFinite(s.coverRatio) && s.coverRatio >= 0 && Number.isFinite(s.days));
  if (clean.length === 0) throw new Error('fitBehaviour: no valid samples');
  const nDefaults = clean.filter((s) => s.defaulted).length;
  const splitOk = (inGroup: (s: BehaviourSample) => boolean): boolean => {
    let n = 0;
    let d = 0;
    for (const s of clean) {
      if (!inGroup(s)) continue;
      n++;
      if (s.defaulted) d++;
    }
    return n >= FIT.minGroupLoans && d >= FIT.minGroupDefaults && clean.length - n >= FIT.minGroupLoans && nDefaults - d >= FIT.minGroupDefaults;
  };
  const fittedSmall = splitOk((s) => s.principalUsd < prior.smallUsd);
  const fittedShort = splitOk((s) => s.days <= prior.shortDays);

  const rate = (pred: (s: BehaviourSample) => boolean): number => {
    const g = clean.filter(pred);
    return g.length ? g.filter((s) => s.defaulted).length / g.length : NaN;
  };
  const deepItm = rate((s) => s.coverRatio >= FIT.initDeepItmCover);
  const deepOtm = rate((s) => s.coverRatio < FIT.initDeepOtmCover);
  const clampTo = (v: number, lo: number, hi: number, fallback: number): number =>
    Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

  const theta: Theta = [
    prior.x0,
    Math.log(prior.s),
    logit(clampTo(1 - deepOtm, Math.max(1e-3, BD.e[0]), BD.e[1], Math.min(prior.e, BD.e[1]))),
    logit(clampTo(deepItm, Math.max(1e-3, BD.qBase[0]), BD.qBase[1], Math.min(prior.qBase, BD.qBase[1]))),
    prior.qSmallLogOdds,
    prior.qShortLogOdds,
  ];
  const ll = (t: Theta): number => logLikelihood(clean, toParams(t, prior));

  let best = ll(theta);
  const g = FIT.gridX0;
  const nX0 = Math.round((g.to - g.from) / g.step);
  for (let i = 0; i <= nX0; i++) {
    const x0 = g.from + i * g.step;
    for (const s of FIT.gridS) {
      const t: Theta = [x0, Math.log(s), theta[2], theta[3], theta[4], theta[5]];
      const v = ll(t);
      if (v > best) {
        best = v;
        theta[0] = x0;
        theta[1] = Math.log(s);
      }
    }
  }

  const active = [0, 1, 2, 3, ...(fittedSmall ? [4] : []), ...(fittedShort ? [5] : [])];
  for (let sweep = 0; sweep < FIT.maxSweeps; sweep++) {
    const prev = best;
    for (const j of active) {
      const arg = goldenMax((v) => {
        const t = [...theta] as Theta;
        t[j] = v;
        return ll(t);
      }, LO[j], HI[j]);
      const t = [...theta] as Theta;
      t[j] = arg;
      const v = ll(t);
      if (v > best) {
        best = v;
        theta[j] = arg;
      }
    }
    if (best - prev < FIT.tol) break;
  }

  return { params: toParams(theta, prior), logLik: best, n: clean.length, nDefaults, fittedSmall, fittedShort };
};
