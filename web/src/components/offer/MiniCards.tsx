import { Check, X } from 'lucide-react'
import type { BookData, OfferView } from '@/lib/api/queries'
import { PricingNote } from '@/lib/api/pricing'
import { SRC } from '@/lib/xraySources'
import { useXrayCard, uw } from '@/lib/xray'
import { gateScope } from '@/lib/api/gates'
import { GatePill, VerdictPill } from '@/components/ui/Pills'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import { humanChecks } from '@/lib/attest'
import { safeExplorerUrl, shortAddr } from '@/lib/solana'
import { age, dateOnly, int, pct } from '@/utils/format'
import { cnm } from '@/utils/style'

const shell =
  'flex flex-col gap-4 rounded-[28px] bg-surface p-6 shadow-[0_0_0_1px_var(--color-line),0_16px_40px_rgba(21,23,26,0.08)]'

const verdictOrder = ['over_limit', 'generous', 'fair', 'underpriced'] as const

/** Verdict mix of the whole scored book, from the API counts. */
export function VerdictList({
  book,
  error,
  onRetry,
  className,
}: {
  book: BookData | undefined
  error?: Error | null
  onRetry?: () => void
  className?: string
}) {
  const x = useXrayCard('Verdicts on the book', book ? SRC.book : undefined)
  if (!book)
    return error ? (
      <ErrorState
        compact
        error={error}
        onRetry={onRetry ?? (() => {})}
        className={className}
      />
    ) : (
      <Skeleton className={cnm('h-72 rounded-[28px]', className)} />
    )
  const counts = book.counts.verdicts
  const gates = gateScope(book.counts, book.rows.length)
  const total = verdictOrder.reduce((n, v) => n + (counts[v] ?? 0), 0)
  if (total === 0)
    return (
      <EmptyState compact title="No priced offers" className={className}>
        <PricingNote
          counts={book.counts}
          fallback="The book has no scored offers in this snapshot."
        />
      </EmptyState>
    )
  return (
    <div className={cnm(shell, 'relative', x.className, className)}>
      {x.badge}
      <div>
        <p className="font-medium tracking-[-0.02em]">Verdicts on the book</p>
        <p className="t-meta num text-ink-3">{int(total)} priced offers</p>
      </div>
      <ul className="flex flex-col gap-4">
        {verdictOrder.map((v) => {
          const n = counts[v] ?? 0
          return (
            <li key={v} className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <VerdictPill verdict={v} />
                <span className="num text-sm font-medium">{int(n)}</span>
              </div>
              <div className="h-1.5 rounded-full bg-line">
                <div
                  className="h-full rounded-full bg-ink/60"
                  style={{ width: `${total ? (n / total) * 100 : 0}%` }}
                />
              </div>
            </li>
          )
        })}
      </ul>
      <div className="mt-auto flex flex-col gap-2 border-t border-line pt-4">
        {gates.pending ? (
          <span className="t-meta text-ink-3">
            Live gate checks are still running
          </span>
        ) : (
          <>
            <span className="t-meta text-ink-3">Live gate, {gates.scope}</span>
            <div className="grid grid-cols-3 gap-2">
              {(['clean', 'caution', 'block'] as const).map((g) => (
                <span
                  key={g}
                  className="inline-flex flex-col items-start gap-1"
                >
                  <GatePill gate={g} />
                  <span className="num t-meta">{int(gates.counts[g])}</span>
                </span>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** Compact on-chain rating check for one offer's collateral. */
export function AttestMini({
  view,
  error,
  onRetry,
  className,
}: {
  view: OfferView | undefined
  error?: Error | null
  onRetry?: () => void
  className?: string
}) {
  const x = useXrayCard(
    'On-chain rating',
    view
      ? [
          uw('GET /offer/{offerId}', 'attestation part'),
          {
            provider: 'Solana',
            endpoint: 'Rating attestation account on devnet (RPC read)',
            note: 'checked by the API, via /offer/{offerId}',
          },
        ]
      : undefined,
  )
  if (!view)
    return error ? (
      <ErrorState
        compact
        error={error}
        onRetry={onRetry ?? (() => {})}
        className={className}
      />
    ) : (
      <Skeleton className={cnm('h-72 rounded-[28px]', className)} />
    )
  const a = view.attestation.data
  const explorer = safeExplorerUrl(a?.explorer)
  return (
    <div className={cnm(shell, 'relative', x.className, className)}>
      {x.badge}
      <div>
        <p className="font-medium tracking-[-0.02em]">On-chain rating</p>
        <p className="t-meta text-ink-3">
          {view.collateral.symbol ?? 'Collateral'}, Solana{' '}
          {a?.cluster ?? 'devnet'}
        </p>
      </div>
      {a ? (
        <>
          <ul className="flex flex-col gap-2.5">
            {humanChecks(a.checks, a.expiry, a.rating !== null).map((c) => (
              <li key={c.label} className="flex items-center gap-2 text-sm">
                {c.ok ? (
                  <Check className="size-4 shrink-0 text-pass" aria-hidden />
                ) : (
                  <X className="size-4 shrink-0 text-fail" aria-hidden />
                )}
                <span className={c.ok ? 'text-ink-2' : 'text-fail'}>
                  {c.label}
                </span>
              </li>
            ))}
          </ul>
          {a.rating ? (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-line pt-4">
              <div>
                <dt className="t-meta text-ink-3">7 day break-even</dt>
                <dd className="num text-[15px] font-medium">
                  {pct(a.rating.break_even_apy7, 1)}
                </dd>
              </div>
              <div>
                <dt className="t-meta text-ink-3">7 day max LTV</dt>
                <dd className="num text-[15px] font-medium">
                  {pct(a.rating.max_ltv7_bps / 1e4, 0)}
                </dd>
              </div>
              <div>
                <dt className="t-meta text-ink-3">Expires</dt>
                <dd className="num text-[15px] font-medium">
                  {a.expiry
                    ? dateOnly(new Date(a.expiry * 1000).toISOString())
                    : 'n/a'}
                </dd>
              </div>
              <div>
                <dt className="t-meta text-ink-3">Signer</dt>
                <dd className="mono text-[13px] font-medium">
                  {a.signer ? shortAddr(a.signer) : 'n/a'}
                </dd>
              </div>
            </dl>
          ) : null}
          <div className="t-meta mt-auto flex flex-col gap-0.5 border-t border-line pt-4 text-ink-3">
            <span className="inline-flex items-center gap-1.5">
              {a.stale ? (
                <span aria-hidden className="size-1.5 rounded-full bg-watch" />
              ) : null}
              Rated {age(a.ageSec)} ago{a.stale ? ', stale' : ''}
            </span>
            {explorer ? (
              <a
                href={explorer}
                target="_blank"
                rel="noopener noreferrer"
                className="text-cobalt hover-hover:underline"
              >
                View on explorer
              </a>
            ) : null}
          </div>
        </>
      ) : (
        <p className="text-ink-2">
          {view.attestation.reason ?? 'No rating on chain for this collateral.'}
        </p>
      )}
    </div>
  )
}
