import { useMemo, useRef, useState } from 'react'
import { cnm } from '@/utils/style'
import { dateOnly, pct, price } from '@/utils/format'

export interface Candle {
  t: number
  c: number
}

const W = 800
const H = 240
const PAD = 12

const iso = (t: number) => new Date(t * 1000).toISOString()

/** Close-price line with a faint fill and a pointer scrub. Stroke stays 2px at any width. */
export function PriceChart({
  candles,
  className,
}: {
  candles: Array<Candle>
  className?: string
}) {
  const [hover, setHover] = useState<number | null>(null)
  const box = useRef<HTMLDivElement>(null)

  const geo = useMemo(() => {
    const lo = Math.min(...candles.map((c) => c.c))
    const hi = Math.max(...candles.map((c) => c.c))
    const span = hi - lo || hi || 1
    const x = (i: number) => (i / Math.max(1, candles.length - 1)) * W
    const y = (v: number) => PAD + (1 - (v - lo) / span) * (H - PAD * 2)
    const pts = candles.map((c, i) => `${x(i).toFixed(1)},${y(c.c).toFixed(1)}`)
    return { lo, hi, x, y, line: `M${pts.join('L')}` }
  }, [candles])

  const first = candles[0]
  const last = candles[candles.length - 1]
  const shown = candles[hover ?? candles.length - 1]
  const change = shown.c / first.c - 1

  const onMove = (clientX: number) => {
    const r = box.current?.getBoundingClientRect()
    if (!r || r.width === 0) return
    const f = Math.min(1, Math.max(0, (clientX - r.left) / r.width))
    setHover(Math.round(f * (candles.length - 1)))
  }

  const left = (hover ?? candles.length - 1) / Math.max(1, candles.length - 1)

  return (
    <div className={className}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <p className="num text-[40px] font-[550] leading-none tracking-[-0.04em]">
          {price(shown.c)}
        </p>
        <p className="t-meta num text-ink-3">
          <span
            className={cnm(
              'font-medium',
              change >= 0 ? 'text-pass' : 'text-fail',
            )}
          >
            {pct(change, 1, true)}
          </span>{' '}
          since {dateOnly(iso(first.t))}
        </p>
      </div>
      <p className="t-meta num mt-1 h-4 text-ink-3" aria-hidden>
        {hover === null
          ? `Latest close ${dateOnly(iso(last.t))}`
          : new Intl.DateTimeFormat('en-US', {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              hourCycle: 'h23',
              timeZone: 'UTC',
            }).format(new Date(shown.t * 1000)) + ' UTC'}
      </p>
      <div
        ref={box}
        role="img"
        aria-label={`Price from ${price(first.c)} to ${price(last.c)} between ${dateOnly(iso(first.t))} and ${dateOnly(iso(last.t))}, low ${price(geo.lo)}, high ${price(geo.hi)}`}
        className="relative mt-4 h-[200px] touch-pan-y select-none"
        onPointerMove={(e) => onMove(e.clientX)}
        onPointerLeave={() => setHover(null)}
      >
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="absolute inset-0 size-full overflow-visible"
          aria-hidden
        >
          {[0.25, 0.5, 0.75].map((f) => (
            <line
              key={f}
              x1={0}
              x2={W}
              y1={H * f}
              y2={H * f}
              stroke="var(--color-line)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          <path
            d={`${geo.line}L${W},${H}L0,${H}Z`}
            fill="var(--color-cobalt)"
            opacity={0.07}
          />
          <path
            d={geo.line}
            fill="none"
            stroke="var(--color-cobalt)"
            strokeWidth={2}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        {hover !== null ? (
          <>
            <span
              aria-hidden
              className="absolute inset-y-0 w-px bg-line-strong"
              style={{ left: `${left * 100}%` }}
            />
            <span
              aria-hidden
              className="absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-surface bg-cobalt"
              style={{
                left: `${left * 100}%`,
                top: `${(geo.y(shown.c) / H) * 100}%`,
              }}
            />
          </>
        ) : null}
      </div>
      <div className="t-meta num mt-2 flex justify-between text-ink-3">
        <span>{dateOnly(iso(first.t))}</span>
        <span>
          Low {price(geo.lo)}, high {price(geo.hi)}
        </span>
        <span>{dateOnly(iso(last.t))}</span>
      </div>
    </div>
  )
}
