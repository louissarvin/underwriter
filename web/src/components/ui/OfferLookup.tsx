import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { useInView } from 'motion/react'
import { useId, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { bookQuery } from '@/lib/api/queries'
import { bestRows } from '@/lib/api/featured'
import { isPubkey } from '@/lib/solana'
import { cnm } from '@/utils/style'

/** Rate an offer by address; the id is validated as base58 before navigating. */
export function OfferLookup({
  large = false,
  id,
  className,
}: {
  large?: boolean
  id?: string
  className?: string
}) {
  const navigate = useNavigate()
  const uid = useId()
  const [value, setValue] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  // The book is heavy, so only ask for a sample once the lookup is near the viewport
  const near = useInView(box, { once: true, margin: '300px' })
  const book = useQuery({ ...bookQuery(), enabled: near })
  const sample = book.data ? (bestRows(book.data.rows, 1)[0] ?? null) : null
  return (
    <div ref={box} className={className}>
      <form
        id={id}
        className="scroll-mt-28"
        onSubmit={(e) => {
          e.preventDefault()
          const v = value.trim()
          if (!isPubkey(v))
            return setErr(
              'That does not look like an offer address. It should be 32 to 44 base58 characters.',
            )
          setErr(null)
          void navigate({ to: '/offer/$offerId', params: { offerId: v } })
        }}
      >
        <label htmlFor={uid} className="sr-only">
          Offer address
        </label>
        <div
          className={cnm(
            'flex items-center gap-2 rounded-full bg-panel p-1.5',
            large ? 'h-16 md:h-[72px]' : 'h-14',
          )}
        >
          <input
            id={uid}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="Offer address"
            autoComplete="off"
            spellCheck={false}
            aria-invalid={err !== null}
            aria-describedby={err ? `${uid}-err` : undefined}
            className={cnm(
              'mono h-full min-w-0 flex-1 rounded-full bg-transparent px-5 outline-none placeholder:text-ink-3',
              large ? 'text-base md:text-lg' : 'text-[15px]',
            )}
          />
          <Button
            type="submit"
            size={large ? 'md' : 'sm'}
            className={large ? 'h-full px-8' : ''}
          >
            Rate
          </Button>
        </div>
        {err ? (
          <p
            id={`${uid}-err`}
            role="alert"
            className="t-meta mt-2 px-2 text-fail"
          >
            {err}
          </p>
        ) : null}
      </form>
      {sample ? (
        <p className="t-meta mt-3 px-2 text-ink-3">
          No address handy?{' '}
          <Link
            to="/offer/$offerId"
            params={{ offerId: sample.offer }}
            className="text-cobalt underline-offset-4 hover-hover:underline"
          >
            Try a sample offer
          </Link>
          {sample.symbol ? `, a ${sample.symbol} loan.` : '.'}
        </p>
      ) : null}
    </div>
  )
}
