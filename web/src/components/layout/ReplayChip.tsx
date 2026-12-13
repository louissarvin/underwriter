import { useEffect, useState } from 'react'
import { useFreshness } from '@/lib/api/freshness'
import { utcStamp } from '@/utils/format'

/** Site-wide honesty chip: shown whenever the numbers are not from a fresh Offerbook sync. */
export function ReplayChip() {
  const { state, asOf } = useFreshness()
  const [small, setSmall] = useState(false)
  // Past the hero the chip shrinks to a dot so it never sits on content
  useEffect(() => {
    const on = () => setSmall(window.scrollY > 160)
    on()
    window.addEventListener('scroll', on, { passive: true })
    return () => window.removeEventListener('scroll', on)
  }, [])
  if (state !== 'replay' && state !== 'stale') return null
  const text =
    state === 'stale'
      ? `Data as of ${utcStamp(asOf)}`
      : asOf
        ? `Replay of the ${utcStamp(asOf)} snapshot`
        : 'Replay of a saved snapshot'
  return (
    <div
      role="status"
      className="pointer-events-none fixed bottom-4 left-4 z-40 max-w-[calc(100vw-2rem)]"
      title={text}
    >
      {small ? (
        <span className="pointer-events-auto flex size-6 items-center justify-center rounded-full bg-[#fff4d6] shadow-[0_0_0_1px_rgba(138,90,0,0.25),0_4px_12px_rgba(21,23,26,0.1)]">
          <span aria-hidden className="size-2 rounded-full bg-[#b7791f]" />
          <span className="sr-only">{text}</span>
        </span>
      ) : (
        <span className="t-meta inline-flex min-h-6 items-center gap-2 rounded-full bg-[#fff4d6] px-2.5 py-0.5 md:min-h-8 md:px-3.5 md:py-1.5 font-medium text-[#6b4500] shadow-[0_0_0_1px_rgba(138,90,0,0.25),0_8px_24px_rgba(21,23,26,0.1)]">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full bg-[#b7791f]"
          />
          <span className="md:hidden">
            {state === 'stale' ? 'Stale' : 'Replay'}
          </span>
          <span className="hidden md:inline">{text}</span>
        </span>
      )}
    </div>
  )
}
