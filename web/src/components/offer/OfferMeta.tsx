import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { CopyAddress } from '@/components/ui/CopyAddress'
import { Tag } from '@/components/ui/Pills'
import { useFreshness } from '@/lib/api/freshness'
import { dateTime } from '@/utils/format'

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="t-meta pt-0.5 text-ink-3">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[14px] text-ink-2">
        {children}
      </dd>
    </div>
  )
}

/** Offer id, collateral, price source and data time as an aligned list. */
export function OfferMeta({
  offerId,
  mint,
  symbol,
  asOf,
}: {
  offerId: string
  mint: string | null
  symbol: string | null
  asOf: string | null
}) {
  const { state } = useFreshness()
  return (
    <dl className="grid grid-cols-[72px_1fr] items-start gap-x-4 gap-y-2">
      <Row label="Offer">
        <CopyAddress value={offerId} />
      </Row>
      {mint ? (
        <Row label="Collateral">
          <span className="font-medium text-ink">{symbol ?? 'Token'}</span>
          <CopyAddress value={mint} />
          <Link
            to="/collateral/$mint"
            params={{ mint }}
            className="text-cobalt underline-offset-4 hover-hover:underline"
          >
            All loans and offers
          </Link>
        </Row>
      ) : null}
      <Row label="Prices">
        <Link
          to="/method"
          hash="data-sources"
          className="underline-offset-4 hover-hover:text-ink hover-hover:underline"
        >
          Coingecko onchain data
        </Link>
      </Row>
      <Row label="As of">
        {asOf ? (
          <Tag
            tone={state === 'replay' || state === 'stale' ? 'watch' : 'neutral'}
          >
            {state === 'replay' ? 'Replay, ' : ''}
            {dateTime(asOf)}
          </Tag>
        ) : (
          <span className="text-ink-3">n/a</span>
        )}
      </Row>
    </dl>
  )
}
