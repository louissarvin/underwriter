import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { AlertTriangle, ArrowDown, ArrowUp, Clock, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { z } from 'zod'
import type {
  BookPageData as BookData,
  BookRow,
  BookVerdict,
} from '@/lib/api/queries'
import { Panel } from '@/components/layout/Panel'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { PdNote } from '@/components/offer/PdNote'
import { ProfitFigure } from '@/components/offer/ProfitFigure'
import { OfferCard } from '@/components/offer/OfferCard'
import { Button } from '@/components/ui/Button'
import { Attribution } from '@/components/ui/Attribution'
import { GatePill, Tag, VerdictPill } from '@/components/ui/Pills'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import {
  BOOK_VERDICTS,
  DEFAULT_VERDICTS,
  bookCsvUrl,
  bookPageQuery,
  bookPagesQuery,
} from '@/lib/api/queries'
import { PricingNote } from '@/lib/api/pricing'
import { bestRows } from '@/lib/api/featured'
import { ExtLink } from '@/components/ui/ExtLink'
import { OfferLookup } from '@/components/ui/OfferLookup'
import { apyText, dateTime, edgeText, int, pct, usd } from '@/utils/format'
import { headlinePd, lossText } from '@/lib/pd'
import { cnm } from '@/utils/style'
import { siteMeta } from '@/lib/seo'
import { bookPanelSources } from '@/lib/xraySources'

const verdicts = BOOK_VERDICTS
const gates = ['clean', 'caution', 'block', 'partial'] as const
const sorts = ['profit_desc', 'size_desc', 'edge_desc', 'edge_asc'] as const

const searchSchema = z.object({
  verdict: z
    .enum([...verdicts, 'all'])
    .optional()
    .catch(undefined),
  gate: z.enum(gates).optional().catch(undefined),
  q: z.string().max(64).optional().catch(undefined),
  sort: z.enum(sorts).optional().catch(undefined),
})

export const Route = createFileRoute('/book')({
  validateSearch: searchSchema,
  head: () => ({
    meta: siteMeta({
      title: 'Offer book | Underwriter',
      description:
        'Every open Jupiter Offerbook loan offer priced: default probability, max LTV and break-even APY.',
      path: '/book',
    }),
  }),
  component: BookPage,
})

const verdictLabel: Record<(typeof verdicts)[number], string> = {
  generous: 'Generous',
  fair: 'Fair',
  underpriced: 'Underpriced',
  over_limit: 'Over limit',
}
const sortSentence: Record<(typeof sorts)[number], string> = {
  profit_desc: 'largest expected profit first',
  size_desc: 'largest offers first',
  edge_desc: 'highest edge first',
  edge_asc: 'lowest edge first',
}
const sortLabel: Record<(typeof sorts)[number], string> = {
  profit_desc: 'Expected profit, high to low',
  size_desc: 'Size, large to small',
  edge_desc: 'Edge, high to low',
  edge_asc: 'Edge, low to high',
}

/** What is still open to lend, not the original size. */
const sizeOf = (row: BookRow): number | null =>
  row.remainingPrincipalUsd ?? row.principalUsd

function JupLendCell({ data, row }: { data: BookData; row: BookRow }) {
  const j = new Map(Object.entries(data.mints)).get(row.collateralMint)?.jupLend
  return j ? (
    <>{pct(j.maxLtv, 0)} max LTV</>
  ) : (
    <span className="text-ink-3">No vault</span>
  )
}

function Cells({ row, data }: { row: BookRow; data: BookData }) {
  if (row.status !== 'priced') {
    const label = row.status === 'pending' ? 'Pending' : 'Unavailable'
    return (
      <>
        <td colSpan={8} className="px-3 py-3 text-ink-3">
          <span
            className="inline-flex items-center gap-1.5"
            title={row.error ?? undefined}
          >
            <Clock className="size-3.5" aria-hidden />
            {label}
            {row.status === 'error' && row.error ? `: ${row.error}` : ''}
          </span>
        </td>
        <td className="px-3 py-3 text-right num">{usd(sizeOf(row), true)}</td>
        <td className="px-3 py-3 text-right num">{row.termDays}d</td>
        <td className="px-3 py-3 text-ink-3">
          <JupLendCell data={data} row={row} />
        </td>
      </>
    )
  }
  return (
    <>
      <td className="px-3 py-3">
        <VerdictPill verdict={row.verdict} />
      </td>
      <td className="px-3 py-3">
        <GatePill gate={row.live?.gate} />
      </td>
      <td className="px-3 py-3 text-right num">{apyText(row.apy)}</td>
      <td className="px-3 py-3 text-right num">{apyText(row.breakEvenApy)}</td>
      <td className="px-3 py-3 text-right num">
        {row.expectedProfitUsd === null ? (
          <span className="text-ink-3">n/a</span>
        ) : (
          <>
            <ProfitFigure row={row} />
            <span className="block text-xs text-ink-3">
              over {row.termDays}d
            </span>
          </>
        )}
      </td>
      <td className="px-3 py-3 text-right num">{edgeText(row.edge)}</td>
      <td className="px-3 py-3 text-right num">
        {pct(headlinePd(row), 2)}
        <span
          className="block text-xs text-ink-3"
          title={`Expected loss ${lossText(row.expectedLoss)} of principal`}
        >
          loss{' '}
          {row.expectedLossUsd === null
            ? lossText(row.expectedLoss)
            : usd(row.expectedLossUsd)}
        </span>
      </td>
      <td className="px-3 py-3 text-right num">
        {pct(row.maxLtv, 0)}
        <span className="block text-xs text-ink-3">
          at {pct(row.impliedLtv, 0)}
        </span>
      </td>
      <td className="px-3 py-3 text-right num">{usd(sizeOf(row), true)}</td>
      <td className="px-3 py-3 text-right num">{row.termDays}d</td>
      <td className="px-3 py-3 text-ink-2">
        <JupLendCell data={data} row={row} />
      </td>
    </>
  )
}

function BookPage() {
  const search = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  const sort = search.sort ?? 'profit_desc'
  // No verdict in the URL means the default set, which hides over-limit offers
  const wanted =
    search.verdict === 'all'
      ? null
      : search.verdict
        ? [search.verdict]
        : DEFAULT_VERDICTS
  const q = search.q?.trim() || undefined
  const pages = useInfiniteQuery(bookPagesQuery(sort, wanted, q))
  const best = useQuery(bookPageQuery('size_desc', ['generous'], 0, 200))
  const [query, setQuery] = useState(search.q ?? '')

  // The book endpoint is rate limited, so typing waits for a pause before it queries
  useEffect(() => {
    const next = query.trim() || undefined
    if (next === search.q) return
    const t = setTimeout(() => set({ q: next }), 400)
    return () => clearTimeout(t)
  }, [query])

  const set = (patch: Partial<z.infer<typeof searchSchema>>) =>
    void navigate({
      search: (prev) => ({ ...prev, ...patch }),
      replace: true,
    })

  const first = pages.data?.pages[0]
  const loaded = useMemo(
    () => pages.data?.pages.flatMap((p) => p.rows) ?? [],
    [pages.data],
  )
  const rows = useMemo(
    () =>
      loaded.filter((r) => (search.gate ? r.live?.gate === search.gate : true)),
    [loaded, search.gate],
  )
  const clientFiltered = Boolean(search.gate)
  const bestPicks = best.data ? bestRows(best.data.rows, 3) : []

  // Chip counts come from the whole book, not from the rows loaded so far
  const vc = first?.counts.verdicts
  const count = (v: BookVerdict) => vc?.[v] ?? 0
  const defaultCount = DEFAULT_VERDICTS.reduce((n, v) => n + count(v), 0)
  const allCount = defaultCount + count('over_limit')
  const total = first?.page.total ?? null
  const noun =
    search.verdict === 'all'
      ? 'offers'
      : search.verdict
        ? `${verdictLabel[search.verdict].toLowerCase()} offers`
        : 'generous, fair and underpriced offers'

  const chip = (active: boolean) =>
    cnm(
      'h-9 rounded-full px-4 text-sm font-medium transition-colors duration-[400ms]',
      active ? 'bg-ink text-paper' : 'bg-line text-ink-2 hover-hover:text-ink',
    )

  return (
    <>
      <PageHero
        eyebrow={<span className="t-eyebrow">Order book</span>}
        title="Every open offer,|{U} priced."
        sub="Expected profit is the dollars a lender stands to earn above break-even over the term: size times edge. Edge is the offered APY minus the break-even APY. Over limit means the loan is bigger than its collateral can cover at expiry."
        visual={
          <div className="rounded-[28px] bg-surface p-6 shadow-[0_0_0_1px_var(--color-line),0_24px_60px_rgba(21,23,26,0.08)] md:p-8">
            <p className="t-h3">Rate an offer</p>
            <p className="t-meta mt-1 text-ink-3">
              Paste the address from Offerbook.
            </p>
            <OfferLookup id="rate" className="mt-5" />
          </div>
        }
      />

      <Panel
        className="section-pad"
        api={{
          title: 'Best generous offers',
          sources: bookPanelSources('GET /book/?verdict=generous'),
        }}
      >
        <div className="wrap">
          <h2 className="t-h2">Best generous offers</h2>
          <p className="mt-2 text-ink-2">
            Largest offers the model calls generous, with a clean live gate
            first.
          </p>
          <div className="mt-8">
            {best.error ? (
              <ErrorState
                error={best.error}
                onRetry={() => void best.refetch()}
              />
            ) : best.isPending ? (
              <ul className="grid grid-cols-1 gap-4 md:grid-cols-3 md:gap-6">
                {[0, 1, 2].map((i) => (
                  <li key={i}>
                    <Skeleton className="h-72 rounded-3xl" />
                  </li>
                ))}
              </ul>
            ) : bestPicks.length === 0 ? (
              <EmptyState title="No generous offers to show">
                <PricingNote
                  counts={best.data.counts}
                  fallback="None of the priced offers are generous right now."
                />
              </EmptyState>
            ) : (
              <ul className="grid grid-cols-1 gap-4 md:grid-cols-3 md:gap-6">
                {bestPicks.map((r) => (
                  <li key={r.offer}>
                    <OfferCard row={r} />
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Panel>

      <PageBody
        wide
        tone="white"
        api={{
          title: 'The scored book',
          sources: bookPanelSources('GET /book/ (paged)'),
        }}
      >
        {pages.isPending ? (
          <div className="flex flex-col gap-3">
            {Array.from({ length: 8 }, (_, i) => (
              <Skeleton key={i} className="h-20 rounded-2xl" />
            ))}
          </div>
        ) : pages.error && !first ? (
          <ErrorState
            error={pages.error}
            onRetry={() => void pages.refetch()}
          />
        ) : first ? (
          <>
            <div className="mx-auto w-full max-w-[984px]">
              <div className="flex flex-col gap-4">
                <div
                  className="flex flex-wrap items-center gap-2"
                  role="group"
                  aria-label="Filter by verdict"
                >
                  <button
                    type="button"
                    className={chip(!search.verdict)}
                    aria-pressed={!search.verdict}
                    onClick={() => set({ verdict: undefined })}
                  >
                    Within limit{' '}
                    <span className="num opacity-60">{int(defaultCount)}</span>
                  </button>
                  {verdicts.map((v) => (
                    <button
                      key={v}
                      type="button"
                      className={chip(search.verdict === v)}
                      aria-pressed={search.verdict === v}
                      onClick={() => set({ verdict: v })}
                    >
                      {verdictLabel[v]}{' '}
                      <span className="num opacity-60">{int(count(v))}</span>
                    </button>
                  ))}
                  <button
                    type="button"
                    className={chip(search.verdict === 'all')}
                    aria-pressed={search.verdict === 'all'}
                    onClick={() => set({ verdict: 'all' })}
                  >
                    All <span className="num opacity-60">{int(allCount)}</span>
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <form
                    role="search"
                    className="relative"
                    onSubmit={(e) => {
                      e.preventDefault()
                      set({ q: query.trim() || undefined })
                    }}
                  >
                    <Search
                      className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-ink-3"
                      aria-hidden
                    />
                    <input
                      aria-label="Search collateral"
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value)
                      }}
                      maxLength={64}
                      placeholder="Search collateral"
                      className="h-11 w-56 rounded-full bg-line pl-10 pr-4 text-[15px] outline-none placeholder:text-ink-3 focus-visible:ring-2 focus-visible:ring-cobalt"
                    />
                  </form>
                  <label className="t-meta flex items-center gap-2 text-ink-2">
                    Live gate
                    <select
                      value={search.gate ?? ''}
                      onChange={(e) =>
                        set({ gate: gates.find((g) => g === e.target.value) })
                      }
                      className="h-11 rounded-full bg-line px-4 text-[15px] text-ink"
                    >
                      <option value="">All</option>
                      {gates.map((g) => (
                        <option key={g} value={g}>
                          {g[0].toUpperCase() + g.slice(1)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="t-meta flex items-center gap-2 text-ink-2">
                    Sort
                    <select
                      value={sort}
                      onChange={(e) =>
                        set({ sort: sorts.find((x) => x === e.target.value) })
                      }
                      className="h-11 rounded-full bg-line px-4 text-[15px] text-ink"
                    >
                      {sorts.map((x) => (
                        <option key={x} value={x}>
                          {sortLabel[x]}
                        </option>
                      ))}
                    </select>
                  </label>
                  {pages.isFetching && !pages.isFetchingNextPage ? (
                    <span className="t-meta text-ink-3">Updating</span>
                  ) : null}
                </div>
              </div>

              <p className="t-meta num mt-6 text-ink-3" aria-live="polite">
                {total === null
                  ? `Showing ${int(loaded.length)} ${noun}`
                  : `Showing ${int(loaded.length)} of ${int(total)} ${noun}`}
                , {sortSentence[sort]}. {int(first.counts.priced)} priced of{' '}
                {int(first.counts.open)} open. As of {dateTime(first.asOf)}.
              </p>
              <PdNote className="t-meta mt-1 max-w-[70ch] text-ink-3" />
              {clientFiltered ? (
                <p className="t-meta num mt-1 text-ink-3">
                  The live gate filter applies to the {int(loaded.length)}{' '}
                  loaded offers. {int(rows.length)} match.
                </p>
              ) : null}
              {!search.verdict && count('over_limit') > 0 ? (
                <div
                  role="note"
                  className="mt-4 flex items-start gap-3 rounded-2xl bg-[color-mix(in_srgb,var(--fail)_10%,transparent)] px-4 py-3 text-[15px] text-fail"
                >
                  <AlertTriangle
                    className="mt-0.5 size-5 shrink-0"
                    aria-hidden
                  />
                  <p>
                    <span className="font-medium">
                      {int(count('over_limit'))}{' '}
                      {count('over_limit') === 1
                        ? 'offer lends'
                        : 'offers lend'}{' '}
                      more than the collateral can cover at expiry.
                    </span>{' '}
                    They are hidden below.{' '}
                    <button
                      type="button"
                      className="underline underline-offset-4"
                      onClick={() => set({ verdict: 'over_limit' })}
                    >
                      Show them
                    </button>
                  </p>
                </div>
              ) : null}
              {first.offersSource.fallback ? (
                <p
                  role="status"
                  className="mt-3 rounded-2xl bg-[color-mix(in_srgb,var(--watch)_14%,transparent)] px-4 py-3 text-sm text-watch"
                >
                  Snapshot fallback: the live chain read failed, so offers come
                  from the saved snapshot
                  {first.offersSource.reason
                    ? ` (${first.offersSource.reason})`
                    : ''}
                  .
                </p>
              ) : first.offersSource.source === 'snapshot' ? (
                <p className="t-meta mt-2 text-ink-3">
                  Offers are read from a saved snapshot as of{' '}
                  {dateTime(first.offersSource.asOf)}.
                </p>
              ) : null}
            </div>

            {rows.length === 0 ? (
              <div className="mt-6">
                <EmptyState title="No offers match">
                  Try clearing a filter
                  {pages.hasNextPage ? ' or load more offers.' : '.'}
                </EmptyState>
              </div>
            ) : (
              <>
                <ul className="mt-6 grid grid-cols-1 gap-4 md:hidden">
                  {rows.map((r) => (
                    <li key={r.offer}>
                      <OfferCard row={r} />
                    </li>
                  ))}
                </ul>
                <div className="mt-6 hidden overflow-x-auto md:block">
                  <table className="w-full min-w-[1100px] border-collapse text-[14px]">
                    <caption className="sr-only">
                      Open Offerbook offers scored by the model
                    </caption>
                    <thead>
                      <tr className="t-meta text-left text-ink-3">
                        <th scope="col" className="px-3 py-3 pl-5 font-medium">
                          Collateral
                        </th>
                        <th scope="col" className="px-3 py-3 font-medium">
                          Verdict
                        </th>
                        <th scope="col" className="px-3 py-3 font-medium">
                          Live gate
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-right font-medium"
                        >
                          Offered APY
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-right font-medium"
                        >
                          Break-even
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-right font-medium"
                        >
                          <span className="inline-flex items-center gap-1">
                            Expected profit{' '}
                            {sort === 'profit_desc' ? (
                              <ArrowDown className="size-3" aria-hidden />
                            ) : null}
                          </span>
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-right font-medium"
                        >
                          <span className="inline-flex items-center gap-1">
                            Edge{' '}
                            {sort === 'edge_asc' ? (
                              <ArrowUp className="size-3" aria-hidden />
                            ) : sort === 'edge_desc' ? (
                              <ArrowDown className="size-3" aria-hidden />
                            ) : null}
                          </span>
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-right font-medium"
                        >
                          Default prob. and loss
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-right font-medium"
                        >
                          Max LTV
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-right font-medium"
                        >
                          Size
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 text-right font-medium"
                        >
                          Term
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 font-medium"
                          title={first.jupLendLabel}
                        >
                          Jupiter Lend
                        </th>
                        <th
                          scope="col"
                          className="px-3 py-3 pr-5 text-right font-medium"
                        >
                          Offer
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr
                          key={r.offer}
                          className="h-20 cursor-pointer transition-colors duration-[400ms] ease-out-quint hover-hover:bg-[color-mix(in_srgb,var(--ink)_3%,transparent)]"
                          onClick={() =>
                            void navigate({
                              to: '/offer/$offerId',
                              params: { offerId: r.offer },
                            })
                          }
                        >
                          <th
                            scope="row"
                            className="px-3 py-3 pl-5 text-left font-normal"
                          >
                            <Link
                              to="/collateral/$mint"
                              params={{ mint: r.collateralMint }}
                              onClick={(e) => e.stopPropagation()}
                              className="font-medium hover-hover:text-cobalt"
                            >
                              {r.symbol ?? 'Unknown'}
                            </Link>
                            {(r.priceDeviationPct ?? 0) > 5 ? (
                              <span
                                className="ml-2 inline-flex align-[-2px] text-watch"
                                title={`Price sources differ by ${(r.priceDeviationPct ?? 0).toFixed(1)}%`}
                              >
                                <AlertTriangle className="size-4" aria-hidden />
                                <span className="sr-only">
                                  Price sources differ by{' '}
                                  {(r.priceDeviationPct ?? 0).toFixed(1)}%
                                </span>
                              </span>
                            ) : null}
                            {r.feeProfile ? (
                              <span className="ml-2">
                                <Tag>Fee profile</Tag>
                              </span>
                            ) : null}
                          </th>
                          <Cells row={r} data={first} />
                          <td className="px-3 py-3 pr-5 text-right">
                            <Link
                              to="/offer/$offerId"
                              params={{ offerId: r.offer }}
                              onClick={(e) => e.stopPropagation()}
                              className="text-cobalt underline-offset-4 hover-hover:underline"
                            >
                              Rate
                              <span className="sr-only"> this offer</span>
                            </Link>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            {pages.error ? (
              <div className="mt-6">
                <ErrorState
                  compact
                  error={pages.error}
                  onRetry={() => void pages.fetchNextPage()}
                />
              </div>
            ) : null}
            {pages.hasNextPage ? (
              <div className="mt-6 flex justify-center">
                <Button
                  variant="ghost"
                  disabled={pages.isFetchingNextPage}
                  onClick={() => void pages.fetchNextPage()}
                >
                  {pages.isFetchingNextPage ? 'Loading' : 'Load more'}
                </Button>
              </div>
            ) : null}
            <div className="mt-8 flex flex-col gap-2 text-ink-3">
              <p className="t-meta max-w-[80ch]">{first.jupLendLabel}</p>
              <p className="t-meta max-w-[80ch]">{first.liveLabel}</p>
              <Attribution onchain />
              <p className="t-meta">
                <ExtLink href={bookCsvUrl(sort, wanted, q)}>
                  Download this view as CSV
                </ExtLink>
              </p>
            </div>
          </>
        ) : null}
      </PageBody>
    </>
  )
}
