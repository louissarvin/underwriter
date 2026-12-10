import { useQuery } from '@tanstack/react-query'
import { motion } from 'motion/react'
import { Panel } from '@/components/layout/Panel'
import { ScrollHeading } from '@/components/motion/ScrollHeading'
import { GatePill, VerdictPill } from '@/components/ui/Pills'
import { RouteButton } from '@/components/ui/Button'
import { Attribution } from '@/components/ui/Attribution'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import { SRC } from '@/lib/xraySources'
import { bestRows } from '@/lib/api/featured'
import { easeQuint } from '@/lib/motion'
import { bookQuery } from '@/lib/api/queries'
import { headlinePd } from '@/lib/pd'
import { apyText, dateTime, pct, usd } from '@/utils/format'

export function NightBook() {
  const { data, isPending, error, refetch } = useQuery(bookQuery())
  const rows = data ? bestRows(data.rows, 10) : []
  return (
    <Panel
      tone="dark"
      api={{ title: 'The whole book, scored', sources: SRC.book }}
      className="overflow-hidden px-5 pt-[104px] md:pt-[120px]"
    >
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-[radial-gradient(60%_80%_at_50%_0%,rgba(30,64,200,0.32),transparent)]"
      />
      <div className="relative mx-auto flex max-w-[1080px] flex-col items-center gap-5 text-center">
        <ScrollHeading text="The whole book, scored." className="t-section" />
        <p className="t-lead max-w-[36rem] text-ink-2">
          Every open Offerbook loan, priced against what its collateral can
          bear.
        </p>
        <div className="flex flex-wrap justify-center gap-3">
          <RouteButton to="/book" className="!bg-white !text-[#15171a]">
            Open the book
          </RouteButton>
        </div>
        <ul
          aria-label="Collateral on the book"
          className="mt-2 flex flex-wrap justify-center gap-2"
        >
          {rows.slice(0, 8).map((r, i) => (
            <motion.li
              key={r.offer}
              data-reveal
              className="rounded-full bg-white/10 px-3.5 py-1.5 text-sm font-medium text-ink-1"
              initial={{ opacity: 0, filter: 'blur(4px)', y: 4 }}
              whileInView={{ opacity: 1, filter: 'blur(0px)', y: 0 }}
              viewport={{ once: true, amount: 0.8 }}
              transition={{ duration: 0.5, ease: easeQuint, delay: i * 0.06 }}
            >
              {r.symbol ?? 'Unknown'}
            </motion.li>
          ))}
        </ul>
        <Attribution
          onchain
          className="flex flex-wrap justify-center gap-x-3"
        />
      </div>
      <div className="relative mx-auto mt-12 max-w-[1080px] overflow-hidden rounded-t-[20px] bg-surface shadow-[0_0_0_1px_rgba(255,255,255,0.1),0_-24px_80px_rgba(30,64,200,0.25)]">
        <div className="flex items-center gap-3 border-b border-line px-4 py-3">
          <div className="flex gap-1.5" aria-hidden>
            <span className="size-2.5 rounded-full bg-fail/70" />
            <span className="size-2.5 rounded-full bg-watch/70" />
            <span className="size-2.5 rounded-full bg-pass/70" />
          </div>
          <p className="mono flex-1 truncate text-center text-xs text-ink-3">
            underwriter / book
          </p>
          <span className="t-meta hidden text-ink-3 sm:inline">
            {data ? `As of ${dateTime(data.asOf)}` : ''}
          </span>
        </div>
        <div className="relative h-[360px] overflow-x-auto overflow-y-hidden md:h-[440px]">
          {error ? (
            <div className="p-4">
              <ErrorState error={error} onRetry={() => void refetch()} />
            </div>
          ) : isPending ? (
            <div className="flex flex-col gap-2 p-4">
              {Array.from({ length: 7 }, (_, i) => (
                <Skeleton key={i} className="h-11 rounded-xl" />
              ))}
            </div>
          ) : rows.length === 0 ? (
            <div className="p-4">
              <EmptyState title="No generous offers pass the live gate">
                None of the scored offers meet both tests in this snapshot.
              </EmptyState>
            </div>
          ) : (
            <table className="w-full min-w-[720px] border-collapse text-[14px]">
              <caption className="sr-only">
                Best scored offers on the book
              </caption>
              <thead>
                <tr className="t-meta text-left text-ink-3">
                  <th scope="col" className="px-4 py-3 font-medium">
                    Collateral
                  </th>
                  <th scope="col" className="px-2 py-3 font-medium">
                    Verdict
                  </th>
                  <th scope="col" className="px-2 py-3 text-right font-medium">
                    Offered
                  </th>
                  <th scope="col" className="px-2 py-3 text-right font-medium">
                    Break-even
                  </th>
                  <th scope="col" className="px-2 py-3 text-right font-medium">
                    PD
                  </th>
                  <th scope="col" className="px-2 py-3 text-right font-medium">
                    Max LTV
                  </th>
                  <th scope="col" className="px-2 py-3 text-right font-medium">
                    Size
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">
                    Gate
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.offer} className="border-t border-line">
                    <th scope="row" className="px-4 py-3 text-left font-medium">
                      {r.symbol ?? 'Unknown'}
                    </th>
                    <td className="px-2 py-3">
                      <VerdictPill verdict={r.verdict} />
                    </td>
                    <td className="num px-2 py-3 text-right">
                      {apyText(r.apy)}
                    </td>
                    <td className="num px-2 py-3 text-right">
                      {apyText(r.breakEvenApy)}
                    </td>
                    <td className="num px-2 py-3 text-right">
                      {pct(headlinePd(r), 2)}
                    </td>
                    <td className="num px-2 py-3 text-right">
                      {pct(r.maxLtv, 0)}
                    </td>
                    <td className="num px-2 py-3 text-right">
                      {usd(r.principalUsd, true)}
                    </td>
                    <td className="px-4 py-3">
                      <GatePill gate={r.live?.gate} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-24 bg-gradient-to-t from-surface via-surface/60 to-transparent"
          />
        </div>
      </div>
    </Panel>
  )
}
