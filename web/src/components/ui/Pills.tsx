import {
  AlertTriangle,
  Check,
  CircleSlash,
  Clock,
  Minus,
  OctagonX,
} from 'lucide-react'
import type { ReactNode } from 'react'
import { cnm } from '@/utils/style'

type Tone = 'pass' | 'watch' | 'fail' | 'neutral'

const tones: Record<Tone, string> = {
  pass: 'text-pass bg-[color-mix(in_srgb,var(--pass)_12%,transparent)]',
  watch: 'text-watch bg-[color-mix(in_srgb,var(--watch)_14%,transparent)]',
  fail: 'text-fail bg-[color-mix(in_srgb,var(--fail)_12%,transparent)]',
  neutral: 'text-ink-2 bg-[color-mix(in_srgb,var(--ink)_6%,transparent)]',
}

function Pill({
  tone,
  icon,
  children,
}: {
  tone: Tone
  icon: ReactNode
  children: ReactNode
}) {
  return (
    <span
      className={cnm(
        'inline-flex h-6 items-center gap-1 rounded-full pl-2 pr-2.5 text-xs font-medium whitespace-nowrap',
        tones[tone],
      )}
    >
      {icon}
      {children}
    </span>
  )
}

const ic = 'size-3'

type Verdict = 'generous' | 'fair' | 'underpriced' | 'over_limit'

/** Verdict is shown by label and icon as well as color. Generous means the lender is paid well above break-even. */
export function VerdictPill({ verdict }: { verdict: Verdict | null }) {
  switch (verdict) {
    case 'generous':
      return (
        <Pill tone="pass" icon={<Check className={ic} aria-hidden />}>
          Generous
        </Pill>
      )
    case 'fair':
      return (
        <Pill tone="watch" icon={<Minus className={ic} aria-hidden />}>
          Fair
        </Pill>
      )
    case 'underpriced':
      return (
        <Pill tone="fail" icon={<AlertTriangle className={ic} aria-hidden />}>
          Underpriced
        </Pill>
      )
    case 'over_limit':
      return (
        <Pill tone="fail" icon={<OctagonX className={ic} aria-hidden />}>
          Over limit
        </Pill>
      )
    default:
      return (
        <Pill tone="neutral" icon={<Clock className={ic} aria-hidden />}>
          Pending
        </Pill>
      )
  }
}

type Gate = 'clean' | 'caution' | 'block' | 'partial'

export function GatePill({
  gate,
  unavailable = false,
}: {
  gate: Gate | null | undefined
  unavailable?: boolean
}) {
  if (unavailable && !gate)
    return (
      <Pill tone="watch" icon={<CircleSlash className={ic} aria-hidden />}>
        Unavailable
      </Pill>
    )
  switch (gate) {
    case 'clean':
      return (
        <Pill tone="pass" icon={<Check className={ic} aria-hidden />}>
          Clean
        </Pill>
      )
    case 'caution':
      return (
        <Pill tone="watch" icon={<AlertTriangle className={ic} aria-hidden />}>
          Caution
        </Pill>
      )
    case 'block':
      return (
        <Pill tone="fail" icon={<CircleSlash className={ic} aria-hidden />}>
          Block
        </Pill>
      )
    case 'partial':
      return (
        <Pill tone="neutral" icon={<Minus className={ic} aria-hidden />}>
          Partial
        </Pill>
      )
    default:
      return (
        <Pill tone="neutral" icon={<Clock className={ic} aria-hidden />}>
          Gate pending
        </Pill>
      )
  }
}

export function Tag({
  children,
  tone = 'neutral',
}: {
  children: ReactNode
  tone?: Tone
}) {
  return (
    <span
      className={cnm(
        'inline-flex h-6 items-center rounded-full px-2.5 text-xs font-medium whitespace-nowrap',
        tones[tone],
      )}
    >
      {children}
    </span>
  )
}
