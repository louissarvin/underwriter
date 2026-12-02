/**
 * 200 response schemas for the routes a typed client needs. Docs only: the app serializes with JSON.stringify, and
 * responseSchemas.test.ts checks at compile time that each handler's result type still fits its schema.
 * Deep model internals stay open (looseObject / unknown) so the schema documents fields without freezing them.
 */
import { z } from 'zod';

const n = z.number();
const nn = z.number().nullable();
const s = z.string();
const sn = z.string().nullable();
const strings = z.array(s);

export const ok200 = <T extends z.ZodType>(data: T, description: string) =>
  z.object({ success: z.literal(true), error: z.null(), data }).describe(description);

export const ProvenanceSchema = z.object({
  source: z.enum(['coingecko', 'jupiter', 'offerbook']),
  endpoint: s,
  params: z.record(s, s),
  sha256: s,
  fetchedAt: s,
});

export const AttributionSchema = z.object({ coingecko: s, onchain: s, url: s, onchainUrl: s, nonCoingecko: s });

const VerdictSchema = z.enum(['over_limit', 'underpriced', 'fair', 'generous']);
const PriceVerdictSchema = z.enum(['underpriced', 'fair', 'generous']);
const RiskFlagSchema = z.enum(['above_max_ltv', 'no_max_ltv', 'underwater']);
const LiveGateSchema = z.enum(['clean', 'partial', 'caution', 'block']);

export const LiveBriefSchema = z.object({ gate: LiveGateSchema, reasons: strings, codes: strings, errors: strings, timing: z.literal('current_only') });

const LoanFeeRatesSchema = z.object({
  originationFeeBps: nn,
  repayFeeBps: nn,
  liquidationFeeBps: nn,
  borrowerProfile: z.boolean(),
  lenderProfile: z.boolean(),
});

export const FeeTagSchema = z.object({ feeProfile: z.boolean().nullable(), feeProfileReason: sn, feeRates: LoanFeeRatesSchema.nullable() });

export const JupLendSchema = z.object({
  maxLtv: n,
  liquidationThreshold: n,
  liquidationMaxLimit: nn,
  borrowRate: n,
  vault: z.object({ id: n, address: s, collateralSymbol: sn, borrowMint: s, pegged: z.boolean().nullable() }),
  product: z.literal('liquidating'),
  label: s,
  fetchedAt: s,
});

const CalibrationSchema = z.object({
  calibrated: z.boolean(),
  behaviourSource: z.enum(['backtest-liveModel', 'default-config']),
  source: z.unknown(),
  reason: sn,
  label: s,
  pdLabel: s,
  pdCalibratedLabel: s,
});

export const DataSourceSchema = z
  .object({ source: z.enum(['rpc', 'snapshot']), asOf: sn, fallback: z.boolean(), reason: sn })
  .describe('rpc: live mainnet or the synced DB. snapshot: committed offline snapshot; fallback true when a live read failed.');

export const PriceCheckSchema = z
  .object({
    coingecko: nn,
    jupiter: nn,
    pool: nn,
    poolAddress: sn,
    maxDeviationPct: nn,
    flag: z.boolean(),
    thresholdPct: n,
    notes: strings,
    timing: z.literal('current_only'),
  })
  .describe('Live only: Coingecko aggregated vs Jupiter vs best non-suspect pool price; flag above thresholdPct');

