import { Check, Link2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ExternalButton } from '@/components/ui/Button'
import { blinkLink, dialUrl } from '@/lib/blink'

/** Copy the offer link, or open its read-only Solana Action on dial.to. */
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
        className="inline-flex h-12 items-center justify-center gap-2 rounded-full bg-[color-mix(in_srgb,var(--ink)_6%,transparent)] px-6 text-[15px] font-medium text-ink transition-[transform,background-color] duration-[400ms] ease-out-quint active:scale-[0.985] hover-hover:scale-[0.985] hover-hover:bg-[color-mix(in_srgb,var(--ink)_10%,transparent)]"
      >
        {done ? (
          <Check className="size-4 text-pass" aria-hidden />
        ) : (
          <Link2 className="size-4" aria-hidden />
        )}
        {done ? 'Link copied' : 'Share as Blink'}
      </button>
      <ExternalButton variant="soft" href={dialUrl(offerId)}>
        Open on dial.to
      </ExternalButton>
    </>
  )
}
