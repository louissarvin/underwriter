import type { BookRow, OfferView } from '@/lib/api/queries'
import { Num } from '@/components/motion/Num'
import { GatePill, Tag, VerdictPill } from '@/components/ui/Pills'
import { Skeleton } from '@/components/ui/States'
import { similarSchema } from '@/lib/api/similar'
import { headlinePd, lossText } from '@/lib/pd'
import { apyText, int, pct, usd } from '@/utils/format'
import { fromProvenance, useXrayCard, uw } from '@/lib/xray'
import { cnm } from '@/utils/style'

const pctFmt = { style: 'percent', maximumFractionDigits: 1 } as const

function Big({
  label,
  value,
  accent,
}: {
  label: string
  value: number | null
  accent?: boolean
}) {
  return (
    <div>
      <p className="t-meta text-ink-3">{label}</p>
      <p
        className={cnm(
          'num text-[40px] font-[550] leading-[1.05] tracking-[-0.04em]',
          accent && 'text-cobalt',
        )}
      >
        {value === null ? (
          <span className="text-ink-3">n/a</span>
        ) : value >= 10 ? (
          apyText(value)
        ) : (
          <Num value={value} format={pctFmt} />
        )}
      </p>
    </div>
  )
}

function Fig({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="t-meta text-ink-3">{label}</p>
      <p className="num text-lg font-medium tracking-[-0.02em]">{value}</p>
    </div>
  )
}

/** Break-even by term at the LTV nearest the offer's own, drawn to scale. */
function TermBars({
  view,
  ltv,
  compact = false,
}: {
  view: OfferView
  ltv: number | null
  compact?: boolean
}) {
  const card = view.rateCard.data
  if (!card || ltv === null)
    return (
      <p className="t-meta text-ink-3" role="status">
        {view.rateCard.status === 'pending'
          ? 'The term breakdown is still computing.'
          : (view.rateCard.reason ??
            'The term breakdown is not available for this offer.')}
      </p>
    )
  const cols = card.terms.map((t) => {
    const nearest = t.breakEvenApyByLtv.reduce<
      (typeof t.breakEvenApyByLtv)[number] | null
    >(
      (best, c) =>
        best === null || Math.abs(c.ltv - ltv) < Math.abs(best.ltv - ltv)
          ? c
          : best,
      null,
    )
    return { days: t.days, v: nearest?.breakEvenApy ?? null }
  })
  const max = Math.max(...cols.map((c) => c.v ?? 0), 0.01)
  return (
    <div>
      <p className="t-meta text-ink-3">Break-even APY by term</p>
      <div
        className={cnm(
          'mt-2 flex items-end gap-2',
          compact ? 'h-[60px]' : 'h-20',
        )}
        role="img"
        aria-label={`Break-even APY by term: ${cols.map((c) => `${c.days} days ${apyText(c.v)}`).join(', ')}`}
      >
        {cols.map((c) => (
          <div
            key={c.days}
            className="flex flex-1 flex-col items-center justify-end gap-1"
          >
            {c.v === null ? (
              <span className="t-meta text-ink-3">none</span>
            ) : (
              <>
                <span className="num text-[11px] text-ink-2">
                  {apyText(c.v)}
                </span>
                <div
                  className="w-full rounded-md bg-cobalt/85"
                  style={{
                    height: `${Math.max(6, (c.v / max) * (compact ? 34 : 52))}px`,
                  }}
                />
              </>
            )}
            <span className="t-meta text-[11px] text-ink-3">{c.days}d</span>
          </div>
        ))}
      </div>
    </div>
  )
}