const BookRowSchema = z.object({
  offer: s,
  side: z.enum(['lend', 'borrow']),
  creator: s,
  collateralMint: s,
  symbol: sn,
  principalMint: sn,
  principalUi: n,
  remainingUi: n,
  principalUsd: nn,
  collateralUi: n,
  collateralUsd: nn,
  priceUsd: nn,
  termDays: n,
  apy: n,
  impliedLtv: nn,
  expiresAt: s,
  allowExtend: z.boolean(),
  status: z.enum(['priced', 'pending', 'error']),
  breakEvenApy: nn,
  edge: nn,
  maxLtv: nn,
  pd: nn,
  pdCalibrated: nn,
  pdRuthless: nn,
  expectedLoss: nn,
  expectedLossAnnual: nn,
  remainingPrincipalUsd: nn.describe('USD still takeable: principalUsd x remainingUi / principalUi'),
  expectedProfitUsd: nn.describe('remainingPrincipalUsd x edge x termDays / 365, in USD; break-even already covers expected loss and the hurdle. Null unless priced with a break-even'),
  expectedLossUsd: nn.describe('remainingPrincipalUsd x expectedLoss over the term, in USD. Null unless priced'),
  haircut: nn,
  haircutBasis: sn,
  verdict: VerdictSchema.nullable(),
  priceVerdict: PriceVerdictSchema.nullable(),
  riskFlags: z.array(RiskFlagSchema),
  live: LiveBriefSchema.nullable(),
  feeProfile: z.boolean().nullable(),
  feeProfileReason: sn,
  feeRates: LoanFeeRatesSchema.nullable(),
  reasons: strings,
  deepLink: s,
  copyTerms: sn,
  error: sn,
  priceDeviationPct: nn.optional().describe('Live only, returned page: max deviation % among Coingecko aggregated, best non-suspect pool and on-chain price'),
});

export const BookDataSchema = z.object({
  label: s,
  modelVersion: s,
  configHash: s,
  asOf: s,
  side: z.enum(['lend', 'borrow']),
  offersSource: DataSourceSchema,
  warnings: strings,
  counts: z.object({
    open: n,
    funded: n,
    fundingUnknown: n,
    scored: n,
    priced: n,
    pending: n,
    errors: n,
    filtered: n,
    skipped: z.record(s, n),
    verdicts: z.record(VerdictSchema, n),
    liveGates: z.object({ clean: n, partial: n, caution: n, block: n, unknown: n }).describe('Returned page only (liveGatesScope)'),
    liveGatesScope: z.literal('page').optional(),
    liveGatesRows: n.optional(),
    liveGatesBook: z
      .object({ clean: n, partial: n, caution: n, block: n, unknown: n })
      .optional()
      .describe('Every scored row, from live overlays already cached; rows without one are unknown'),
    feeProfile: n,
    priceDeviationFlags: n.optional(),
  }),
  priceCheckNote: sn.optional(),
  page: z.object({ offset: n, limit: n, total: n, nextOffset: nn, snapshotAt: s, stale: z.boolean().optional() }),
  rows: z.array(BookRowSchema),
  mints: z.record(
    s,
    z.object({
      symbol: sn,
      contextAsOf: sn,
      sigmaAnnual: nn,
      rugPerYear: nn,
      rugCohort: sn,
      hurdleApy: nn,
      jupLend: JupLendSchema.nullable(),
      live: LiveBriefSchema.extend({ exitLiquidityUsd: nn, lockedShare: nn, classHint: sn }).nullable(),
    })
  ),
  liveLabel: s,
  jupLendLabel: s,
  calibration: CalibrationSchema,
  provenance: z.array(ProvenanceSchema).optional().describe('Only with include=provenance'),
  attribution: AttributionSchema,
});

const TokenSchema = z.object({ symbol: sn, name: sn, decimals: nn, priceUsd: nn, priceSource: sn });

const HaircutSchema = z.looseObject({
  sizeUsd: n,
  haircut: n,
  basis: z.enum(['jupiter-no-rfq', 'jupiter-all-routers', 'reserve-cpmm-estimate', 'stablecoin']),
  worstCase: z.unknown(),
  noRfq: z.unknown(),
  allRouters: z.unknown(),
  provenance: z.array(ProvenanceSchema),
});

