import { motion, useReducedMotion } from 'motion/react'
import { useMemo } from 'react'
import type { ReactNode } from 'react'
import { springDeal } from '@/lib/motion'
import { shortAddr } from '@/lib/solana'
import { apyText, int, pct } from '@/utils/format'

/** Two blurred blobs per card, one lighter and one darker than the card colour. */
export function Glow({ light, dark }: { light: string; dark: string }) {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 -inset-y-14"
    >
      <span
        className="glow-blob -left-6 top-2 size-40 opacity-80"
        style={{
          background: `radial-gradient(circle, ${light}, transparent 70%)`,
        }}
      />
      <span
        data-b="2"
        className="glow-blob -right-8 bottom-0 size-44 opacity-70"
        style={{
          background: `radial-gradient(circle, ${dark}, transparent 70%)`,
        }}
      />
    </div>
  )
}

/** Draws once when the card is dealt in; static under reduced motion. */
function useDraw() {
  const reduce = useReducedMotion()
  return reduce
    ? { initial: false as const }
    : {
        initial: { pathLength: 0, opacity: 0 },
        whileInView: { pathLength: 1, opacity: 1 },
        viewport: { once: true, amount: 0.5 },
      }
}

function mulberry32(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const hash = (s: string): number => {
  let h = 2166136261
  for (let i = 0; i < s.length; i++)
    h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  return h >>> 0
}

const W = 264
const H = 150

/** Illustrative collateral value paths from today to expiry, with the loan line at this offer's LTV. */
export function PathsVisual({ seed, ltv }: { seed: string; ltv: number }) {
  const draw = useDraw()
  const paths = useMemo(() => {
    const rnd = mulberry32(hash(seed))
    const steps = 28
    const lo = Math.log(0.22)
    const hi = Math.log(2.1)
    const y = (ln: number) => H - ((ln - lo) / (hi - lo)) * H
    const out: Array<{ d: string; under: boolean }> = []
    for (let p = 0; p < 11; p++) {
      let ln = 0
      let under = false
      const pts = [`M0,${y(0).toFixed(1)}`]
      for (let i = 1; i <= steps; i++) {
        const u = Math.max(rnd(), 1e-6)
        const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd())
        ln += 0.085 * z - 0.002
        pts.push(`L${((i / steps) * W).toFixed(1)},${y(ln).toFixed(1)}`)
        under = ln < Math.log(ltv)
      }
      out.push({ d: pts.join(''), under })
    }
    return { out, loanY: y(Math.log(ltv)) }
  }, [seed, ltv])
  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="h-full w-full"
      role="img"
      aria-label={`Illustrative collateral value paths. The loan is ${pct(ltv, 0)} of the collateral, so a path that ends below that line is a default.`}
    >
      <rect
        x="0"
        y={paths.loanY}
        width={W}
        height={H - paths.loanY}
        fill="#e5484d"
        opacity="0.13"
      />
      <line
        x1="0"
        x2={W}
        y1={paths.loanY}
        y2={paths.loanY}
        stroke="#e5484d"
        strokeWidth="1.5"
        strokeDasharray="4 4"
      />
      {paths.out.map((p, i) => (
        <motion.path
          key={i}
          d={p.d}
          fill="none"
          stroke={p.under ? '#e5484d' : '#1e40c8'}
          strokeWidth={p.under ? 1.6 : 1.1}
          strokeOpacity={p.under ? 0.95 : 0.5}
          strokeLinejoin="round"
          {...draw}
          transition={{ duration: 1.1, delay: i * 0.05, ease: 'easeOut' }}
        />
      ))}
      <text
        x={W - 4}
        y={H - 5}
        textAnchor="end"
        fontSize="9"
        fill="#15171a"
        fillOpacity="0.55"
      >
        Simulated, for illustration
      </text>
      <text
        x="6"
        y={paths.loanY - 6}
        fontSize="10"
        fill="#8f1d22"
        fontWeight="500"
      >
        Loan {pct(ltv, 0)} of collateral
      </text>
    </svg>
  )
}

