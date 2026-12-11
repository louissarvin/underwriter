import { Attribution } from '@/components/ui/Attribution'
import { uw } from '@/lib/xray'
import { Card } from '@/components/ui/Facts'
import { Tag } from '@/components/ui/Pills'
import { price } from '@/utils/format'

export interface PriceCheckData {
  coingecko?: number | null
  jupiter?: number | null
  pool?: number | null
  maxDeviationPct?: number | null
  flag: boolean
  thresholdPct: number
  notes: Array<string>
}

/** Three price sources side by side. A missing source says so; it is never filled in. */
export function PriceCheck({
  check,
}: {
  check: PriceCheckData | null | undefined
}) {
  if (!check) return null
  const recorded = check.notes.some((n) => n.includes('recorded data'))
  const cell = (
    label: string,
    v: number | null | undefined,
    missing: string,
  ) => (
    <div className="min-w-0">
      <dt className="t-meta text-ink-3">{label}</dt>
      <dd className="num mt-0.5 text-[17px] font-medium tracking-[-0.02em]">
        {v == null ? (
          <span className="text-[15px] font-normal text-ink-3">{missing}</span>
        ) : (
          price(v)
        )}
      </dd>
    </div>
  )
  return (
    <Card
      title="Price check"
      note="Do independent sources agree on the price?"
      api={[
        uw('GET /market/token/{mint}', 'price check'),
        {
          provider: 'Coingecko',
          endpoint: '/simple/token_price/solana',
          note: 'aggregated price, via /market/token',
        },
        {
          provider: 'GeckoTerminal',
          endpoint: '/onchain/networks/solana/tokens/:address',
          note: 'top verified pool price, via /market/token',
        },
        {
          provider: 'Jupiter',
          endpoint: 'Jupiter token data (usdPrice)',
          note: 'via /market/token',
        },
      ]}
    >
      <div className="flex flex-col gap-5">
        <dl className="grid grid-cols-1 gap-5 md:grid-cols-3">
          {cell(
            'Coingecko aggregated',
            check.coingecko,
            recorded ? 'Not in the recorded data' : 'Unavailable',
          )}
          {cell('Jupiter', check.jupiter, 'Unavailable')}
          {cell('Top verified pool', check.pool, 'Unavailable')}
        </dl>
        <div className="flex flex-wrap items-center gap-3">
          {check.maxDeviationPct == null ? (
            <Tag>No comparison</Tag>
          ) : (
            <Tag tone={check.flag ? 'fail' : 'pass'}>
              {check.flag
                ? `Sources differ by more than ${check.thresholdPct}%`
                : `Within ${check.thresholdPct}%`}
            </Tag>
          )}
          {check.maxDeviationPct == null ? null : (
            <span className="t-meta num text-ink-3">
              Largest gap {check.maxDeviationPct.toFixed(2)}%
            </span>
          )}
        </div>
        {check.notes.length > 0 ? (
          <ul className="t-meta flex flex-col gap-1 text-ink-3">
            {check.notes.map((n) => (
              <li key={n}>{n.replace(/\s*\(FIXTURES=\d\)/, '')}</li>
            ))}
          </ul>
        ) : null}
        <Attribution onchain />
      </div>
    </Card>
  )
}
