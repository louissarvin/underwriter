import NumberFlow from '@number-flow/react'
import { useInView } from 'motion/react'
import { useRef } from 'react'
import type { Format } from '@number-flow/react'

interface Props {
  value: number
  format?: Format
  suffix?: string
  prefix?: string
  className?: string
}

/** Rolling digits that start at zero and roll to value in view; the exact text sits in sr-only. */
export function Num({ value, format, suffix, prefix, className }: Props) {
  const ref = useRef<HTMLSpanElement>(null)
  const seen = useInView(ref, { once: true, amount: 0.6 })
  const text = `${prefix ?? ''}${new Intl.NumberFormat('en-US', format).format(value)}${suffix ?? ''}`
  return (
    <span ref={ref} className={className}>
      <span className="sr-only">{text}</span>
      <NumberFlow
        aria-hidden
        value={seen ? value : 0}
        format={format}
        suffix={suffix}
        prefix={prefix}
        locales="en-US"
        transformTiming={{
          duration: 900,
          easing: 'cubic-bezier(0.19, 1, 0.22, 1)',
        }}
        spinTiming={{ duration: 900, easing: 'cubic-bezier(0.19, 1, 0.22, 1)' }}
      />
    </span>
  )
}
