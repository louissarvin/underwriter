import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
} from '@tanstack/react-query'
import { z } from 'zod'
import type { paths } from '@/lib/api/schema'
import { api, apiBase, getValidated, unwrap } from '@/lib/api/client'
import { isPubkey } from '@/lib/solana'
import { retryWhenWarming } from '@/lib/api/retry'

type Ok<TPath extends keyof paths> = paths[TPath] extends {
  get: { responses: { 200: { content: { 'application/json': infer B } } } }
}
  ? B
  : never
type Data<TPath extends keyof paths> =
  Ok<TPath> extends { data: infer D } ? D : never

export type BookData = Data<'/book/'>
export type BookRow = BookData['rows'][number]
export type OfferView = Data<'/offer/{offerId}'>
export type Rating = Data<'/attestations/rating/{mint}'>

export class StaleBuildError extends Error {
  constructor() {
    super(
      'Could not load the rating checker. The site may have updated since this page opened.',
    )
  }
}

export const RATING_SCHEMA = 'uw-collateral-rating-v2'

const STALE = 60_000

export const statsQuery = () =>
  queryOptions({
    queryKey: ['offerbook', 'stats'],
    queryFn: async () =>
      (
        await getValidated(
          '/offerbook/stats',
          z.object({
            loans: z.number(),
            principalUsd: z.number(),
            lastSyncAt: z.string().nullable(),
            resolved: z.number().optional(),
            defaults: z.number().optional(),
            defaultRate: z.number().optional(),
            defaultRate95: z
              .object({ low: z.number(), high: z.number() })
              .optional(),
          }),
        )
      ).data,
    staleTime: STALE,
  })

export const readyQuery = () =>
  queryOptions({
    queryKey: ['ready'],
    queryFn: async () =>
      (
        await getValidated(
          '/ready',
          z.object({
            status: z.string(),
            fixtureMode: z.boolean(),
            warmup: z
              .object({
                phase: z
                  .enum(['rug_universe', 'book', 'watch', 'live'])
                  .nullish(),
              })
              .nullish(),
          }),
        )
      ).data,
    staleTime: STALE,
    retry: retryWhenWarming,
  })

export type BookSort = 'profit_desc' | 'size_desc' | 'edge_desc' | 'edge_asc'

const BOOK_STALE = 5 * 60_000
/** The book re-prices on a cold cache; fail visibly instead of loading forever. */
const BOOK_TIMEOUT_MS = 45_000

export const bookQuery = (sort: BookSort = 'edge_desc') =>
  queryOptions({
    queryKey: ['book', 'lend', sort],
    queryFn: () =>
      unwrap(
        api.GET('/book/', {
          params: { query: { side: 'lend', limit: 200, sort } },
          signal: AbortSignal.timeout(BOOK_TIMEOUT_MS),
        }),
      ),
    staleTime: BOOK_STALE,
    // While the API is still pricing, check back so the page fills in without a reload
    refetchInterval: (q) =>
      q.state.data && q.state.data.counts.pending > 0 ? 8000 : false,
  })

export const offerQuery = (offerId: string) =>
  queryOptions({
    queryKey: ['offer', offerId],
    queryFn: () =>
      unwrap(
        api.GET('/offer/{offerId}', {
          params: { path: { offerId } },
          // Live pricing of a cold offer can take well over ten seconds
          signal: AbortSignal.timeout(60_000),
        }),
      ),
    staleTime: STALE,
  })

const attestationRow = z.object({
  cluster: z.string(),
  nonce: z.string(),
  address: z.string(),
  createdAt: z.string(),
  explorer: z.string(),
})

export const attestationsQuery = (limit = 200, offset = 0) =>
  queryOptions({
    queryKey: ['attestations', RATING_SCHEMA, limit, offset],
    queryFn: async () => {
      const res = await getValidated(
        '/attestations/',
        z.array(attestationRow),
        { schema: RATING_SCHEMA, limit, offset },
      )
      return { rows: res.data, total: res.pagination?.total ?? res.data.length }
    },
    staleTime: STALE,
  })

export const ratingQuery = (mint: string | null) =>
  queryOptions({
    queryKey: ['attestations', 'rating', mint],
    queryFn: () =>
      unwrap(
        api.GET('/attestations/rating/{mint}', {
          params: { path: { mint: mint ?? '' } },
        }),
      ),
    enabled: mint !== null,
    staleTime: STALE,
    retry: retryWhenWarming,
  })

const est = z.object({ estimate: z.number(), lo: z.number(), hi: z.number() })

const group = z.object({
  key: z.string(),
  n: z.number(),
  defaults: z.number(),
  borrowers: z.number(),
  principalUsd: z.number(),
  realizedApy: z.object({
    capped: z.object({ principalWeighted: z.number() }),
  }),
  offeredApy: z.object({ principalWeighted: z.number() }),
  breakEvenApy: z.object({ principalWeighted: z.number().nullish() }),
  ci: z.object({ capped: z.object({ principalWeighted: est }) }),
})
export type ReturnsGroup = z.infer<typeof group>

