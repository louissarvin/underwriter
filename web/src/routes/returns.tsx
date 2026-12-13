import { useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import type { LenderReturns, ReturnsGroup } from '@/lib/api/queries'
import type { ReactNode } from 'react'
import { Headline } from '@/components/home/ReturnsLead'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { Num } from '@/components/motion/Num'
import { FadeUp } from '@/components/motion/FadeUp'
import { BarRows } from '@/components/ui/BarRows'
import { Attribution } from '@/components/ui/Attribution'
import { ExtLink } from '@/components/ui/ExtLink'
import { Tag } from '@/components/ui/Pills'
import { ErrorState, Skeleton } from '@/components/ui/States'
import { lenderReturnsCsvUrl, returnsQuery } from '@/lib/api/queries'
import { ci, dateOnly, int, pct, usd } from '@/utils/format'
import { cohortText } from '@/lib/cohort'
import { siteMeta } from '@/lib/seo'

export const Route = createFileRoute('/returns')({
  head: () => ({
    meta: siteMeta({
      title: 'Lender returns | Underwriter',
      description:
        'What lenders were offered and what they earned on resolved Offerbook loans, against the break-even rate.',
      path: '/returns',
    }),
  }),
  component: ReturnsPage,
})

const cap = (s: string) => s[0].toUpperCase() + s.slice(1)
const cohortLabel = (k: string) => cap(cohortText(k))
const days = (k: string) => k.replace('d', ' days')

const rowsOf = (groups: Array<ReturnsGroup>, label: (k: string) => string) =>
  groups.map((g) => ({
    key: g.key,
    label: label(g.key),
    sub: `${int(g.n)} loans, ${int(g.defaults)} defaults`,
    realized: g.realizedApy.capped.principalWeighted,
    lo: g.ci.capped.principalWeighted.lo,
    hi: g.ci.capped.principalWeighted.hi,
    breakEven: g.breakEvenApy.principalWeighted ?? null,
  }))

function Block({
  title,
  note,
  children,
}: {
  title: string
  note?: string
  children: ReactNode
}) {
  return (
    <section className="rounded-3xl bg-surface p-5 md:p-8">
      <h2 className="t-h3">{title}</h2>
      {note ? (
        <p className="t-meta mt-1 max-w-[70ch] text-ink-3">{note}</p>
      ) : null}
      <div className="mt-6">{children}</div>
    </section>
  )
}

function GroupTable({
  groups,
  label,
}: {
  groups: Array<ReturnsGroup>
  label: (k: string) => string
}) {
  return (
    <div className="mt-8 overflow-x-auto">
      <table className="w-full min-w-[560px] border-collapse text-[14px]">
        <thead>
          <tr className="t-meta text-ink-3">
            <th scope="col" className="py-2 pr-4 text-left font-medium">
              Group
            </th>
            <th scope="col" className="px-2 py-2 text-right font-medium">
              Loans
            </th>
            <th scope="col" className="px-2 py-2 text-right font-medium">
              Defaults
            </th>
            <th scope="col" className="px-2 py-2 text-right font-medium">
              Principal
            </th>
            <th scope="col" className="px-2 py-2 text-right font-medium">
              Offered
            </th>
            <th scope="col" className="px-2 py-2 text-right font-medium">
              Realized
            </th>
            <th scope="col" className="py-2 pl-2 text-right font-medium">
              95% interval
            </th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => {
            const c = g.ci.capped.principalWeighted
            return (
              <tr key={g.key} className="border-t border-line">
                <th scope="row" className="py-2.5 pr-4 text-left font-normal">
                  {label(g.key)}
                </th>
                <td className="num px-2 py-2.5 text-right">{int(g.n)}</td>
                <td className="num px-2 py-2.5 text-right">
                  {int(g.defaults)}
                </td>
                <td className="num px-2 py-2.5 text-right">
                  {usd(g.principalUsd, true)}
                </td>
                <td className="num px-2 py-2.5 text-right">
                  {pct(g.offeredApy.principalWeighted)}
                </td>
                <td className="num px-2 py-2.5 text-right font-medium">
                  {pct(g.realizedApy.capped.principalWeighted)}
                </td>
                <td className="num py-2.5 pl-2 text-right">{ci(c.lo, c.hi)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/** Plain-language weak spots, derived from the report: negative point estimates or intervals that include 0. */
function weakSpots(d: LenderReturns): Array<string> {
  const sets: Array<[Array<ReturnsGroup>, (k: string) => string]> = [
    [d.byTerm, (k) => `${days(k)} loans`],
    [d.byCohort, (k) => cap(cohortText(k))],
    [d.byLtvBand, (k) => `Loans opened at ${k} LTV`],
    [d.byPriceVerdictAtOrigin, (k) => `${cap(k)} offers`],
  ]
  const out: Array<string> = []
  for (const [groups, label] of sets) {
    for (const g of groups) {
      const c = g.ci.capped.principalWeighted
      const r = g.realizedApy.capped.principalWeighted
      if (r < 0)
        out.push(
          `${label(g.key)} lost money on average: ${pct(r)} realized, interval ${ci(c.lo, c.hi)}.`,
        )
      else if (c.lo <= 0)
        out.push(
          `${label(g.key)} earned ${pct(r)}, but the interval ${ci(c.lo, c.hi)} includes 0, so we cannot rule out no return.`,
        )
    }
  }
  return out
}

function Summary({ d }: { d: LenderReturns }) {
  const h = d.headline
  const r = h.capped.realizedApyPrincipalWeighted
  const fmt = { style: 'percent', maximumFractionDigits: 1 } as const
  return (
    <div className="rounded-[28px] bg-surface p-7 shadow-[0_0_0_1px_var(--color-line),0_24px_60px_rgba(21,23,26,0.08)] md:p-9">
      <p className="t-meta text-ink-3">Realized APY, principal-weighted</p>
      <p className="num mt-1 text-7xl font-[550] leading-none tracking-[-0.05em] text-cobalt">
        <Num value={r.estimate} format={fmt} />
      </p>
      <p className="t-meta num mt-2 text-ink-3">
        95% interval {ci(r.lo, r.hi)}
      </p>
      <dl className="mt-8 grid grid-cols-2 gap-6 border-t border-line pt-6">
        <div>
          <dt className="t-meta text-ink-3">Offered</dt>
          <dd className="num text-2xl font-[550] tracking-[-0.03em]">
            {pct(h.offeredApyPrincipalWeighted)}
          </dd>
        </div>
        <div>
          <dt className="t-meta text-ink-3">Break-even</dt>
          <dd className="num text-2xl font-[550] tracking-[-0.03em]">
            {pct(h.breakEvenApyPrincipalWeighted)}
          </dd>
        </div>
      </dl>
      <p className="t-meta num mt-6 text-ink-3">
        {int(h.loans)} loans, {int(h.defaults)} defaults
      </p>
    </div>
  )
}

function ReturnsPage() {
  const { data, isPending, error, refetch } = useQuery(returnsQuery())
  const weak = data ? weakSpots(data) : []
  return (
    <>
      <PageHero
        eyebrow={
          <>
            <span className="t-eyebrow">Lender returns</span>
            <Tag tone="watch">Exploratory, not pre-registered</Tag>
          </>
        }
        title="Did lenders earn|more than break-even?"
        sub="Resolved Offerbook loans, compared with the break-even APY the model would have asked for."
        visual={
          data ? (
            <Summary d={data} />
          ) : error ? undefined : (
            <Skeleton className="h-80 rounded-[28px]" />
          )
        }
      />

      <PageBody>
        <>
          {isPending ? (
            <>
              <Skeleton className="h-48 rounded-3xl" />
              <Skeleton className="h-72 rounded-3xl" />
            </>
          ) : error ? (
            <ErrorState error={error} onRetry={() => void refetch()} />
          ) : (
            <>
              <FadeUp>
                <Headline d={data} />
                <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
                  {(
                    [
                      [
                        'Beat break-even',
                        data.headline.capped.shareBeatBreakEven,
                        false,
                      ],
                      [
                        'Realized minus break-even',
                        data.headline.capped
                          .realizedMinusBreakEvenPrincipalWeighted,
                        true,
                      ],
                      [
                        'Default drag',
                        data.headline.capped.defaultDragPrincipalWeighted,
                        true,
                      ],
                    ] as const
                  ).map(([label, e, signed]) => (
                    <div key={label} className="rounded-3xl bg-surface p-6">
                      <p className="t-meta text-ink-3">{label}</p>
                      <p className="num mt-1 text-3xl font-[550] tracking-[-0.03em]">
                        {pct(e.estimate, 1, signed)}
                      </p>
                      <p className="t-meta num mt-1 text-ink-3">
                        95% interval {ci(e.lo, e.hi)}
                      </p>
                    </div>
                  ))}
                </div>
              </FadeUp>

              <Block
                title="By verdict at origination"
                note="The verdict the model would have given each offer on the day the loan opened, using its break-even at that time."
              >
                <BarRows rows={rowsOf(data.byPriceVerdictAtOrigin, cap)} />
                <GroupTable groups={data.byPriceVerdictAtOrigin} label={cap} />
              </Block>

              <Block title="By loan term" note="Contract length.">
                <BarRows rows={rowsOf(data.byTerm, days)} />
                <GroupTable groups={data.byTerm} label={days} />
              </Block>

              <Block
                title="By collateral cohort"
                note="Core: established tokens. Launchpad: tokens from launchpad platforms. Other: the rest."
              >
                <BarRows rows={rowsOf(data.byCohort, cohortLabel)} />
                <GroupTable groups={data.byCohort} label={cohortLabel} />
              </Block>

              <Block title="By LTV at open">
                <BarRows rows={rowsOf(data.byLtvBand, (k) => k)} />
                <GroupTable groups={data.byLtvBand} label={(k) => k} />
              </Block>

              <Block
                title="Where it is weak"
                note="Computed from the report: any group with a negative estimate or an interval that includes 0."
              >
                {weak.length === 0 ? (
                  <p className="text-ink-2">
                    No group in this report has a negative estimate or an
                    interval that includes 0.
                  </p>
                ) : (
                  <ul className="flex flex-col gap-3">
                    {weak.map((w) => (
                      <li key={w} className="flex gap-3 text-ink-2">
                        <span
                          aria-hidden
                          className="mt-2.5 size-1 shrink-0 rounded-full bg-fail"
                        />
                        {w}
                      </li>
                    ))}
                  </ul>
                )}
              </Block>

              <Block title="How to read this">
                <ul className="flex flex-col gap-3 text-ink-2">
                  <li>Sample: {data.method.sample}</li>
                  <li>
                    Recovery on a default is capped at what the borrower owed,
                    the convention behind the break-even.{' '}
                    {data.method.realized.variants}
                  </li>
                  <li>
                    Intervals are {data.headline.ciNote}. Clusters are
                    borrowers, so a few large borrowers widen them.
                  </li>
                  <li>
                    Break-even includes a {pct(data.method.hurdleApy, 0)} hurdle
                    rate and is the raw model value at origination.
                  </li>
                  <li>
                    {int(data.counts.analysed)} loans analysed,{' '}
                    {int(data.counts.defaults)} defaults. The analysis was run
                    after the pre-registered results were known and does not
                    change them.
                  </li>
                </ul>
                <p className="t-meta mt-6 break-all text-ink-3">
                  Generated {dateOnly(data.generatedAt)} from the Offerbook
                  snapshot at {dateOnly(data.inputs.snapshot.at)}. Source{' '}
                  {data.inputs.backtestReport.file}, sha256{' '}
                  {data.inputs.backtestReport.sha256}.
                </p>
                <Attribution onchain className="mt-4" />
                <p className="t-meta mt-2">
                  <ExtLink href={lenderReturnsCsvUrl()}>
                    Download the per-loan rows as CSV
                  </ExtLink>
                </p>
              </Block>
            </>
          )}
        </>
      </PageBody>
    </>
  )
}
