import normalCdf from '@stdlib/stats-base-dists-normal-cdf';

export type NumArray = ArrayLike<number>;

/** Standard normal CDF via erfc (accurate deep tails; Phi(-6) = 9.87e-10, never rounded to 0). */
export const normCdf = (x: number): number => normalCdf(x, 0, 1);

export const normPdf = (x: number): number => Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);

const A = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
const B = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
const C = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
const Dc = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];

/** Inverse standard normal CDF: Acklam's rational approximation plus one Halley step (full double precision). */
export const normInv = (p: number): number => {
  if (!(p > 0 && p < 1)) {
    if (p === 0) return -Infinity;
    if (p === 1) return Infinity;
    return NaN;
  }
  const pLow = 0.02425;
  let x: number;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) / ((((Dc[0] * q + Dc[1]) * q + Dc[2]) * q + Dc[3]) * q + 1);
  } else if (p <= 1 - pLow) {
    const q = p - 0.5;
    const r = q * q;
    x = ((((((A[0] * r + A[1]) * r + A[2]) * r + A[3]) * r + A[4]) * r + A[5]) * q) /
      (((((B[0] * r + B[1]) * r + B[2]) * r + B[3]) * r + B[4]) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((C[0] * q + C[1]) * q + C[2]) * q + C[3]) * q + C[4]) * q + C[5]) / ((((Dc[0] * q + Dc[1]) * q + Dc[2]) * q + Dc[3]) * q + 1);
  }
  const e = normCdf(x) - p;
  const u = e * Math.sqrt(2 * Math.PI) * Math.exp((x * x) / 2);
  return x - u / (1 + (x * u) / 2);
};

export type Rng = () => number;

/** mulberry32: 32-bit seeded PRNG, uniform on [0, 1). */
export const mulberry32 = (seed: number): Rng => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** FNV-1a 32-bit hash, for deriving reproducible seeds from ids (mint, loan pubkey). */
export const hashSeed = (s: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
};

/** Standard normal draw (Box-Muller, one value per call). */
export const randn = (rng: Rng): number => {
  let u = rng();
  while (u <= 0) u = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
};

/** Poisson draw (Knuth); intended for small means such as rug intensity times term. */
export const randPoisson = (rng: Rng, mean: number): number => {
  if (!(mean > 0)) return 0;
  if (mean > 30) return Math.max(0, Math.round(mean + Math.sqrt(mean) * randn(rng)));
  const limit = Math.exp(-mean);
  let k = 0;
  let p = rng();
  while (p > limit) {
    k++;
    p *= rng();
  }
  return k;
};

export const mean = (xs: NumArray): number => {
  if (xs.length === 0) return NaN;
  let s = 0;
  for (let i = 0; i < xs.length; i++) s += xs[i];
  return s / xs.length;
};

/** Sample variance (n - 1 denominator). */
export const variance = (xs: NumArray): number => {
  const n = xs.length;
  if (n < 2) return NaN;
  const m = mean(xs);
  let s = 0;
  for (let i = 0; i < n; i++) s += (xs[i] - m) ** 2;
  return s / (n - 1);
};

export const stdev = (xs: NumArray): number => Math.sqrt(variance(xs));

/** Quantile with linear interpolation (Hyndman-Fan type 7). */
export const quantile = (xs: NumArray, p: number): number => {
  if (xs.length === 0 || !(p >= 0 && p <= 1)) return NaN;
  const s = Float64Array.from(xs).sort();
  const h = (s.length - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, s.length - 1);
  return s[lo] + (h - lo) * (s[hi] - s[lo]);
};

export const logit = (p: number, eps = 1e-12): number => {
  const q = Math.min(1 - eps, Math.max(eps, p));
  return Math.log(q / (1 - q));
};

export const expit = (x: number): number => {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
};

