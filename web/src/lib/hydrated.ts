import { useSyncExternalStore } from 'react'

const noop = () => () => {}

/** False on the server and during hydration, true after. Keeps cache shared with the root layout from mismatching the SSR markup. */
export const useHydrated = (): boolean =>
  useSyncExternalStore(
    noop,
    () => true,
    () => false,
  )
