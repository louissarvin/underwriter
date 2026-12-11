import { ci, pct } from '@/utils/format'
import { cnm } from '@/utils/style'

export interface BarRow {
  key: string
  label: string
  sub?: string
  realized: number
  lo: number
  hi: number
  breakEven: number | null
}

const LIMIT = 1.2
const step = 0.25

/** Realized APY bars on one linear axis capped at +-120%; anything past it is clipped and flagged. */
export function BarRows({
  rows,
  className,
}: {
  rows: Array<BarRow>
  className?: string
}) {
  const min = Math.max(
    -LIMIT,
    Math.min(0, Math.floor(Math.min(...rows.map((r) => r.lo)) / step) * step),
  )
  const max = Math.min(
    LIMIT,
    Math.max(0, Math.ceil(Math.max(...rows.map((r) => r.hi)) / step) * step),
  )
  const span = max - min
  const clamp = (v: number) => Math.min(max, Math.max(min, v))
  const x = (v: number) => `${((clamp(v) - min) / span) * 100}%`
  const w = (a: number, b: number) =>
    `${((clamp(Math.max(a, b)) - clamp(Math.min(a, b))) / span) * 100}%`
  const ticks: Array<number> = []
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step)
    ticks.push(Math.round(v * 100) / 100)

  return (
    <div className={cnm('flex flex-col', className)}>
      <ul className="flex flex-col">
        {rows.map((r) => {
          const includesZero = r.lo <= 0 && r.hi >= 0
          const clipped =
            r.lo < min || r.hi > max || Math.abs(r.realized) > LIMIT
          return (
            <li
              key={r.key}
              className="grid grid-cols-1 items-center gap-x-4 gap-y-1 border-t border-line py-3 md:grid-cols-[170px_1fr_200px]"
            >
              <div>
                <p className="text-[15px] font-medium">{r.label}</p>
                {r.sub ? <p className="t-meta text-ink-3">{r.sub}</p> : null}
              </div>
              <div
                role="img"
                aria-label={`${r.label}: realized ${pct(r.realized)}, 95% interval ${ci(r.lo, r.hi)}, ${r.breakEven === null ? 'no break-even' : `break-even ${pct(r.breakEven)}`}`}
                className="relative h-8"
              >
                <div
                  className="absolute inset-y-0 w-px bg-ink-3"
                  style={{ left: x(0) }}
                />
                <div
                  className={cnm(
                    'absolute top-1.5 h-5 rounded-[6px]',
                    r.realized >= 0 ? 'bg-cobalt' : 'bg-fail',
                  )}
                  style={{
                    left: x(Math.min(r.realized, 0)),
                    width: w(r.realized, 0),
                  }}
                />
                <div
                  className="absolute top-[15px] h-0.5 bg-ink/60"
                  style={{ left: x(r.lo), width: w(r.lo, r.hi) }}
                />
                {r.lo >= min ? (
                  <div
                    className="absolute top-2.5 h-3 w-0.5 bg-ink/60"
                    style={{ left: x(r.lo) }}
                  />
                ) : null}
                {r.hi <= max ? (
                  <div
                    className="absolute top-2.5 h-3 w-0.5 bg-ink/60"
                    style={{ left: x(r.hi) }}
                  />
                ) : null}
                {r.breakEven !== null && r.breakEven <= max ? (
                  <div
                    className="absolute inset-y-0 w-0.5 rounded bg-watch"
                    style={{ left: x(r.breakEven) }}
                    title="Break-even"
                  />
                ) : null}
              </div>
              <p className="num t-meta text-ink-2">
                <span className="font-medium text-ink">{pct(r.realized)}</span>{' '}
                {r.breakEven === null
                  ? 'with no break-even'
                  : `vs ${pct(r.breakEven)} break-even`}
                {includesZero ? (
                  <span className="block text-ink-3">Interval includes 0</span>
                ) : null}
                {clipped ? (
                  <span className="block text-ink-3">
                    Past the axis, interval {ci(r.lo, r.hi)}
                  </span>
                ) : null}
              </p>
            </li>
          )
        })}
      </ul>
      <div
        className="relative hidden h-5 md:ml-[186px] md:mr-[216px] md:block"
        aria-hidden
      >
        {ticks.map((t) => (
          <span
            key={t}
            className="num t-meta absolute -translate-x-1/2 text-ink-3"
            style={{ left: x(t) }}
          >
            {Math.round(t * 100)}%
          </span>
        ))}
      </div>
      <p className="t-meta mt-3 flex flex-wrap gap-x-5 gap-y-1 text-ink-3">
        <span>Bar: realized APY, principal-weighted</span>
        <span>Line: 95% interval</span>
        <span>
          <span className="mr-1 inline-block h-3 w-0.5 translate-y-0.5 bg-watch" />
          Break-even
        </span>
      </p>
    </div>
  )
}
