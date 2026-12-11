import { AlertTriangle } from 'lucide-react'
import type { BookRow } from '@/lib/api/queries'
import { usd } from '@/utils/format'

const WARNING =
  "Over limit: above the model's loss target, so this profit assumes the borrower repays."

/** Expected profit in dollars. On an over-limit loan it is muted and flagged, so it never reads as "lend this". */
export function ProfitFigure({ row }: { row: BookRow }) {
  if (row.expectedProfitUsd === null)
    return <span className="text-ink-3">n/a</span>
  if (row.verdict !== 'over_limit') return <>{usd(row.expectedProfitUsd)}</>
  return (
    <span className="inline-flex items-center gap-1 text-ink-3" title={WARNING}>
      <AlertTriangle className="size-3.5 text-watch" aria-hidden />
      {usd(row.expectedProfitUsd)}
      <span className="sr-only">. {WARNING}</span>
    </span>
  )
}
