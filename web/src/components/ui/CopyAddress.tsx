import { Check, Copy } from 'lucide-react'
import { useEffect, useState } from 'react'
import { shortAddr } from '@/lib/solana'

export function CopyAddress({
  value,
  full = false,
}: {
  value: string
  full?: boolean
}) {
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!done) return
    const t = setTimeout(() => setDone(false), 1600)
    return () => clearTimeout(t)
  }, [done])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
      setDone(true)
    } catch {
      setDone(false)
    }
  }

  return (
    <button
      type="button"
      onClick={copy}
      title={value}
      aria-label={`Copy ${value}`}
      className="mono inline-flex max-w-full items-center gap-1.5 rounded-lg px-1.5 py-0.5 -mx-1.5 text-[13px] hover-hover:bg-line"
    >
      <span className={full ? 'break-all text-left' : ''}>
        {full ? value : shortAddr(value)}
      </span>
      {done ? (
        <Check className="size-3.5 shrink-0 text-pass" aria-hidden />
      ) : (
        <Copy className="size-3.5 shrink-0 text-ink-3" aria-hidden />
      )}
      <span role="status" className="sr-only">
        {done ? 'Copied' : ''}
      </span>
    </button>
  )
}
