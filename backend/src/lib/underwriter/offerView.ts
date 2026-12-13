/**
 * GET /offer/:offerId in one call: decoded offer, model pricing at the offer's terms, rate card, live gate, fee tag,
 * Jupiter Lend benchmark and the SAS rating check. Each section has its own time budget and fails on its own:
 * an unknown value is null with a reason, never 0.
 */
import type { Address } from '@solana/kit';
import { isFrozenClock, nowDate } from '../clock.ts';
import { COLD_COST, coldGuard, type ColdDenial } from '../coingecko/budget.ts';
import { ProvenanceCollector, type Provenance } from '../coingecko/provenance.ts';
import { jupLendFor, type JupLendBenchmark } from '../jupiter/lendVaults.ts';
import { getLivePrices } from '../market/livePrices.ts';
import { briefOf, getLiveRiskOne, LIVE_LABEL, LIVE_REUSE_MS, peekLiveRisk, type LiveRisk, type LiveRiskBrief } from '../market/liveRisk.ts';
import { MODEL_CONFIG } from '../model/config.ts';
import { newOfferUrl, offerTakeUrl } from '../offerbook/links.ts';
import { offerJson, readOffer, type DataSource, type OfferJson, type OfferRead } from '../offerbook/offerSource.ts';
import { fetchMintDecimals } from '../offerbook/rpc.ts';
import { replaySnapshot } from '../offerbook/snapshot.ts';
import { STABLE_MINTS } from '../offerbook/stats.ts';
import { verifyRatingCached, type RatingVerification } from '../solana/attest.ts';
import { bookAnchorFor } from './book.ts';
import { similarFor, type SimilarQuery, type SimilarResult } from './similarLoans.ts';
import { logger } from '../../utils/logger.ts';
import {
  ATTRIBUTION,
  EngineInputError,
  InsufficientHistoryError,
  isContextLoading,
  MODEL_LABEL,
  peekMintContext,
  priceCollateral,
  cachedRateCard,
  cardPrincipalBucket,
  rateCardFor,
  type PriceCollateralInput,
  type PriceCollateralResult,
  type RateCardResult,
} from './engine.ts';
import { loadFeeProfiles, offerFeeTag, type FeeContext, type FeeTag } from './feeTag.ts';
import { TIMED_OUT, within } from './limits.ts';
import { verdictFor, type PriceVerdict, type RiskFlag, type Verdict } from './verdict.ts';

const { limits, pricing } = MODEL_CONFIG;

export const OFFER_VIEW_TIMEOUTS = { decimals: 3_000, prices: 4_000, pricing: 8_000, rateCard: 8_000, live: 6_000, attestation: 5_000, fees: 3_000, jupLend: 5_000 };

export type PartStatus = 'ok' | 'pending' | 'unavailable' | 'not_applicable';

/** One section of the view. data is null whenever status is not ok, and reason then says why. */
export interface Part<T> {
  status: PartStatus;
  reason: string | null;
  data: T | null;
}

const ok = <T>(data: T): Part<T> => ({ status: 'ok', reason: null, data });
const miss = <T>(status: Exclude<PartStatus, 'ok'>, reason: string): Part<T> => ({ status, reason, data: null });

export interface OfferSizing {
  principalMint: string;
  principalDecimals: number;
  collateralDecimals: number;
  principalUi: number;
  remainingPrincipalUi: number;
  collateralUi: number;
  principalPriceUsd: number;
  collateralPriceUsd: number;
  principalUsd: number;
  remainingPrincipalUsd: number;
  collateralUsd: number;
  /** Principal over collateral value, both at live prices, full offer size. */
  impliedLtv: number;
}

export interface OfferPricing {
  /** Integer term the model priced (1..90); differs from termDays when the offer term is fractional or out of range. */
  modelDays: number;
  termDays: number;
  ltv: number;
  apy: number;
  principalUsd: number;
  collateralUsd: number;
  pd: number;
  pdCalibrated: number | null;
  pdRuthless: number;
  expectedLoss: number;
  expectedLossAnnual: number;
  breakEvenApy: number | null;
  maxLtv: number | null;
  haircut: number;
  haircutBasis: string;
  verdict: Verdict;
  priceVerdict: PriceVerdict;
  edge: number | null;
  riskFlags: RiskFlag[];
  reasons: string[];
  modelVersion: string;
  configHash: string;
  asOf: string;
  label: string;
  notes: string[];
  warnings: string[];
}