/** Half-circle gauge: the green band is the max LTV, the dot is this offer. */
export function GaugeVisual({ max, at }: { max: number; at: number }) {
  const draw = useDraw()
  const r = 78
  const cx = 132
  const cy = 112
  const pt = (f: number) => {
    const a = Math.PI * (1 - f)
    return [cx + r * Math.cos(a), cy - r * Math.sin(a)] as const
  }
  const [x0, y0] = pt(0)
  const [x1, y1] = pt(1)
  const [xm, ym] = pt(Math.min(1, max))
  const [xa, ya] = pt(Math.min(1, at))
  return (
    <svg
      viewBox="0 0 264 150"
      className="h-full w-full"
      role="img"
      aria-label={`Max LTV ${pct(max, 0)}, this offer at ${pct(at, 0)}`}
    >
      <path
        d={`M${x0},${y0} A${r},${r} 0 0 1 ${x1},${y1}`}
        fill="none"
        stroke="#15171a"
        strokeOpacity="0.12"
        strokeWidth="16"
        strokeLinecap="round"
      />
      <motion.path
        d={`M${x0},${y0} A${r},${r} 0 0 1 ${xm},${ym}`}
        fill="none"
        stroke="#0f9d63"
        strokeWidth="16"
        strokeLinecap="round"
        {...draw}
        transition={{ duration: 1, ease: 'easeOut' }}
      />
      <circle
        cx={xa}
        cy={ya}
        r="9"
        fill="#fff"
        stroke="#15171a"
        strokeWidth="3"
      />
      <text
        x={cx}
        y={cy - 14}
        textAnchor="middle"
        fontSize="38"
        fontWeight="550"
        fill="#15171a"
        letterSpacing="-1.5"
      >
        {pct(max, 0)}
      </text>
      <text
        x={cx}
        y={cy + 6}
        textAnchor="middle"
        fontSize="11"
        fill="#15171a"
        fillOpacity="0.7"
      >
        highest LTV that holds
      </text>
      <text
        x={cx}
        y={cy + 28}
        textAnchor="middle"
        fontSize="12"
        fontWeight="500"
        fill="#15171a"
      >
        This offer: {pct(at, 0)}
      </text>
    </svg>
  )
}

/** Two columns on a square-root scale so 4.9% is still visible next to 38%. */
export function YieldVisual({
  offered,
  breakEven,
}: {
  offered: number
  breakEven: number
}) {
  const reduce = useReducedMotion()
  const top = Math.max(offered, breakEven, 0.01)
  const h = (v: number) => 24 + Math.sqrt(Math.max(v, 0) / top) * 82
  const col = (v: number, color: string, label: string) => (
    <div className="flex flex-col items-center justify-end gap-1.5">
      <span className="num text-[17px] font-[550] tracking-[-0.02em] text-[#15171a]">
        {apyText(v)}
      </span>
      <motion.div
        className="w-[68px] origin-bottom rounded-[20px]"
        style={{ height: h(v), background: color }}
        initial={reduce ? false : { scaleY: 0 }}
        whileInView={{ scaleY: 1 }}
        viewport={{ once: true, amount: 0.5 }}
        transition={springDeal}
      />
      <span className="t-meta whitespace-nowrap text-[#15171a]/70">
        {label}
      </span>
    </div>
  )
  return (
    <div className="relative flex h-full items-end justify-center gap-10 pb-1">
      {col(offered, '#1e40c8', 'Offered')}
      {col(breakEven, '#d99a1e', 'Break-even')}
      <span className="absolute left-1/2 top-1 -translate-x-1/2 whitespace-nowrap rounded-full bg-[#15171a] px-2.5 py-1 text-[11px] font-medium text-white">
        Edge {apyText(offered - breakEven)}
      </span>
    </div>
  )
}

