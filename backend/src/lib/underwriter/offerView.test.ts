import { describe, expect, test } from 'bun:test';
import { OfferViewSchema } from '../../config/responseSchemas.ts';
import { decodeOffer } from '../offerbook/layout.ts';
import { snapshotSource } from '../offerbook/offerSource.ts';
import { replaySnapshot } from '../offerbook/snapshot.ts';
import { USDC_MINT } from '../../utils/solanaUtils.ts';
import type { PriceCollateralResult, RateCardResult } from './engine.ts';
import { buildOfferView, OFFER_VIEW_TIMEOUTS, type OfferView, type OfferViewDeps } from './offerView.ts';

const snap = replaySnapshot();
const pick = snap.accounts.Offer.map((a) => decodeOffer(a.pubkey, a.data)).find(
  (o) => o.side === 'Principal' && o.collateral.kind === 'Token' && o.principal.mint === USDC_MINT && o.collateralAmount > 0n && o.principalAmount > 0n
);
if (!pick) throw new Error('snapshot has no USDC lend offer with token collateral');
const offer = pick;
const mint = offer.collateral.mint as string;
const cDec = snap.mintDecimals.get(mint) as number;
// Collateral price that puts the offer at 50% LTV
const collateralPrice = Number(offer.principalAmount) / 1e6 / (0.5 * (Number(offer.collateralAmount) / 10 ** cDec));
const prov = { source: 'coingecko' as const, endpoint: 'https://pro-api.coingecko.com/api/v3/onchain/simple/networks/solana/token_price/x', params: {}, sha256: 'a'.repeat(64), fetchedAt: '2026-12-08T00:00:00.000Z' };

const priced = (over: Partial<PriceCollateralResult> = {}): PriceCollateralResult =>
  ({
    label: 'model',
    modelVersion: 'uw-v1.1',
    configHash: 'c'.repeat(64),
    asOf: '2026-12-08T16:00:00.000Z',
    inputs: { days: 7, ltv: 0.5, apy: 0.3, apyAssumed: false, apyBasis: 'requested', ltvAssumed: false, principalUsd: 100, principalAssumed: false, collateralUsd: 200 },
    pd: 0.02,
    pdCalibrated: null,
    pdRuthless: 0.03,
    expectedLoss: 0.004,
    expectedLossAnnual: 0.2,
    breakEvenApy: 0.25,
    maxLtv: 0.6,
    haircut: { haircut: 0.02, basis: 'jupiter-no-rfq' },
    live: null,
    notes: [],
    warnings: [],
    provenance: [prov],
    ...over,
  }) as unknown as PriceCollateralResult;

const card = { token: { symbol: 'TKN' }, provenance: [prov] } as unknown as RateCardResult;

const fast = { ...OFFER_VIEW_TIMEOUTS, decimals: 50, prices: 50, pricing: 50, rateCard: 50, live: 50, attestation: 50, fees: 50, jupLend: 50 };
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

const baseDeps = (over: Partial<OfferViewDeps> = {}): OfferViewDeps => ({
  readOffer: async () => ({ kind: 'found', offer, source: { source: 'rpc', asOf: '2026-12-09T00:00:00.000Z', fallback: false, reason: null } }),
  admit: async () => null,
  decimals: async (mints) => new Map(mints.map((m) => [m, m === mint ? cDec : 6])),
  prices: async () => ({ prices: { [mint]: { priceUsd: collateralPrice, totalReserveUsd: null, volume24hUsd: null } }, provenance: [prov] }),
  priceCollateral: async () => priced(),
  bookAnchor: () => undefined,
  similar: async () => null,
  rateCard: async () => card,
  liveRisk: async () => ({ gate: 'clean', reasons: [], errors: [], provenance: [] }) as never,
  verify: async () => null,
  fees: async () => ({ info: new Map(), config: { originationFeeBps: 0, repayFeeBps: 1000, liquidationFeeBps: 10 } }) as never,
  jupLend: async () => ({ byMint: { [mint]: null }, provenance: null, error: null }),
  timeouts: fast,
  ...over,
});

const view = async (over: Partial<OfferViewDeps> = {}): Promise<OfferView> => {
  const r = await buildOfferView(offer.pubkey, { userId: null }, baseDeps(over));
  if (r.kind !== 'ok') throw new Error(`expected ok, got ${r.kind}`);
  return r.view;
};

/** Every section either has data or a reason; never data null with no reason, never a stand-in 0. */
const assertHonest = (v: OfferView): void => {
  for (const k of ['sizing', 'pricing', 'rateCard', 'live', 'feeProfile', 'jupLend', 'attestation'] as const) {
    const p = v[k];
    if (p.status === 'ok') expect(p.data).not.toBeNull();
    else {
      expect(p.data).toBeNull();
      expect(typeof p.reason).toBe('string');
    }
  }
};

