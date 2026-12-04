import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fixturePath } from '../coingecko/fixtures.ts';
import { cacheKey, canonicalJson, sha256Hex } from '../coingecko/cache.ts';
import { decodeLoan } from './layout.ts';
import {
  apiOutcomesSchema,
  findApiCut,
  LAG_SCAN_SEC,
  OUTCOMES_PATH,
  reconcileOutcomes,
  type ApiOutcomesResult,
  type BucketName,
  type OurOutcomes,
  type RecentLoan,
} from './reconcile.ts';
import { decodeSnapshot, SNAPSHOT_PATH } from './snapshot.ts';

const fx = JSON.parse(readFileSync(fixturePath('offerbook', cacheKey('offerbook', OUTCOMES_PATH, {})), 'utf8'));
const apiBody = apiOutcomesSchema.parse(fx.body);
const api = (over: Partial<ApiOutcomesResult> = {}): ApiOutcomesResult => ({
  outcomes: apiBody,
  fetchedAt: fx.fetchedAt,
  from: 'fixture',
  provenance: { source: 'offerbook', endpoint: `https://api.offerbook.jup.ag/api/v1${OUTCOMES_PATH}`, params: {}, sha256: fx.sha256, fetchedAt: fx.fetchedAt },
  ...over,
});

const bucketOf = (outcome: string): BucketName =>
  outcome === 'defaulted_claimed' ? 'defaulted' : outcome === 'repaid' ? 'repaid' : 'active';

/** Same aggregation as getOurOutcomes, computed from the snapshot bytes instead of Postgres. */
const oursFromSnapshot = (): OurOutcomes => {
  const snap = decodeSnapshot(readFileSync(SNAPSHOT_PATH));
  const b = { repaid: { count: 0, principalUsd: 0, unvaluedCount: 0 }, defaulted: { count: 0, principalUsd: 0, unvaluedCount: 0 }, active: { count: 0, principalUsd: 0, unvaluedCount: 0 } };
  const recent: RecentLoan[] = [];
  for (const a of snap.accounts.Loan) {
    const l = decodeLoan(a.pubkey, a.data, snap.asOfSec);
    const k = bucketOf(l.outcome);
    b[k].count++;
    b[k].principalUsd += Number(l.principalAmount) / 1e6;
    if (Math.max(l.createdAt, l.updatedAt) > snap.asOfSec - LAG_SCAN_SEC) recent.push({ bucket: k, createdSec: l.createdAt, updatedSec: l.updatedAt });
  }
  return { asOf: new Date(snap.asOfSec * 1000).toISOString(), ...b, recent };
};

describe('recorded /metrics/outcomes fixture', () => {
  test('matches the spec schema and its recorded sha256', () => {
    expect(sha256Hex(canonicalJson(fx.body))).toBe(fx.sha256);
    expect(apiBody.terms.length).toBeGreaterThan(0);
    expect(apiBody.defaulted.count).toBe(650);
  });
});

describe('findApiCut', () => {
  const ours = { repaid: 10, defaulted: 2, active: 5 };
  const recent: RecentLoan[] = [
    { bucket: 'active', createdSec: 1_000, updatedSec: 1_000 },
    { bucket: 'repaid', createdSec: 100, updatedSec: 900 },
  ];

  test('no lag needed when counts already match', () => {
    expect(findApiCut(ours, ours, recent, 1_200)).toMatchObject({ lagMinutes: 0, createdAfter: 0, settledAfter: 0 });
  });

  test('rolls back new loans and moves later settlements back to active', () => {
    expect(findApiCut(ours, { repaid: 9, defaulted: 2, active: 5 }, recent, 1_200)).toEqual({
      effectiveAt: new Date(899 * 1000).toISOString(),
      lagMinutes: 5,
      createdAfter: 1,
      settledAfter: 1,
    });
  });

  test('null when no cut reproduces the API', () => {
    expect(findApiCut(ours, { repaid: 10, defaulted: 3, active: 5 }, recent, 1_200)).toBeNull();
  });
});

describe('reconcileOutcomes on the committed snapshot and fixture', () => {
  const r = reconcileOutcomes(oursFromSnapshot(), api());

  test('the API equals our chain view 40 minutes earlier: indexer lag, not a data error', () => {
    expect(r.totals).toMatchObject({ ours: 7337, api: 7334, diff: 3, status: 'timing' });
    expect(r.apiCut).toEqual({ effectiveAt: '2026-12-08T16:06:59.000Z', lagMinutes: 40, createdAfter: 3, settledAfter: 2 });
    expect(r.buckets.map((b) => [b.bucket, b.diff.count, b.status])).toEqual([
      ['repaid', 2, 'timing'],
      ['defaulted', 0, 'match'],
      ['active', 1, 'timing'],
    ]);
    expect(r.buckets[2]!.explanation).toContain('3 loans opened after it, less 2 settled after it');
  });

  test('principal weighted default rates agree to 1e-5', () => {
    expect(Math.abs(r.defaultRate.diff!)).toBeLessThan(1e-5);
    expect(r.defaultRate.oursCountBased!).toBeGreaterThan(r.defaultRate.oursUsdWeighted!);
  });

  test('carries provenance for the API side', () => {
    expect(r.provenance.sha256).toBe(fx.sha256);
    expect(r.asOf.apiFrom).toBe('fixture');
  });
});

describe('reconcileOutcomes edge cases', () => {
  const base: OurOutcomes = {
    asOf: '2026-12-08T12:00:00.000Z',
    repaid: { count: apiBody.repaid.count, principalUsd: apiBody.repaid.principalUsd, unvaluedCount: 0 },
    defaulted: { count: apiBody.defaulted.count, principalUsd: apiBody.defaulted.principalUsd, unvaluedCount: 0 },
    active: { count: apiBody.active.count, principalUsd: apiBody.active.principalUsd, unvaluedCount: 0 },
    recent: [],
  };

  test('identical counts are a match with no cut', () => {
    const r = reconcileOutcomes(base, api());
    expect(r.totals.status).toBe('match');
    expect(r.apiCut).toBeNull();
    expect(r.buckets.every((b) => b.status === 'match')).toBe(true);
  });

  test('an API read well after our snapshot explains extra API loans as timing', () => {
    const behind = { ...base, active: { ...base.active, count: base.active.count - 4 } };
    const r = reconcileOutcomes(behind, api({ fetchedAt: '2026-12-08T13:00:00.000Z' }));
    expect(r.asOf).toMatchObject({ newer: 'api', gapMinutes: 60 });
    expect(r.totals.status).toBe('timing');
  });

  test('a gap no lag explains is flagged, not hidden', () => {
    const off = { ...base, defaulted: { ...base.defaulted, count: base.defaulted.count + 5 } };
    const r = reconcileOutcomes(off, api({ fetchedAt: base.asOf }));
    expect(r.totals.status).toBe('unexplained');
    expect(r.buckets.find((b) => b.bucket === 'defaulted')!.status).toBe('unexplained');
  });
});
