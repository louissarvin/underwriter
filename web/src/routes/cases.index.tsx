import { useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { CaseCard } from '@/components/cases/CaseCard'
import { Comparison } from '@/components/cases/Comparison'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { CopyAddress } from '@/components/ui/CopyAddress'
import { Card } from '@/components/ui/Facts'
import { Tag } from '@/components/ui/Pills'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import { casesQuery } from '@/lib/api/cases'
import { SRC } from '@/lib/xraySources'
import { siteMeta } from '@/lib/seo'
import { dateTime, int, usd } from '@/utils/format'

export const Route = createFileRoute('/cases/')({
  head: () => ({
    meta: siteMeta({
      title: 'Case files | Underwriter',
      description:
        'Loans that defaulted, and what the model said about them at origination. Picked after the fact, so exploratory.',
      path: '/cases',
    }),
  }),
  component: CasesPage,
})

function CasesPage() {
  const q = useQuery(casesQuery())
  return (
    <>
      <PageHero
        eyebrow={<span className="t-eyebrow">Case files</span>}
        title="What the model said|before loans failed."
        sub="Defaulted loans, with the rate the lender was paid and the break-even the model had at the time. Picked after the outcome was known."
      />
      <PageBody>
        {q.isPending ? (
          <Skeleton className="h-80 rounded-3xl" />
        ) : q.error ? (
          <ErrorState error={q.error} onRetry={() => void q.refetch()} />
        ) : (
          <>
            <Card
              title="Underpriced against generous"
              note="Average return on every loan in each group, not just the failures."
              api={SRC.cases}
            >
              <Comparison data={q.data} />
              <div className="mt-5 flex flex-col gap-3 text-ink-2">
                <p>
                  Loans the model called underpriced lost money on average.
                  Generous ones earned. But the underpriced interval runs from a
                  large loss to a small gain, so treat it as a lean, not a
                  proof.
                </p>
                <p>
                  This is post hoc and exploratory, not pre-registered. The
                  cases below were chosen after the defaults happened, to show
                  what break-even looked like, not to test it. The ranking
                  hypotheses (H1 and H2) were not supported: the model does not
                  rank defaults better than LTV or Offerbook&rsquo;s own
                  formula.
                </p>
              </div>
              <div className="t-meta mt-5 flex flex-col gap-2 text-ink-3">
                <p className="flex flex-wrap items-center gap-2">
                  Source {q.data.source.file}, generated{' '}
                  {dateTime(q.data.source.generatedAt)}
                  <Tag tone="watch">Exploratory</Tag>
                </p>
                <p className="flex flex-wrap items-center gap-2">
                  sha256 <CopyAddress value={q.data.source.sha256} />
                </p>
                <p className="flex flex-wrap items-center gap-2">
                  Back-test hash{' '}
                  <CopyAddress value={q.data.source.backtestReport.sha256} />
                  {q.data.source.backtestReport.verified ? (
                    <Tag tone="pass">Verified</Tag>
                  ) : (
                    <Tag tone="fail">Not verified</Tag>
                  )}
                </p>
              </div>
            </Card>
            <section>
              <h2 className="t-h3 px-1">Largest losses</h2>
              <p className="t-meta mt-1 px-1 text-ink-3">
                {int(q.data.belowBreakEven.defaultedLoans)} underpriced loans
                defaulted, with{' '}
                {usd(q.data.belowBreakEven.defaultedPrincipalUsd, true)} lent.
                These are the biggest {int(q.data.cases.length)} by loss.
              </p>
              {q.data.cases.length === 0 ? (
                <EmptyState title="No cases in this report" />
              ) : (
                <ul className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3 md:gap-6">
                  {q.data.cases.map((c) => (
                    <li key={c.pubkey}>
                      <CaseCard c={c} />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </PageBody>
    </>
  )
}
