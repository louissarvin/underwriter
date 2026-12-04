/**
 * Reconciles our chain-decoded loan outcomes with Offerbook's self-published GET /metrics/outcomes.
 * The chain decode stays the source of truth; the API is a cross-check, not linked from docs.jup.ag.
 */
import { z } from 'zod';
import { Prisma } from '../../../prisma/generated/client.js';
import { cached, SOURCE_BASE } from '../coingecko/cache.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { HttpError } from '../jupiter/client.ts';
import { prismaQuery } from '../prisma.ts';
import { STABLE_MINTS } from './stats.ts';
import { readOfferbookAsOf } from './sync.ts';

export const OUTCOMES_PATH = '/metrics/outcomes';
// Outcomes move only when loans settle; 10 min keeps the panel fresh without hammering a keyless API.
export const OUTCOMES_TTL_SEC = 10 * 60;

const bucket = z.object({ count: z.number().int().nonnegative(), principalUsd: z.number().finite() });
const optNum = z.number().finite().nullish();

export const apiOutcomesSchema = z.object({
  repaid: bucket,
  defaulted: bucket,
  active: bucket,
  defaultRate: optNum,
  lossAdjustedApy: optNum,
  interestEarnedUsd: z.number().finite(),
  defaultLossUsd: z.number().finite(),
  defaultSurplusUsd: z.number().finite(),
  unvaluedDefaultCount: z.number().int().nonnegative(),
  repaidEarlyShare: optNum,
  extendedShare: optNum,
  medianRecovery: optNum,
  terms: z.array(
    z.object({
      term: z.string(),
      loanCount: z.number().int().nonnegative(),
      medianApyBps: z.number(),
      p25ApyBps: z.number(),
      p75ApyBps: z.number(),
      defaultRate: optNum,
    })
  ),
});

export type ApiOutcomes = z.infer<typeof apiOutcomesSchema>;

export const fetchOutcomesLive = async (): Promise<unknown> => {
  const url = `${SOURCE_BASE.offerbook}${OUTCOMES_PATH}`;
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new HttpError(res.status, url, (await res.text()).slice(0, 200));
  return res.json();
};

export interface ApiOutcomesResult {
  outcomes: ApiOutcomes;
  fetchedAt: string;
  from: 'memory' | 'db' | 'fixture' | 'live';
  provenance: Provenance;
}

/** Cached through ApiCache (source 'offerbook'); FIXTURES=1 serves the recorded fixture. */
export const getApiOutcomes = async (): Promise<ApiOutcomesResult> => {
  const r = await cached<unknown>('offerbook', OUTCOMES_PATH, {}, OUTCOMES_TTL_SEC, fetchOutcomesLive);
  const parsed = apiOutcomesSchema.safeParse(r.body);
  if (!parsed.success) throw new Error(`offerbook ${OUTCOMES_PATH}: unexpected response shape`);
  return { outcomes: parsed.data, fetchedAt: r.fetchedAt, from: r.from, provenance: r.provenance };
};

export type BucketName = 'repaid' | 'defaulted' | 'active';
const BUCKETS: readonly BucketName[] = ['repaid', 'defaulted', 'active'];

export interface OurBucket {
  count: number;
  /** USDC/USDT principal at 1 USD; other principal mints are counted but not valued. */
  principalUsd: number;
  unvaluedCount: number;
}

/** A loan created or settled shortly before our snapshot: the candidates for API indexer lag. */
export interface RecentLoan {
  bucket: BucketName;
  createdSec: number;
  /** For repaid/defaulted loans this is the settle time: terminal accounts are never written again. */
  updatedSec: number;
}

export interface OurOutcomes {
  asOf: string;
  repaid: OurBucket;
  defaulted: OurBucket;
  active: OurBucket;
  recent: RecentLoan[];
}

export type DiffStatus = 'match' | 'timing' | 'unexplained';

export interface BucketDiff {
  bucket: BucketName;
  ours: OurBucket;
  api: { count: number; principalUsd: number };
  diff: { count: number; principalUsd: number; principalPct: number | null };
  status: DiffStatus;
  explanation: string;
}

