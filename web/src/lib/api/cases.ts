import { queryOptions } from '@tanstack/react-query'
import { z } from 'zod'
import { getValidated } from '@/lib/api/client'
import { retryWhenWarming } from '@/lib/api/retry'

const num = z.number().nullish()

const est = z.object({ estimate: z.number(), lo: z.number(), hi: z.number() })

const bucket = z.object({
  defaultedLoans: z.number(),
  defaultedPrincipalUsd: z.number(),
  bucket: z.object({
    n: z.number(),
    defaults: z.number(),
    defaultRate: z.number(),
    principalUsd: z.number(),
    realizedApyCappedPrincipalWeighted: est,
  }),
})

const loan = z.object({
  pubkey: z.string(),
  mint: z.string().nullish(),
  symbol: z.string().nullish(),
  name: z.string().nullish(),
  createdAt: z.string(),
  expiredAt: z.string().nullish(),
  days: z.number(),
  principalUsd: z.number(),
  offeredApy: z.number(),
  breakEvenApy: num,
  noBreakEven: z.boolean(),
  ltvAtOpen: num,
  outcome: z.string(),
  lossUsd: num,
  pd: num,
  cohort: z.string().nullish(),
  collateralUsdAtExpiry: num,
  recoveryUsd: num,
})
export type CaseLoan = z.infer<typeof loan>

const frame = {
  label: z.string(),
  source: z.object({
    file: z.string(),
    sha256: z.string(),
    generatedAt: z.string(),
    backtestReport: z.object({
      file: z.string(),
      sha256: z.string(),
      verified: z.boolean(),
    }),
  }),
}

const casesSchema = z.object({
  ...frame,
  belowBreakEven: bucket,
  generous: bucket,
  cases: z.array(loan),
})
export type CasesData = z.infer<typeof casesSchema>

export const casesQuery = () =>
  queryOptions({
    queryKey: ['backtest', 'cases'],
    queryFn: async () =>
      (await getValidated('/backtest/cases', casesSchema)).data,
    staleTime: 3_600_000,
    retry: retryWhenWarming,
  })

export const caseQuery = (pubkey: string) =>
  queryOptions({
    queryKey: ['backtest', 'cases', pubkey],
    queryFn: async () =>
      (
        await getValidated(
          `/backtest/cases/${pubkey}`,
          z.object({ ...frame, isCase: z.boolean(), loan: loan.nullish() }),
        )
      ).data,
    staleTime: 3_600_000,
    retry: retryWhenWarming,
  })
