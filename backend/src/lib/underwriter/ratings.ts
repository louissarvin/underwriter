import { assertCreditFloor, CreditFloorError } from '../coingecko/client.ts';
import { sha256Hex } from '../coingecko/cache.ts';
import { ProvenanceCollector } from '../coingecko/provenance.ts';
import { makeDefaultRule } from '../model/behaviour.ts';
import { configHash, MODEL_CONFIG, MODEL_VERSION } from '../model/config.ts';
import { lossMoments, recoveryFactor, solveBreakEvenApy, solveMaxLtv } from '../model/pricing.ts';
import { getCollateralLeaderboard, STABLE_MINTS } from '../offerbook/stats.ts';
import { prismaQuery } from '../prisma.ts';
import { hasServerSigner, NO_BREAK_EVEN_BPS, publishRating, publishRatingV2, type RatingV2Input } from '../solana/attest.ts';
import { isPubkey, USDC_MINT } from '../../utils/solanaUtils.ts';
import { getHaircut, getMintContext, termSim } from './engine.ts';
import { mapLimit } from './limits.ts';
import { loadLiveModel } from './liveModel.ts';

/** Rating reference loan: $1,000 principal at 50% LTV, priced at its own break-even APY. */
export const RATING_REF = { ltv: 0.5, principalUsd: 1000, terms: [7, 30] as const };
export { NO_BREAK_EVEN_BPS };
const CREDITS_PER_MINT = 12;

export interface TermRating {
  days: number;
  pd: number;
  pdRuthless: number;
  expectedLoss: number;
  breakEvenApy: number | null;
  maxLtv: number | null;
}

export interface RatingComputation {
  mint: string;
  symbol: string | null;
  day: string;
  model: string;
  configHash: string;
  haircut: number;
  haircutBasis: string;
  terms: TermRating[];
  inputsHash: string;
  calibrated: boolean;
  provenanceCount: number;
}

const log = (level: 'info' | 'warn' | 'error', msg: string, extra: Record<string, unknown> = {}): void => {
  const line = JSON.stringify({ level, mod: 'ratings', msg, ...extra, ts: new Date().toISOString() });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};
const errMsg = (err: unknown): string => (err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200));

/** sha256 of the JSON array of sorted, unique provenance sha256s. */
export const inputsHashOf = (shas: string[]): string => sha256Hex(JSON.stringify([...new Set(shas)].sort()));

export const toBps = (x: number | null, max: number): number => (x === null ? 0 : Math.min(max, Math.max(0, Math.round(x * 10_000))));
export const toPpm = (x: number): number => Math.min(1_000_000, Math.max(0, Math.round(x * 1_000_000)));
const beBps = (x: number | null): number => (x === null ? NO_BREAK_EVEN_BPS : toBps(x, NO_BREAK_EVEN_BPS - 1));

export const computeRating = async (mint: string): Promise<RatingComputation> => {
  const ctx = await getMintContext(mint);
  const { ltv, principalUsd } = RATING_REF;
  const haircut = await getHaircut(ctx, principalUsd / ltv);
  const k = recoveryFactor(haircut.haircut);
  const lm = await loadLiveModel();
  const terms = RATING_REF.terms.map((days): TermRating => {
    const sim = termSim(ctx, days);
    const rule = makeDefaultRule(lm.behaviour, { principalUsd, days });
    const be = solveBreakEvenApy(sim.growth, ltv, days, k, rule, ctx.hurdle.apy);
    const apy = be ?? MODEL_CONFIG.limits.maxApy;
    const m = lossMoments(sim.growth, ltv, apy, days, k, rule);
    const maxLtv = solveMaxLtv(sim.growth, apy, days, k, rule, MODEL_CONFIG.pricing.epsAnnual * (days / 365));
    return { days, pd: m.pd, pdRuthless: m.pdRuthless, expectedLoss: m.el, breakEvenApy: be, maxLtv };
  });
  const prov = new ProvenanceCollector().add(ctx.provenance, haircut.provenance).list();
  return {
    mint,
    symbol: ctx.symbol,
    day: ctx.day,
    model: MODEL_VERSION,
    configHash: configHash(),
    haircut: haircut.haircut,
    haircutBasis: haircut.basis,
    terms,
    // Live model hash joins the data hashes: same data under a new calibration is a new rating
    inputsHash: inputsHashOf([...prov.map((p) => p.sha256), ...(lm.source ? [lm.source.sha256] : [])]),
    calibrated: lm.calibrated,
    provenanceCount: prov.length,
  };
};