export const RateCardDataSchema = z.object({
  label: s,
  modelVersion: s,
  configHash: s,
  asOf: s,
  mint: s,
  token: TokenSchema,
  principalUsd: n,
  haircut: HaircutSchema,
  haircutByLtv: z.array(z.object({ ltv: n, collateralUsd: n, haircut: n })),
  hurdle: z.object({ apy: n, source: z.enum(['jupiter-lend-jlUSDC', 'config-fallback']), fetchedAt: sn }),
  rug: z.looseObject({ perYear: n, cohort: s, basis: s, reasons: strings }),
  sigmaAnnual: n,
  calibration: CalibrationSchema,
  terms: z.array(
    z.object({
      days: n,
      breakEvenApyByLtv: z.array(z.object({ ltv: n, breakEvenApy: nn })),
      maxLtvByApy: z.array(z.object({ apy: n, maxLtv: nn })),
      cells: z.array(z.looseObject({ ltv: n, apy: n })),
    })
  ),
  offerbook: z.array(
    z.object({
      days: n,
      offerbook: z.unknown().describe("Offerbook's live recommendation and Underwriter's reconstruction of its formula"),
      underwriterAtOfferbookTerms: z.object({ ltv: n, apy: n, breakEvenApy: nn, maxLtv: nn, pd: n, expectedLossAnnual: n }).nullable(),
    })
  ),
  jupLend: JupLendSchema.nullable(),
  live: z.looseObject({ gate: LiveGateSchema, label: s, asOf: s }).nullable(),
  notes: strings.readonly(),
  warnings: strings,
  provenance: z.array(ProvenanceSchema),
  attribution: AttributionSchema,
  priceCheck: PriceCheckSchema.nullable().optional(),
});

const RatingCheckSchema = z.enum(['owner', 'discriminator', 'pda', 'credential', 'schema', 'nonce', 'notExpired', 'signerAuthorized']);

export const RatingVerificationSchema = z.object({
  mint: s,
  address: s,
  cluster: s,
  valid: z.boolean(),
  checks: z.record(RatingCheckSchema, z.boolean()),
  trusted: z.object({ credential: s, schema: s, authority: s }),
  signer: sn,
  expiry: nn,
  rating: z
    .object({
      asof_unix: n,
      pd7_ppm: n,
      max_ltv7_bps: n,
      break_even_apy7_bps: n,
      pd30_ppm: n,
      max_ltv30_bps: n,
      break_even_apy30_bps: n,
      haircut_bps: n,
      ref_ltv_bps: n,
      calibrated: z.boolean(),
      config_sha256: s,
      inputs_sha256: s,
      model: s,
      break_even_apy7: nn,
      break_even_apy30: nn,
    })
    .nullable(),
  ratedAt: sn,
  ageSec: nn,
  stale: z.boolean().nullable(),
  explorer: s,
});

const ApyStats = z.looseObject({ estimate: n, lo: n, hi: n });

/** Summary keys are typed; per-cohort and per-loan rows stay open because the offline report owns their shape. */
export const LenderReturnsDataSchema = z.looseObject({
  version: s,
  label: s,
  exploratory: z.literal(true),
  preRegistered: z.literal(false),
  generatedAt: s,
  question: s,
  reproduction: z.looseObject({ reproduced: z.boolean(), rule: s, maxRelDeviation: n }),
  counts: z.looseObject({ headlineCreatedInWindow: n, excluded: z.record(s, n), analysed: n, defaults: n, byOutcome: z.record(s, n) }),
  headline: z.looseObject({
    basis: s,
    loans: n,
    defaults: n,
    borrowers: n,
    principalUsd: n,
    offeredApyPrincipalWeighted: n,
    breakEvenApyPrincipalWeighted: n,
    capped: z.looseObject({ realizedApyPrincipalWeighted: ApyStats, realizedApyMedian: ApyStats }),
  }),
  byCohort: z.array(z.looseObject({ key: s, n: n, defaults: n, borrowers: n, principalUsd: n })),
  byLtvBand: z.array(z.looseObject({ key: s, n: n })),
  byTerm: z.array(z.looseObject({ key: s, n: n })),
  loans: z
    .array(z.looseObject({ pubkey: s, borrower: s, lender: s, mint: sn, createdAt: s, expiredAt: s, outcome: s, days: n, principalUsd: n }))
    .optional()
    .describe('Only with ?view=full'),
});

const AssetSchema = z.object({ kind: z.enum(['None', 'Token', 'ClassicNft', 'ProgrammableNft', 'CoreNft']), mint: sn, tokenProgram: sn });