export interface OfferLive extends LiveRiskBrief {
  label: string;
}

export interface OfferView {
  offerId: string;
  asOf: string;
  offer: OfferJson;
  /** rpc: live mainnet read. snapshot: committed offline snapshot (fallback true when the live read failed). */
  offerSource: DataSource;
  collateral: { mint: string | null; kind: string; symbol: string | null };
  sizing: Part<OfferSizing>;
  pricing: Part<OfferPricing>;
  rateCard: Part<RateCardResult>;
  live: Part<OfferLive>;
  feeProfile: Part<FeeTag>;
  jupLend: Part<JupLendBenchmark>;
  attestation: Part<RatingVerification>;
  /** Exploratory base rate: resolved loans like this one (GET /backtest/similar). Not counted in partial. */
  similar: Part<SimilarResult>;
  links: { take: string | null; takeReason: string | null; newLendOffer: string | null };
  /** True when any section is pending or unavailable (similar excluded). */
  partial: boolean;
  label: string;
  attribution: { lines: string[]; url: string; onchainUrl: string; nonCoingecko: string };
  provenance: Provenance[];
}

export interface OfferViewDeps {
  readOffer: (offerId: string) => Promise<OfferRead>;
  admit: (mint: string, userId: string | null) => Promise<ColdDenial | null>;
  decimals: (mints: string[]) => Promise<Map<string, number | null>>;
  prices: typeof getLivePrices;
  priceCollateral: (i: PriceCollateralInput) => Promise<PriceCollateralResult>;
  /** Exploratory base rate from the lender-returns report; null when the report is missing. Offline. */
  similar: (q: SimilarQuery) => Promise<SimilarResult | null>;
  /** The /book curve anchor for a mint, so an offer is priced on the same haircut curve as its book row. */
  bookAnchor: (mint: string) => number | undefined;
  rateCard: (mint: string, principalUsd: number, anchorUsd?: number) => Promise<RateCardResult>;
  liveRisk: (mint: string) => Promise<LiveRisk>;
  verify: (mint: string) => Promise<RatingVerification | null>;
  fees: () => Promise<FeeContext | null>;
  jupLend: typeof jupLendFor;
  timeouts: typeof OFFER_VIEW_TIMEOUTS;
}

/** Decimals never change, so the snapshot answers most mints without a network read. */
const decimalsFor = async (mints: string[]): Promise<Map<string, number | null>> => {
  const out = new Map<string, number | null>();
  let known: Map<string, number> = new Map();
  try {
    known = replaySnapshot().mintDecimals;
  } catch {
    // No snapshot: every mint goes to the RPC below
  }
  const missing = mints.filter((m) => {
    const d = known.get(m);
    if (d !== undefined) out.set(m, d);
    return d === undefined;
  });
  if (missing.length) for (const [m, d] of await fetchMintDecimals(missing)) out.set(m, d);
  return out;
};

const defaultDeps: OfferViewDeps = {
  readOffer: (id) => readOffer(id),
  admit: (mint, userId) =>
    coldGuard.admit({ key: `ctx:${mint}`, mint, cost: COLD_COST.context, warmMs: 0, warm: !!peekMintContext(mint) || isContextLoading(mint), userId }),
  decimals: decimalsFor,
  prices: getLivePrices,
  priceCollateral,
  bookAnchor: bookAnchorFor,
  similar: similarFor,
  rateCard: async (mint, principalUsd, anchorUsd) => {
    // Not cached at this size yet: show the mint's nearest cached card now (its principalUsd says which) and build this one
    const hit = cachedRateCard(mint, principalUsd, anchorUsd);
    if (hit && !hit.exact) {
      rateCardFor(mint, principalUsd, { anchorUsd }).catch(() => undefined);
      return hit.card;
    }
    return rateCardFor(mint, principalUsd, { anchorUsd });
  },
  liveRisk: async (mint) => {
    const cached = peekLiveRisk(mint, LIVE_REUSE_MS);
    if (cached) return cached;
    const ctx = peekMintContext(mint);
    return getLiveRiskOne(mint, { pools: ctx?.topPools, cohort: ctx?.rug.cohort ?? null });
  },
  verify: (mint) => verifyRatingCached(mint as Address),
  fees: loadFeeProfiles,
  jupLend: jupLendFor,
  timeouts: OFFER_VIEW_TIMEOUTS,
};

