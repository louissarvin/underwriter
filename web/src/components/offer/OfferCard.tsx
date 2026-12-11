import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import type { BookRow } from '@/lib/api/queries'
import { ProfitFigure } from '@/components/offer/ProfitFigure'
import { GatePill, VerdictPill } from '@/components/ui/Pills'
import { headlinePd, lossText } from '@/lib/pd'
import { apyText, pct, usd } from '@/utils/format'

function Fig({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <dt className="t-meta text-ink-3">{label}</dt>
      <dd className="num text-[17px] font-medium tracking-[-0.02em]">
        {value}
      </dd>
    </div>
  )
}

export function OfferCard({ row }: { row: BookRow }) {
  return (
    <Link
      to="/offer/$offerId"
      params={{ offerId: row.offer }}
      className="flex h-full flex-col gap-5 rounded-3xl bg-surface p-6 shadow-[0_0_0_1px_var(--color-line)] transition-shadow duration-[400ms] hover-hover:shadow-[0_0_0_1px_var(--color-line),0_8px_24px_rgba(21,23,26,0.08)]"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-2xl font-[450] tracking-[-0.03em]">
            {row.symbol ?? 'Unknown token'}
          </p>
          <p className="t-meta text-ink-3 num">
            {usd(row.remainingPrincipalUsd ?? row.principalUsd, true)} for{' '}
            {row.termDays} {row.termDays === 1 ? 'day' : 'days'}
          </p>
        </div>
        <VerdictPill verdict={row.verdict} />
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-4">
        <Fig label="Offered APY" value={apyText(row.apy)} />
        <Fig label="Break-even APY" value={apyText(row.breakEvenApy)} />
        <Fig label="Default probability" value={pct(headlinePd(row), 2)} />
        <Fig label="Expected loss" value={lossText(row.expectedLoss)} />
        <Fig
          label="Expected profit"
          value={
            row.expectedProfitUsd === null ? (
              'n/a'
            ) : (
              <>
                <ProfitFigure row={row} /> over {row.termDays}d
              </>
            )
          }
        />
        <Fig
          label="LTV / max LTV"
          value={`${pct(row.impliedLtv, 0)} / ${pct(row.maxLtv, 0)}`}
        />
      </dl>
      <div className="mt-auto flex items-center gap-2">
        <GatePill gate={row.live?.gate} />
        <span className="t-meta text-ink-3">
          {row.live?.gate ? 'live risk gate' : 'live check not in yet'}
        </span>
      </div>
    </Link>
  )
}
