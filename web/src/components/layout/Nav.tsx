import { Link, useRouterState } from '@tanstack/react-router'
import { AnimatePresence, LayoutGroup, motion } from 'motion/react'
import { ArrowRight, ChevronDown, Search } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import type { LinkProps } from '@tanstack/react-router'
import { Mark } from '@/components/brand/Mark'
import { WalletControl } from '@/components/layout/WalletControl'
import { SearchDialog } from '@/components/layout/SearchDialog'
import { RouteButton } from '@/components/ui/Button'
import { springNav } from '@/lib/motion'
import { cnm } from '@/utils/style'

interface Item {
  label: string
  to: LinkProps['to']
  hash?: string
}

const product: Array<Item> = [
  { label: 'Book', to: '/book' },
  { label: 'Rate an offer', to: '/book', hash: 'rate' },
  { label: 'Returns', to: '/returns' },
  { label: 'Case files', to: '/cases' },
  { label: 'Attestations', to: '/attestations' },
  { label: 'Check a wallet', to: '/wallet' },
  { label: 'Blink', to: '/attestations', hash: 'blink' },
]
const top: Array<Item> = [
  { label: 'Returns', to: '/returns' },
  { label: 'Attestations', to: '/attestations' },
  { label: 'Method', to: '/method' },
]