const errText = (err: unknown): string => (err instanceof Error ? err.message.slice(0, 160) : 'failed');
const ui = (amount: bigint, dec: number): number => Number(amount) / 10 ** dec;

/** Runs a section with its own budget; slow work keeps going in the background and fills the engine caches. */
const timed = async <T>(label: string, p: Promise<Part<T>>, ms: number, pendingReason: string): Promise<Part<T>> => {
  p.catch(() => undefined);
  try {
    const r = await within(p, ms);
    return r === TIMED_OUT ? miss('pending', pendingReason) : r;
  } catch (err) {
    logger.warn({ err, section: label }, 'offer view: section failed');
    return miss('unavailable', `${label} failed: upstream data unavailable`);
  }
};

const engineReason = (err: unknown): string => {
  if (err instanceof InsufficientHistoryError) return 'Not enough price history for this token';
  if (err instanceof EngineInputError) return err.message.slice(0, 160);
  return 'Pricing failed: upstream data unavailable';
};

const sizingFor = async (offerMints: { principal: string | null; collateral: string }, o: OfferJson, deps: OfferViewDeps, prov: ProvenanceCollector): Promise<Part<OfferSizing>> => {
  const principalMint = offerMints.principal;
  if (!principalMint) return miss('unavailable', 'Offer has no principal mint');
  const dec = await within(deps.decimals([principalMint, offerMints.collateral]), deps.timeouts.decimals);
  if (dec === TIMED_OUT) return miss('pending', 'Token decimals are still loading');
  const pDec = dec.get(principalMint) ?? null;
  const cDec = dec.get(offerMints.collateral) ?? null;
  if (pDec === null || cDec === null) return miss('unavailable', 'Token decimals unknown');
  const stable = STABLE_MINTS.includes(principalMint);
  const live = await within(deps.prices(stable ? [offerMints.collateral] : [offerMints.collateral, principalMint]), deps.timeouts.prices);
  if (live === TIMED_OUT) return miss('pending', 'Live prices are still loading');
  prov.add(live.provenance);
  const cPrice = live.prices[offerMints.collateral]?.priceUsd ?? null;
  const pPrice = stable ? 1 : (live.prices[principalMint]?.priceUsd ?? null);
  if (cPrice === null || !(cPrice > 0)) return miss('unavailable', 'No live price for the collateral');
  if (pPrice === null || !(pPrice > 0)) return miss('unavailable', 'No live price for the principal');
  const principalUi = ui(BigInt(o.principalAmount), pDec);
  const collateralUi = ui(BigInt(o.collateralAmount), cDec);
  if (!(collateralUi > 0)) return miss('unavailable', 'Offer has no collateral amount');
  const remainingPrincipalUi = ui(BigInt(o.remainingPrincipal), pDec);
  return ok({
    principalMint,
    principalDecimals: pDec,
    collateralDecimals: cDec,
    principalUi,
    remainingPrincipalUi,
    collateralUi,
    principalPriceUsd: pPrice,
    collateralPriceUsd: cPrice,
    principalUsd: principalUi * pPrice,
    remainingPrincipalUsd: remainingPrincipalUi * pPrice,
    collateralUsd: collateralUi * cPrice,
    impliedLtv: (principalUi * pPrice) / (collateralUi * cPrice),
  });
};

