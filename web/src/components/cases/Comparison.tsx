import type { CasesData } from '@/lib/api/cases'
import { ci, int, pct } from '@/utils/format'

type Data = CasesData

function Side({
  label,
  tone,
  b,
}: {
  label: string
  tone: string
  b: Data['generous']
}) {
  const r = b.bucket.realizedApyCappedPrincipalWeighted
  return (
    <div className="flex flex-col gap-1 bg-surface p-6 md:p-8">
      <p className="t-meta text-ink-2">{label}</p>
      <p
        className={`num text-5xl font-[550] leading-none tracking-[-0.04em] ${tone}`}
      >
        {pct(r.estimate, 1, true)}
      </p>
      <p className="t-meta num mt-2 text-ink-3">
        Realized APY, 95% interval {ci(r.lo, r.hi)}
      </p>
      <p className="t-meta num text-ink-3">
        {int(b.bucket.n)} loans, {int(b.bucket.defaults)} defaults (
        {pct(b.bucket.defaultRate, 1)})
      </p>
    </div>
  )
}

/** Loans priced underpriced versus generous at origination, side by side. */
export function Comparison({ data }: { data: Data }) {
  return (
    <div className="grid grid-cols-1 gap-px overflow-hidden rounded-3xl bg-line md:grid-cols-2">
      <Side
        label="Called underpriced at origin"
        tone="text-fail"
        b={data.belowBreakEven}
      />
      <Side
        label="Called generous at origin"
        tone="text-cobalt"
        b={data.generous}
      />
    </div>
  )
}
