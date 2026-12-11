import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowRight, CornerDownLeft, Search } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { bookQuery } from '@/lib/api/queries'
import { springNav } from '@/lib/motion'
import { isPubkey, shortAddr } from '@/lib/solana'
import { int } from '@/utils/format'
import { cnm } from '@/utils/style'

interface Result {
  key: string
  label: string
  hint: string
  go: () => void
}

/** Command-style search: paste an offer address to open it, or type a token to filter the book. */
export function SearchDialog({
  open,
  onClose,
}: {
  open: boolean
  onClose: () => void
}) {
  const navigate = useNavigate()
  const book = useQuery({ ...bookQuery(), enabled: open })
  const [q, setQ] = useState('')
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setQ('')
    setActive(0)
    const trigger = document.activeElement
    const t = setTimeout(() => input.current?.focus(), 30)
    return () => {
      clearTimeout(t)
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus()
    }
  }, [open])

  const results = useMemo<Array<Result>>(() => {
    const term = q.trim()
    const go = (fn: () => Promise<void>) => () => {
      onClose()
      void fn()
    }
    if (isPubkey(term)) {
      const asOffer: Result = {
        key: 'offer',
        label: `Open offer ${shortAddr(term, 6)}`,
        hint: 'Rate this offer',
        go: go(() =>
          navigate({ to: '/offer/$offerId', params: { offerId: term } }),
        ),
      }
      const asCollateral: Result = {
        key: 'collateral',
        label: `Collateral ${shortAddr(term, 6)}`,
        hint: 'Collateral page',
        go: go(() =>
          navigate({ to: '/collateral/$mint', params: { mint: term } }),
        ),
      }
      const asWallet: Result = {
        key: 'wallet',
        label: `Wallet ${shortAddr(term, 6)}`,
        hint: 'Check loans',
        go: go(() => navigate({ to: '/wallet', search: { address: term } })),
      }
      // Offers are the only address type the book lists by id; anything else is most likely a mint
      const isOffer = book.data?.rows.some((r) => r.offer === term) ?? false
      return isOffer
        ? [asOffer, asCollateral, asWallet]
        : [asCollateral, asOffer, asWallet]
    }
    const priced = book.data?.counts.priced ?? null
    const counts = new Map<string, { n: number; mint: string }>()
    for (const r of book.data?.rows ?? [])
      if (r.symbol) {
        const c = counts.get(r.symbol)
        counts.set(r.symbol, { n: (c?.n ?? 0) + 1, mint: r.collateralMint })
      }
    const symbols = [...counts.entries()]
      .filter(([s]) => s.toLowerCase().includes(term.toLowerCase()))
      .sort((a, b) => b[1].n - a[1].n)
      .slice(0, 6)
      .map<Result>(([s, c]) => ({
        key: `sym-${s}`,
        label: s,
        hint: 'Collateral page',
        go: go(() =>
          navigate({ to: '/collateral/$mint', params: { mint: c.mint } }),
        ),
      }))
    const pages: Array<Result> = [
      { label: 'Offer book', to: '/book' as const },
      { label: 'Lender returns', to: '/returns' as const },
      { label: 'Attestations', to: '/attestations' as const },
      { label: 'Check a wallet', to: '/wallet' as const },
      { label: 'Case files', to: '/cases' as const },
      { label: 'Alerts', to: '/alerts' as const },
      { label: 'Method', to: '/method' as const },
    ]
      .filter(
        (p) =>
          term === '' || p.label.toLowerCase().includes(term.toLowerCase()),
      )
      .map((p) => ({
        key: p.to,
        label: p.label,
        hint:
          p.to === '/book' && priced !== null
            ? `${int(priced)} priced offers`
            : 'Page',
        go: go(() => navigate({ to: p.to })),
      }))
    return [...symbols, ...pages]
  }, [q, book.data, navigate, onClose])

  const pick = (i: number) => results.at(i)?.go()

  return (
    <AnimatePresence>
      {open ? (
        <motion.div
          className="pointer-events-auto fixed inset-0 z-[60] flex items-start justify-center bg-black/30 px-4 pt-[12vh] backdrop-blur-sm"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          onPointerDown={(e) => e.target === e.currentTarget && onClose()}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="Search"
            initial={{ opacity: 0, scale: 0.94, y: -8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.12 } }}
            transition={springNav}
            className="w-full max-w-[560px] overflow-hidden rounded-3xl bg-surface text-ink shadow-[0_0_0_1px_var(--color-line),0_24px_80px_rgba(0,0,0,0.25)]"
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose()
              else if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActive((a) => Math.min(results.length - 1, a + 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActive((a) => Math.max(0, a - 1))
              } else if (e.key === 'Enter') {
                e.preventDefault()
                pick(active)
              } else if (e.key === 'Tab') e.preventDefault()
            }}
          >
            <div className="flex items-center gap-3 border-b border-line px-5">
              <Search className="size-5 shrink-0 text-ink-3" aria-hidden />
              <input
                ref={input}
                value={q}
                onChange={(e) => {
                  setQ(e.target.value)
                  setActive(0)
                }}
                maxLength={64}
                placeholder="Paste an offer address or type a token"
                autoComplete="off"
                spellCheck={false}
                role="combobox"
                aria-label="Search offers and pages"
                aria-autocomplete="list"
                aria-expanded={results.length > 0}
                aria-controls="search-results"
                aria-activedescendant={
                  results[active] ? `sr-${results[active].key}` : undefined
                }
                className="h-14 min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-ink-3"
              />
              <kbd className="t-meta rounded-md bg-line px-1.5 py-0.5 text-ink-3">
                Esc
              </kbd>
            </div>
            <ul
              id="search-results"
              role="listbox"
              className="max-h-[320px] overflow-y-auto p-2"
            >
              {results.length === 0 ? (
                <li className="px-3 py-6 text-center text-ink-3">
                  {book.isPending
                    ? 'Loading the book'
                    : 'Nothing matches that.'}
                </li>
              ) : (
                results.map((r, i) => (
                  <li
                    key={r.key}
                    id={`sr-${r.key}`}
                    role="option"
                    aria-selected={i === active}
                    onMouseEnter={() => setActive(i)}
                    onClick={() => pick(i)}
                    className={cnm(
                      'flex cursor-pointer items-center justify-between gap-3 rounded-2xl px-3 py-2.5',
                      i === active && 'bg-cobalt-soft',
                    )}
                  >
                    <span className="font-medium">{r.label}</span>
                    <span className="t-meta flex items-center gap-2 text-ink-3">
                      {r.hint}
                      {i === active ? (
                        <CornerDownLeft className="size-3.5" aria-hidden />
                      ) : (
                        <ArrowRight
                          className="size-3.5 opacity-0"
                          aria-hidden
                        />
                      )}
                    </span>
                  </li>
                ))
              )}
            </ul>
          </motion.div>
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}
