import { queryOptions } from '@tanstack/react-query'
import { z } from 'zod'
import { getValidated } from '@/lib/api/client'
import { retryWhenWarming } from '@/lib/api/retry'

const STALE = 60_000

const gate = z.enum(['clean', 'caution', 'block', 'partial'])

const watched = z.object({
  loan: z.string(),
  role: z.string().nullish(),
  collateralMint: z.string(),
  symbol: z.string().nullish(),
  owedUsd: z.number().nullish(),
  principalUsd: z.number().nullish(),
  collateralUsd: z.number().nullish(),
  health: z.number().nullish(),
  expiresAt: z.string().nullish(),
  hoursToExpiry: z.number().nullish(),
  overdue: z.boolean(),
  pdToExpiry: z.number().nullish(),
  likelyDefault: z.boolean(),
  live: z.object({ gate: gate.nullish() }).nullish(),
})
export type WatchedLoan = z.infer<typeof watched>

export const watchLoansQuery = (wallet: string) =>
  queryOptions({
    queryKey: ['watch', 'loans', wallet],
    queryFn: async () =>
      (
        await getValidated(
          `/watch/loans/${wallet}`,
          z.object({
            asOf: z.string().nullish(),
            loans: z.array(watched),
            rule: z.string().nullish(),
          }),
        )
      ).data,
    staleTime: STALE,
    retry: retryWhenWarming,
  })

const loan = z.object({
  pubkey: z.string(),
  role: z.string().nullish(),
  outcome: z.string(),
  collateralMint: z.string().nullish(),
  principalAmt: z.string(),
  principalDec: z.number(),
  apyBps: z.number(),
  durationS: z.number(),
  createdAt: z.string(),
  expiredAt: z.string().nullish(),
})
export type HistoryLoan = z.infer<typeof loan>

export const WALLET_HISTORY = 25

export const walletLoansQuery = (wallet: string) =>
  queryOptions({
    queryKey: ['offerbook', 'loans', wallet],
    queryFn: async () =>
      (
        await getValidated(
          `/offerbook/loans/${wallet}`,
          z.object({
            total: z.number(),
            asLender: z.number(),
            asBorrower: z.number(),
            loans: z.array(loan),
          }),
          { limit: WALLET_HISTORY },
        )
      ).data,
    staleTime: STALE,
    retry: retryWhenWarming,
  })

const summary = z.object({
  asOf: z.string(),
  activeLoans: z.number(),
  likelyDefault: z.number(),
  underwater: z.number(),
  atRisk: z.number(),
  overdue: z.number(),
  healthBuckets: z.object({
    lt1: z.number(),
    '1to1.1': z.number(),
    '1.1to1.5': z.number(),
    'gte1.5': z.number(),
  }),
  collateralUsd: z.number(),
  owedUsd: z.number(),
  expectedDefaults: z.number(),
  pdCoverage: z.number().nullish(),
  partial: z.boolean().nullish(),
  definitions: z.object({ activeLoans: z.string() }).nullish(),
})
export type WatchSummary = z.infer<typeof summary>

/** Book-wide health. Answers 503 until the backend's first watch run completes. */
export const watchSummaryQuery = () =>
  queryOptions({
    queryKey: ['watch', 'summary'],
    queryFn: async () => (await getValidated('/watch/summary', summary)).data,
    staleTime: STALE,
    retry: retryWhenWarming,
  })
