import { queryOptions } from '@tanstack/react-query'
import { z } from 'zod'
import { getValidated } from '@/lib/api/client'

const DAY = 3_600_000

const attestation = z.object({
  phase: z.string(),
  model: z.string().nullish(),
  configSha256: z.string(),
  evalPlanSha256: z.string().nullish(),
  resultsSha256: z.string().nullish(),
  address: z.string().nullish(),
  signature: z.string().nullish(),
  createdAt: z.string(),
})
export type PreregAttestation = z.infer<typeof attestation>

export const preregQuery = () =>
  queryOptions({
    queryKey: ['backtest', 'prereg'],
    queryFn: async () =>
      (
        await getValidated(
          '/backtest/prereg',
          z.object({
            attestations: z.array(attestation),
            finalRuns: z.array(
              z.object({
                configSha256: z.string(),
                resultsSha256: z.string().nullish(),
                createdAt: z.string(),
              }),
            ),
          }),
        )
      ).data,
    staleTime: DAY,
  })

const hypothesis = z.object({
  id: z.string(),
  claim: z.string(),
  statistic: z.string(),
  holdsIf: z.string(),
  verdict: z.string(),
  ci: z.object({ estimate: z.number(), lo: z.number(), hi: z.number() }),
})
export type Hypothesis = z.infer<typeof hypothesis>

export const backtestQuery = () =>
  queryOptions({
    queryKey: ['backtest', 'summary'],
    queryFn: async () =>
      (
        await getValidated(
          '/backtest/',
          z.object({
            mode: z.string(),
            model: z.string(),
            generatedAt: z.string(),
            configSha256: z.string(),
            evalPlanSha256: z.string().nullish(),
            resultsSha256: z.string().nullish(),
            rolling: z.object({ n: z.number(), defaults: z.number() }),
            hypotheses: z.object({ primary: z.array(hypothesis) }).nullable(),
          }),
        )
      ).data,
    staleTime: DAY,
  })

const bin = z.object({
  n: z.number(),
  defaults: z.number(),
  pMean: z.number(),
  observed: z.number(),
  lo: z.number(),
  hi: z.number(),
})
export type ReliabilityBin = z.infer<typeof bin>

export const reliabilityQuery = () =>
  queryOptions({
    queryKey: ['backtest', 'reliability'],
    queryFn: async () =>
      (
        await getValidated(
          '/backtest/reliability',
          z.object({
            rolling: z
              .object({ models: z.record(z.string(), z.array(bin)) })
              .nullable(),
          }),
        )
      ).data,
    staleTime: DAY,
  })

const bucket = z.object({
  bucket: z.string(),
  ours: z.object({ count: z.number() }),
  api: z.object({ count: z.number() }),
  diff: z.object({ count: z.number() }),
  status: z.string(),
  explanation: z.string(),
})

export const reconcileQuery = () =>
  queryOptions({
    queryKey: ['offerbook', 'reconcile'],
    queryFn: async () =>
      (
        await getValidated(
          '/offerbook/reconcile',
          z.object({
            asOf: z.object({
              ours: z.string(),
              api: z.string(),
              gapMinutes: z.number(),
            }),
            buckets: z.array(bucket),
            definitions: z.object({ activeLoans: z.string() }).nullish(),
            totals: z.object({
              ours: z.number(),
              api: z.number(),
              diff: z.number(),
              status: z.string(),
              explanation: z.string(),
            }),
          }),
        )
      ).data,
    staleTime: 3_600_000,
  })

export const priceAuditQuery = () =>
  queryOptions({
    queryKey: ['market', 'price-audit', 'summary'],
    queryFn: async () =>
      (
        await getValidated(
          '/market/price-audit',
          z.object({
            generatedAt: z.string(),
            label: z.string(),
            summary: z.object({
              pinnedMints: z.number(),
              listedOnCoingecko: z.number(),
              auditedMints: z.number(),
              auditedLoans: z.number(),
              scoredHours: z.number(),
              medianOfMintMedianAbsGap: z.number(),
              shareOver5pct: z.number(),
              shareOver10pct: z.number(),
              mintsWithMedianOver5pct: z.number(),
              loansInMintsWithMedianOver5pct: z.number(),
            }),
          }),
          { view: 'summary' },
        )
      ).data,
    staleTime: 3_600_000,
  })

export const coingeckoUsageQuery = () =>
  queryOptions({
    queryKey: ['market', 'coingecko-usage'],
    queryFn: async () =>
      (
        await getValidated(
          '/market/coingecko-usage',
          z.object({
            fixtureMode: z.union([z.boolean(), z.string()]),
            since: z.string(),
            servedFrom: z.enum(['recorded-fixtures', 'live']).nullish(),
            today: z.object({
              utcDay: z.string(),
              liveCalls: z.number(),
              errors: z.number(),
              cacheHits: z.number(),
              fixtureHits: z.number().nullish(),
            }),
            endpoints: z.array(
              z.object({
                pattern: z.string(),
                fixtureHits: z.number().nullish(),
                live: z.number(),
                cacheHits: z.number(),
              }),
            ),
            catalogue: z.array(
              z.object({
                pattern: z.string(),
                doc: z.string(),
                usedFor: z.string(),
              }),
            ),
            note: z.string(),
          }),
        )
      ).data,
    staleTime: 60_000,
  })

export const hurdleQuery = () =>
  queryOptions({
    queryKey: ['market', 'hurdle'],
    queryFn: async () =>
      (
        await getValidated(
          '/market/hurdle',
          z.object({
            apy: z.number(),
            supplyRateBps: z.number().nullish(),
            rewardsRateBps: z.number().nullish(),
            symbol: z.string().nullish(),
            fetchedAt: z.string().nullish(),
          }),
        )
      ).data,
    staleTime: 60_000,
  })

export const creditsQuery = () =>
  queryOptions({
    queryKey: ['market', 'credits'],
    queryFn: async () =>
      (
        await getValidated(
          '/market/credits',
          z.object({
            monthlyCredits: z.number().nullish(),
            used: z.number().nullish(),
            remaining: z.number().nullish(),
            creditFloor: z.number().nullish(),
          }),
        )
      ).data,
    staleTime: 60_000,
  })
