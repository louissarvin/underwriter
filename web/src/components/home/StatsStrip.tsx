import { useQuery } from '@tanstack/react-query'
import type { Format } from '@number-flow/react'
import type { ReactNode } from 'react'
import { Panel } from '@/components/layout/Panel'
import { FadeUp } from '@/components/motion/FadeUp'
import { Num } from '@/components/motion/Num'
import { Attribution } from '@/components/ui/Attribution'
import { ErrorState, Skeleton } from '@/components/ui/States'
import { useHydrated } from '@/lib/hydrated'
import { useFreshness } from '@/lib/api/freshness'
import { bookQuery, statsQuery } from '@/lib/api/queries'
import { useRatings } from '@/lib/api/useRatings'
import { dateTime, int, pct, utcStamp } from '@/utils/format'
import { SRC } from '@/lib/xraySources'

const usdCompact = {
  style: 'currency',
  currency: 'USD',
  notation: 'compact',
  maximumFractionDigits: 1,
} as const

const pctFmt = { style: 'percent', maximumFractionDigits: 1 } as const

function Stat({
  value,
  label,
  note,
  loading,
  format,
}: {
  value: number | null
  label: string
  note?: ReactNode
  loading: boolean
  format?: Format
}) {
  return (
    <div className="flex flex-col items-center gap-1 py-6 text-center md:px-3 md:py-2">
      <dd className="num text-[40px] font-[550] leading-[1.1] tracking-[-0.03em] text-cobalt">
        {loading ? (
          <Skeleton className="h-12 w-28" />
        ) : value === null ? (
          <span className="text-ink-3">n/a</span>
        ) : (
          <Num value={value} format={format} />
        )}
      </dd>
      <dt className="text-ink-2">{label}</dt>
      {note ? <p className="t-meta num text-ink-3">{note}</p> : null}
    </div>
  )
}

export function StatsStrip() {
  const book = useQuery(bookQuery())
  const stats = useQuery(statsQuery())
  const rated = useRatings()
  const hydrated = useHydrated()
  const fresh = useFreshness()
  const failed = book.error ?? stats.error ?? rated.error
  const s = hydrated ? stats.data : undefined
  const heading =
    !hydrated || fresh.state === 'unknown'
      ? 'The Jupiter order book'
      : fresh.state === 'live'
        ? 'The Jupiter order book, right now'
        : fresh.asOf
          ? `The Jupiter order book on ${utcStamp(fresh.asOf)}`
          : 'The Jupiter order book'
  return (
    <Panel
      className="py-16 md:py-20"
      api={{ title: 'The book in numbers', sources: SRC.stats }}
    >
      <div className="wrap text-center">
        <FadeUp>
          <h2 className="t-h3 text-ink-1">{heading}</h2>
        </FadeUp>
        <FadeUp index={1}>
          <dl className="mt-12 grid grid-cols-1 divide-y divide-line-strong md:grid-cols-5 md:divide-x md:divide-y-0">
            <Stat
              value={book.data?.counts.scored ?? null}
              label="open offers scored"
              loading={book.isPending && !book.error}
            />
            <Stat
              value={s?.loans ?? null}
              label="loans tracked"
              note="Every Offerbook loan, NFT collateral included"
              loading={!hydrated || (stats.isPending && !stats.error)}
            />
            <Stat
              value={s?.defaultRate ?? null}
              label="default rate"
              format={pctFmt}
              note={
                s?.defaultRate !== undefined && s.defaultRate95
                  ? `95% CI ${pct(s.defaultRate95.low, 1)} to ${pct(s.defaultRate95.high, 1)}, ${int(s.resolved ?? 0)} resolved`
                  : undefined
              }
              loading={!hydrated || (stats.isPending && !stats.error)}
            />
            <Stat
              value={rated.count}
              label="collateral mints rated"
              loading={rated.isPending && !rated.error}
            />
            <Stat
              value={s?.principalUsd ?? null}
              label="lent through Offerbook"
              loading={!hydrated || (stats.isPending && !stats.error)}
              format={usdCompact}
            />
          </dl>
        </FadeUp>
        {failed ? (
          <ErrorState
            compact
            error={failed}
            className="mx-auto mt-8 max-w-md items-center text-center"
            onRetry={() => {
              void book.refetch()
              void stats.refetch()
              void rated.refetch()
            }}
          />
        ) : null}
        {book.data ? (
          <p className="t-meta mt-12 text-ink-4">
            Offers as of {dateTime(book.data.asOf)}. Model{' '}
            {book.data.modelVersion}.
          </p>
        ) : null}
        <Attribution
          onchain
          className="mt-3 flex flex-wrap justify-center gap-x-3"
        />
      </div>
    </Panel>
  )
}
