import { Link } from '@tanstack/react-router'
import { Bell, ListChecks, LogOut, Wallet as WalletIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { Wallet } from '@wallet-standard/base'
import type * as ConnectModule from '@/lib/wallet/connect'
import { setSession, useSession } from '@/lib/wallet/session'
import { shortAddr } from '@/lib/solana'
import { cnm } from '@/utils/style'

type Connect = typeof ConnectModule

const row =
  'flex h-12 w-full items-center gap-3 rounded-2xl px-4 text-left text-[15px] text-ink-2 transition-colors duration-[400ms] hover-hover:bg-cobalt-soft hover-hover:text-ink active:bg-cobalt-soft disabled:opacity-50'

/** Wallet icons are data URIs by spec; anything else is ignored. */
const safeIcon = (icon: string): string | null =>
  /^data:image\/(png|svg\+xml|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(icon)
    ? icon
    : null

function Picker({ onDone }: { onDone: () => void }) {
  const [mod, setMod] = useState<Connect | null>(null)
  const [wallets, setWallets] = useState<Array<Wallet>>([])
  const [skipped, setSkipped] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const [failed, setFailed] = useState(false)

  // The wallet code loads on first open so it never weighs on the first page load.
  // A stale tab after a redeploy cannot find the old chunk, so a failure or a long wait says so.
  useEffect(() => {
    let off: (() => void) | undefined
    let live = true
    let loaded = false
    const timer = setTimeout(() => {
      if (live && !loaded) setFailed(true)
    }, 10_000)
    import('@/lib/wallet/connect').then(
      (m) => {
        if (!live) return
        loaded = true
        const read = () => {
          setWallets(m.detectWallets())
          setSkipped(m.unsupportedWalletCount())
        }
        read()
        setMod(m)
        off = m.onWalletsChange(read)
      },
      () => {
        if (live) setFailed(true)
      },
    )
    return () => {
      live = false
      clearTimeout(timer)
      off?.()
    }
  }, [])

  const choose = async (w: Wallet) => {
    if (!mod) return
    setBusy(w.name)
    setError(null)
    try {
      const r = await mod.signInWith(w)
      setSession({ ...r, walletName: w.name })
      onDone()
    } catch (e) {
      setError(
        e instanceof mod.WalletError
          ? e.message
          : 'Something went wrong while signing in.',
      )
    } finally {
      setBusy(null)
    }
  }

  return (
    <div>
      <p className="px-4 pb-1 pt-2 text-sm font-medium text-ink">
        Connect a wallet
      </p>
      <p className="t-meta px-4 pb-2 text-ink-3">
        You sign one message to prove the address is yours. No transaction, no
        funds.
      </p>
      {failed && !mod ? (
        <div role="alert" className="flex flex-col items-start gap-2 px-4 py-3">
          <p className="text-sm text-ink-2">
            Couldn&rsquo;t load the wallet code. The site may have updated since
            this page opened.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="h-9 rounded-full bg-line px-4 text-sm font-medium text-ink hover-hover:bg-line-strong"
          >
            Reload the page
          </button>
        </div>
      ) : !mod ? (
        <p className="t-meta px-4 py-3 text-ink-3">Looking for wallets</p>
      ) : wallets.length === 0 ? (
        <p className="px-4 py-3 text-sm text-ink-2">
          {skipped > 0
            ? 'Your wallet does not support Sign In With Solana. Phantom, Solflare and Backpack do.'
            : 'No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, then reload.'}
        </p>
      ) : (
        <ul>
          {wallets.map((w) => {
            const icon = safeIcon(w.icon)
            return (
              <li key={w.name}>
                <button
                  type="button"
                  className={row}
                  disabled={busy !== null}
                  onClick={() => void choose(w)}
                >
                  {icon ? (
                    <img
                      src={icon}
                      alt=""
                      width={24}
                      height={24}
                      className="size-6 rounded-md"
                    />
                  ) : (
                    <WalletIcon className="size-6" aria-hidden />
                  )}
                  <span className="flex-1">{w.name}</span>
                  {busy === w.name ? (
                    <span className="t-meta text-ink-3">Check your wallet</span>
                  ) : null}
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {error ? (
        <p role="alert" className="t-meta px-4 pb-2 pt-1 text-fail">
          {error}
        </p>
      ) : null}
    </div>
  )
}

function AccountMenu({ onDone }: { onDone: () => void }) {
  const session = useSession()
  if (!session) return null
  return (
    <div>
      <p className="px-4 pb-1 pt-2 text-sm font-medium text-ink">
        {session.walletName}
      </p>
      <p className="mono px-4 pb-2 text-[12px] text-ink-3">
        {shortAddr(session.address, 6)}
      </p>
      <Link
        to="/wallet"
        search={{ address: session.address }}
        className={row}
        onClick={onDone}
      >
        <ListChecks className="size-5" aria-hidden /> My loans
      </Link>
      <Link to="/alerts" className={row} onClick={onDone}>
        <Bell className="size-5" aria-hidden /> Alerts
      </Link>
      <button
        type="button"
        className={row}
        onClick={() => {
          void import('@/lib/wallet/connect').then((m) => m.disconnectWallet())
          setSession(null)
          onDone()
        }}
      >
        <LogOut className="size-5" aria-hidden /> Disconnect
      </button>
    </div>
  )
}

/** Connect pill and account menu. Read only: the wallet signs a message, never a transaction. */
export function WalletControl({
  variant,
  onNavigate,
}: {
  variant: 'pill' | 'sheet'
  onNavigate?: () => void
}) {
  const session = useSession()
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const done = () => {
    setOpen(false)
    onNavigate?.()
  }

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false)
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !box.current?.contains(e.target))
        setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown)
    }
  }, [open])

  const label = session ? shortAddr(session.address) : 'Connect'

  if (variant === 'sheet')
    return (
      <div ref={box}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className={row}
        >
          <WalletIcon className="size-4" aria-hidden /> {label}
        </button>
        {open ? (
          <div className="pb-1">
            {session ? <AccountMenu onDone={done} /> : <Picker onDone={done} />}
          </div>
        ) : null}
      </div>
    )

  return (
    <div ref={box} className="relative hidden md:block">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((v) => !v)}
        className={cnm(
          'flex h-14 items-center gap-2 rounded-full bg-surface px-6 text-base font-medium text-ink shadow-[0_0_0_1px_var(--color-line)] transition-[transform,background-color] duration-[400ms] ease-out-quint hover-hover:bg-cobalt-soft active:scale-[0.985]',
          session && 'mono text-[15px]',
        )}
      >
        {label}
      </button>
      {open ? (
        <div className="absolute right-0 top-full z-10 w-[300px] pt-3">
          <div className="rounded-3xl bg-surface p-2 shadow-[0_0_0_1px_var(--color-line),0_2px_20px_rgba(0,0,0,0.06),0_16px_44px_rgba(0,0,0,0.08)]">
            {session ? <AccountMenu onDone={done} /> : <Picker onDone={done} />}
          </div>
        </div>
      ) : null}
    </div>
  )
}
