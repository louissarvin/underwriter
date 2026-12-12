import { useQuery } from '@tanstack/react-query'
import { attestationsQuery } from '@/lib/api/queries'
import { publishedRatings } from '@/data/publishedRatings'
import { useHydrated } from '@/lib/hydrated'
import { safeExplorerUrl } from '@/lib/solana'

export interface RatingItem {
  mint: string
  explorer: string | null
  when: string | null
}

/** v2 ratings from the API index; falls back to the published report snapshot when the index is empty. */
export function useRatings() {
  const hydrated = useHydrated()
  const raw = useQuery(attestationsQuery())
  const q = hydrated ? raw : { ...raw, data: undefined, isPending: true }
  const live = q.data && q.data.total > 0
  const items: Array<RatingItem> | null = q.data
    ? live
      ? q.data.rows.map((r) => ({
          mint: r.nonce,
          explorer: safeExplorerUrl(r.explorer),
          when: r.createdAt,
        }))
      : publishedRatings.map((r) => ({
          mint: r.mint,
          explorer: safeExplorerUrl(r.explorer),
          when: r.expiry,
        }))
    : null
  return {
    items,
    count: q.data ? (live ? q.data.total : publishedRatings.length) : null,
    source: live ? ('api' as const) : ('snapshot' as const),
    isPending: q.isPending,
    error: q.error,
    refetch: q.refetch,
  }
}