export interface ApiCut {
  /** Latest time at which our loans, rolled back, give exactly the API's three counts. */
  effectiveAt: string;
  lagMinutes: number;
  createdAfter: number;
  settledAfter: number;
}

export interface Reconciliation {
  asOf: { ours: string; api: string; apiFrom: ApiOutcomesResult['from']; gapMinutes: number; newer: 'ours' | 'api' | 'same' };
  mapping: Record<BucketName, string>;
  buckets: BucketDiff[];
  totals: { ours: number; api: number; diff: number; status: DiffStatus; explanation: string };
  apiCut: ApiCut | null;
  defaultRate: {
    oursUsdWeighted: number | null;
    oursCountBased: number | null;
    apiUsdWeighted: number | null;
    diff: number | null;
    explanation: string;
  };
  notes: string[];
  provenance: Provenance;
}

const MAPPING: Record<BucketName, string> = {
  repaid: 'ObLoan.outcome = repaid (on-chain status Repaid)',
  defaulted: 'ObLoan.outcome = defaulted_claimed (on-chain status Defaulted, lender claimed)',
  active: 'ObLoan.outcome in (active, overdue_unclaimed): the API counts every on-chain Active loan, overdue or not',
};

/** How far back we look for loans the API indexer may not have seen yet. */
export const LAG_SCAN_SEC = 6 * 3600;

const round = (v: number, dp: number): number => Number(v.toFixed(dp));
const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);
const signed = (n: number): string => (n > 0 ? `+${n}` : `${n}`);

type Counts = Record<BucketName, number>;

/** Our counts as they were at cutSec: later loans removed, later settlements put back to active. */
export const countsAt = (ours: Counts, recent: RecentLoan[], cutSec: number): Counts & { createdAfter: number; settledAfter: number } => {
  const c = { ...ours, createdAfter: 0, settledAfter: 0 };
  for (const l of recent) {
    if (l.createdSec > cutSec) {
      c[l.bucket]--;
      c.createdAfter++;
    } else if (l.bucket !== 'active' && l.updatedSec > cutSec) {
      c[l.bucket]--;
      c.active++;
      c.settledAfter++;
    }
  }
  return c;
};

/** Smallest lag that reproduces the API counts exactly; null when no cut in the scan window does. */
export const findApiCut = (ours: Counts, api: Counts, recent: RecentLoan[], asOfSec: number): ApiCut | null => {
  const cuts = [...new Set([asOfSec, ...recent.flatMap((l) => [l.createdSec - 1, l.updatedSec - 1])])]
    .filter((t) => t <= asOfSec && t >= asOfSec - LAG_SCAN_SEC)
    .sort((a, b) => b - a);
  for (const cut of cuts) {
    const c = countsAt(ours, recent, cut);
    if (BUCKETS.every((b) => c[b] === api[b])) {
      return {
        effectiveAt: new Date(cut * 1000).toISOString(),
        lagMinutes: Math.round((asOfSec - cut) / 60),
        createdAfter: c.createdAfter,
        settledAfter: c.settledAfter,
      };
    }
  }
  return null;
};