/** Token collateral mints of funded, open, unexpired lender offers in the synced Offerbook book. */
export const openOfferCollateralMints = async (): Promise<string[]> => {
  const rows = await prismaQuery.obOffer.findMany({
    where: { closed: false, side: 'Principal', funded: true, collateralKind: 'Token', collateralMint: { not: null }, expiredAt: { gt: new Date() }, remainingAmt: { gt: 0 } },
    select: { collateralMint: true },
    distinct: ['collateralMint'],
  });
  return rows.map((r) => r.collateralMint).filter((m): m is string => m !== null && isPubkey(m));
};

/** Top n by volume first, then open-offer collaterals not already in it; deduplicated, order kept. */
export const unionMints = (...lists: string[][]): string[] => [...new Set(lists.flat())];

/** Top token collaterals by Offerbook USD volume, stablecoins excluded. */
export const topCollateralMints = async (n: number): Promise<string[]> => {
  const rows = await getCollateralLeaderboard({ sort: 'volume', minLoans: 5, limit: n + STABLE_MINTS.length + 5 });
  return rows.map((r) => r.mint).filter((m) => isPubkey(m) && m !== USDC_MINT && !STABLE_MINTS.includes(m)).slice(0, n);
};

const term = (r: RatingComputation, days: number): TermRating => {
  const t = r.terms.find((x) => x.days === days);
  if (!t) throw new Error(`Rating for ${r.mint} has no ${days}d term`);
  return t;
};
const onchainFields = (r: RatingComputation) => {
  const t = term(r, 7);
  return { pd7_bps: toBps(t.pd, 10_000), max_ltv7_bps: toBps(t.maxLtv, 10_000), break_even_apy7_bps: beBps(t.breakEvenApy) };
};

/** v2 on-chain payload: both reference terms, PD in ppm since 7d PDs are often under 1 bps. */
export const ratingV2Fields = (r: RatingComputation, asofUnix: number): RatingV2Input => {
  const t7 = term(r, 7);
  const t30 = term(r, 30);
  return {
    mint: r.mint,
    asof_unix: asofUnix,
    pd7_ppm: toPpm(t7.pd),
    max_ltv7_bps: toBps(t7.maxLtv, 10_000),
    break_even_apy7_bps: beBps(t7.breakEvenApy),
    pd30_ppm: toPpm(t30.pd),
    max_ltv30_bps: toBps(t30.maxLtv, 10_000),
    break_even_apy30_bps: beBps(t30.breakEvenApy),
    haircut_bps: toBps(r.haircut, 10_000),
    ref_ltv_bps: toBps(RATING_REF.ltv, 10_000),
    calibrated: r.calibrated,
    config_sha256: r.configHash,
    inputs_sha256: r.inputsHash,
    model: r.model,
  };
};

export interface RatingOutcome {
  mint: string;
  symbol: string | null;
  ok: boolean;
  rating: RatingComputation | null;
  changed: boolean;
  attestation: string | null;
  attestationStatus: 'created' | 'exists' | 'skipped' | 'failed' | null;
  /** Latest-per-mint v2 attestation, refreshed every run so its expiry (36h by default) never lapses while the job is healthy. */
  v2Attestation: string | null;
  v2Status: 'created' | 'refreshed' | 'unchanged' | 'skipped' | 'failed' | null;
  error: string | null;
}

const byTerm = <K extends keyof TermRating>(r: RatingComputation, key: K): Record<string, TermRating[K]> =>
  Object.fromEntries(r.terms.map((t) => [String(t.days), t[key]]));

type V1Outcome = Pick<RatingOutcome, 'rating' | 'changed' | 'attestation' | 'attestationStatus'>;
type V2Outcome = Pick<RatingOutcome, 'v2Attestation' | 'v2Status'>;