const pricingFor = async (mint: string, o: OfferJson, s: OfferSizing, deps: OfferViewDeps): Promise<{ part: Part<OfferPricing>; result: PriceCollateralResult | null }> => {
  const apy = o.apyBps / 10_000;
  if (s.impliedLtv > limits.maxLtv) return { part: miss('unavailable', `Implied LTV ${(s.impliedLtv * 100).toFixed(1)}% is above 100%: the offer is underwater at live prices`), result: null };
  if (s.impliedLtv < limits.minLtv) return { part: miss('unavailable', `Implied LTV below the model minimum of ${limits.minLtv * 100}%`), result: null };
  if (apy > limits.maxApy) return { part: miss('unavailable', `APY above the model maximum of ${limits.maxApy * 100}%`), result: null };
  const modelDays = Math.min(limits.maxDays, Math.max(limits.minDays, Math.round(o.termDays)));
  const principalUsd = Math.max(1, s.remainingPrincipalUsd);
  // One curve per mint per snapshot: the book's anchor, so /offer and /book agree on haircut and max LTV
  // No all-routers line: display only, and 3 more Jupiter quotes would keep the offer page waiting at 0.5 RPS
  const r = await deps.priceCollateral({ mint, days: modelDays, ltv: s.impliedLtv, apy, principalUsd, anchorUsd: deps.bookAnchor(mint), allRouters: false });
  const v = verdictFor({ apy, breakEvenApy: r.breakEvenApy, ltv: s.impliedLtv, maxLtv: r.maxLtv, lossTargetAnnual: pricing.epsAnnual });
  const warnings = [...r.warnings];
  if (modelDays !== o.termDays) warnings.push(`Offer term ${o.termDays.toFixed(2)}d priced as ${modelDays}d (model terms are whole days, ${limits.minDays} to ${limits.maxDays})`);
  return {
    result: r,
    part: ok({
      modelDays,
      termDays: o.termDays,
      ltv: r.inputs.ltv,
      apy,
      principalUsd: r.inputs.principalUsd,
      collateralUsd: r.inputs.collateralUsd,
      pd: r.pd,
      pdCalibrated: r.pdCalibrated,
      pdRuthless: r.pdRuthless,
      expectedLoss: r.expectedLoss,
      expectedLossAnnual: r.expectedLossAnnual,
      breakEvenApy: r.breakEvenApy,
      maxLtv: r.maxLtv,
      haircut: r.haircut.haircut,
      haircutBasis: r.haircut.basis,
      verdict: v.verdict,
      priceVerdict: v.priceVerdict,
      edge: v.edge,
      riskFlags: v.riskFlags,
      reasons: v.reasons,
      modelVersion: r.modelVersion,
      configHash: r.configHash,
      asOf: r.asOf,
      label: r.label,
      notes: [...r.notes],
      warnings,
    }),
  };
};

/** Base rate at the offer's implied LTV, term and APY; needs sizing for the LTV. Offline, so no timeout. */
const similarPart = async (mint: string, o: OfferJson, sizing: Part<OfferSizing>, deps: OfferViewDeps): Promise<Part<SimilarResult>> => {
  if (sizing.status !== 'ok' || !sizing.data) return miss(sizing.status === 'pending' ? 'pending' : 'unavailable', `Needs sizing: ${sizing.reason ?? 'unknown'}`);
  const ltv = sizing.data.impliedLtv;
  if (!(ltv >= 0.01 && ltv <= 2) || !(o.termDays > 0)) return miss('unavailable', 'Implied LTV or term outside the range of the loan history');
  try {
    const r = await deps.similar({ mint, ltv, days: Math.min(365, o.termDays), apy: Math.min(5, o.apyBps / 10_000) });
    return r ? ok(r) : miss('unavailable', 'Loan history report not available');
  } catch (err) {
    logger.warn({ err, mint }, 'offer view: similar loans failed');
    return miss('unavailable', 'Similar loans unavailable');
  }
};

const RATE_CARD_MIN_USD = 10;
const RATE_CARD_MAX_USD = 10_000_000;
const RATE_CARD_DEFAULT_USD = 1_000;
const REPLAY = isFrozenClock();

