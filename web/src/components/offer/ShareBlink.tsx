import { Check, ExternalLink, Link2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { blinkLink, dialUrl } from '@/lib/blink'

const pill =
  'inline-flex h-12 items-center justify-center gap-2 rounded-full bg-[color-mix(in_srgb,var(--ink)_6%,transparent)] text-[15px] font-medium text-ink transition-[transform,background-color] duration-[400ms] ease-out-quint active:scale-[0.985] hover-hover:scale-[0.985] hover-hover:bg-[color-mix(in_srgb,var(--ink)_10%,transparent)]'

/** Copy the offer link, or open its read-only Solana Action on dial.to. Fixed widths keep the row still when the label changes. */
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
      <a
        href={dialUrl(offerId)}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Open on dial.to"
        title="Open on dial.to"
        className={`${pill} size-12 shrink-0`}
      >
        <ExternalLink className="size-[18px]" aria-hidden />
      </a>
    </>
  )
}
