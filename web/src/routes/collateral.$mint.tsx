import { useQuery } from '@tanstack/react-query'
import {
  Link,
  createFileRoute,
  notFound,
  rootRouteId,
} from '@tanstack/react-router'
import { ArrowLeft, Check, X } from 'lucide-react'
import { useState } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { BookRow } from '@/lib/api/queries'
import type { HistoryDays, LoanHistory } from '@/lib/api/collateral'
import { PriceChart } from '@/components/chart/PriceChart'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { PriceCheck } from '@/components/offer/PriceCheck'
import { BrowserVerified } from '@/components/offer/BrowserVerified'
import { Attribution } from '@/components/ui/Attribution'
import { ExternalButton } from '@/components/ui/Button'
import { CopyAddress } from '@/components/ui/CopyAddress'
import { ExtLink } from '@/components/ui/ExtLink'
import { Card, Rows } from '@/components/ui/Facts'
import { GatePill, Tag, VerdictPill } from '@/components/ui/Pills'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import { ApiError } from '@/lib/api/client'
import {
  HAIRCUT_USD,
  HISTORY_DAYS,
  WRAPPED_SOL,
  collateralHistoryQuery,
  collateralOffersQuery,
  haircutQuery,
  historyQuery,
  poolIsSuspect,
  rateCardQuery,
  tokenQuery,
} from '@/lib/api/collateral'
import { ratingQuery } from '@/lib/api/queries'
import { humanChecks } from '@/lib/attest'
import { fromProvenance, useXrayCard, uw } from '@/lib/xray'
import { bookPanelSources } from '@/lib/xraySources'
import { SimilarLine } from '@/components/offer/SimilarLoans'
import { similarQuery } from '@/lib/api/similar'
import { siteMeta } from '@/lib/seo'
import {
  isPubkey,
  safeExplorerUrl,
  safeOfferbookUrl,
  shortAddr,
} from '@/lib/solana'
import {
  age,
  apyText,
  dateOnly,
  dateTime,
  edgeText,
  int,
  pct,
  price,
  usd,
} from '@/utils/format'
import { cnm } from '@/utils/style'

const META_WAIT_MS = 2500
const ISO_STAMP = /\d{4}-\d{2}-\d{2}T[\d:.]+Z/g

const timeout = (ms: number) =>
  new Promise<null>((resolve) => setTimeout(resolve, ms, null))

export const Route = createFileRoute('/collateral/$mint')({
  beforeLoad: ({ params }) => {
    if (!isPubkey(params.mint)) throw notFound({ routeId: rootRouteId })
  },
  // Warms the cache so SSR can name the token; a slow or failed API falls back to generic meta
  loader: async ({ context, params }) => {
    const t = await Promise.race([
      context.queryClient.ensureQueryData(tokenQuery(params.mint)),
      timeout(META_WAIT_MS),
    ]).catch(() => null)
    return { symbol: t?.market.symbol ?? null }
  },
  head: ({ params, loaderData }) => {
    const symbol = loaderData?.symbol
    return {
      meta: siteMeta({
        title: symbol
          ? `${symbol} as collateral | Underwriter`
          : 'Collateral | Underwriter',
        description: symbol
          ? `${symbol} on Jupiter Offerbook: open offers, loan history, break-even rates, exit haircut and the on-chain rating.`
          : 'One Offerbook collateral: open offers, loan history, break-even rates, exit haircut and the on-chain rating.',
        path: `/collateral/${params.mint}`,
      }),
    }
  },
  component: CollateralPage,
})

/** Skeleton while loading, the section's own error otherwise. A 404 reads as an empty section. */
function Async<T>({
  q,
  missing,
  skeleton = 'h-40',
  children,
}: {
  q: UseQueryResult<T>
  missing?: ReactNode
  skeleton?: string
  children: (data: T) => ReactNode
}) {
  if (q.isPending) return <Skeleton className={cnm(skeleton, 'rounded-2xl')} />
  if (q.error) {
    if (missing && q.error instanceof ApiError && q.error.status === 404)
      return <p className="text-ink-2">{missing}</p>
    return (
      <ErrorState
        compact
        className="bg-panel"
        error={q.error}
        onRetry={() => void q.refetch()}
      />
    )
  }
  return children(q.data)
}