/** Three chips at different depths, with counts as the big numbers. */
export function GateVisual({
  counts,
}: {
  counts: { clean: number; caution: number; block: number }
}) {
  const chip = (
    label: string,
    n: number,
    cls: string,
    pos: string,
    delay: string,
    z: string,
  ) => (
    <div
      className={`bob absolute ${pos} ${z}`}
      style={{ animationDelay: delay }}
    >
      <div
        className={`rounded-2xl px-4 py-2.5 shadow-[0_12px_28px_rgba(0,0,0,0.28)] ${cls}`}
      >
        <p className="num text-[30px] font-[550] leading-none tracking-[-0.04em]">
          {int(n)}
        </p>
        <p className="mt-1 text-[12px] font-medium">{label}</p>
      </div>
    </div>
  )
  return (
    <div className="relative h-full w-full">
      {chip(
        'Clean',
        counts.clean,
        'bg-white text-[#0b6b43]',
        'left-1 top-3',
        '0s',
        'z-30',
      )}
      {chip(
        'Caution',
        counts.caution,
        'bg-[#ffe9b8] text-[#6b4500]',
        'right-2 top-9',
        '-1.8s',
        'z-20',
      )}
      {chip(
        'Block',
        counts.block,
        'bg-[#ffd7d3] text-[#8f1d22]',
        'left-16 bottom-1',
        '-3.4s',
        'z-10',
      )}
    </div>
  )
}

/** A seal and the three accounts the rating is checked against. */
export function SealVisual({
  address,
  credential,
  schema,
  valid,
}: {
  address: string
  credential: string
  schema: string
  valid: boolean
}) {
  const draw = useDraw()
  const block = (label: string, v: string) => (
    <div className="flex items-center gap-2 rounded-xl bg-white/10 px-3 py-1.5 ring-1 ring-white/15">
      <span className="t-meta w-[68px] shrink-0 text-white/70">{label}</span>
      <span className="mono text-[12px] text-white">{shortAddr(v, 4)}</span>
    </div>
  )
  return (
    <div className="flex h-full items-center gap-4">
      <svg viewBox="0 0 72 72" className="size-[72px] shrink-0" aria-hidden>
        <circle
          cx="36"
          cy="36"
          r="32"
          fill={valid ? '#2fbf86' : '#e5484d'}
          opacity="0.22"
        />
        <circle cx="36" cy="36" r="24" fill={valid ? '#2fbf86' : '#e5484d'} />
        <motion.path
          d="M25 37 l8 8 l15 -17"
          fill="none"
          stroke="#0b1d14"
          strokeWidth="5"
          strokeLinecap="round"
          strokeLinejoin="round"
          {...draw}
          transition={{ duration: 0.7, delay: 0.3 }}
        />
      </svg>
      <div className="relative flex min-w-0 flex-1 flex-col gap-1.5">
        <span
          aria-hidden
          className="absolute bottom-3 left-[10px] top-3 w-px bg-white/25"
        />
        {block('Rating', address)}
        {block('Credential', credential)}
        {block('Schema', schema)}
      </div>
    </div>
  )
}

/** A fragment of the action card a wallet shows, tilted. Decorative. */
export function BlinkVisual({
  symbol,
  line,
}: {
  symbol: string
  line: ReactNode
}) {
  return (
    <div aria-hidden className="flex h-full items-center justify-center">
      <div className="bob w-[216px] -rotate-3 rounded-2xl bg-white p-4 text-[#15171a] shadow-[0_16px_34px_rgba(21,23,26,0.22)]">
        <div className="flex items-center gap-2">
          <span className="size-6 rounded-full bg-[#1e40c8]" />
          <span className="text-[13px] font-medium">{symbol} rating</span>
        </div>
        <p className="num mt-2 text-[12px] text-[#15171a]/70">{line}</p>
        <div className="mt-3 flex h-9 items-center justify-center rounded-full bg-[#1e40c8] text-[13px] font-medium text-white">
          View full analysis
        </div>
      </div>
    </div>
  )
}