/** Bisection for a root of f on [lo, hi]; requires a sign change. */
export const bisect = (f: (x: number) => number, lo: number, hi: number, tol = 1e-9, maxIter = 200): number => {
  let flo = f(lo);
  const fhi = f(hi);
  if (flo === 0) return lo;
  if (fhi === 0) return hi;
  if (Math.sign(flo) === Math.sign(fhi)) throw new Error('bisect: no sign change on interval');
  for (let i = 0; i < maxIter && hi - lo > tol; i++) {
    const mid = 0.5 * (lo + hi);
    const fm = f(mid);
    if (fm === 0) return mid;
    if (Math.sign(fm) === Math.sign(flo)) {
      lo = mid;
      flo = fm;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
};

/** Boundary of a monotone predicate: pred(lo) false, pred(hi) true; returns the smallest x (within tol) with pred true. */
export const bisectPredicate = (pred: (x: number) => boolean, lo: number, hi: number, tol = 1e-9, maxIter = 200): number => {
  for (let i = 0; i < maxIter && hi - lo > tol; i++) {
    const mid = 0.5 * (lo + hi);
    if (pred(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
};

const solveSpd = (a: number[][], b: number[]): number[] => {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r;
    if (Math.abs(m[piv][c]) < 1e-300) throw new Error('solve: singular matrix');
    [m[c], m[piv]] = [m[piv], m[c]];
    for (let r = c + 1; r < n; r++) {
      const f = m[r][c] / m[c][c];
      for (let k = c; k <= n; k++) m[r][k] -= f * m[c][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = m[r][n];
    for (let k = r + 1; k < n; k++) s -= m[r][k] * x[k];
    x[r] = s / m[r][r];
  }
  return x;
};

export interface LogisticFit {
  coef: number[];
  iterations: number;
  converged: boolean;
  logLik: number;
}

/**
 * Logistic regression by IRLS (Newton). X rows exclude the intercept; one is prepended.
 * l2 penalizes non-intercept coefficients; offset is added to the linear predictor.
 */
export const logisticIrls = (
  X: number[][],
  y: NumArray,
  opts: { l2?: number; offset?: NumArray; maxIter?: number; tol?: number } = {},
): LogisticFit => {
  const n = y.length;
  if (X.length !== n) throw new Error('logisticIrls: X and y length mismatch');
  const p = (X[0]?.length ?? 0) + 1;
  const l2 = opts.l2 ?? 0;
  const maxIter = opts.maxIter ?? 100;
  const tol = opts.tol ?? 1e-10;
  const beta = new Array<number>(p).fill(0);
  let converged = false;
  let it = 0;
  let logLik = -Infinity;
  for (; it < maxIter; it++) {
    const H = Array.from({ length: p }, () => new Array<number>(p).fill(0));
    const g = new Array<number>(p).fill(0);
    logLik = 0;
    for (let i = 0; i < n; i++) {
      let eta = (opts.offset?.[i] ?? 0) + beta[0];
      for (let j = 1; j < p; j++) eta += beta[j] * X[i][j - 1];
      const mu = expit(eta);
      const w = Math.max(mu * (1 - mu), 1e-12);
      const r = y[i] - mu;
      logLik += y[i] * Math.log(Math.max(mu, 1e-300)) + (1 - y[i]) * Math.log(Math.max(1 - mu, 1e-300));
      for (let a = 0; a < p; a++) {
        const xa = a === 0 ? 1 : X[i][a - 1];
        g[a] += xa * r;
        for (let b = a; b < p; b++) H[a][b] += w * xa * (b === 0 ? 1 : X[i][b - 1]);
      }
    }
    for (let a = 0; a < p; a++) for (let b = 0; b < a; b++) H[a][b] = H[b][a];
    for (let j = 1; j < p; j++) {
      g[j] -= l2 * beta[j];
      H[j][j] += l2;
    }
    const step = solveSpd(H, g);
    let maxStep = 0;
    for (let j = 0; j < p; j++) {
      beta[j] += step[j];
      maxStep = Math.max(maxStep, Math.abs(step[j]));
    }
    if (maxStep < tol) {
      converged = true;
      it++;
      break;
    }
  }
  return { coef: beta, iterations: it, converged, logLik };
};
