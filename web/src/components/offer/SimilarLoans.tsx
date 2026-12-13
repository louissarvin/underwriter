import { Link } from '@tanstack/react-router'
import type { SimilarData } from '@/lib/api/similar'
import { cohortText } from '@/lib/cohort'
import { Tag } from '@/components/ui/Pills'
import { apyText, dateOnly, int, pct, usd } from '@/utils/format'

const termText = (b: string | null | undefined): string => {
  if (!b) return 'any term'
  if (b.startsWith('>')) return `over ${b.slice(1).replace('d', '')} days`
  return `${b.replace('-', ' to ').replace('d', '')} days`
}

export const scopeText = (d: SimilarData): string =>
  d.scope === 'mint'
    ? 'same token'
    : d.scope === 'cohort'
      ? `same kind of token: ${d.cohort ? cohortText(d.cohort) : 'unknown'}`
      : 'all token loans'

const ltvText = (d: SimilarData): string =>
  d.query.ltvRange
    ? `LTV ${pct(d.query.ltvRange[0], 0)} to ${pct(d.query.ltvRange[1], 0)}`
    : 'any LTV'

/** One line: the default rate among past loans like this one. */
export function SimilarLine({ d }: { d: SimilarData }) {
  return (
    <>
      Of {int(d.n)} past loans like this ({scopeText(d)}, {ltvText(d)},{' '}
      {termText(d.query.termBucket)}), {int(d.defaults)} defaulted:{' '}
      <span className="font-medium text-ink">{pct(d.defaultRate, 1)}</span>
      {d.defaultRate95
        ? ` (95% ${pct(d.defaultRate95.low, 1)} to ${pct(d.defaultRate95.high, 1)})`
        : ''}
      .
    </>
  )
}

function VerdictRow({
  label,
  g,
}: {
  label: string
  g:
    | { n: number; defaults: number; defaultRate?: number | null }
    | null
    | undefined
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-2.5">
      <dt className="text-ink-2">{label}</dt>
      <dd className="num text-right">
        {g && g.n > 0 ? (
          <>
            <span className="font-medium">{pct(g.defaultRate, 1)}</span>
            <span className="t-meta ml-2 text-ink-3">
              {int(g.defaults)} of {int(g.n)}
            </span>
          </>
        ) : (
          <span className="t-meta text-ink-3">none in this group</span>
        )}
      </dd>
    </div>
  )
}

export function SimilarBody({ d }: { d: SimilarData }) {
  const r = d.realizedApyCappedPrincipalWeighted
  const v = d.byPriceVerdictAtOrigin
  // A $0 loss is a default that was fully recovered, not a loss to list
  const examples = d.examples.filter((e) => (e.lossUsd ?? 0) > 0)
  return (
    <div className="flex flex-col gap-5">
      <p className="text-[17px] leading-snug text-ink-2">
        <SimilarLine d={d} />
      </p>
      <dl className="divide-y divide-line rounded-2xl bg-panel px-4">
        <VerdictRow label="Priced underpriced at origin" g={v?.underpriced} />
        <VerdictRow label="Priced generous at origin" g={v?.generous} />
      </dl>
      {d.offerApyPercentile != null ? (
        <p className="text-ink-2">
          This offer pays more than{' '}
          <span className="num font-medium text-ink">
            {pct(d.offerApyPercentile, 0)}
          </span>{' '}
          of similar loans
          {d.medianOfferedApy != null
            ? `, where the median offered APY was ${apyText(d.medianOfferedApy)}`
            : ''}
          .
        </p>
      ) : null}
      {examples.length > 0 ? (
        <div>
          <p className="t-meta text-ink-3">Biggest losses among them</p>
          <ul className="mt-2 flex flex-col divide-y divide-line">
            {examples.slice(0, 3).map((e) => {
              const text = `${e.symbol ?? 'Unknown'}, ${dateOnly(e.createdAt)}, ${usd(e.principalUsd, true)}, lost ${usd(e.lossUsd)}`
              return (
                <li key={e.pubkey} className="num py-2 text-[14px]">
                  {e.isCase ? (
                    <Link
                      to="/cases/$pubkey"
                      params={{ pubkey: e.pubkey }}
                      className="text-cobalt underline-offset-4 hover-hover:underline"
                    >
                      {text}
                    </Link>
                  ) : (
                    <span className="text-ink-2">{text}</span>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
      {r ? (
        <p className="t-meta text-ink-3">
          Realized return on these loans: {pct(r.estimate, 1)} a year, 95%
          interval {pct(r.lo, 1)} to {pct(r.hi, 1)}
          {r.nClusters ? ` across ${int(r.nClusters)} borrowers` : ''}. It is
          principal-weighted and capped at what was owed, so it moves a lot with
          a few large loans.
        </p>
      ) : null}
      <p className="t-meta flex flex-wrap items-center gap-2 text-ink-3">
        <Tag tone="watch">Exploratory</Tag>A base rate from resolved past loans,
        not a prediction for this offer.
      </p>
    </div>
  )
}
