import { useSyncExternalStore } from 'react'

export interface Session {
  address: string
  /** Bearer token for the Underwriter API. Held in memory only: a reload signs out, and no script can read it from storage. */
  token: string
  walletName: string
}

let current: Session | null = null
const listeners = new Set<() => void>()

const emit = () => {
  for (const l of listeners) l()
}

export const getSession = (): Session | null => current

export function setSession(next: Session | null): void {
  current = next
  emit()
}

export const useSession = (): Session | null =>
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => current,
    () => null,
  )
