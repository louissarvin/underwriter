import { useQuery } from '@tanstack/react-query'
import type { BookData } from '@/lib/api/queries'
import { readyQuery } from '@/lib/api/queries'

const phaseText = {
  rug_universe: 'The model is still loading its risk data.',
  book: 'The model is pricing the book.',
  watch: 'The loan watch is still checking loans.',
} as const

/** Progress while the API warms up or prices the book; the fallback once nothing is pending. */
export function PricingNote({
  counts,
  fallback,
}: {
  counts: BookData['counts']
  fallback: string
}) {
  const { data } = useQuery(readyQuery())
  const phase = data?.warmup?.phase ?? null
  const progress =
    counts.pending > 0
      ? `Pricing the book: ${counts.priced.toLocaleString('en-US')} of ${counts.funded.toLocaleString('en-US')} offers priced.`
      : null
  // The progress line already says the book is being priced
  const lead =
    phase && phase !== 'live' && !(phase === 'book' && progress)
      ? phaseText[phase]
      : null
  if (!progress && !lead) return <>{fallback}</>
  return <>{[lead, progress].filter(Boolean).join(' ')}</>
}
