import { queryOptions } from '@tanstack/react-query'
import { z } from 'zod'
import type { paths } from '@/lib/api/schema'
import { api, getValidated, unwrap } from '@/lib/api/client'
import { retryWhenWarming } from '@/lib/api/retry'

const STALE = 5 * 60_000

type Data<TPath extends keyof paths> = paths[TPath] extends {
  get: {
    responses: { 200: { content: { 'application/json': { data: infer D } } } }
  }
}
  ? D
  : never

export type RateCardData = Data<'/rate/card/{mint}'>

const ci = z.object({ low: z.number(), high: z.number() })

const loanHistory = z.object({
  aggregate: z.object({
    loans: z.number(),
    resolved: z.number(),
    defaults: z.number(),
    defaultRate: z.number().nullish(),
    defaultRate95: ci.nullish(),
    medianApyPct: z.number().nullish(),
    medianTermDays: z.number().nullish(),
    principalUsd: z.number(),
    firstLoanAt: z.string().nullish(),
    lastLoanAt: z.string().nullish(),
    outcomes: z.object({
      repaid: z.number(),
      defaultedClaimed: z.number(),
      overdueUnclaimed: z.number(),
      active: z.number(),
    }),
  }),
  byMonth: z.array(
    z.object({
      month: z.string(),
      loans: z.number(),
      defaults: z.number(),
      volumeUsd: z.number(),
    }),
  ),
  links: z
    .object({
      newLendOffer: z.string().nullish(),
      newBorrowOffer: z.string().nullish(),
    })
    .nullish(),
})
export type LoanHistory = z.infer<typeof loanHistory>

export const collateralHistoryQuery = (mint: string) =>
  queryOptions({
    queryKey: ['offerbook', 'collateral', mint],
    queryFn: async () =>
      (await getValidated(`/offerbook/collateral/${mint}`, loanHistory)).data,
    staleTime: STALE,
    retry: retryWhenWarming,
  })

export const rateCardQuery = (mint: string) =>
  queryOptions({
    queryKey: ['rate', 'card', mint],
    queryFn: () =>
      unwrap(api.GET('/rate/card/{mint}', { params: { path: { mint } } })),
    staleTime: STALE,
    retry: retryWhenWarming,
  })

const num = z.number().nullish()

const provenance = z
  .array(
    z.object({
      source: z.string(),
      endpoint: z.string(),
      fetchedAt: z.string().nullish(),
    }),
  )
  .nullish()

const token = z.object({
  market: z.object({
    symbol: z.string().nullish(),
    name: z.string().nullish(),
    priceUsd: num,
    fdvUsd: num,
    marketCapUsd: num,
    totalReserveUsd: num,
    reserveUsdReported: num,
    reserveUsdVerified: num,
    volume24hUsd: num,
    topPools: z.array(
      z.object({
        address: z.string(),
        name: z.string(),
        dex: z.string(),
        reserveUsd: num,
        volume24hUsd: num,
        tx24h: num,
        uniqueTraders24h: num,
        suspect: z.boolean().nullish(),
        suspectReason: z.string().nullish(),
      }),
    ),
  }),
  overlay: z
    .object({
      mintAuthority: z.boolean().nullish(),
      freezeAuthority: z.boolean().nullish(),
      top10Pct: num,
      holderCount: num,
      developerHoldingPct: num,
      holdersTrend: z.object({ changePct: num }).nullish(),
    })
    .nullish(),
  priceCheck: z
    .object({
      coingecko: num,
      jupiter: num,
      pool: num,
      maxDeviationPct: num,
      flag: z.boolean(),
      thresholdPct: z.number(),
      notes: z.array(z.string()),
    })
    .nullish(),
  provenance,
  attribution: z.object({ onchainUrl: z.string().nullish() }).nullish(),
})
export type TokenMarket = z.infer<typeof token>

export const tokenQuery = (mint: string) =>
  queryOptions({
    queryKey: ['market', 'token', mint],
    queryFn: async () =>
      (await getValidated(`/market/token/${mint}`, token)).data,
    staleTime: STALE,
    retry: retryWhenWarming,
  })

const SUSPECT_RESERVE_USD = 10_000_000

/** Reported liquidity that trading does not back up, which is how spoofed pools look in the raw feed. */
export function isSuspectPool(p: {
  reserveUsd?: number | null
  volume24hUsd?: number | null
  uniqueTraders24h?: number | null
}): boolean {
  const reserve = p.reserveUsd ?? 0
  if (reserve <= SUSPECT_RESERVE_USD) return false
  return (
    reserve > 50 * (p.volume24hUsd ?? 0) ||
    (p.uniqueTraders24h ?? Infinity) < 50
  )
}

/** The backend screens pools; the local rule only applies when its flag is absent. */
export const poolIsSuspect = (p: {
  suspect?: boolean | null
  reserveUsd?: number | null
  volume24hUsd?: number | null
  uniqueTraders24h?: number | null
}): boolean => p.suspect ?? isSuspectPool(p)

export const WRAPPED_SOL = 'So11111111111111111111111111111111111111112'

export const HISTORY_DAYS = [7, 30, 90] as const
export type HistoryDays = (typeof HISTORY_DAYS)[number]

export const historyQuery = (mint: string, days: HistoryDays) =>
  queryOptions({
    queryKey: ['market', 'history', mint, days],
    queryFn: async () =>
      (
        await getValidated(
          `/market/history/${mint}`,
          z.object({
            candles: z.array(z.object({ t: z.number(), c: z.number() })),
            provenance,
          }),
          { days },
        )
      ).data,
    staleTime: STALE,
    retry: retryWhenWarming,
  })

export const HAIRCUT_USD = 1000

export const haircutQuery = (mint: string) =>
  queryOptions({
    queryKey: ['market', 'haircut', mint, HAIRCUT_USD],
    queryFn: async () =>
      (
        await getValidated(
          `/market/haircut/${mint}`,
          z.object({
            points: z.array(
              z.object({
                multiple: z.number(),
                inUsd: num,
                haircut: num,
                priceImpactPct: num,
                error: z.string().nullish(),
              }),
            ),
            note: z.string().nullish(),
            provenance,
          }),
          { usd: HAIRCUT_USD },
        )
      ).data,
    staleTime: STALE,
    retry: retryWhenWarming,
  })

export const collateralOffersQuery = (mint: string) =>
  queryOptions({
    queryKey: ['book', 'collateral', mint],
    queryFn: () =>
      unwrap(
        api.GET('/book/', {
          params: {
            query: { side: 'lend', limit: 10, sort: 'edge_desc', q: mint },
          },
          // The book re-prices on a cold cache; fail visibly instead of loading forever
          signal: AbortSignal.timeout(30_000),
        }),
      ),
    staleTime: STALE,
    retry: retryWhenWarming,
  })