/** Pure comparison so the rules are testable without a DB or network. */
export const reconcileOutcomes = (ours: OurOutcomes, api: ApiOutcomesResult): Reconciliation => {
  const oursMs = Date.parse(ours.asOf);
  const apiMs = Date.parse(api.fetchedAt);
  const gapMinutes = Math.round(Math.abs(oursMs - apiMs) / 60_000);
  const newer = gapMinutes === 0 ? 'same' : oursMs > apiMs ? 'ours' : 'api';

  const oursCounts: Counts = { repaid: ours.repaid.count, defaulted: ours.defaulted.count, active: ours.active.count };
  const apiCounts: Counts = { repaid: api.outcomes.repaid.count, defaulted: api.outcomes.defaulted.count, active: api.outcomes.active.count };
  const allMatch = BUCKETS.every((b) => oursCounts[b] === apiCounts[b]);
  const cut = allMatch ? null : findApiCut(oursCounts, apiCounts, ours.recent, Math.floor(oursMs / 1000));
  // When the API read is clearly later, extra API loans are simply newer than our snapshot.
  const apiAhead = newer === 'api' && gapMinutes > 0;

  const buckets: BucketDiff[] = BUCKETS.map((name) => {
    const o = ours[name];
    const a = api.outcomes[name];
    const dUsd = o.principalUsd - a.principalUsd;
    const pct = a.principalUsd > 0 ? (dUsd / a.principalUsd) * 100 : null;
    const dCount = o.count - a.count;
    let status: DiffStatus;
    let explanation: string;
    if (dCount === 0) {
      status = 'match';
      explanation = 'Counts match.';
    } else if (cut) {
      status = 'timing';
      const cutSec = Math.floor(Date.parse(cut.effectiveAt) / 1000);
      const created = ours.recent.filter((l) => l.bucket === name && l.createdSec > cutSec).length;
      const settled = ours.recent.filter((l) => l.createdSec <= cutSec && l.bucket !== 'active' && l.updatedSec > cutSec && (name === 'active' || l.bucket === name)).length;
      const why =
        name === 'active'
          ? `${created} loans opened after it, less ${settled} settled after it that the API still counts as active`
          : `${created} opened and ${settled} settled after it`;
      explanation = `${signed(dCount)} ${name}: the API view equals ours as of ${cut.effectiveAt} (${cut.lagMinutes} min indexer lag): ${why}.`;
    } else if (apiAhead) {
      status = 'timing';
      explanation = `${signed(dCount)} ${name}: the API read is ${gapMinutes} min newer than our snapshot, so loans created or settled since are only in the API. Re-sync to confirm.`;
    } else {
      status = 'unexplained';
      explanation = `${signed(dCount)} ${name}: no single API lag within ${LAG_SCAN_SEC / 3600} h reproduces the API counts from our loan timestamps.`;
    }
    return {
      bucket: name,
      ours: { ...o, principalUsd: round(o.principalUsd, 2) },
      api: { count: a.count, principalUsd: round(a.principalUsd, 2) },
      diff: { count: dCount, principalUsd: round(dUsd, 2), principalPct: pct === null ? null : round(pct, 4) },
      status,
      explanation,
    };
  });

  const oursTotal = BUCKETS.reduce((s, b) => s + oursCounts[b], 0);
  const apiTotal = BUCKETS.reduce((s, b) => s + apiCounts[b], 0);
  const dTotal = oursTotal - apiTotal;
  const totals =
    dTotal === 0 && allMatch
      ? { status: 'match' as const, explanation: 'Same loans in every bucket.' }
      : cut
        ? {
            status: 'timing' as const,
            explanation: `All three API counts are reproduced exactly by rolling our loans back to ${cut.effectiveAt}: ${cut.createdAfter} loans created and ${cut.settledAfter} settled after that time.`,
          }
        : apiAhead
          ? { status: 'timing' as const, explanation: `The API read is ${gapMinutes} min newer than our snapshot.` }
          : { status: 'unexplained' as const, explanation: 'Counts differ in a way no indexer lag explains. Loan accounts are never closed, so check the API indexer.' };

  const oursRate = ratio(ours.defaulted.principalUsd, ours.repaid.principalUsd + ours.defaulted.principalUsd);
  const apiRate = api.outcomes.defaultRate ?? null;
  const rateDiff = oursRate !== null && apiRate !== null ? oursRate - apiRate : null;

  return {
    asOf: { ours: ours.asOf, api: api.fetchedAt, apiFrom: api.from, gapMinutes, newer },
    mapping: MAPPING,
    buckets,
    totals: { ours: oursTotal, api: apiTotal, diff: dTotal, ...totals },
    apiCut: cut,
    defaultRate: {
      oursUsdWeighted: oursRate === null ? null : round(oursRate, 6),
      oursCountBased: ((r) => (r === null ? null : round(r, 6)))(ratio(ours.defaulted.count, ours.repaid.count + ours.defaulted.count)),
      apiUsdWeighted: apiRate === null ? null : round(apiRate, 6),
      diff: rateDiff === null ? null : round(rateDiff, 6),
      explanation:
        'Both sides weight by principal: defaulted over ended (repaid + defaulted) principal. The count-based rate is much higher because small loans default more often.',
    },
    notes: [
      'Source of truth is the on-chain Loan accounts we decode; /metrics/outcomes is self-published by Offerbook (OpenAPI at api.offerbook.jup.ag/api/v1/spec) and not linked from docs.jup.ag.',
      'Loan accounts are never closed on chain, so every loan ever made is in both counts.',
      'USD: we value USDC/USDT principal at 1 USD. The API does not document its USD basis; small per-bucket gaps (hundredths of a percent) fit USDC priced just under 1 USD and are not used to judge a match.',
    ],
    provenance: api.provenance,
  };
};