function PriceHistory({ mint }: { mint: string }) {
  const [days, setDays] = useState<HistoryDays>(30)
  const q = useQuery(historyQuery(mint, days))
  const x = useXrayCard('Price', [
    uw('GET /market/history/{mint}'),
    ...fromProvenance(q.data?.provenance),
  ])
  return (
    <div
      className={cnm(
        'relative rounded-[28px] bg-surface p-6 shadow-[0_0_0_1px_var(--color-line),0_24px_60px_rgba(21,23,26,0.1)] md:p-8',
        x.className,
      )}
    >
      {x.badge}
      <div className="mb-5 flex items-center justify-between gap-3">
        <h2 className="t-h3">Price</h2>
        <div role="group" aria-label="Chart range" className="flex gap-1">
          {HISTORY_DAYS.map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={d === days}
              onClick={() => setDays(d)}
              className={cnm(
                'h-8 rounded-full px-3 text-sm font-medium transition-colors duration-[400ms]',
                d === days
                  ? 'bg-ink text-paper'
                  : 'bg-line text-ink-2 hover-hover:text-ink',
              )}
            >
              {d}D
            </button>
          ))}
        </div>
      </div>
      {q.isPending ? (
        <Skeleton className="h-[300px] rounded-2xl" />
      ) : q.error ? (
        <ErrorState
          compact
          className="bg-panel"
          error={q.error}
          onRetry={() => void q.refetch()}
        />
      ) : q.data.candles.length < 2 ? (
        <EmptyState compact title="No price history for this window" />
      ) : (
        <PriceChart candles={q.data.candles} />
      )}
    </div>
  )
}

function OpenOffers({ mint, symbol }: { mint: string; symbol: string | null }) {
  const q = useQuery(collateralOffersQuery(mint))
  return (
    <Card
      title="Open offers"
      note="Lend offers with this collateral, best edge first."
      api={bookPanelSources('GET /book/?q={mint}')}
    >
      <Async q={q} skeleton="h-48">
        {(d) =>
          d.rows.length === 0 ? (
            <EmptyState compact title="No open offers on this collateral">
              Nobody is offering to lend against it in this snapshot.
            </EmptyState>
          ) : (
            <>
              <OffersTable rows={d.rows} />
              <p className="t-meta num mt-4 text-ink-3">
                Showing {int(d.rows.length)} of {int(d.page.total)}.{' '}
                <Link
                  to="/book"
                  search={{ q: symbol ?? mint, verdict: 'all' }}
                  className="text-cobalt underline-offset-4 hover-hover:underline"
                >
                  See them in the book
                </Link>
              </p>
            </>
          )
        }
      </Async>
    </Card>
  )
}