/** Assembles the view. Resolves null data sections instead of throwing; only the offer read itself can fail the call. */
export const buildOfferView = async (
  offerId: string,
  ctx: { userId: string | null },
  deps: OfferViewDeps = defaultDeps
): Promise<{ kind: 'ok'; view: OfferView } | { kind: 'not_offer' } | { kind: 'unavailable'; reason: string }> => {
  const read = await deps.readOffer(offerId);
  if (read.kind !== 'found') return read.kind === 'not_offer' ? { kind: 'not_offer' } : read;
  const o = offerJson(read.offer);
  const mint = read.offer.collateral.kind === 'Token' ? read.offer.collateral.mint : null;
  const prov = new ProvenanceCollector();
  const T = deps.timeouts;

  const lenderOffer = o.side === 'lend';
  const links = {
    take: lenderOffer && o.open ? offerTakeUrl(offerId) : null,
    takeReason: !lenderOffer ? 'Borrower offers have no take link; post a matching lend offer instead' : !o.open ? `Offer is not open (${o.status})` : null,
    newLendOffer: mint ? newOfferUrl('lend', mint) : null,
  };

  const fees = timed<FeeTag>(
    'fee profile',
    deps.fees().then((f) => (f ? ok(offerFeeTag(o.side, o.creator, f)) : miss<FeeTag>('unavailable', 'Fee profiles could not be read'))),
    T.fees,
    'Fee profiles are still loading'
  );

  if (!mint) {
    const na = <T>(): Part<T> => miss('not_applicable', 'Only token collateral is rated');
    const feeProfile = await fees;
    return {
      kind: 'ok',
      view: assemble({ offerId, o, source: read.source, mint, symbol: null, sizing: na(), pricing: na(), rateCard: na(), live: na(), feeProfile, jupLend: na(), attestation: na(), similar: na(), links, prov }),
    };
  }

  const attestation = timed<RatingVerification>(
    'attestation',
    deps.verify(mint).then((v) => (v ? ok(v) : miss<RatingVerification>('not_applicable', 'No v2 rating is attested for this collateral'))),
    T.attestation,
    'On-chain rating check is still running'
  );
  const jupLend = timed<JupLendBenchmark>(
    'jupiter lend',
    deps.jupLend([mint]).then((r) => {
      prov.add(r.provenance);
      if (r.error) return miss<JupLendBenchmark>('unavailable', 'Jupiter Lend benchmark unavailable');
      const b = r.byMint[mint];
      return b ? ok(b) : miss<JupLendBenchmark>('not_applicable', 'No Jupiter Lend USDC vault for this collateral');
    }),
    T.jupLend,
    'Jupiter Lend benchmark is still loading'
  );

  // One admission for every credit-spending section, the same guard and key as /rate
  let denial: ColdDenial | null;
  try {
    denial = await deps.admit(mint, ctx.userId);
  } catch (err) {
    logger.warn({ err, mint }, 'offer view: cold guard failed');
    denial = { status: 503, code: 'BUDGET_CHECK_FAILED', message: 'Market data temporarily unavailable' };
  }

  let sizing: Part<OfferSizing>;
  let pricingPart: Part<OfferPricing>;
  let rateCard: Part<RateCardResult>;
  let live: Part<OfferLive>;
  if (denial) {
    const why = `Market data not loaded: ${denial.message}`;
    [sizing, pricingPart, rateCard, live] = [miss('unavailable', why), miss('unavailable', why), miss('unavailable', why), miss('unavailable', why)];
  } else {
    let priced: PriceCollateralResult | null = null;
    const sizingP = timed('sizing', sizingFor({ principal: read.offer.principal.mint, collateral: mint }, o, deps, prov), T.prices + T.decimals, 'Live prices are still loading');
    const pricingP = sizingP.then((s) =>
      s.status !== 'ok' || !s.data
        ? miss<OfferPricing>(s.status === 'pending' ? 'pending' : 'unavailable', `Needs sizing: ${s.reason ?? 'unknown'}`)
        : timed(
            'pricing',
            pricingFor(mint, o, s.data, deps).then(
              (r) => ((priced = r.result), r.part),
              (err) => miss<OfferPricing>('unavailable', engineReason(err))
            ),
            T.pricing,
            'Pricing is still computing; refresh in a minute'
          )
    );
    const cardP = sizingP.then((s) => {
      // Power-of-two bucket on the book's curve: offers of similar size share one cached card (pre-warmed by keep-warm).
      // Replay asks at the recorded card size, since Offerbook recommendations were recorded there and not per bucket.
      const usd = REPLAY || !s.data ? RATE_CARD_DEFAULT_USD : cardPrincipalBucket(Math.min(RATE_CARD_MAX_USD, Math.max(RATE_CARD_MIN_USD, s.data.remainingPrincipalUsd)));
      return timed(
        'rate card',
        deps.rateCard(mint, usd, deps.bookAnchor(mint)).then(
          (c) => ok(c),
          (err) => miss<RateCardResult>('unavailable', engineReason(err))
        ),
        T.rateCard,
        'Rate card is still computing; refresh in a minute'
      );
    });
    [sizing, pricingPart, rateCard] = await Promise.all([sizingP, pricingP, cardP]);
    const fromPricing = (priced as PriceCollateralResult | null)?.live ?? null;
    if (fromPricing) {
      live = ok({ ...(briefOf(fromPricing) as LiveRiskBrief), label: LIVE_LABEL });
      prov.add(fromPricing.provenance);
    } else {
      live = await timed<OfferLive>(
        'live gate',
        deps.liveRisk(mint).then((lr) => {
          prov.add(lr.provenance);
          return ok({ ...(briefOf(lr) as LiveRiskBrief), label: LIVE_LABEL });
        }),
        T.live,
        'Live gate is still loading'
      );
    }
    if (priced) prov.add((priced as PriceCollateralResult).provenance);
    if (rateCard.data) prov.add(rateCard.data.provenance);
  }

  const [feeProfile, att, jl] = await Promise.all([fees, attestation, jupLend]);
  const symbol = rateCard.data?.token.symbol ?? peekMintContext(mint)?.symbol ?? null;
  const similar = await similarPart(mint, o, sizing, deps);
  return {
    kind: 'ok',
    view: assemble({ offerId, o, source: read.source, mint, symbol, sizing, pricing: pricingPart, rateCard, live, feeProfile, jupLend: jl, attestation: att, similar, links, prov }),
  };
};

