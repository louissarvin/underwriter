import { useQuery } from '@tanstack/react-query'
import type { LenderReturns } from '@/lib/api/queries'
import { Panel } from '@/components/layout/Panel'
import { FadeUp } from '@/components/motion/FadeUp'
import { Num } from '@/components/motion/Num'
import { ScrollHeading } from '@/components/motion/ScrollHeading'
import { BarRows } from '@/components/ui/BarRows'
import { Tag } from '@/components/ui/Pills'
import { SeeMore } from '@/components/ui/SeeMore'
import { Attribution } from '@/components/ui/Attribution'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import { returnsQuery } from '@/lib/api/queries'
import { ci, int } from '@/utils/format'
import { cnm } from '@/utils/style'
import { SRC } from '@/lib/xraySources'

const pctFmt = { style: 'percent', maximumFractionDigits: 1 } as const

export function Headline({
  d,
  compact = false,
}: {
  d: LenderReturns
  compact?: boolean
}) {
  const h = d.headline
  const r = h.capped.realizedApyPrincipalWeighted
  return (
    <>
      <dl className="grid grid-cols-1 gap-px overflow-hidden rounded-3xl bg-line md:grid-cols-3">
        {[
          {
            label: 'Offered APY',
            node: <Num value={h.offeredApyPrincipalWeighted} format={pctFmt} />,
            note: 'Principal-weighted average',
          },
          {
            label: 'Realized APY',
            node: <Num value={r.estimate} format={pctFmt} />,
            note: `95% interval ${ci(r.lo, r.hi)}`,
            accent: true,
          },
          {
            label: 'Model break-even',
            node: (
              <Num value={h.breakEvenApyPrincipalWeighted} format={pctFmt} />
            ),
            note: 'What the rate needed to be',
          },
        ].map((s) => (
          <div
            key={s.label}
            className={cnm(
              'flex flex-col gap-1 bg-surface p-6',
              compact ? 'md:p-5' : 'md:p-8',
            )}
          >
            <dt className="t-meta text-ink-2">{s.label}</dt>
            <dd
              className={cnm(
                'num font-[550] leading-none tracking-[-0.04em]',
                compact ? 'text-4xl' : 'text-5xl',
                s.accent && 'text-cobalt',
              )}
            >
              {s.node}
            </dd>
            <p className="t-meta num mt-1.5 text-ink-3">{s.note}</p>
          </div>
        ))}
      </dl>
      {compact ? null : (
        <p className="t-meta num mt-4 text-ink-3">
          {int(h.loans)} resolved loans, {int(h.defaults)} defaults,{' '}
          {int(h.borrowers)} borrowers. Recovery on a default is capped at what
          was owed.
        </p>
      )}
    </>
  )
}

export function ReturnsLead() {
  const { data, isPending, error, refetch } = useQuery(returnsQuery())
  return (
    <Panel
      air="sky"
      className="py-[72px] md:py-12"
      api={{ title: 'Lender returns', sources: SRC.returns }}
    >
      <div className="wrap flex flex-col items-center gap-5 text-center">
        <ScrollHeading
          text="What lenders were offered,|and what they earned."
          className="t-section"
        />
        <p className="t-lead max-w-[44rem] text-ink-2">
          Realized returns on resolved loans, set against the break-even rate.
        </p>
      </div>
      <FadeUp className="wrap mt-8">
        <div className="rounded-[24px] bg-surface p-5 shadow-[0_0_0_1px_rgba(21,23,26,0.05),0_1px_2px_rgba(0,0,0,0.03)] md:p-7">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <p className="t-h3">Realized APY by verdict at origination</p>
            <div className="flex flex-wrap items-center gap-2">
              <Tag tone="watch">Exploratory, not pre-registered</Tag>
              <SeeMore to="/returns" />
            </div>
          </div>
          {isPending ? (
            <Skeleton className="h-64 rounded-3xl" />
          ) : error ? (
            <ErrorState error={error} onRetry={() => void refetch()} />
          ) : data.byPriceVerdictAtOrigin.length === 0 ? (
            <EmptyState title="No resolved loans in this report" />
          ) : (
            <>
              <BarRows
                rows={data.byPriceVerdictAtOrigin.map((g) => ({
                  key: g.key,
                  label: g.key[0].toUpperCase() + g.key.slice(1),
                  sub: `${int(g.n)} loans`,
                  realized: g.realizedApy.capped.principalWeighted,
                  lo: g.ci.capped.principalWeighted.lo,
                  hi: g.ci.capped.principalWeighted.hi,
                  breakEven: g.breakEvenApy.principalWeighted ?? null,
                }))}
              />
              <div className="mt-5">
                <Headline d={data} compact />
              </div>
            </>
          )}
        </div>
        <Attribution
          onchain
          className="mt-4 flex flex-wrap justify-center gap-x-3"
        />
      </FadeUp>
    </Panel>
  )
}
