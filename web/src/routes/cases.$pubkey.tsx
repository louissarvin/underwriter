import { useQuery } from '@tanstack/react-query'
import {
  Link,
  createFileRoute,
  notFound,
  rootRouteId,
} from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import {
  breakEvenText,
  outcomeText,
  useCaseName,
} from '@/components/cases/CaseCard'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { CopyAddress } from '@/components/ui/CopyAddress'
import { ExtLink } from '@/components/ui/ExtLink'
import { Card, Rows } from '@/components/ui/Facts'
import { Tag } from '@/components/ui/Pills'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import { ApiError } from '@/lib/api/client'
import { caseQuery } from '@/lib/api/cases'
import { uw } from '@/lib/xray'
import { SRC } from '@/lib/xraySources'
import { siteMeta } from '@/lib/seo'
import { explorerAddress, isPubkey } from '@/lib/solana'
import { apyText, dateOnly, dateTime, pct, usd } from '@/utils/format'

export const Route = createFileRoute('/cases/$pubkey')({
  beforeLoad: ({ params }) => {
    if (!isPubkey(params.pubkey)) throw notFound({ routeId: rootRouteId })
  },
  head: ({ params }) => ({
    meta: siteMeta({
      title: 'Case file | Underwriter',
      description:
        'One defaulted Offerbook loan and what the model said about it at origination.',
      path: `/cases/${params.pubkey}`,
    }),
  }),
  component: CasePage,
})

function CasePage() {
  const { pubkey } = Route.useParams()
  const q = useQuery(caseQuery(pubkey))
  const name = useCaseName()
  const loan = q.data?.loan ?? null
  const explorer = explorerAddress(pubkey, 'mainnet-beta')
  return (
    <>
      <PageHero
        before={
          <Link
            to="/cases"
            className="t-meta mb-6 inline-flex items-center gap-1 text-ink-2 hover-hover:text-ink"
          >
            <ArrowLeft className="size-4" aria-hidden /> Case files
          </Link>
        }
        eyebrow={<Tag tone="watch">Exploratory, picked after the fact</Tag>}
        title={loan ? name(loan) : 'Case file'}
        sub={
          <div className="flex flex-col gap-1.5">
            {loan?.name && loan.name !== loan.symbol ? (
              <p>{loan.name}</p>
            ) : null}
            <p className="t-meta text-ink-3">
              Loan <CopyAddress value={pubkey} />
            </p>
            {explorer ? (
              <ExtLink href={explorer} className="t-meta">
                View the loan account on Solana Explorer
              </ExtLink>
            ) : null}
          </div>
        }
      />
      <PageBody>
        {q.isPending ? (
          <Skeleton className="h-64 rounded-3xl" />
        ) : q.error ? (
          q.error instanceof ApiError && q.error.status === 404 ? (
            <EmptyState title="Not in the case files">
              This loan is not part of the evaluation set.
            </EmptyState>
          ) : (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          )
        ) : !loan ? (
          <EmptyState title="Not a case file">
            This loan is in the evaluation set but did not default, so it is not
            listed as a case.
          </EmptyState>
        ) : (
          <>
            <Card
              title="What the model said"
              note="At the time the loan was opened."
              api={[uw('GET /backtest/cases/{pubkey}'), ...SRC.cases.slice(1)]}
            >
              <p className="text-ink-2">
                The lender was paid{' '}
                <span className="num font-medium text-ink">
                  {apyText(loan.offeredApy)}
                </span>
                . The model saw {breakEvenText(loan)} at this LTV, and called it{' '}
                <span className="font-medium text-ink">underpriced</span>.
                {loan.pd == null
                  ? ''
                  : ` Its default probability for the loan was ${pct(loan.pd, 1)}.`}
              </p>
            </Card>
            <Card
              title="What happened"
              api={[uw('GET /backtest/cases/{pubkey}'), ...SRC.cases.slice(1)]}
            >
              <Rows
                items={[
                  ['Outcome', outcomeText(loan.outcome)],
                  ['Opened', dateOnly(loan.createdAt)],
                  ['Matured', dateOnly(loan.expiredAt)],
                  ['Principal', usd(loan.principalUsd)],
                  ['LTV at open', pct(loan.ltvAtOpen, 0)],
                  ['Term', `${loan.days} days`],
                  ['Collateral at maturity', usd(loan.collateralUsdAtExpiry)],
                  ['Recovered', usd(loan.recoveryUsd)],
                  ['Loss', usd(loan.lossUsd)],
                ]}
              />
              {loan.mint ? (
                <p className="t-meta mt-5 text-ink-3">
                  <Link
                    to="/collateral/$mint"
                    params={{ mint: loan.mint }}
                    className="text-cobalt underline-offset-4 hover-hover:underline"
                  >
                    See this collateral today
                  </Link>
                </p>
              ) : null}
            </Card>
            <p className="t-meta px-2 text-ink-3">
              {q.data.label} Source {q.data.source.file}, generated{' '}
              {dateTime(q.data.source.generatedAt)}. Loss counts recovery capped
              at what was owed.
            </p>
          </>
        )}
      </PageBody>
    </>
  )
}
