import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { BookRow } from '@/lib/api/queries'
import { Panel } from '@/components/layout/Panel'
import { FadeUp } from '@/components/motion/FadeUp'
import { Num } from '@/components/motion/Num'
import { ScrollHeading } from '@/components/motion/ScrollHeading'
import { VerdictPill } from '@/components/ui/Pills'
import { SeeMore } from '@/components/ui/SeeMore'
import { Attribution } from '@/components/ui/Attribution'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import { PricingNote } from '@/lib/api/pricing'
import { useFreshness } from '@/lib/api/freshness'
import { bookQuery } from '@/lib/api/queries'
import { cnm } from '@/utils/style'
import { SRC } from '@/lib/xraySources'

type Verdict = NonNullable<BookRow['verdict']>

const groups: Array<{
  title: string
  verdicts: Array<Verdict>
  pill: Verdict
  line: string
}> = [
  {
    title: 'Over limit',
    verdicts: ['over_limit'],
    pill: 'over_limit',
    line: 'The loan is larger than the collateral can cover at expiry.',
  },
  {
    title: 'Generous',
    verdicts: ['generous'],
    pill: 'generous',
    line: 'Pays well above break-even and sits inside the LTV limit.',
  },
  {
    title: 'Fair or underpriced',
    verdicts: ['fair', 'underpriced'],
    pill: 'fair',
    line: 'Pays about what the risk needs, or less.',
  },
]

export function VerdictCards() {
  const { data, isPending, error, refetch } = useQuery(bookQuery())
  const live = useFreshness().state === 'live'
  const total = data
    ? Object.values(data.counts.verdicts).reduce((n, v) => n + v, 0)
    : null
  return (
    <Panel
      className="section-pad"
      api={{ title: 'Verdict groups', sources: SRC.book }}
    >
      <div className="wrap flex flex-col items-center gap-5 text-center">
        <ScrollHeading
          text="Is the rate worth the risk?"
          className="t-section"
        />
        <p className="t-lead max-w-[36rem] text-ink-2">
          Edge is the offered APY minus break-even. Most offers clear it. Some
          still lend more than their collateral can cover.
        </p>
        <SeeMore to="/book" />
      </div>
      {error ? (
        <div className="wrap mt-12">
          <ErrorState error={error} onRetry={() => void refetch()} />
        </div>
      ) : total === 0 ? (
        <div className="wrap mt-12">
          <EmptyState title="No priced offers">
            {data ? (
              <PricingNote
                counts={data.counts}
                fallback="The book has no scored offers in this snapshot."
              />
            ) : (
              'The book has no scored offers in this snapshot.'
            )}
          </EmptyState>
        </div>
      ) : (
        <ul className="wrap mt-12 grid grid-cols-1 gap-6 md:grid-cols-3">
          {groups.map((g, i) => {
            const count = data
              ? g.verdicts.reduce(
                  (n, v) => n + (data.counts.verdicts[v] ?? 0),
                  0,
                )
              : null
            const symbols = data
              ? [
                  ...new Map(
                    data.rows
                      .filter(
                        (r) =>
                          r.verdict &&
                          g.verdicts.includes(r.verdict) &&
                          r.symbol !== null,
                      )
                      .map((r) => [r.symbol ?? '', r.collateralMint] as const),
                  ),
                ]
              : []
            const warn = g.pill === 'over_limit'
            return (
              <li key={g.title}>
                <FadeUp index={i} className="h-full">
                  <div
                    className={cnm(
                      'relative flex h-full min-h-[320px] flex-col gap-5 rounded-[24px] bg-[#fbfbfb] p-8 transition-shadow duration-[400ms] ease-out-quint dark:bg-panel',
                      warn
                        ? 'shadow-[0_0_0_1.5px_color-mix(in_srgb,var(--fail)_45%,transparent)]'
                        : 'shadow-[0_0_0_1px_rgba(21,23,26,0.05)] hover-hover:shadow-[0_0_0_1px_rgba(21,23,26,0.05),0_8px_20px_rgba(33,29,29,0.06)]',
                    )}
                  >
                    <VerdictPill verdict={g.pill} />
                    <Link
                      to="/book"
                      search={{ verdict: g.verdicts[0] }}
                      className="text-2xl font-[450] tracking-[-0.03em] after:absolute after:inset-0 after:rounded-[24px] after:content-['']"
                    >
                      {g.title}
                    </Link>
                    <p
                      className={cnm(
                        'text-ink-2',
                        warn && 'font-medium text-ink',
                      )}
                    >
                      {warn && count !== null
                        ? `${count.toLocaleString('en-US')} ${count === 1 ? 'offer lends' : 'offers lend'} more than the collateral can cover at expiry.`
                        : g.line}
                    </p>
                    <div
                      className={cnm(
                        'num flex items-baseline gap-2 font-[550] leading-none tracking-[-0.04em]',
                        warn ? 'text-5xl' : 'text-3xl text-ink-2',
                      )}
                    >
                      {count === null ? (
                        <Skeleton className="h-12 w-24" />
                      ) : (
                        <>
                          <Num value={count} />
                          <span className="text-lg font-normal tracking-normal text-ink-2">
                            {count === 1 ? 'offer' : 'offers'}
                          </span>
                        </>
                      )}
                    </div>
                    {count !== null && count < 3 ? (
                      <p className="t-meta text-ink-3">
                        Most offers on the book{' '}
                        {live ? 'right now' : 'in this snapshot'} are generous
                        or over the limit.
                      </p>
                    ) : null}
                    <div
                      className="mt-auto flex flex-wrap gap-1.5"
                      aria-label="Collateral in this group"
                    >
                      {isPending
                        ? null
                        : symbols.slice(0, 6).map(([s, mint]) => (
                            <Link
                              key={s}
                              to="/collateral/$mint"
                              params={{ mint }}
                              className="relative rounded-full bg-line-strong px-3 py-1 text-xs font-medium text-ink-2 transition-colors duration-[400ms] hover-hover:text-ink"
                            >
                              {s}
                            </Link>
                          ))}
                      {symbols.length > 6 ? (
                        <span className="rounded-full bg-line px-3 py-1 text-xs text-ink-3">
                          +{symbols.length - 6}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </FadeUp>
              </li>
            )
          })}
        </ul>
      )}
      <Attribution
        onchain
        className="wrap mt-8 flex flex-wrap justify-center gap-x-3"
      />
    </Panel>
  )
}
