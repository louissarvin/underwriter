import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { isWarming } from '@/lib/api/retry'

/** Site-wide notice while any request is waiting out a MODEL_WARMING answer. Counts down to the next retry. */
export function WarmingNotice() {
  const qc = useQueryClient()
  const [retryAt, setRetryAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const cache = qc.getQueryCache()
    let seen = 0
    const read = () => {
      let failures = 0
      let wait: number | null = null
      for (const q of cache.getAll()) {
        const err = q.state.fetchFailureReason
        if (q.state.fetchStatus === 'fetching' && isWarming(err)) {
          failures += q.state.fetchFailureCount
          wait = Math.min(wait ?? Infinity, err.retryAfter ?? 15)
        }
      }
      if (wait === null) {
        seen = 0
        setRetryAt(null)
      } else if (failures !== seen) {
        // A new failure means a new retry timer
        seen = failures
        setRetryAt(Date.now() + wait * 1000)
        setNow(Date.now())
      }
    }
    read()
    return cache.subscribe(read)
  }, [qc])

  useEffect(() => {
    if (retryAt === null) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [retryAt])

  if (retryAt === null) return null
  const secs = Math.max(0, Math.ceil((retryAt - now) / 1000))
  return (
    <div
      role="status"
      className="pointer-events-none fixed inset-x-0 top-20 z-40 flex justify-center px-4 md:top-28"
    >
      <span className="t-meta rounded-full bg-[#fff4d6] px-4 py-2 font-medium text-[#6b4500] shadow-[0_0_0_1px_rgba(138,90,0,0.25),0_8px_24px_rgba(21,23,26,0.1)]">
        The model is warming up
        {secs > 0 ? `, retrying in ${secs}s` : ', retrying now'}
      </span>
    </div>
  )
}