const lenderReturns = z.object({
  label: z.string(),
  exploratory: z.boolean(),
  preRegistered: z.boolean(),
  generatedAt: z.string(),
  question: z.string(),
  method: z.object({
    sample: z.string(),
    hurdleApy: z.number(),
    realized: z.object({ variants: z.string() }),
  }),
  inputs: z.object({
    snapshot: z.object({ at: z.string() }),
    backtestReport: z.object({ file: z.string(), sha256: z.string() }),
  }),
  counts: z.object({ analysed: z.number(), defaults: z.number() }),
  headline: z.object({
    loans: z.number(),
    defaults: z.number(),
    borrowers: z.number(),
    principalUsd: z.number(),
    offeredApyPrincipalWeighted: z.number(),
    offeredNetApyPrincipalWeighted: z.number(),
    breakEvenApyPrincipalWeighted: z.number(),
    modelExpectedNetApyPrincipalWeighted: z.number(),
    ciNote: z.string(),
    capped: z.object({
      realizedApyPrincipalWeighted: est,
      shareBeatBreakEven: est,
      realizedMinusBreakEvenPrincipalWeighted: est,
      defaultDragPrincipalWeighted: est,
    }),
  }),
  byCohort: z.array(group),
  byLtvBand: z.array(group),
  byTerm: z.array(group),
  byPriceVerdictAtOrigin: z.array(group),
})
export type LenderReturns = z.infer<typeof lenderReturns>

export const returnsQuery = () =>
  queryOptions({
    queryKey: ['backtest', 'lender-returns'],
    queryFn: async (): Promise<LenderReturns> => {
      const body = await unwrap<unknown>(api.GET('/backtest/lender-returns'))
      const parsed = lenderReturns.safeParse(body)
      if (!parsed.success)
        throw new Error(
          `Lender returns report has an unexpected shape at ${parsed.error.issues[0].path.join('.')}.`,
        )
      return parsed.data
    },
    staleTime: 3_600_000,
  })

/** Browser-side read of the rating PDA; one retry because public devnet RPC rate limits. */
export const browserRatingQuery = (mint: string | null) =>
  queryOptions({
    queryKey: ['sas', 'browser', mint],
    queryFn: async () => {
      // A tab opened before a redeploy cannot find the old chunk
      const sas = await import('@/lib/sas').catch(() => {
        throw new StaleBuildError()
      })
      return sas.readRatingFromChain(mint ?? '')
    },
    enabled: mint !== null && isPubkey(mint),
    staleTime: STALE,
    retry: 1,
  })

export const BOOK_VERDICTS = [
  'generous',
  'fair',
  'underpriced',
  'over_limit',
] as const
export type BookVerdict = (typeof BOOK_VERDICTS)[number]
/** Over-limit offers are hidden until asked for. */
export const DEFAULT_VERDICTS: Array<BookVerdict> = [
  'generous',
  'fair',
  'underpriced',
]
export const BOOK_PAGE = 50

export type BookPageData = BookData

async function fetchBookPage(
  sort: BookSort,
  verdicts: Array<BookVerdict> | null,
  offset: number,
  limit: number,
  q: string | undefined,
): Promise<BookPageData> {
  const query = {
    side: 'lend' as const,
    limit,
    sort,
    offset,
    ...(verdicts ? { verdict: verdicts.join(',') } : {}),
    ...(q ? { q } : {}),
  }
  return unwrap(
    api.GET('/book/', {
      params: { query },
      signal: AbortSignal.timeout(BOOK_TIMEOUT_MS),
    }),
  )
}

/** One verdict-filtered page of the book. A null verdict list means every verdict. */
export const bookPageQuery = (
  sort: BookSort,
  verdicts: Array<BookVerdict> | null,
  offset = 0,
  limit = BOOK_PAGE,
) =>
  queryOptions({
    queryKey: ['book', 'page', sort, verdicts, offset, limit],
    queryFn: () => fetchBookPage(sort, verdicts, offset, limit, undefined),
    staleTime: BOOK_STALE,
  })

/** Pages of the book, loaded on demand with the API's nextOffset. */
export const bookPagesQuery = (
  sort: BookSort,
  verdicts: Array<BookVerdict> | null,
  q?: string,
) =>
  infiniteQueryOptions({
    queryKey: ['book', 'pages', sort, verdicts, q ?? null],
    queryFn: ({ pageParam }) =>
      fetchBookPage(sort, verdicts, pageParam, BOOK_PAGE, q),
    initialPageParam: 0,
    placeholderData: keepPreviousData,
    getNextPageParam: (last) => last.page.nextOffset ?? undefined,
    staleTime: BOOK_STALE,
  })

/** CSV exports are plain downloads from the API; built with URLSearchParams, never string concatenation. */
export function bookCsvUrl(
  sort: BookSort,
  verdicts: Array<BookVerdict> | null,
  q?: string,
): string {
  const url = new URL('/book.csv', `${apiBase}/`)
  url.searchParams.set('side', 'lend')
  url.searchParams.set('sort', sort)
  if (verdicts) url.searchParams.set('verdict', verdicts.join(','))
  if (q) url.searchParams.set('q', q)
  return url.toString()
}

export const lenderReturnsCsvUrl = (): string =>
  new URL('/backtest/lender-returns.csv', `${apiBase}/`).toString()
