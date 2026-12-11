import { useQuery } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { useEffect } from 'react'
import type { Provider } from '@/lib/xray'
import { coingeckoUsageQuery } from '@/lib/api/method'
import { openSources, setXray, useXrayState } from '@/lib/xray'
import { int } from '@/utils/format'
import { cnm } from '@/utils/style'

const tone: Record<Provider, string> = {
  Coingecko: 'bg-[color-mix(in_srgb,var(--pass)_14%,transparent)] text-pass',
  GeckoTerminal:
    'bg-[color-mix(in_srgb,var(--pass)_14%,transparent)] text-pass',
  Jupiter: 'bg-cobalt-soft text-cobalt',
  Solana: 'bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] text-ink-2',
  Offerbook: 'bg-[color-mix(in_srgb,var(--ink)_8%,transparent)] text-ink-2',
  Underwriter: 'bg-line-strong text-ink',
}

function Counter() {
  const { data } = useQuery(coingeckoUsageQuery())
  if (!data) return null
  const replay = data.servedFrom === 'recorded-fixtures'
  const n = replay
    ? (data.today.fixtureHits ?? data.today.cacheHits)
    : data.today.liveCalls
  return (
    <span className="num t-meta border-l border-line-strong pl-3 text-ink-2">
      {int(n)}
      <span className="hidden sm:inline">
        {replay ? ' recorded Coingecko answers' : ' Coingecko calls today'}
      </span>
      <span className="sm:hidden"> calls</span>
    </span>
  )
}

/** Floating switch that outlines every data card and lists the API calls behind it. */
export function XrayToggle() {
  const { on, open } = useXrayState()

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && openSources(null)
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  return (
    <>
      {open ? (
        <section
          aria-label={`API calls behind ${open.title}`}
          className="fixed bottom-20 right-4 z-50 max-h-[60vh] w-[min(400px,calc(100vw-2rem))] overflow-y-auto rounded-3xl bg-surface p-4 text-ink shadow-[0_0_0_1px_var(--color-line),0_16px_44px_rgba(0,0,0,0.14)]"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-medium">{open.title}</p>
              <p className="t-meta text-ink-3">
                {open.sources.length}{' '}
                {open.sources.length === 1 ? 'call' : 'calls'} feed this card
              </p>
            </div>
            <button
              type="button"
              aria-label="Close"
              onClick={() => openSources(null)}
              className="flex size-8 items-center justify-center rounded-full bg-line text-ink-2"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
          <ul className="mt-3 flex flex-col divide-y divide-line">
            {open.sources.map((s) => (
              <li key={`${s.provider}${s.endpoint}`} className="py-2.5">
                <span
                  className={cnm(
                    'inline-flex h-5 items-center rounded-full px-2 text-[11px] font-medium',
                    tone[s.provider],
                  )}
                >
                  {s.provider}
                </span>
                <p className="mono mt-1 break-all text-[12px] text-ink">
                  {s.endpoint}
                </p>
                {s.note ? <p className="t-meta text-ink-3">{s.note}</p> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <div className="fixed bottom-4 right-4 z-50 flex items-center gap-3 rounded-full bg-surface py-1.5 pl-1.5 pr-4 shadow-[0_0_0_1px_var(--color-line),0_8px_24px_rgba(21,23,26,0.1)]">
        <button
          type="button"
          aria-pressed={on}
          onClick={() => setXray(!on)}
          className={cnm(
            'inline-flex h-9 items-center gap-2 rounded-full px-4 text-sm font-medium transition-colors duration-[400ms]',
            on
              ? 'bg-pass text-white'
              : 'bg-line text-ink-2 hover-hover:text-ink',
          )}
        >
          <span
            aria-hidden
            className={cnm('size-2 rounded-full', on ? 'bg-white' : 'bg-ink-4')}
          />
          Show the API
        </button>
        {on ? <Counter /> : null}
      </div>
    </>
  )
}