/** Theme of the section under the pill: the nearest data-theme ancestor at the pill's height. */
function useSectionTheme(): 'dark' | undefined {
  const [theme, setTheme] = useState<'dark' | undefined>()
  useEffect(() => {
    let raf = 0
    const read = () => {
      raf = 0
      const el = document
        .elementsFromPoint(window.innerWidth / 2, 48)
        .find((e) => !e.closest('header'))
      setTheme(
        el?.closest('[data-theme]')?.getAttribute('data-theme') === 'dark'
          ? 'dark'
          : undefined,
      )
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(read)
    }
    read()
    window.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    return () => {
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [])
  return theme
}

const itemCls =
  'relative flex h-11 items-center gap-1 rounded-full px-5 text-[15px] text-ink-2 transition-colors duration-[400ms] ease-out-quint data-[active=true]:text-ink hover-hover:text-ink'

function Bars({ open }: { open: boolean }) {
  return (
    <span aria-hidden className="relative block size-5">
      <motion.span
        className="absolute left-0 top-[5px] h-0.5 w-5 rounded-full bg-current"
        animate={open ? { y: 4, rotate: 45 } : { y: 0, rotate: 0 }}
        transition={springNav}
      />
      <motion.span
        className="absolute left-0 top-[13px] h-0.5 w-5 rounded-full bg-current"
        animate={open ? { y: -4, rotate: -45 } : { y: 0, rotate: 0 }}
        transition={springNav}
      />
    </span>
  )
}

const circle =
  'flex size-11 items-center justify-center rounded-full bg-surface text-ink shadow-[0_0_0_1px_var(--color-line)] transition-[transform,background-color] duration-[400ms] ease-out-quint hover-hover:bg-cobalt-soft active:scale-[0.985] md:size-14'

export function Nav() {
  const theme = useSectionTheme()
  const [hovered, setHovered] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [sheet, setSheet] = useState(false)
  const [search, setSearch] = useState(false)
  const [scrolled, setScrolled] = useState(false)
  const deskRef = useRef<HTMLDivElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)
  const productBtn = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const pathname = useRouterState({ select: (s) => s.location.pathname })

  useEffect(() => {
    setOpen(false)
    setSheet(false)
  }, [pathname])

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearch((v) => !v)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!open && !sheet) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (open) productBtn.current?.focus()
        setOpen(false)
        setSheet(false)
      }
    }
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element
      if (t.closest('[data-menu-button]')) return
      const inside =
        deskRef.current?.contains(t) || sheetRef.current?.contains(t)
      if (!inside) {
        setOpen(false)
        setSheet(false)
      }
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown)
    }
  }, [open, sheet])

  const indicator = (key: string) =>
    hovered === key ? (
      <motion.span
        layoutId="nav-indicator"
        transition={springNav}
        className="absolute inset-0 -z-10 rounded-full bg-cobalt-soft"
      />
    ) : null

  return (
    <header
      data-theme={theme}
      className="pointer-events-none fixed inset-x-0 top-3 z-50 text-ink md:top-5"
    >
      <div
        aria-hidden
        className={cnm(
          'theme-fade pointer-events-none absolute inset-x-0 -top-3 h-[68px] border-b border-line bg-paper/85 backdrop-blur-md transition-opacity duration-[400ms] md:hidden',
          scrolled ? 'opacity-100' : 'opacity-0',
        )}
      />
      {/* The centred pill needs about 1270px beside the right buttons; below xl the menu button takes over */}
      <div className="relative mx-auto flex max-w-[1600px] items-start justify-between px-5 md:px-12">
        <Link
          to="/"
          aria-label="Underwriter home"
          className="theme-fade pointer-events-auto flex h-11 items-center gap-2 rounded-full text-cobalt md:h-[60px]"
        >
          <Mark className="size-7" />
          <span className="theme-fade text-[19px] font-semibold tracking-[-0.03em] text-ink">
            Underwriter
          </span>
        </Link>

        <div
          ref={deskRef}
          className="pointer-events-auto absolute left-1/2 top-0 hidden -translate-x-1/2 xl:block"
        >
          <nav
            aria-label="Main"
            onMouseLeave={() => setHovered(null)}
            className="theme-fade isolate flex h-[60px] items-center gap-1 rounded-full bg-surface p-2 text-ink shadow-[0_0_0_1px_var(--color-line),0_8px_24px_rgba(21,23,26,0.06)]"
          >
            <LayoutGroup>
              <div
                className="relative"
                onMouseEnter={() => {
                  setHovered('product')
                  setOpen(true)
                }}
                onMouseLeave={() => setOpen(false)}
              >
                <button
                  ref={productBtn}
                  type="button"
                  aria-expanded={open}
                  aria-controls={menuId}
                  onClick={() => setOpen((v) => !v)}
                  onFocus={() => setHovered('product')}
                  className={cnm(itemCls, 'pr-4')}
                  data-active={open}
                >
                  {indicator('product')}
                  Product
                  <motion.span
                    animate={{ scaleY: open ? -1 : 1 }}
                    transition={springNav}
                    className="flex"
                  >
                    <ChevronDown className="size-[18px]" aria-hidden />
                  </motion.span>
                </button>
                <AnimatePresence>
                  {open ? (
                    <motion.div
                      id={menuId}
                      variants={{
                        hidden: {
                          opacity: 0,
                          scale: 0.8,
                          transition: { duration: 0.15 },
                        },
                        shown: {
                          opacity: 1,
                          scale: 1,
                          transition: {
                            ...springNav,
                            staggerChildren: 0.05,
                            delayChildren: 0.05,
                          },
                        },
                      }}
                      initial="hidden"
                      animate="shown"
                      exit="hidden"
                      style={{ originY: 0, originX: 0.2 }}
                      className="absolute left-0 top-full z-10 pt-4"
                    >
                      <div className="min-w-[200px] rounded-3xl bg-surface p-2 shadow-[0_0_0_1px_var(--color-line),0_2px_20px_rgba(0,0,0,0.06),0_16px_44px_rgba(0,0,0,0.08)]">
                        {product.map((it) => (
                          <motion.div
                            key={it.label}
                            variants={{
                              hidden: { opacity: 0 },
                              shown: { opacity: 1, transition: springNav },
                            }}
                          >
                            <Link
                              to={it.to}
                              hash={it.hash}
                              className="group flex items-center justify-between gap-6 rounded-2xl px-4 py-2.5 text-[15px] text-ink-2 outline-none transition-colors duration-150 ease-out hover-hover:bg-cobalt-soft hover-hover:text-cobalt focus-visible:bg-cobalt-soft focus-visible:text-cobalt"
                            >
                              {it.label}
                              <ArrowRight
                                aria-hidden
                                className="size-4 -translate-x-1 opacity-0 transition-[opacity,transform] duration-200 ease-out group-hover:translate-x-0 group-hover:opacity-100 group-focus-visible:translate-x-0 group-focus-visible:opacity-100 motion-reduce:transition-none"
                              />
                            </Link>
                          </motion.div>
                        ))}
                      </div>
                    </motion.div>
                  ) : null}
                </AnimatePresence>
              </div>
              {top.map((it) => (
                <Link
                  key={it.label}
                  to={it.to}
                  className={itemCls}
                  data-active={pathname === it.to}
                  onMouseEnter={() => setHovered(it.label)}
                  onFocus={() => setHovered(it.label)}
                >
                  {indicator(it.label)}
                  {it.label}
                </Link>
              ))}
            </LayoutGroup>
          </nav>
        </div>

        <div className="pointer-events-auto flex items-center gap-2">
          <button
            type="button"
            aria-label="Search"
            onClick={() => setSearch(true)}
            className={cnm(circle, 'hidden md:flex')}
          >
            <Search className="size-5" aria-hidden />
          </button>
          <WalletControl variant="pill" />
          <RouteButton
            to="/book"
            size="sm"
            className="h-11 px-4 text-sm md:h-14 md:px-7 md:text-base"
          >
            Open the book
          </RouteButton>
          <button
            type="button"
            aria-label={sheet ? 'Close menu' : 'Open menu'}
            aria-expanded={sheet}
            data-menu-button
            onClick={() => setSheet((v) => !v)}
            className={cnm(circle, 'xl:hidden')}
          >
            <Bars open={sheet} />
          </button>
        </div>

        <AnimatePresence>
          {sheet ? (
            <motion.div
              ref={sheetRef}
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.95, transition: { duration: 0.15 } }}
              transition={springNav}
              style={{ originY: 0 }}
              className="pointer-events-auto fixed inset-x-4 top-[64px] rounded-[24px] bg-surface p-3 text-ink shadow-[0_0_0_1px_var(--color-line),0_2px_20px_rgba(0,0,0,0.06),0_16px_44px_rgba(0,0,0,0.08)] md:left-auto md:right-12 md:top-[88px] md:w-[320px] xl:hidden"
            >
              <ul>
                {[...product, { label: 'Method', to: '/method' as const }].map(
                  (it) => (
                    <li key={it.label}>
                      <Link
                        to={it.to}
                        hash={'hash' in it ? it.hash : undefined}
                        className="flex h-12 items-center rounded-2xl px-4 text-base text-ink-2 transition-colors duration-150 hover-hover:bg-cobalt-soft hover-hover:text-cobalt active:bg-cobalt-soft motion-reduce:transition-none"
                      >
                        {it.label}
                      </Link>
                    </li>
                  ),
                )}
              </ul>
              <WalletControl
                variant="sheet"
                onNavigate={() => setSheet(false)}
              />
              <button
                type="button"
                onClick={() => {
                  setSheet(false)
                  setSearch(true)
                }}
                className="flex h-12 w-full items-center gap-2 rounded-2xl px-4 text-base text-ink-2 transition-colors duration-150 hover-hover:bg-cobalt-soft hover-hover:text-cobalt active:bg-cobalt-soft motion-reduce:transition-none"
              >
                <Search className="size-4" aria-hidden /> Search
              </button>
            </motion.div>
          ) : null}
        </AnimatePresence>
      </div>
      <SearchDialog open={search} onClose={() => setSearch(false)} />
    </header>
  )
}
