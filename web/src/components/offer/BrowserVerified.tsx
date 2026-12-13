import { useQuery } from '@tanstack/react-query'
import { Check, ShieldCheck, X } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { ExtLink } from '@/components/ui/ExtLink'
import { Tag } from '@/components/ui/Pills'
import { Skeleton } from '@/components/ui/States'
import { StaleBuildError, browserRatingQuery } from '@/lib/api/queries'
import { explorerAddress } from '@/lib/solana'
import { dateTime, pct } from '@/utils/format'

const labels = {
  owner: 'Owned by the Solana Attestation Service program',
  discriminator: 'Is an attestation account',
  credential: 'Issued under the Underwriter credential',
  schema: 'Uses the v2 rating schema',
  nonce: 'Belongs to this collateral mint',
  signerAuthorized: 'Signer is authorized on the credential',
  notExpired: 'Not expired',
  decoded: 'Rating fields decoded',
} as const

/** The browser reads devnet itself, so this does not depend on our API. */
export function BrowserVerified({ mint }: { mint: string | null }) {
  const q = useQuery(browserRatingQuery(mint))
  const d = q.data
  return (
    <div className="flex flex-col gap-4 rounded-2xl bg-panel p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-2 font-medium">
          <ShieldCheck className="size-4 text-cobalt" aria-hidden />
          Verified by your browser on Solana devnet
        </p>
        {d?.status === 'read' ? (
          <Tag tone={d.valid ? 'pass' : 'fail'}>
            {d.valid ? 'All checks pass' : 'Failed checks'}
          </Tag>
        ) : null}
      </div>
      {q.isPending && q.fetchStatus !== 'idle' ? (
        <Skeleton className="h-24 rounded-xl" />
      ) : q.error ? (
        <div role="alert" className="flex flex-col items-start gap-3">
          <p className="text-ink-2">
            {q.error instanceof StaleBuildError
              ? `${q.error.message} Reload to check it here.`
              : 'Could not reach devnet from your browser, so there is nothing to verify yet. This does not say anything about the rating itself.'}
          </p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              q.error instanceof StaleBuildError
                ? window.location.reload()
                : void q.refetch()
            }
          >
            {q.error instanceof StaleBuildError
              ? 'Reload the page'
              : 'Try again'}
          </Button>
        </div>
      ) : d?.status === 'missing' ? (
        <p className="text-ink-2">
          Devnet has no rating account at the derived address. It was never
          issued, or it was revoked.
        </p>
      ) : d ? (
        <>
          <ul className="flex flex-col gap-2">
            {(Object.keys(labels) as Array<keyof typeof labels>).map((k) => (
              <li key={k} className="flex items-center gap-2 text-sm">
                {d.checks[k] ? (
                  <Check className="size-4 shrink-0 text-pass" aria-hidden />
                ) : (
                  <X className="size-4 shrink-0 text-fail" aria-hidden />
                )}
                <span className="text-ink-2">{labels[k]}</span>
              </li>
            ))}
          </ul>
          {d.rating ? (
            <p className="t-meta num text-ink-3">
              Decoded: PD 7 day {pct(d.rating.pd7Ppm / 1e6, 2)}, max LTV{' '}
              {pct(d.rating.maxLtv7Bps / 1e4, 1)}, break-even{' '}
              {d.rating.breakEven7Bps === null
                ? 'none'
                : pct(d.rating.breakEven7Bps / 1e4, 1)}
              , model {d.rating.model}, rated{' '}
              {dateTime(new Date(d.rating.asofUnix * 1000).toISOString())}.
            </p>
          ) : null}
          {explorerAddress(d.address, 'devnet') ? (
            <ExtLink href={explorerAddress(d.address, 'devnet') ?? ''}>
              View the account on Solana Explorer
            </ExtLink>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
