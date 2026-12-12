import { queryOptions } from '@tanstack/react-query'
import { z } from 'zod'
import { getValidated } from '@/lib/api/client'
import { retryWhenWarming } from '@/lib/api/retry'

const group = z.object({
  n: z.number(),
  defaults: z.number(),
  defaultRate: z.number().nullish(),
})

export const similarSchema = z.object({
  scope: z.enum(['mint', 'cohort', 'all']),
  cohort: z.string().nullish(),
  n: z.number(),
  defaults: z.number(),
  defaultRate: z.number().nullish(),
  defaultRate95: z.object({ low: z.number(), high: z.number() }).nullish(),
  realizedApyCappedPrincipalWeighted: z
    .object({
      estimate: z.number(),
      lo: z.number(),
      hi: z.number(),
      nClusters: z.number().nullish(),
    })
    .nullish(),
  medianOfferedApy: z.number().nullish(),
  offerApyPercentile: z.number().nullish(),
  byPriceVerdictAtOrigin: z
    .object({
      underpriced: group.nullish(),
      fair: group.nullish(),
      generous: group.nullish(),
    })
    .nullish(),
  query: z.object({
    termBucket: z.string().nullish(),
    ltvRange: z.tuple([z.number(), z.number()]).nullish(),
  }),
  examples: z.array(
    z.object({
      pubkey: z.string(),
      symbol: z.string().nullish(),
      createdAt: z.string(),
      principalUsd: z.number(),
      lossUsd: z.number().nullish(),
      isCase: z.boolean().nullish(),
    }),
  ),
})
export type SimilarData = z.infer<typeof similarSchema>

/** Base rate for loans like one on this collateral, at a given LTV and term. */
export const similarQuery = (mint: string, ltv: number | null, days: number) =>
  queryOptions({
    queryKey: ['backtest', 'similar', mint, ltv, days],
    queryFn: async () =>
      (
        await getValidated('/backtest/similar', similarSchema, {
          mint,
          days,
          ...(ltv === null ? {} : { ltv }),
        })
      ).data,
    enabled: ltv !== null,
    staleTime: 3_600_000,
    retry: retryWhenWarming,
  })