/** The product card: one offer priced. Built from the book row now and the full view when it arrives. */
export function RateCard({
  row,
  view,
  viewFailed = false,
  compact = false,
  className,
}: {
  row: BookRow | null
  view?: OfferView | null
  viewFailed?: boolean
  /** The home hero: 2x2 figures, one-line base rate, shorter chart. */
  compact?: boolean
  className?: string
}) {
  const p = view?.pricing.data ?? null
  const apy = p?.apy ?? row?.apy ?? null
  const be = p?.breakEvenApy ?? row?.breakEvenApy ?? null
  const pd = headlinePd({
    pd: p?.pd ?? row?.pd,
    pdCalibrated: p?.pdCalibrated ?? row?.pdCalibrated,
  })
  const el = p?.expectedLoss ?? row?.expectedLoss ?? null
  const maxLtv = p?.maxLtv ?? row?.maxLtv ?? null
  const ltv = p?.ltv ?? row?.impliedLtv ?? null
  const verdict = p?.verdict ?? row?.verdict ?? null
  const symbol = view?.collateral.symbol ?? row?.symbol ?? null
  const principal = view?.sizing.data?.principalUsd ?? row?.principalUsd ?? null
  const term = view?.offer.termDays ?? row?.termDays ?? null
  const gate = view?.live.data?.gate ?? row?.live?.gate ?? null
  const att = view?.attestation.data ?? null

  const sim = similarSchema.safeParse(view?.similar?.data)
  const similar = sim.success ? sim.data : null
  const x = useXrayCard(
    `${symbol ?? 'Offer'} rate card`,
    row || view
      ? [
          uw('GET /book/', 'the offer row'),
          ...(view
            ? [
                uw(
                  `GET /offer/${view.offerId}`,
                  'full pricing and attestation',
                ),
                ...fromProvenance(view.provenance),
              ]
            : []),
        ]
      : undefined,
  )

  if (!row && !view)
    return <Skeleton className={cnm('h-[420px] rounded-[28px]', className)} />

  return (
    <div
      className={cnm(
        'relative flex flex-col gap-6 rounded-[28px] bg-surface p-6 shadow-[0_0_0_1px_var(--color-line),0_24px_60px_rgba(21,23,26,0.1)] md:p-8',
        x.className,
        className,
      )}
    >
      {x.badge}
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-[28px] font-[550] leading-none tracking-[-0.04em]">
            {symbol ?? 'Unknown'}
          </p>
          <p className="t-meta num mt-2 text-ink-3">
            {usd(principal, true)} for {term} {term === 1 ? 'day' : 'days'}
          </p>
        </div>
        <VerdictPill verdict={verdict} />
      </div>
      <div className="grid grid-cols-2 gap-6">
        <Big label="Offered APY" value={apy} />
        <Big label="Break-even APY" value={be} accent />
      </div>
      <div
        className={cnm(
          'grid grid-cols-2 gap-x-4 gap-y-4 border-t border-line pt-5',
        )}
      >
        <Fig label="Default probability" value={pct(pd, 2)} />
        <Fig label="Expected loss" value={lossText(el)} />
        <Fig label="Max LTV" value={pct(maxLtv, 0)} />
        <Fig label="Offer LTV" value={pct(ltv, 0)} />
      </div>
      {compact && similar ? (
        <p className="t-meta num whitespace-nowrap text-ink-2">
          Similar past loans: {int(similar.defaults)} of {int(similar.n)}{' '}
          defaulted
        </p>
      ) : null}
      {view ? (
        <TermBars view={view} ltv={ltv} compact={compact} />
      ) : viewFailed ? (
        <p className="t-meta text-ink-3">
          The term breakdown could not load for this offer.
        </p>
      ) : (
        <div role="status" className="flex flex-col gap-2">
          <Skeleton className="h-16 rounded-xl" />
          <p className="t-meta text-ink-3">
            Pricing this offer live. The term breakdown can take up to 15
            seconds.
          </p>
        </div>
      )}
      {!compact && similar ? (
        <p className="t-meta text-ink-2">
          {int(similar.defaults)} of {int(similar.n)} similar past loans
          defaulted
          {similar.defaultRate95
            ? ` (95% up to ${pct(similar.defaultRate95.high, 1)})`
            : ''}
          .
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-t border-line pt-5">
        <GatePill
          gate={gate}
          unavailable={view?.live.status === 'unavailable'}
        />
        {att ? (
          <Tag tone={att.valid ? 'pass' : 'fail'}>
            {att.valid ? 'Attested on devnet' : 'Attestation failed'}
          </Tag>
        ) : view ? (
          <Tag>No attestation</Tag>
        ) : null}
      </div>
    </div>
  )
}
