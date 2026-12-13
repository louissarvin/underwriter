import { Link } from '@tanstack/react-router'
import { Moon, Sun } from 'lucide-react'
import { Mark } from '@/components/brand/Mark'
import { Panel } from '@/components/layout/Panel'
import { FadeUp } from '@/components/motion/FadeUp'
import { Attribution } from '@/components/ui/Attribution'
import { ExtLink } from '@/components/ui/ExtLink'
import { OfferLookup } from '@/components/ui/OfferLookup'
import { config } from '@/config'
import { useFreshness } from '@/lib/api/freshness'
import { useTheme } from '@/providers/ThemeProvider'
import { utcStamp } from '@/utils/format'

const cols = [
  {
    title: 'Product',
    links: [
      { label: 'Book', to: '/book' },
      { label: 'Rate an offer', to: '/book', hash: 'rate' },
    ],
  },
  {
    title: 'Research',
    links: [
      { label: 'Case files', to: '/cases' },
      { label: 'Returns', to: '/returns' },
      { label: 'Method', to: '/method' },
    ],
  },
  {
    title: 'On-chain',
    links: [
      { label: 'Attestations', to: '/attestations' },
      { label: 'Blink', to: '/attestations', hash: 'blink' },
    ],
  },
] as const

export function Footer() {
  const { theme, toggleTheme } = useTheme()
  const { state, asOf } = useFreshness()
  return (
    <Panel air="sky" className="px-5 pb-24 pt-8 md:px-12 md:py-12" id="footer">
      <div className="mx-auto max-w-[1080px]">
        <FadeUp>
          <div className="rounded-[24px] bg-surface/90 p-6 shadow-[0_0_0_1px_rgba(21,23,26,0.05),0_1px_2px_rgba(0,0,0,0.03)] md:p-10">
            <p className="text-[clamp(1.75rem,4vw,2.5rem)] font-[550] leading-[1.1] tracking-[-0.04em] text-ink-1">
              Check an offer before you lend it.
            </p>
            <OfferLookup large className="mt-6" />
          </div>
        </FadeUp>
        <div className="mt-14 grid grid-cols-2 gap-x-6 gap-y-10 md:grid-cols-[1.5fr_1fr_1fr_1fr_1.4fr]">
          <div className="col-span-2 flex flex-col items-start gap-4 md:col-span-1">
            <div className="flex items-center gap-2 text-cobalt">
              <Mark className="size-6" />
              <span className="text-[17px] font-semibold tracking-[-0.03em] text-ink">
                Underwriter
              </span>
            </div>
            <span className="t-meta inline-flex h-8 items-center gap-2 whitespace-nowrap rounded-full bg-surface/70 px-3 text-ink-2 shadow-[0_0_0_1px_var(--color-line)]">
              <span
                aria-hidden
                className={
                  state === 'live'
                    ? 'size-2 rounded-full bg-pass'
                    : state === 'replay' || state === 'stale'
                      ? 'size-2 rounded-full bg-watch'
                      : 'size-2 rounded-full bg-ink-4'
                }
              />
              {state === 'live'
                ? asOf
                  ? `Live, synced ${utcStamp(asOf)}`
                  : 'Live'
                : state === 'stale'
                  ? `Data as of ${utcStamp(asOf)}`
                  : state === 'replay'
                    ? asOf
                      ? `Replay of the ${utcStamp(asOf)} snapshot`
                      : 'Replay of a saved snapshot'
                    : 'Data status unavailable'}
            </span>
          </div>
          {cols.map((c) => (
            <nav
              key={c.title}
              aria-label={c.title}
              className="flex flex-col gap-3"
            >
              <p className="t-meta text-cobalt">{c.title}</p>
              {c.links.map((l) => (
                <Link
                  key={l.label}
                  to={l.to}
                  hash={'hash' in l ? l.hash : undefined}
                  className="t-meta text-ink-2 transition-colors duration-150 hover-hover:text-cobalt motion-reduce:transition-none"
                >
                  {l.label}
                </Link>
              ))}
            </nav>
          ))}
          <div className="flex flex-col items-start gap-3">
            <p className="t-meta text-cobalt">Data</p>
            <ExtLink href={config.offerbookUrl} className="t-meta text-ink-2">
              Jupiter Offerbook
            </ExtLink>
            <Attribution onchain stacked className="text-ink-2" />
          </div>
        </div>
        <div className="mt-14 flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <p className="max-w-[60ch] text-xs text-ink-3">
            Model estimates, not financial advice. Not affiliated with or
            endorsed by Coingecko or Jupiter.
          </p>
          <button
            type="button"
            onClick={toggleTheme}
            className="t-meta inline-flex h-9 shrink-0 items-center gap-2 self-start rounded-full bg-surface/60 px-3.5 text-ink-2 hover-hover:text-ink"
          >
            {theme === 'dark' ? (
              <Sun className="size-4" aria-hidden />
            ) : (
              <Moon className="size-4" aria-hidden />
            )}
            {theme === 'dark' ? 'Light mode' : 'Dark mode'}
          </button>
        </div>
      </div>
    </Panel>
  )
}
