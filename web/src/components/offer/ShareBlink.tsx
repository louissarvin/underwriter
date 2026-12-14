import { Link } from '@tanstack/react-router'
import { Check, Eye, Link2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { blinkLink } from '@/lib/blink'

const pill =
  'inline-flex h-12 items-center justify-center gap-2 rounded-full bg-[color-mix(in_srgb,var(--ink)_6%,transparent)] text-[15px] font-medium text-ink transition-[transform,background-color] duration-[400ms] ease-out-quint active:scale-[0.985] hover-hover:scale-[0.985] hover-hover:bg-[color-mix(in_srgb,var(--ink)_10%,transparent)]'

/** Copy the offer link, or preview its read-only Solana Action as a Blink. Fixed widths keep the row still when the label changes. */
export function ShareBlink({ offerId }: { offerId: string }) {
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!done) return
    const t = setTimeout(() => setDone(false), 1600)
    return () => clearTimeout(t)
  }, [done])
  return (
    <>
      <button
        type="button"
        onClick={() => {
          navigator.clipboard.writeText(blinkLink(offerId)).then(
            () => setDone(true),
            () => setDone(false),
          )
        }}
        className={`${pill} w-[176px] px-5`}
      >
        {done ? (
          <Check className="size-4 text-pass" aria-hidden />
        ) : (
          <Link2 className="size-4" aria-hidden />
        )}
        {done ? 'Link copied' : 'Share as Blink'}
        <span role="status" className="sr-only">
          {done ? 'Blink link copied' : ''}
        </span>
      </button>
      <Link
        to="/blink/$offerId"
        params={{ offerId }}
        aria-label="Preview the Blink"
        title="Preview the Blink"
        className={`${pill} size-12 shrink-0`}
      >
        <Eye className="size-[18px]" aria-hidden />
      </Link>
    </>
  )
}
