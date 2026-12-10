import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { motion } from 'motion/react'
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { Mark } from '@/components/brand/Mark'
import { Panel } from '@/components/layout/Panel'
import { FadeUp } from '@/components/motion/FadeUp'
import { WordReveal } from '@/components/motion/WordReveal'
import { AttestMini, VerdictList } from '@/components/offer/MiniCards'
import { RateCard } from '@/components/offer/RateCard'
import { RouteButton } from '@/components/ui/Button'
import { EmptyState, ErrorState } from '@/components/ui/States'
import { useFeatured } from '@/lib/api/featured'
import { PricingNote } from '@/lib/api/pricing'
import { returnsQuery } from '@/lib/api/queries'
import { useHydrated } from '@/lib/hydrated'
import { springDeal } from '@/lib/motion'
import { pct } from '@/utils/format'
import { cnm } from '@/utils/style'

/** Cards deal up from below and settle into a slight fan. */
function Rise({
  delay,
  className,
  children,
}: {
  delay: number
  className?: string
  children: React.ReactNode
}) {
  return (
    <motion.div
      className={cnm('text-left', className)}
      initial={{ y: 160, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ ...springDeal, delay }}
    >
      {children}
    </motion.div>
  )
}

function Missing({
  error,
  retry,
  note,
  className,
}: {
  error: Error | null
  retry: () => void
  note?: ReactNode
  className?: string
}) {
  return error ? (
    <ErrorState compact error={error} onRetry={retry} className={className} />
  ) : (
    <EmptyState compact title="No featured offer" className={className}>
      {note ?? 'No generous offers right now.'}
    </EmptyState>
  )
}

/** The book can take several seconds to price; say so instead of leaving skeletons unexplained. */
function SlowHint({ pending }: { pending: boolean }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!pending) return setSlow(false)
    const t = setTimeout(() => setSlow(true), 4000)
    return () => clearTimeout(t)
  }, [pending])
  return slow ? (
    <p role="status" className="t-meta mt-6 text-center text-ink-3">
      The book is still pricing offers. This can take a few seconds.
    </p>
  ) : null
}

/** The verdict split from realized returns, so the labels do not read as a rubber stamp. */
function ReturnsChip() {
  const hydrated = useHydrated()
  const { data } = useQuery(returnsQuery())
  const rows = hydrated ? data?.byPriceVerdictAtOrigin : undefined
  const generous = rows?.find((g) => g.key === 'generous')
  const under = rows?.find((g) => g.key === 'underpriced')
  if (!generous || !under) return null
  return (
    <Link
      to="/returns"
      className="num mt-4 inline-flex min-h-9 flex-wrap items-center justify-center gap-x-2 rounded-full bg-surface/70 px-4 py-1.5 text-sm text-ink-2 shadow-[0_0_0_1px_var(--color-line)] backdrop-blur transition-colors duration-[400ms] hover-hover:text-ink"
    >
      <span className="font-medium text-ink">
        Past loans called generous earned{' '}
        {pct(generous.realizedApy.capped.principalWeighted, 1)}
      </span>
      <span>
        and underpriced ones{' '}
        {pct(under.realizedApy.capped.principalWeighted, 1)}. Exploratory.
      </span>
    </Link>
  )
}

export function Hero() {
  const { book, row, view, empty } = useFeatured()
  return (
    <Panel air="sky" className="px-5 pt-32 text-center md:pt-[168px]">
      <div className="mx-auto flex max-w-[1080px] flex-col items-center">
        <FadeUp>
          <span className="inline-flex h-9 items-center gap-2 rounded-full bg-surface/70 pl-3 pr-4 text-sm font-medium text-ink-2 shadow-[0_0_0_1px_var(--color-line)] backdrop-blur">
            <Mark className="size-4 text-cobalt" />
            Credit risk for Jupiter Offerbook
          </span>
        </FadeUp>
        <WordReveal
          as="h1"
          text="Price the risk|before you lend."
          className="t-display mt-6 text-ink-1"
          delay={0.1}
        />
        <FadeUp index={3} y={16}>
          <p className="t-lead mx-auto mt-5 max-w-[34rem] text-ink-2">
            Default risk, max LTV and break-even APY for every open offer on
            Jupiter.
          </p>
          <p className="mx-auto mt-3 max-w-[34rem] text-[15px] text-ink-2">
            Offerbook loans are never liquidated, so a lender who is not repaid
            keeps the collateral. We price that risk from Coingecko onchain
            data.
          </p>
          <ReturnsChip />
        </FadeUp>
        <FadeUp index={4} y={16}>
          <div className="mt-8 flex flex-wrap justify-center gap-3">
            <RouteButton to="/book">Open the book</RouteButton>
            <RouteButton to="/returns" variant="soft">
              See the track record
            </RouteButton>
          </div>
        </FadeUp>
      </div>

      <SlowHint pending={book.isPending} />
      <div className="relative mx-auto mt-14 flex h-[470px] w-full max-w-[1120px] items-start justify-center md:mt-16 md:h-[520px]">
        <Rise
          delay={0.55}
          className="absolute left-[2%] top-16 hidden w-[330px] -rotate-[4deg] scale-[0.94] lg:block"
        >
          <VerdictList
            book={book.data}
            error={book.error}
            onRetry={() => void book.refetch()}
            className="h-[380px]"
          />
        </Rise>
        <Rise
          delay={0.65}
          className="absolute right-[2%] top-16 hidden w-[330px] rotate-[4deg] scale-[0.94] lg:block"
        >
          {book.error || empty ? (
            <Missing
              error={book.error}
              retry={() => void book.refetch()}
              note={
                book.data ? (
                  <PricingNote
                    counts={book.data.counts}
                    fallback="No generous offers right now."
                  />
                ) : null
              }
              className="h-[320px]"
            />
          ) : (
            <AttestMini
              view={view.data}
              error={view.error}
              onRetry={() => void view.refetch()}
              className="h-[320px]"
            />
          )}
        </Rise>
        <Rise delay={0.4} className="relative z-10 w-full max-w-[420px]">
          {book.error || empty ? (
            <Missing
              error={book.error}
              retry={() => void book.refetch()}
              note={
                book.data ? (
                  <PricingNote
                    counts={book.data.counts}
                    fallback="No generous offers right now."
                  />
                ) : null
              }
              className="h-[320px]"
            />
          ) : (
            <RateCard
              row={row}
              view={view.data}
              viewFailed={view.error !== null}
              className="h-[560px]"
            />
          )}
        </Rise>
      </div>
    </Panel>
  )
}
