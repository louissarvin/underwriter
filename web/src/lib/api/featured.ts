import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import type { BookRow } from '@/lib/api/queries'
import { ApiError } from '@/lib/api/client'
import { bookQuery, offerQuery } from '@/lib/api/queries'
import { useHydrated } from '@/lib/hydrated'

/** Generous offers, clean live gate first, then any not blocked (gate pending, partial or caution), largest first, one per collateral. */
export function bestRows(rows: Array<BookRow>, n: number): Array<BookRow> {
  const seen = new Set<string>()
  const tier = (r: BookRow) => (r.live?.gate === 'clean' ? 0 : 1)
  return rows
    .filter(
      (r) =>
        r.status === 'priced' &&
        r.verdict === 'generous' &&
        r.live?.gate !== 'block' &&
        r.principalUsd !== null,
    )
    .sort(
      (a, b) =>
        tier(a) - tier(b) || (b.principalUsd ?? 0) - (a.principalUsd ?? 0),
    )
    .filter((r) =>
      seen.has(r.collateralMint) ? false : (seen.add(r.collateralMint), true),
    )
    .slice(0, n)
}

/** The featured offer for the hero and carousel: the book row now, the full view when it arrives. */
export function useFeatured() {
  const hydrated = useHydrated()
  const raw = useQuery(bookQuery())
  // Cached data must not reach the first client render, or it mismatches the SSR markup
  const book = hydrated ? raw : { ...raw, data: undefined, isPending: true }
  const candidates = book.data ? bestRows(book.data.rows, 5) : []
  // An offer can be taken between the book read and the offer read; move on to the next one
  const [skip, setSkip] = useState(0)
  const row = candidates.at(skip) ?? null
  const view = useQuery({
    ...offerQuery(row?.offer ?? ''),
    enabled: row !== null,
    // Parts still computing fill in on a later request
    refetchInterval: (q) =>
      q.state.data?.partial && q.state.dataUpdateCount < 6 ? 8000 : false,
  })
  const gone = view.error instanceof ApiError && view.error.status === 404
  useEffect(() => {
    if (gone && skip < candidates.length - 1) setSkip(skip + 1)
  }, [gone, skip, candidates.length])
  const empty = book.data !== undefined && row === null
  return { book, row, view, empty }
}
