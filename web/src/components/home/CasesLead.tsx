import { useQuery } from '@tanstack/react-query'
import type { CaseLoan } from '@/lib/api/cases'
import { CaseCard } from '@/components/cases/CaseCard'
import { Comparison } from '@/components/cases/Comparison'
import { Panel } from '@/components/layout/Panel'
import { FadeUp } from '@/components/motion/FadeUp'
import { ScrollHeading } from '@/components/motion/ScrollHeading'
import { SeeMore } from '@/components/ui/SeeMore'
import { Tag } from '@/components/ui/Pills'
import { ErrorState, Skeleton } from '@/components/ui/States'
import { casesQuery } from '@/lib/api/cases'
import { useHydrated } from '@/lib/hydrated'
import { SRC } from '@/lib/xraySources'

/** The biggest losses, one per collateral, so three cards are three different stories. */
const distinct = (cases: Array<CaseLoan>, n: number): Array<CaseLoan> => {
  const seen = new Set<string>()
  return cases
    .filter((c) => {
      const k = c.mint ?? c.pubkey
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    .slice(0, n)
}

export function CasesLead() {
  const hydrated = useHydrated()
  const q = useQuery(casesQuery())
  const data = hydrated ? q.data : undefined
  return (
    <Panel
      tone="tint"
      className="py-[72px] md:py-24"
      api={{ title: 'Case files', sources: SRC.cases }}
    >
      <div className="wrap flex flex-col items-center gap-5 text-center">
        <ScrollHeading
          text="What the model said|before these loans failed."
          className="t-section"
        />
        <p className="t-lead max-w-[40rem] text-ink-2">
          Past loans the model called underpriced lost money on average.
          Generous ones earned. These cases were picked after the fact.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <Tag tone="watch">Exploratory, not pre-registered</Tag>
          <SeeMore to="/cases" />
        </div>
      </div>
      <FadeUp className="wrap mt-10">
        {!data ? (
          q.error ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          ) : (
            <Skeleton className="h-72 rounded-3xl" />
          )
        ) : (
          <div className="flex flex-col gap-6">
            <Comparison data={data} />
            <ul className="grid grid-cols-1 gap-4 md:grid-cols-3 md:gap-6">
              {distinct(data.cases, 3).map((c) => (
                <li key={c.pubkey}>
                  <CaseCard c={c} />
                </li>
              ))}
            </ul>
          </div>
        )}
      </FadeUp>
    </Panel>
  )
}