interface OutcomeRow {
  bucket: BucketName;
  count: bigint;
  principal_usd: Prisma.Decimal | null;
  unvalued: bigint;
}

const BUCKET_SQL = Prisma.sql`CASE WHEN outcome = 'defaulted_claimed' THEN 'defaulted'
  WHEN outcome IN ('active', 'overdue_unclaimed') THEN 'active' ELSE 'repaid' END`;

/** Our outcome counts at the last sync (or snapshot) time, plus recently changed loans for the lag search. */
export const getOurOutcomes = async (): Promise<OurOutcomes> => {
  const { asOf } = await readOfferbookAsOf();
  const asOfSec = Math.floor(asOf.getTime() / 1000);
  const rows = await prismaQuery.$queryRaw<OutcomeRow[]>`
    SELECT ${BUCKET_SQL} AS bucket,
      count(*) AS count,
      sum("principalAmt" / power(10::numeric, "principalDec"))
        FILTER (WHERE "principalMint" = ANY(${STABLE_MINTS}::text[]) AND "principalDec" IS NOT NULL) AS principal_usd,
      count(*) FILTER (WHERE NOT ("principalMint" = ANY(${STABLE_MINTS}::text[]) AND "principalDec" IS NOT NULL)) AS unvalued
    FROM "ObLoan"
    WHERE outcome IN ('repaid', 'defaulted_claimed', 'active', 'overdue_unclaimed')
    GROUP BY 1`;
  // Columns are UTC timestamps without zone (see sync.ts), so compare in the same form.
  const recent = await prismaQuery.$queryRaw<{ bucket: BucketName; created: bigint; updated: bigint }[]>`
    SELECT ${BUCKET_SQL} AS bucket,
      extract(epoch FROM "createdAt")::bigint AS created, extract(epoch FROM "updatedAt")::bigint AS updated
    FROM "ObLoan"
    WHERE greatest("createdAt", "updatedAt") > to_timestamp(${asOfSec - LAG_SCAN_SEC}::bigint) AT TIME ZONE 'UTC'
      AND outcome IN ('repaid', 'defaulted_claimed', 'active', 'overdue_unclaimed')`;
  const empty: OurBucket = { count: 0, principalUsd: 0, unvaluedCount: 0 };
  const by = new Map(rows.map((r) => [r.bucket, { count: Number(r.count), principalUsd: Number(r.principal_usd ?? 0), unvaluedCount: Number(r.unvalued) }]));
  return {
    asOf: asOf.toISOString(),
    repaid: by.get('repaid') ?? empty,
    defaulted: by.get('defaulted') ?? empty,
    active: by.get('active') ?? empty,
    recent: recent.map((r) => ({ bucket: r.bucket, createdSec: Number(r.created), updatedSec: Number(r.updated) })),
  };
};

export const getReconciliation = async (): Promise<Reconciliation> => {
  const api = await getApiOutcomes();
  return reconcileOutcomes(await getOurOutcomes(), api);
};
