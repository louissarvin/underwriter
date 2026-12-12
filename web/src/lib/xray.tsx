import { useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { cnm } from '@/utils/style'

export type Provider =
  | 'Coingecko'
  | 'GeckoTerminal'
  | 'Jupiter'
  | 'Solana'
  | 'Offerbook'
  | 'Underwriter'

export interface ApiSource {
  provider: Provider
  endpoint: string
  /** What the call is for, or "via /book" when the card reads a route that makes the call. */
  note?: string
  fetchedAt?: string | null
}

const KEY = 'uw.xray'

interface State {
  on: boolean
  /** The card whose sources are open in the sheet. */
  open: { title: string; sources: Array<ApiSource> } | null
}

let state: State = { on: false, open: null }
let loaded = false
const listeners = new Set<() => void>()
const emit = () => {
  for (const l of listeners) l()
}

/** Reads the per-tab choice once, on the client. */
function load() {
  if (loaded || typeof window === 'undefined') return
  loaded = true
  try {
    if (window.sessionStorage.getItem(KEY) === '1')
      state = { ...state, on: true }
  } catch {
    // Storage can be blocked; the toggle then lasts until reload
  }
}

const subscribe = (cb: () => void) => {
  load()
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function setXray(on: boolean): void {
  state = { on, open: on ? state.open : null }
  try {
    window.sessionStorage.setItem(KEY, on ? '1' : '0')
  } catch {
    // Not remembered, still applied
  }
  emit()
}

export function openSources(open: State['open']): void {
  state = { ...state, open }
  emit()
}

const getState = () => state
const server: State = { on: false, open: null }

export const useXrayState = (): State =>
  useSyncExternalStore(subscribe, getState, () => server)

export const useXray = (): boolean => useXrayState().on

const providerOf = (source: string, endpoint: string): Provider => {
  if (source === 'coingecko')
    return endpoint.includes('/onchain/') ? 'GeckoTerminal' : 'Coingecko'
  if (source === 'jupiter') return 'Jupiter'
  if (source === 'offerbook') return 'Offerbook'
  return 'Underwriter'
}

const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}/g

/** Host-free path with addresses and address lists turned into placeholders. */
export function shortEndpoint(url: string): string {
  try {
    const u = new URL(url)
    const path = u.pathname
      .replace(/^\/api\/v3/, '')
      .replace(
        /([1-9A-HJ-NP-Za-km-z]{32,44})(,[1-9A-HJ-NP-Za-km-z]{32,44})+/g,
        ':addresses',
      )
      .replace(ADDRESS, ':address')
    return u.host.includes('coingecko.com') ? path : `${u.host}${path}`
  } catch {
    return url
  }
}

interface Provenance {
  source: string
  endpoint: string
  fetchedAt?: string | null
}

/** The API's own provenance records as sources, one line per distinct endpoint. */
export function fromProvenance(
  items: ReadonlyArray<Provenance> | null | undefined,
  filter?: (p: { source: string }) => boolean,
): Array<ApiSource> {
  const seen = new Map<string, ApiSource>()
  for (const p of items ?? []) {
    if (filter && !filter(p)) continue
    const endpoint = shortEndpoint(p.endpoint)
    const provider = providerOf(p.source, p.endpoint)
    const k = `${provider}${endpoint}`
    if (!seen.has(k))
      seen.set(k, { provider, endpoint, fetchedAt: p.fetchedAt })
  }
  return [...seen.values()]
}

export const uw = (route: string, note?: string): ApiSource => ({
  provider: 'Underwriter',
  endpoint: route,
  note,
})

export const viaBook = (via = '/book'): Array<ApiSource> => [
  {
    provider: 'GeckoTerminal',
    endpoint: '/onchain/simple/networks/solana/token_price/:addresses',
    note: `live collateral prices, via ${via}`,
  },
  {
    provider: 'Coingecko',
    endpoint: '/simple/token_price/solana',
    note: `aggregated price for the deviation check, via ${via}`,
  },
  {
    provider: 'Jupiter',
    endpoint: 'Swap V2 order quotes',
    note: `exit haircut, via ${via}`,
  },
  {
    provider: 'Offerbook',
    endpoint: 'Offerbook program accounts on Solana mainnet',
    note: `open offers, via ${via}`,
  },
]

/** Props for any card: the outline class and the badge, both only while the X-ray is on. */
export function useXrayCard(
  title: string,
  sources: Array<ApiSource> | undefined,
): { className: string; badge: ReactNode } {
  const on = useXray()
  if (!on || !sources || sources.length === 0)
    return { className: '', badge: null }
  return {
    className:
      'outline outline-1 -outline-offset-[5px] outline-dashed outline-[color-mix(in_srgb,var(--pass)_75%,transparent)]',
    badge: <XrayBadge title={title} sources={sources} />,
  }
}

export function XrayBadge({
  title,
  sources,
  className,
}: {
  title: string
  sources: Array<ApiSource>
  className?: string
}) {
  const { open } = useXrayState()
  const active = open?.title === title
  return (
    <button
      type="button"
      aria-expanded={active}
      aria-label={`API calls behind ${title}: ${sources.length}`}
      onClick={() => openSources(active ? null : { title, sources })}
      className={cnm(
        'absolute right-3 top-3 z-20 rounded-xl bg-pass px-2.5 py-0.5 text-[11px] font-semibold tracking-wide text-white shadow-sm transition-transform duration-[400ms] ease-out-quint active:scale-[0.97] hover-hover:scale-[0.97]',
        className,
      )}
    >
      API ×{sources.length}
    </button>
  )
}
