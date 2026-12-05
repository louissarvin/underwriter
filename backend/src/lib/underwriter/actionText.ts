import type { RatingVerification } from '../solana/attest.ts';

// Exact strings from brand.coingecko.com/resources/attribution-guide; no partnership or endorsement wording
export const ACTION_ATTRIBUTION = 'Rating inputs: Data provided by Coingecko. On-chain data provided by GeckoTerminal.';

export const pct = (bps: number): string => `${(bps / 100).toFixed(2)}%`;
const ppmPct = (ppm: number): string => `${(ppm / 10_000).toFixed(2)}%`;
const decPct = (x: number): string => `${(x * 100).toFixed(2)}%`;
const isoMinute = (unix: number): string => `${new Date(unix * 1000).toISOString().slice(0, 16)}Z`;

/** Token symbols are chosen by the token creator, so keep a short, plain subset. */
export const safeSymbol = (s: string | null | undefined): string | null => {
  const clean = (s ?? '').replace(/[^\p{L}\p{N}$._-]/gu, '').slice(0, 16);
  return clean.length > 0 ? clean : null;
};

export const shortMint = (mint: string): string => `${mint.slice(0, 4)}...${mint.slice(-4)}`;

export const collateralLabel = (mint: string, symbol: string | null): string => {
  const sym = safeSymbol(symbol);
  return sym ? `${sym} (${shortMint(mint)})` : shortMint(mint);
};

/** Attested line for the term closest to the offer's duration; null unless the attestation verified. */
export const attestedLine = (v: RatingVerification | null, offerDays: number): string | null => {
  if (!v?.valid || !v.rating) return null;
  const r = v.rating;
  const t =
    offerDays <= 14
      ? { d: 7, pd: r.pd7_ppm, ltv: r.max_ltv7_bps, be: r.break_even_apy7_bps, beN: r.break_even_apy7 }
      : { d: 30, pd: r.pd30_ppm, ltv: r.max_ltv30_bps, be: r.break_even_apy30_bps, beN: r.break_even_apy30 };
  const be = t.beN === null ? 'none up to the model max' : pct(t.be);
  const rated = `rated ${isoMinute(r.asof_unix)}`;
  // Batch TTLs can outlive the 48h freshness window, so old ratings must read as old
  const age = v.stale ? `stale, ${rated}, ${Math.floor((v.ageSec ?? 0) / 86_400)}d old, still attested and verified` : `${rated}, attested and verified`;
  // The attested figure is per collateral at the reference loan, so say plainly it is not this offer's live max LTV
  return `On-chain rating for this collateral, as published (reference loan, not this offer): Underwriter ${t.d}d rating at ${pct(r.ref_ltv_bps)} LTV: PD ${ppmPct(t.pd)}, max LTV ${pct(t.ltv)}, break-even APY ${be} (${age} on Solana ${v.cluster}). This offer's live max LTV is priced at its own size and term and can differ.`;
};

export type LiveEstimate =
  | { kind: 'estimate'; days: number; ltv: number; pd: number; maxLtv: number | null; breakEvenApy: number | null; asOf: string }
  | { kind: 'unavailable'; reason: string };

export const estimateLine = (e: LiveEstimate): string => {
  if (e.kind === 'unavailable') return e.reason;
  const be = e.breakEvenApy === null ? 'none up to the model max' : decPct(e.breakEvenApy);
  const maxLtv = e.maxLtv === null ? 'none' : decPct(e.maxLtv);
  return `Live estimate, not attested: Underwriter ${e.days}d at ${decPct(e.ltv)} LTV: PD ${decPct(e.pd)}, max LTV ${maxLtv}, break-even APY ${be} (as of ${e.asOf.slice(0, 16)}Z).`;
};

export interface OfferDescriptionInput {
  apyBps: number;
  days: number;
  mint: string | null;
  symbol: string | null;
  attested: string | null;
  /** An attestation exists but is expired, rotated out or malformed. */
  stale: boolean;
  /** The SAS RPC could not be reached, so whether a rating exists is unknown. */
  unreachable?: boolean;
  /** Cluster named in the unreachable message. */
  cluster?: string;
  estimate: LiveEstimate | null;
}

export const unreachableLine = (cluster = 'devnet'): string => `Could not reach Solana ${cluster} to verify the rating.`;

export const offerDescription = (i: OfferDescriptionInput): string => {
  const head = `Offer: ${pct(i.apyBps)} APY for ${i.days}d`;
  if (!i.mint) return `${head} against NFT or filtered collateral, which Underwriter does not rate.`;
  const parts = [`${head} against ${collateralLabel(i.mint, i.symbol)} collateral.`];
  if (i.attested) parts.push(i.attested);
  else {
    parts.push(
      i.unreachable
        ? unreachableLine(i.cluster)
        : i.stale
          ? 'The on-chain rating for this collateral is stale or failed verification.'
          : 'No on-chain rating is attested for this collateral yet.'
    );
    if (i.estimate) parts.push(estimateLine(i.estimate));
  }
  // Attribute only when Coingecko-derived numbers are shown
  if (i.attested || i.estimate?.kind === 'estimate') parts.push(ACTION_ATTRIBUTION);
  parts.push('Informational only, not financial advice.');
  return parts.join(' ');
};