const persistAndPublish = async (r: RatingComputation, publish: boolean): Promise<V1Outcome> => {
  const day = new Date(`${r.day}T00:00:00.000Z`);
  const fields = onchainFields(r);
  const prev = await prismaQuery.collateralRating.findFirst({
    where: { mint: r.mint, model: r.model, day: { lt: day }, attestation: { not: null } },
    orderBy: { day: 'desc' },
  });
  const prevFields = prev
    ? {
        pd7_bps: toBps((prev.pdByTerm as Record<string, number>)['7'] ?? null, 10_000),
        max_ltv7_bps: toBps((prev.maxLtv as Record<string, number | null>)['7'] ?? null, 10_000),
        break_even_apy7_bps: beBps((prev.breakEvenApy as Record<string, number | null>)['7'] ?? null),
      }
    : null;
  const changed = !prevFields || Object.entries(fields).some(([k, v]) => prevFields[k as keyof typeof fields] !== v);

  const data = {
    pdByTerm: byTerm(r, 'pd'),
    maxLtv: byTerm(r, 'maxLtv'),
    breakEvenApy: byTerm(r, 'breakEvenApy'),
    haircut: r.haircut,
    inputsHash: r.inputsHash,
  };
  const existing = await prismaQuery.collateralRating.findUnique({ where: { mint_day_model: { mint: r.mint, day, model: r.model } } });
  // Today's attestation is immutable (nonce = model:mint:day); keep the attested numbers
  if (existing?.attestation) return { rating: r, changed, attestation: existing.attestation, attestationStatus: 'exists' };
  await prismaQuery.collateralRating.upsert({
    where: { mint_day_model: { mint: r.mint, day, model: r.model } },
    create: { mint: r.mint, day, model: r.model, ...data },
    update: data,
  });

  if (!publish || !changed || !hasServerSigner()) return { rating: r, changed, attestation: null, attestationStatus: 'skipped' };
  try {
    const res = await publishRating({ mint: r.mint, model: r.model, day: r.day, ...fields, inputs_sha256: r.inputsHash });
    await prismaQuery.collateralRating.update({ where: { mint_day_model: { mint: r.mint, day, model: r.model } }, data: { attestation: res.address } });
    return { rating: r, changed, attestation: res.address, attestationStatus: res.status };
  } catch (err) {
    log('warn', 'rating attestation failed', { mint: r.mint, err: errMsg(err) });
    return { rating: r, changed, attestation: null, attestationStatus: 'failed' };
  }
};

const publishV2 = async (r: RatingComputation, publish: boolean, ttlSec?: number): Promise<V2Outcome> => {
  if (!publish || !hasServerSigner()) return { v2Attestation: null, v2Status: 'skipped' };
  try {
    const res = await publishRatingV2(ratingV2Fields(r, Math.floor(Date.now() / 1000)), { ttlSec });
    return { v2Attestation: res.address, v2Status: res.status };
  } catch (err) {
    log('warn', 'rating v2 attestation failed', { mint: r.mint, err: errMsg(err) });
    return { v2Attestation: null, v2Status: 'failed' };
  }
};

/**
 * Rates `mints` (default: top `n` by Offerbook volume, plus open-offer collaterals with `openOffers`), stores CollateralRating
 * rows, attests changed v1 ratings and refreshes v2 on devnet. `v2TtlSec` sets the v2 expiry (default 36h); an existing
 * longer expiry is kept.
 */
export const runRatings = async (
  opts: { mints?: string[]; n?: number; openOffers?: boolean; publish?: boolean; concurrency?: number; v2TtlSec?: number } = {}
): Promise<RatingOutcome[]> => {
  const mints =
    opts.mints ?? unionMints(await topCollateralMints(opts.n ?? 30), opts.openOffers ? await openOfferCollateralMints() : []);
  let stop = false;
  return mapLimit(mints, opts.concurrency ?? 2, async (mint): Promise<RatingOutcome> => {
    const fail = (error: string): RatingOutcome => ({
      mint,
      symbol: null,
      ok: false,
      rating: null,
      changed: false,
      attestation: null,
      attestationStatus: null,
      v2Attestation: null,
      v2Status: null,
      error,
    });
    if (stop) return fail('Skipped: market data budget exhausted');
    try {
      await assertCreditFloor(CREDITS_PER_MINT);
      const r = await computeRating(mint);
      const out = await persistAndPublish(r, opts.publish ?? true);
      const v2 = await publishV2(r, opts.publish ?? true, opts.v2TtlSec);
      log('info', 'rated', { mint, symbol: r.symbol, ...onchainFields(r), changed: out.changed, attestation: out.attestationStatus, v2: v2.v2Status });
      return { mint, symbol: r.symbol, ok: true, error: null, ...out, ...v2 };
    } catch (err) {
      if (err instanceof CreditFloorError) stop = true;
      log('warn', 'rating failed', { mint, err: errMsg(err) });
      return fail(errMsg(err));
    }
  });
};