describe('buildOfferView', () => {
  test('happy path: all sections ok, verdict from the engine numbers, schema-valid', async () => {
    const v = await view();
    expect(v.sizing.status).toBe('ok');
    expect(v.sizing.data?.impliedLtv).toBeCloseTo(0.5, 6);
    expect(v.pricing.status).toBe('ok');
    expect(v.pricing.data?.breakEvenApy).toBe(0.25);
    expect(v.pricing.data?.verdict).toBeDefined();
    expect(v.rateCard.status).toBe('ok');
    expect(v.live.data?.gate).toBe('clean');
    expect(v.jupLend).toEqual({ status: 'not_applicable', reason: 'No Jupiter Lend USDC vault for this collateral', data: null });
    expect(v.attestation.status).toBe('not_applicable');
    expect(v.attribution.lines).toEqual(['Data provided by Coingecko', 'On-chain data provided by GeckoTerminal']);
    // The fake rate card is partial; its schema is checked against RateCardResult at compile time
    const parsed = OfferViewSchema.safeParse(JSON.parse(JSON.stringify({ ...v, rateCard: { status: 'pending', reason: 'x', data: null } })));
    expect(parsed.error?.issues ?? []).toEqual([]);
    // Snapshot offers expire on the wall clock, so the take link follows the open flag
    if (v.offer.open) expect(String(v.links.take)).toContain(offer.pubkey);
    else {
      expect(v.links.take).toBeNull();
      expect(String(v.links.takeReason)).toContain('not open');
    }
    assertHonest(v);
  });

  test('price feed down: sizing and pricing are null with reasons, never 0', async () => {
    const v = await view({ prices: async () => Promise.reject(new Error('Coingecko 503')) });
    expect(v.sizing).toMatchObject({ status: 'unavailable', data: null });
    expect(v.pricing.data).toBeNull();
    expect(v.pricing.reason).toContain('Needs sizing');
    expect(v.partial).toBe(true);
    expect(JSON.stringify(v.pricing)).not.toContain('"pd":0');
    assertHonest(v);
  });

  test('missing collateral price is unavailable, not priced at 0', async () => {
    const v = await view({ prices: async () => ({ prices: { [mint]: { priceUsd: null, totalReserveUsd: null, volume24hUsd: null } }, provenance: [] }) });
    expect(v.sizing).toEqual({ status: 'unavailable', reason: 'No live price for the collateral', data: null });
    assertHonest(v);
  });

  test('slow engine: pricing and rate card are pending, other sections still answer', async () => {
    const v = await view({ priceCollateral: never, rateCard: never, liveRisk: never });
    expect(v.pricing.status).toBe('pending');
    expect(v.rateCard.status).toBe('pending');
    expect(v.live.status).toBe('pending');
    expect(v.feeProfile.status).toBe('ok');
    expect(v.partial).toBe(true);
    assertHonest(v);
  });

  test('chain and Jupiter failures become unavailable sections, not a failed call', async () => {
    const v = await view({
      verify: async () => Promise.reject(new Error('devnet down')),
      jupLend: async () => ({ byMint: { [mint]: null }, provenance: null, error: 'jupiter lend vaults: 503' }),
      fees: async () => null,
    });
    expect(v.attestation.status).toBe('unavailable');
    expect(v.jupLend.status).toBe('unavailable');
    expect(v.feeProfile).toEqual({ status: 'unavailable', reason: 'Fee profiles could not be read', data: null });
    expect(v.pricing.status).toBe('ok');
    assertHonest(v);
  });

  test('cold guard denial: no credit-spending call is made', async () => {
    let spent = 0;
    const count = async () => {
      spent++;
      throw new Error('must not be called');
    };
    const v = await view({
      admit: async () => ({ status: 429, code: 'COLD_BUDGET_EXHAUSTED', message: 'Hourly budget used up' }),
      prices: count,
      priceCollateral: count,
      rateCard: count,
      liveRisk: count,
    });
    expect(spent).toBe(0);
    expect(v.pricing.reason).toContain('Hourly budget used up');
    assertHonest(v);
  });

  test('snapshot-sourced offers keep their label', async () => {
    const source = snapshotSource(snap, true);
    const v = await view({ readOffer: async () => ({ kind: 'found', offer, source }) });
    expect(v.offerSource).toEqual(source);
  });

  test('read failures map to not_offer and unavailable', async () => {
    expect((await buildOfferView(offer.pubkey, { userId: null }, baseDeps({ readOffer: async () => ({ kind: 'not_offer', source: snapshotSource(snap, false) }) }))).kind).toBe('not_offer');
    const r = await buildOfferView(offer.pubkey, { userId: null }, baseDeps({ readOffer: async () => ({ kind: 'unavailable', reason: 'x' }) }));
    expect(r).toEqual({ kind: 'unavailable', reason: 'x' });
  });
});

test('an offer is priced on the book curve anchor for its mint, so /offer and /book read one haircut curve', async () => {
  const seen: (number | undefined)[] = [];
  const routers: (boolean | undefined)[] = [];
  await buildOfferView(offer.pubkey, { userId: null }, baseDeps({ bookAnchor: (m) => (m === mint ? 4096 : undefined), priceCollateral: async (i) => (seen.push(i.anchorUsd), routers.push(i.allRouters), priced()) }));
  expect(seen).toEqual([4096]);
  expect(routers).toEqual([false]);
});

test('similar: asks for the base rate at the implied LTV, term and APY; missing report and sizing are labelled', async () => {
  const seen: { ltv: number; days: number; apy?: number }[] = [];
  const r = await buildOfferView(offer.pubkey, { userId: null }, baseDeps({ similar: async (q) => (seen.push(q), { scope: 'mint', n: 40 } as never) }));
  expect(r.kind).toBe('ok');
  if (r.kind !== 'ok') return;
  expect(r.view.similar.status).toBe('ok');
  expect(seen.length).toBe(1);
  expect(seen[0].ltv).toBeCloseTo(r.view.sizing.data?.impliedLtv as number, 9);
  expect(seen[0].days).toBe(r.view.offer.termDays);
  expect(seen[0].apy).toBeCloseTo(r.view.offer.apyBps / 10_000, 9);
  // Not counted in partial
  const none = await buildOfferView(offer.pubkey, { userId: null }, baseDeps({ similar: async () => null }));
  if (none.kind === 'ok') {
    expect(none.view.similar).toMatchObject({ status: 'unavailable', reason: 'Loan history report not available' });
  }
});
