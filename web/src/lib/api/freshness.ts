import { useQuery } from '@tanstack/react-query'
import { readyQuery, statsQuery } from '@/lib/api/queries'

const STALE_MS = 30 * 60_000

export interface Freshness {
  /** replay: the API serves recorded data. stale: live, but the last Offerbook sync is old. */
  state: 'unknown' | 'live' | 'stale' | 'replay'
  /** When the data snapshot was taken, ISO. */
  asOf: string | null
}

/** Replay only when the API says it runs on fixtures. A live API with an old sync is stale, never replay. */
export function useFreshness(): Freshness {
  const stats = useQuery(statsQuery())
  const ready = useQuery(readyQuery())
  const asOf = stats.data?.lastSyncAt ?? null
  if (ready.data?.fixtureMode === true) return { state: 'replay', asOf }
  if (!ready.data) return { state: 'unknown', asOf }
  const old = asOf !== null && Date.now() - new Date(asOf).getTime() > STALE_MS
  return { state: old ? 'stale' : 'live', asOf }
}
