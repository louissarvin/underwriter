import { Link } from '@tanstack/react-router'
import type { CaseLoan } from '@/lib/api/cases'
import { Tag } from '@/components/ui/Pills'
import { useSymbols } from '@/lib/api/symbols'
import { shortAddr } from '@/lib/solana'
import { apyText, dateOnly, pct, usd } from '@/utils/format'

export const outcomeText = (o: string): string =>
  o.replaceAll('_', ' ').replace('defaulted claimed', 'defaulted')

export function useCaseName(): (c: CaseLoan) => string {
  const symbol = useSymbols()
  return (c) =>
    c.symbol ??
    (c.mint ? (symbol(c.mint) ?? shortAddr(c.mint)) : 'Unknown collateral')
}

/** Offered APY against the break-even the model had at origination. */
export const breakEvenText = (c: CaseLoan): string =>
  c.noBreakEven || c.breakEvenApy == null
    ? 'no APY breaks even'
    : `${apyText(c.breakEvenApy)} break-even`

export function CaseCard({ c }: { c: CaseLoan }) {
  const name = useCaseName()
  return (
    <Link
      to="/cases/$pubkey"
      params={{ pubkey: c.pubkey }}
      className="flex h-full flex-col gap-4 rounded-3xl bg-surface p-6 shadow-[0_0_0_1px_var(--color-line)] transition-shadow duration-[400ms] hover-hover:shadow-[0_0_0_1px_var(--color-line),0_8px_24px_rgba(21,23,26,0.08)]"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-2xl font-[450] tracking-[-0.03em]">{name(c)}</p>
          {c.name && c.name !== c.symbol ? (
            <p className="t-meta text-ink-2">{c.name}</p>
          ) : null}
          <p className="t-meta num text-ink-3">
            {dateOnly(c.createdAt)}, {usd(c.principalUsd, true)} for {c.days}{' '}
            days
          </p>
        </div>
        <Tag tone="fail">{outcomeText(c.outcome)}</Tag>
      </div>
      <p className="text-ink-2">
        Paid{' '}
        <span className="num font-medium text-ink">
          {apyText(c.offeredApy)}
        </span>
        , but the model saw{' '}
        <span className="font-medium text-ink">{breakEvenText(c)}</span> at an
        LTV of <span className="num">{pct(c.ltvAtOpen, 0)}</span>.
      </p>
      <p className="num mt-auto text-lg font-medium tracking-[-0.02em] text-fail">
        Lost {usd(c.lossUsd)}
      </p>
    </Link>
  )
}
