import { describe, expect, test } from 'bun:test';
import type { RatingVerification } from '../solana/attest.ts';
import { ACTION_ATTRIBUTION, attestedLine, collateralLabel, offerDescription, safeSymbol } from './actionText.ts';

const SOL = 'So11111111111111111111111111111111111111112';

const verified = (valid: boolean, stale = false): RatingVerification =>
  ({
    valid,
    stale,
    ageSec: stale ? 9 * 86_400 + 60 : 3600,
    cluster: 'devnet',
    rating: {
      asof_unix: 1_796_742_583,
      pd7_ppm: 12_309,
      max_ltv7_bps: 7823,
      break_even_apy7_bps: 489,
      break_even_apy7: 0.0489,
      pd30_ppm: 40_000,
      max_ltv30_bps: 6000,
      break_even_apy30_bps: 4_294_967_295,
      break_even_apy30: null,
      ref_ltv_bps: 5000,
    },
  }) as unknown as RatingVerification;

const base = { apyBps: 1200, days: 7, mint: SOL, symbol: 'SOL', attested: null, stale: false, estimate: null };

describe('action description', () => {
  test('shows symbol with a shortened mint, never the raw mint', () => {
    const d = offerDescription({ ...base, attested: attestedLine(verified(true), 7) });
    expect(d).toContain('SOL (So11...1112)');
    expect(d).not.toContain(SOL);
  });

  test('attested rating carries the Coingecko attribution', () => {
    const d = offerDescription({ ...base, attested: attestedLine(verified(true), 7) });
    expect(d).toContain('PD 1.23%, max LTV 78.23%, break-even APY 4.89%');
    expect(d).toContain('On-chain rating for this collateral, as published (reference loan, not this offer)');
    expect(d).toContain("This offer's live max LTV is priced at its own size and term and can differ.");
    expect(d).toContain('(rated 2026-12-08T15:09Z, attested and verified on Solana devnet)');
    expect(d).toContain(ACTION_ATTRIBUTION);
    expect(d).not.toMatch(/partner|endorse/i);
  });

  test('old but unexpired rating reads as stale with its rating date', () => {
    expect(attestedLine(verified(true, true), 7)).toContain('(stale, rated 2026-12-08T15:09Z, 9d old, still attested and verified on Solana devnet)');
  });

  test('30d term and no break-even sentinel', () => {
    expect(attestedLine(verified(true), 30)).toContain('30d rating at 50.00% LTV: PD 4.00%, max LTV 60.00%, break-even APY none up to the model max');
  });

  test('invalid attestation is not shown as attested', () => {
    expect(attestedLine(verified(false), 7)).toBeNull();
    expect(attestedLine(null, 7)).toBeNull();
  });

  test('fallback estimate is labelled and attributed', () => {
    const estimate = { kind: 'estimate' as const, days: 9, ltv: 0.5, pd: 0.031, maxLtv: 0.42, breakEvenApy: null, asOf: '2026-12-09T10:00:00.000Z' };
    const d = offerDescription({ ...base, stale: true, estimate });
    expect(d).toContain('stale or failed verification');
    expect(d).toContain('Live estimate, not attested: Underwriter 9d at 50.00% LTV: PD 3.10%, max LTV 42.00%, break-even APY none up to the model max');
    expect(d).toContain(ACTION_ATTRIBUTION);
  });

  test('no numbers shown means no attribution', () => {
    const d = offerDescription({ ...base, estimate: { kind: 'unavailable', reason: 'A live estimate is not available right now; try again later.' } });
    expect(d).toContain('No on-chain rating is attested');
    expect(d).not.toContain('Coingecko');
    expect(offerDescription({ ...base, mint: null })).toContain('does not rate');
  });

  test('creator-chosen symbols are sanitized', () => {
    expect(safeSymbol('<b>WIF</b>\n')).toBe('bWIFb');
    expect(safeSymbol('  ')).toBeNull();
    expect(collateralLabel(SOL, null)).toBe('So11...1112');
    expect(safeSymbol('A'.repeat(40))).toHaveLength(16);
  });

  test('unreachable RPC never reads as "no rating"', () => {
    const d = offerDescription({ apyBps: 1000, days: 7, mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', symbol: 'BONK', attested: null, stale: false, unreachable: true, cluster: 'devnet', estimate: null });
    expect(d).toContain('Could not reach Solana devnet to verify the rating.');
    expect(d).not.toContain('No on-chain rating');
  });
});