function OffersTable({ rows }: { rows: Array<BookRow> }) {
  const th = 'px-3 py-2 text-right font-medium'
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-[14px]">
        <caption className="sr-only">Open offers for this collateral</caption>
        <thead>
          <tr className="t-meta text-left text-ink-3">
            <th scope="col" className="py-2 pr-3 font-medium">
              Offer
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Verdict
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Live gate
            </th>
            <th scope="col" className={th}>
              Offered APY
            </th>
            <th scope="col" className={th}>
              Break-even
            </th>
            <th scope="col" className={th}>
              Edge
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.offer} className="border-t border-line">
              <td className="py-3 pr-3">
                <Link
                  to="/offer/$offerId"
                  params={{ offerId: r.offer }}
                  className="num font-medium hover-hover:text-cobalt"
                >
                  {usd(r.principalUsd, true)}
                  <span className="ml-1.5 font-normal text-ink-3">
                    {r.termDays}d
                  </span>
                </Link>
              </td>
              <td className="px-3 py-3">
                <VerdictPill
                  verdict={r.status === 'priced' ? r.verdict : null}
                />
              </td>
              <td className="px-3 py-3">
                <GatePill gate={r.live?.gate} />
              </td>
              <td className="num px-3 py-3 text-right">{apyText(r.apy)}</td>
              <td className="num px-3 py-3 text-right">
                {apyText(r.breakEvenApy)}
              </td>
              <td className="num px-3 py-3 text-right">{edgeText(r.edge)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function median(xs: Array<number>): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Base rate at the median LTV of the open offers, for a 7 day loan. */
function SimilarCompact({ mint }: { mint: string }) {
  const offers = useQuery(collateralOffersQuery(mint))
  const ltv = median(
    (offers.data?.rows ?? []).flatMap((r) =>
      r.impliedLtv === null ? [] : [r.impliedLtv],
    ),
  )
  const q = useQuery(similarQuery(mint, ltv, 7))
  if (!q.data) return null
  return (
    <Card
      title="Loans like these"
      note="At the median LTV of the open offers, for a 7 day loan."
      api={[
        uw(
          'GET /backtest/similar',
          'base rate from reports/lender-returns.json',
        ),
      ]}
    >
      <p className="text-ink-2">
        <SimilarLine d={q.data} />
      </p>
      <p className="t-meta mt-3 text-ink-3">
        Exploratory. A base rate from resolved past loans, not a prediction.
      </p>
    </Card>
  )
}

function RateGrid({ mint }: { mint: string }) {
  const q = useQuery(rateCardQuery(mint))
  return (
    <Card
      title="Break-even APY"
      note="The lowest rate that pays for the risk, by loan-to-value and term."
      api={[uw('GET /rate/card/{mint}'), ...fromProvenance(q.data?.provenance)]}
    >
      <Async q={q} skeleton="h-64">
        {(c) => {
          const terms = c.terms
          const ltvs = terms[0]?.breakEvenApyByLtv.map((x) => x.ltv) ?? []
          return (
            <div className="flex flex-col gap-6">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[420px] border-collapse text-[14px]">
                  <caption className="sr-only">
                    Break-even APY by LTV and term
                  </caption>
                  <thead>
                    <tr className="t-meta text-ink-3">
                      <th
                        scope="col"
                        className="py-2 pr-3 text-left font-medium"
                      >
                        LTV
                      </th>
                      {terms.map((t) => (
                        <th
                          key={t.days}
                          scope="col"
                          className="px-3 py-2 text-right font-medium"
                        >
                          {t.days}d
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {ltvs.map((ltv) => (
                      <tr key={ltv} className="border-t border-line">
                        <th
                          scope="row"
                          className="num py-2.5 pr-3 text-left font-normal text-ink-2"
                        >
                          {pct(ltv, 0)}
                        </th>
                        {terms.map((t) => (
                          <td
                            key={t.days}
                            className="num px-3 py-2.5 text-right"
                          >
                            {apyText(
                              t.breakEvenApyByLtv.find((x) => x.ltv === ltv)
                                ?.breakEvenApy,
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Rows
                items={[
                  ['Annual volatility', pct(c.sigmaAnnual, 0)],
                  ['Rug risk per year', pct(c.rug.perYear, 2)],
                  ['Hurdle rate', pct(c.hurdle.apy, 2)],
                ]}
              />
              <p className="t-meta text-ink-3">
                {c.calibration.label.replace(ISO_STAMP, (m) => dateTime(m))}.{' '}
                {c.label}. Model {c.modelVersion}, as of {dateTime(c.asOf)}.
              </p>
            </div>
          )
        }}
      </Async>
    </Card>
  )
}

const monthLabel = (m: string) =>
  new Intl.DateTimeFormat('en-US', {
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${m}-01T00:00:00Z`))

function MonthBars({ months }: { months: LoanHistory['byMonth'] }) {
  const max = Math.max(...months.map((m) => m.loans), 1)
  return (
    <div>
      <p className="t-meta text-ink-3">Loans per month, defaults in red</p>
      <ul
        className="mt-3 flex h-28 items-end gap-2"
        aria-label={`Loans per month: ${months.map((m) => `${m.month} ${m.loans}, ${m.defaults} defaults`).join('; ')}`}
      >
        {months.map((m) => (
          <li
            key={m.month}
            className="flex h-full min-w-0 flex-1 flex-col justify-end gap-1"
          >
            <span className="num text-center text-[11px] text-ink-2">
              {m.loans}
            </span>
            <div
              className="flex w-full flex-col overflow-hidden rounded-md bg-cobalt/85"
              style={{ height: `${Math.max(6, (m.loans / max) * 72)}px` }}
            >
              <div
                className="bg-fail"
                style={{ height: `${(m.defaults / m.loans) * 100}%` }}
              />
            </div>
            <span className="t-meta text-center text-[11px] text-ink-3">
              {monthLabel(m.month)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function LoanRecord({ mint }: { mint: string }) {
  const q = useQuery(collateralHistoryQuery(mint))
  return (
    <Card
      title="Loan history"
      note="Every Offerbook loan taken against this collateral."
      api={[
        uw('GET /offerbook/collateral/{mint}'),
        {
          provider: 'Offerbook',
          endpoint: 'Offerbook loan accounts on Solana mainnet',
          note: 'decoded by the API, via /offerbook/collateral',
        },
      ]}
    >
      <Async
        q={q}
        skeleton="h-56"
        missing="No Offerbook loan has used this collateral."
      >
        {(d) => {
          const a = d.aggregate
          return (
            <div className="flex flex-col gap-6">
              <Rows
                cols={2}
                items={[
                  ['Loans', int(a.loans)],
                  ['Volume', usd(a.principalUsd, true)],
                  [
                    'Defaults',
                    `${int(a.defaults)} of ${int(a.resolved)} resolved`,
                  ],
                  [
                    'Default rate',
                    a.defaultRate == null ? 'n/a' : pct(a.defaultRate, 1),
                  ],
                  [
                    '95% interval',
                    a.defaultRate95
                      ? `${pct(a.defaultRate95.low, 1)} to ${pct(a.defaultRate95.high, 1)}`
                      : 'n/a',
                  ],
                  [
                    'Median APY',
                    a.medianApyPct == null
                      ? 'n/a'
                      : `${a.medianApyPct}% over ${a.medianTermDays ?? 'n/a'}d`,
                  ],
                ]}
              />
              {d.byMonth.length > 0 ? <MonthBars months={d.byMonth} /> : null}
              <p className="t-meta text-ink-3">
                The default rate counts every past loan on this collateral. The
                model&rsquo;s default probability looks forward at one offer.
                Most defaults are borrowers who forget to repay while the
                collateral is still worth more than the loan, so a default
                usually is not a loss.
              </p>
              <p className="t-meta text-ink-3">
                {int(a.outcomes.repaid)} repaid, {int(a.outcomes.active)}{' '}
                active, {int(a.outcomes.defaultedClaimed)} defaulted and
                claimed, {int(a.outcomes.overdueUnclaimed)} overdue. First loan{' '}
                {dateOnly(a.firstLoanAt)}, latest {dateOnly(a.lastLoanAt)}.
              </p>
            </div>
          )
        }}
      </Async>
    </Card>
  )
}

function Market({ mint }: { mint: string }) {
  const q = useQuery(tokenQuery(mint))
  return (
    <Card
      title="Market"
      note="Price, liquidity and holders right now."
      api={[
        uw('GET /market/token/{mint}'),
        ...fromProvenance(q.data?.provenance),
      ]}
    >
      <Async q={q} skeleton="h-56">
        {(t) => {
          const m = t.market
          const o = t.overlay
          // The widened screen returns many dust pools; show the deepest few
          const pools = m.topPools
            .filter((p) => !poolIsSuspect(p) && (p.reserveUsd ?? 0) >= 1000)
            .sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))
            .slice(0, 5)
          const excluded = m.topPools.filter((p) => poolIsSuspect(p))
          const verified =
            m.reserveUsdVerified ??
            (excluded.length === 0 ? m.totalReserveUsd : null)
          return (
            <div className="flex flex-col gap-6">
              <Rows
                cols={2}
                items={[
                  ['Price', price(m.priceUsd)],
                  [
                    mint === WRAPPED_SOL
                      ? 'Wrapped supply value'
                      : 'Market cap',
                    usd(m.marketCapUsd, true),
                  ],
                  ['Verified pool liquidity', usd(verified, true)],
                  ['Volume, 24h', usd(m.volume24hUsd, true)],
                  [
                    'Holders',
                    o?.holderCount == null ? 'n/a' : int(o.holderCount),
                  ],
                  [
                    'Top 10 hold',
                    o?.top10Pct == null ? 'n/a' : `${o.top10Pct.toFixed(1)}%`,
                  ],
                ]}
              />
              {o ? (
                <div className="flex flex-wrap gap-2">
                  <Tag tone={o.mintAuthority ? 'fail' : 'pass'}>
                    {o.mintAuthority
                      ? 'Mint authority set'
                      : 'No mint authority'}
                  </Tag>
                  <Tag tone={o.freezeAuthority ? 'fail' : 'pass'}>
                    {o.freezeAuthority
                      ? 'Freeze authority set'
                      : 'No freeze authority'}
                  </Tag>
                </div>
              ) : null}
              {pools.length > 0 ? (
                <div>
                  <p className="t-meta text-ink-3">Top pools</p>
                  <ul className="mt-2 divide-y divide-line">
                    {pools.map((p) => (
                      <li
                        key={p.address}
                        className="flex items-baseline justify-between gap-3 py-2.5 text-[14px]"
                      >
                        <span>
                          {p.name}
                          <span className="t-meta ml-2 text-ink-3">
                            {p.dex}
                          </span>
                        </span>
                        <span className="num text-ink-2">
                          {usd(p.reserveUsd, true)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {excluded.length > 0 ? (
                <details className="t-meta text-ink-3">
                  <summary className="cursor-pointer select-none">
                    Reported{' '}
                    {usd(m.reserveUsdReported ?? m.totalReserveUsd, true)},{' '}
                    {excluded.length} {excluded.length === 1 ? 'pool' : 'pools'}{' '}
                    excluded
                  </summary>
                  <ul className="mt-2 flex flex-col gap-2">
                    {excluded.map((p) => (
                      <li key={p.address}>
                        <span className="text-ink-2">
                          {p.name} on {p.dex}, {usd(p.reserveUsd, true)}
                          reported.
                        </span>{' '}
                        {p.suspectReason ??
                          'Reported liquidity far above its trading.'}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}

              <Attribution
                onchain
                onchainUrl={t.attribution?.onchainUrl ?? undefined}
                className="flex flex-wrap gap-x-3"
              />
            </div>
          )
        }}
      </Async>
    </Card>
  )
}

function Haircut({ mint }: { mint: string }) {
  const q = useQuery(haircutQuery(mint))
  const card = useQuery(rateCardQuery(mint))
  return (
    <Card
      title="Exit haircut"
      note={`What selling this token through Jupiter costs, quoted around a ${usd(HAIRCUT_USD)} position.`}
      api={[
        uw('GET /market/haircut/{mint}?usd=1000'),
        {
          provider: 'Jupiter',
          endpoint: 'Swap V2 order quotes',
          note: 'exit quotes, via /market/haircut',
        },
        ...fromProvenance(q.data?.provenance),
      ]}
    >
      <Async q={q} skeleton="h-40">
        {(h) => {
          const quoted = h.points.filter((p) => p.haircut != null)
          const est = card.data?.haircut
          return (
            <div className="flex flex-col gap-4">
              {quoted.length > 0 ? (
                <table className="w-full border-collapse text-[14px]">
                  <caption className="sr-only">
                    Haircut by trade size, from Jupiter quotes
                  </caption>
                  <thead>
                    <tr className="t-meta text-ink-3">
                      <th scope="col" className="py-2 text-left font-medium">
                        Trade size
                      </th>
                      <th scope="col" className="py-2 text-right font-medium">
                        Haircut
                      </th>
                      <th scope="col" className="py-2 text-right font-medium">
                        Price impact
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {quoted.map((p) => (
                      <tr key={p.multiple} className="border-t border-line">
                        <td className="num py-2.5">{usd(p.inUsd, true)}</td>
                        <td className="num py-2.5 text-right">
                          {pct(p.haircut, 1)}
                        </td>
                        <td className="num py-2.5 text-right">
                          {p.priceImpactPct == null
                            ? 'n/a'
                            : `${p.priceImpactPct.toFixed(2)}%`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="text-ink-2">
                  Jupiter returned no quotes for this token.
                  {est
                    ? ` The model estimates a ${pct(est.haircut, 1)} haircut on ${usd(est.sizeUsd, true)} from pool reserves.`
                    : ''}
                </p>
              )}
              {h.note ? <p className="t-meta text-ink-3">{h.note}</p> : null}
            </div>
          )
        }}
      </Async>
    </Card>
  )
}

function Rating({ mint }: { mint: string }) {
  const q = useQuery(ratingQuery(mint))
  return (
    <Card
      title="On-chain rating"
      note="The model's rating, published on Solana devnet and checked again here."
      api={[
        uw('GET /attestations/rating/{mint}'),
        {
          provider: 'Solana',
          endpoint: 'Rating attestation account on devnet (RPC read)',
          note: 'checked by the API, and by your browser in the block below',
        },
      ]}
    >
      <Async
        q={q}
        skeleton="h-56"
        missing={
          <>
            No rating has been published for this collateral.{' '}
            <Link
              to="/attestations"
              className="text-cobalt underline-offset-4 hover-hover:underline"
            >
              See the rated mints
            </Link>
          </>
        }
      >
        {(a) => {
          const explorer = safeExplorerUrl(a.explorer)
          return (
            <div className="flex flex-col gap-5">
              <div className="flex flex-wrap gap-2">
                <Tag tone={a.valid ? 'pass' : 'fail'}>
                  {a.valid ? 'Valid' : 'Failed checks'}
                </Tag>
                {a.stale ? <Tag tone="watch">Stale</Tag> : <Tag>Fresh</Tag>}
                <Tag>{a.cluster}</Tag>
              </div>
              <Rows
                items={[
                  ['Rated', a.ratedAt ? dateTime(a.ratedAt) : 'n/a'],
                  ['Age', age(a.ageSec)],
                  [
                    'Expires',
                    a.expiry
                      ? dateTime(new Date(a.expiry * 1000).toISOString())
                      : 'n/a',
                  ],
                  [
                    'PD, 7 day',
                    a.rating ? pct(a.rating.pd7_ppm / 1e6, 2) : 'n/a',
                  ],
                  [
                    'Max LTV, 7 day',
                    a.rating ? pct(a.rating.max_ltv7_bps / 1e4, 1) : 'n/a',
                  ],
                  [
                    'Break-even, 7 day',
                    a.rating ? pct(a.rating.break_even_apy7, 1) : 'n/a',
                  ],
                ]}
              />
              <ul className="flex flex-col gap-2">
                {humanChecks(a.checks, a.expiry, a.rating !== null).map((c) => (
                  <li key={c.label} className="flex items-center gap-2 text-sm">
                    {c.ok ? (
                      <Check
                        className="size-4 shrink-0 text-pass"
                        aria-hidden
                      />
                    ) : (
                      <X className="size-4 shrink-0 text-fail" aria-hidden />
                    )}
                    <span className="text-ink-2">{c.label}</span>
                  </li>
                ))}
              </ul>
              <BrowserVerified mint={mint} />
              <div className="flex flex-wrap items-center justify-between gap-3">
                <CopyAddress value={a.address} />
                {explorer ? (
                  <ExtLink href={explorer}>View on Solana Explorer</ExtLink>
                ) : null}
              </div>
            </div>
          )
        }}
      </Async>
    </Card>
  )
}

function CollateralPriceCheck({ mint }: { mint: string }) {
  const q = useQuery(tokenQuery(mint))
  return q.data ? <PriceCheck check={q.data.priceCheck} /> : null
}

function CollateralPage() {
  const { mint } = Route.useParams()
  const token = useQuery(tokenQuery(mint))
  const card = useQuery(rateCardQuery(mint))
  const history = useQuery(collateralHistoryQuery(mint))
  const offers = useQuery(collateralOffersQuery(mint))
  const symbol =
    token.data?.market.symbol ??
    card.data?.token.symbol ??
    offers.data?.rows.find((r) => r.symbol)?.symbol ??
    null
  const name = token.data?.market.name ?? card.data?.token.name ?? null
  const lend = safeOfferbookUrl(history.data?.links?.newLendOffer ?? null)
  const gate = card.data?.live?.gate ?? null

  return (
    <>
      <PageHero
        before={
          <Link
            to="/book"
            className="t-meta mb-6 inline-flex items-center gap-1 text-ink-2 hover-hover:text-ink"
          >
            <ArrowLeft className="size-4" aria-hidden /> Book
          </Link>
        }
        eyebrow={
          <>
            <span className="t-eyebrow">Collateral</span>
            {gate ? <GatePill gate={gate} /> : null}
          </>
        }
        title={symbol ?? shortAddr(mint, 6)}
        sub={
          <div className="flex flex-col gap-1.5">
            {name && name !== symbol ? <p>{name}</p> : null}
            <p className="t-meta text-ink-3">
              Mint <CopyAddress value={mint} />
            </p>
          </div>
        }
        actions={
          lend ? (
            <ExternalButton href={lend}>
              Offer a loan on Offerbook
            </ExternalButton>
          ) : null
        }
        visual={<PriceHistory mint={mint} />}
      />
      <PageBody>
        <>
          <OpenOffers mint={mint} symbol={symbol} />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-6">
            <LoanRecord mint={mint} />
            <Market mint={mint} />
          </div>
          <SimilarCompact mint={mint} />
          <CollateralPriceCheck mint={mint} />
          <RateGrid mint={mint} />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-6">
            <Haircut mint={mint} />
            <Rating mint={mint} />
          </div>
        </>
      </PageBody>
    </>
  )
}