const assemble = (a: {
  offerId: string;
  o: OfferJson;
  source: DataSource;
  mint: string | null;
  symbol: string | null;
  sizing: Part<OfferSizing>;
  pricing: Part<OfferPricing>;
  rateCard: Part<RateCardResult>;
  live: Part<OfferLive>;
  feeProfile: Part<FeeTag>;
  jupLend: Part<JupLendBenchmark>;
  attestation: Part<RatingVerification>;
  similar: Part<SimilarResult>;
  links: OfferView['links'];
  prov: ProvenanceCollector;
}): OfferView => {
  const parts = [a.sizing, a.pricing, a.rateCard, a.live, a.feeProfile, a.jupLend, a.attestation];
  const cg = a.prov.bySource('coingecko');
  // A verified rating was computed from Coingecko data, so it carries the same attribution (as the Blink does)
  const attested = a.attestation.data?.valid === true;
  const lines: string[] = [];
  if (cg.length || attested) lines.push(ATTRIBUTION.coingecko);
  if (cg.some((p) => p.endpoint.includes('/onchain/')) || attested) lines.push(ATTRIBUTION.onchain);
  return {
    offerId: a.offerId,
    asOf: nowDate().toISOString(),
    offer: a.o,
    offerSource: a.source,
    collateral: { mint: a.mint, kind: a.o.collateral.kind, symbol: a.symbol },
    sizing: a.sizing,
    pricing: a.pricing,
    rateCard: a.rateCard,
    live: a.live,
    feeProfile: a.feeProfile,
    jupLend: a.jupLend,
    attestation: a.attestation,
    similar: a.similar,
    links: a.links,
    partial: parts.some((p) => p.status === 'pending' || p.status === 'unavailable'),
    label: MODEL_LABEL,
    attribution: { lines, url: ATTRIBUTION.url, onchainUrl: ATTRIBUTION.onchainUrl, nonCoingecko: ATTRIBUTION.nonCoingecko },
    provenance: a.prov.list(),
  };
};