const OfferJsonSchema = z.object({
  pubkey: s,
  creator: s,
  side: z.enum(['lend', 'borrow']),
  status: z.enum(['Active', 'PartiallyFilled', 'Fulfilled', 'Cancelled']),
  open: z.boolean(),
  principal: AssetSchema,
  collateral: AssetSchema,
  principalAmount: s.describe('base units, decimal string'),
  remainingPrincipal: s,
  collateralAmount: s,
  remainingCollateral: s,
  apyBps: n,
  durationS: n,
  termDays: n,
  createdAt: s,
  expiredAt: s,
  updatedAt: s,
  minFillAmount: s,
  fillCounter: s,
  allowPartialFill: z.boolean(),
  allowExtend: z.boolean(),
  whitelistedTaker: sn,
  counteredOffer: sn,
  filter: z.object({ kind: z.enum(['NoFilter', 'Collection', 'FirstVerifiedCreator', 'CollectionWithAttribute']), key: sn }),
});

const part = <T extends z.ZodType>(data: T) =>
  z
    .object({ status: z.enum(['ok', 'pending', 'unavailable', 'not_applicable']), reason: sn, data: data.nullable() })
    .describe('data is null unless status is ok; reason then says why (pending sections fill in on a later request)');

export const OfferViewSchema = z.object({
  offerId: s,
  asOf: s,
  offer: OfferJsonSchema,
  offerSource: DataSourceSchema,
  collateral: z.object({ mint: sn, kind: s, symbol: sn }),
  sizing: part(
    z.object({
      principalMint: s,
      principalDecimals: n,
      collateralDecimals: n,
      principalUi: n,
      remainingPrincipalUi: n,
      collateralUi: n,
      principalPriceUsd: n,
      collateralPriceUsd: n,
      principalUsd: n,
      remainingPrincipalUsd: n,
      collateralUsd: n,
      impliedLtv: n,
    })
  ),
  pricing: part(
    z.object({
      modelDays: n,
      termDays: n,
      ltv: n,
      apy: n,
      principalUsd: n,
      collateralUsd: n,
      pd: n,
      pdCalibrated: nn,
      pdRuthless: n,
      expectedLoss: n,
      expectedLossAnnual: n,
      breakEvenApy: nn,
      maxLtv: nn,
      haircut: n,
      haircutBasis: s,
      verdict: VerdictSchema,
      priceVerdict: PriceVerdictSchema,
      edge: nn,
      riskFlags: z.array(RiskFlagSchema),
      reasons: strings,
      modelVersion: s,
      configHash: s,
      asOf: s,
      label: s,
      notes: strings,
      warnings: strings,
    })
  ),
  rateCard: part(RateCardDataSchema),
  live: part(LiveBriefSchema.extend({ label: s })),
  feeProfile: part(FeeTagSchema),
  jupLend: part(JupLendSchema),
  attestation: part(RatingVerificationSchema),
  similar: part(
    z.looseObject({ scope: z.enum(['mint', 'cohort', 'all']), n: n, defaults: n, defaultRate: nn, exploratory: z.literal(true) }).describe('Exploratory base rate from resolved loans like this offer (GET /backtest/similar)')
  ).optional(),
  links: z.object({ take: sn, takeReason: sn, newLendOffer: sn }),
  partial: z.boolean(),
  label: s,
  attribution: z.object({ lines: strings, url: s, onchainUrl: s, nonCoingecko: s }),
  provenance: z.array(ProvenanceSchema),
});

export const RESPONSES = {
  offer: { 200: ok200(OfferViewSchema, 'Offer, pricing at its terms, rate card, live gate, fee tag, Jupiter Lend benchmark and on-chain rating') },
  book: { 200: ok200(BookDataSchema, 'Scored open order book') },
  rateCard: { 200: ok200(RateCardDataSchema, 'Rate card for one collateral') },
  rating: { 200: ok200(RatingVerificationSchema, 'On-chain v2 rating re-derived and verified') },
  lenderReturns: { 200: ok200(LenderReturnsDataSchema, 'Exploratory ex-post lender returns') },
} as const;
