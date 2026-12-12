import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { bookQuery } from '@/lib/api/queries'
import { useHydrated } from '@/lib/hydrated'

/** Token symbols for the collateral on the book. Mints that are not on the book have none. */
export function useSymbols(): (mint: string) => string | null {
  const hydrated = useHydrated()
  const { data } = useQuery(bookQuery())
  const map = useMemo(() => {
    const m = new Map<string, string>()
    if (hydrated)
      for (const r of data?.rows ?? [])
        if (r.symbol) m.set(r.collateralMint, r.symbol)
    return m
  }, [data, hydrated])
  return (mint) => map.get(mint) ?? null
}
