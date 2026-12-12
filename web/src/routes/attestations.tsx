import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useMemo, useState } from 'react'
import {
  Check,
  Clock,
  Database,
  FileCheck2,
  Layers,
  Network,
  ShieldCheck,
  X,
} from 'lucide-react'
import { useSymbols } from '@/lib/api/symbols'
import { attestSteps } from '@/components/home/AttestSteps'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { FadeUp } from '@/components/motion/FadeUp'
import { Num } from '@/components/motion/Num'
import { Button } from '@/components/ui/Button'
import { CopyAddress } from '@/components/ui/CopyAddress'
import { ExtLink } from '@/components/ui/ExtLink'
import { Tag } from '@/components/ui/Pills'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import { BrowserVerified } from '@/components/offer/BrowserVerified'
import { ShareBlink } from '@/components/offer/ShareBlink'
import { apiBase } from '@/lib/api/client'
import { useFeatured } from '@/lib/api/featured'
import { actionUrl } from '@/lib/blink'
import { humanChecks } from '@/lib/attest'
import { RATING_SCHEMA, ratingQuery } from '@/lib/api/queries'
import { useRatings } from '@/lib/api/useRatings'
import { safeExplorerUrl } from '@/lib/solana'
import { age, dateTime, int } from '@/utils/format'
import { siteMeta } from '@/lib/seo'

export const Route = createFileRoute('/attestations')({
  head: () => ({
    meta: siteMeta({
      title: 'Attestations | Underwriter',
      description:
        'Collateral ratings written to Solana as attestations anyone can read and verify without our API.',
      path: '/attestations',
    }),
  }),
  component: AttestationsPage,
})

const PAGE = 25
const STALE_SEC = 48 * 3600

function LiveCheck({ mint }: { mint: string }) {
  const { data, isPending, error, refetch } = useQuery(ratingQuery(mint))
  if (isPending) return <Skeleton className="h-40 rounded-3xl" />
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />
  const explorer = safeExplorerUrl(data.explorer)
  return (
    <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
      <dl className="flex flex-col gap-4">
        {[
          ['Schema', data.trusted.schema],
          ['Credential', data.trusted.credential],
          ['Credential authority', data.trusted.authority],
          ['Signer', data.signer],
        ].map(([k, v]) => (
          <div key={k}>
            <dt className="t-meta text-ink-3">{k}</dt>
            <dd>
              {v ? (
                <CopyAddress value={v} full />
              ) : (
                <span className="text-ink-3">n/a</span>
              )}
            </dd>
          </div>
        ))}
      </dl>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap gap-2">
          <Tag tone={data.valid ? 'pass' : 'fail'}>
            {data.valid ? 'Valid' : 'Failed checks'}
          </Tag>
          {data.stale ? <Tag tone="watch">Stale</Tag> : <Tag>Fresh</Tag>}
          <Tag>{data.cluster}</Tag>
        </div>
        <ul className="flex flex-col gap-2">
          {humanChecks(data.checks, data.expiry, data.rating !== null).map(
            (c) => (
              <li key={c.label} className="flex items-center gap-2 text-sm">
                {c.ok ? (
                  <Check className="size-4 shrink-0 text-pass" aria-hidden />
                ) : (
                  <X className="size-4 shrink-0 text-fail" aria-hidden />
                )}
                <span className="text-ink-2">{c.label}</span>
              </li>
            ),
          )}
        </ul>
        <BrowserVerified mint={mint} />
        <details className="t-meta text-ink-3">
          <summary className="cursor-pointer select-none">
            Technical details
          </summary>
          <div className="mt-2 flex flex-wrap gap-2">
            {Object.entries(data.checks).map(([k, ok]) => (
              <Tag key={k} tone={ok ? 'pass' : 'fail'}>
                {k}: {ok ? 'ok' : 'failed'}
              </Tag>
            ))}
          </div>
        </details>
        <p className="t-meta text-ink-3">
          Rated {dateTime(data.ratedAt)}, {age(data.ageSec)} ago. Checked just
          now against the chain by our API.
        </p>
        {explorer ? (
          <ExtLink href={explorer}>
            View this attestation on Solana Explorer
          </ExtLink>
        ) : null}
      </div>
    </div>
  )
}

function HeroRating({
  mint,
  loading,
}: {
  mint: string | null
  loading: boolean
}) {
  const { data } = useQuery(ratingQuery(mint))
  if (!data)
    return loading || mint ? <Skeleton className="h-80 rounded-[28px]" /> : null
  return (
    <div className="rounded-[28px] bg-surface p-7 shadow-[0_0_0_1px_var(--color-line),0_24px_60px_rgba(21,23,26,0.08)] md:p-9">
      <div className="flex items-center justify-between gap-3">
        <p className="font-medium tracking-[-0.02em]">
          Latest rating, checked on chain
        </p>
        <Tag tone={data.valid ? 'pass' : 'fail'}>
          {data.valid ? 'Valid' : 'Failed checks'}
        </Tag>
      </div>
      <ul className="mt-6 flex flex-col gap-3">
        {humanChecks(data.checks, data.expiry, data.rating !== null).map(
          (c) => (
            <li key={c.label} className="flex items-center gap-2 text-sm">
              {c.ok ? (
                <Check className="size-4 shrink-0 text-pass" aria-hidden />
              ) : (
                <X className="size-4 shrink-0 text-fail" aria-hidden />
              )}
              <span className="text-ink-2">{c.label}</span>
            </li>
          ),
        )}
      </ul>
      <p className="t-meta num mt-6 border-t border-line pt-5 text-ink-3">
        Rated {age(data.ageSec)} ago on {data.cluster}
      </p>
      {safeExplorerUrl(data.explorer) ? (
        <div className="mt-3">
          <ExtLink href={safeExplorerUrl(data.explorer) ?? ''}>
            View on explorer
          </ExtLink>
        </div>
      ) : null}
    </div>
  )
}

function StatsGrid({
  count,
  source,
  mint,
}: {
  count: number | null
  source: 'api' | 'snapshot'
  mint: string | null
}) {
  const { data } = useQuery(ratingQuery(mint))
  const checks = data
    ? humanChecks(data.checks, data.expiry, data.rating !== null)
    : []
  const cards = [
    {
      icon: Layers,
      label: 'Ratings attested',
      node:
        count === null ? (
          <Skeleton className="h-9 w-20" />
        ) : (
          <Num value={count} />
        ),
    },
    { icon: Network, label: 'Cluster', node: data?.cluster ?? 'n/a' },
    {
      icon: ShieldCheck,
      label: 'Checks passed',
      node: data
        ? `${checks.filter((c) => c.ok).length} of ${checks.length}`
        : 'n/a',
    },
    {
      icon: Clock,
      label: 'Latest rating age',
      node: data ? age(data.ageSec) : 'n/a',
    },
    {
      icon: FileCheck2,
      label: 'Schema',
      node: RATING_SCHEMA.replace('uw-collateral-', ''),
    },
    {
      icon: Database,
      label: 'List source',
      node: source === 'api' ? 'API index' : 'Report snapshot',
    },
  ]
  return (
    <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 md:grid-cols-3 md:gap-6">
      {cards.map((c, i) => (
        <li key={c.label}>
          <FadeUp index={i} className="h-full">
            <div className="flex h-full flex-col gap-5 rounded-3xl bg-surface p-6">
              <c.icon
                className="size-7 text-cobalt"
                strokeWidth={1.5}
                aria-hidden
              />
              <div>
                <p className="num text-[28px] font-[550] leading-tight tracking-[-0.03em]">
                  {c.node}
                </p>
                <p className="t-meta mt-1 text-ink-3">{c.label}</p>
              </div>
            </div>
          </FadeUp>
        </li>
      ))}
    </ul>
  )
}

function Steps({ first }: { first: string | null }) {
  return (
    <section className="grid grid-cols-1 gap-6 rounded-3xl bg-surface p-6 md:grid-cols-[1fr_1.2fr] md:gap-12 md:p-10">
      <div className="flex flex-col gap-4">
        <h2 className="t-h2">How to verify one</h2>
        {first ? (
          <div>
            <p className="t-meta text-ink-3">Or ask our API to do all three</p>
            <CopyAddress
              value={`${apiBase}/attestations/rating/${first}`}
              full
            />
          </div>
        ) : null}
      </div>
      <ol className="flex flex-col">
        {attestSteps.map((s, i) => (
          <li key={s.title} className="relative flex gap-5 pb-8 last:pb-0">
            {i < attestSteps.length - 1 ? (
              <span
                aria-hidden
                className="absolute bottom-1 left-[19px] top-11 w-px bg-line"
              />
            ) : null}
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-cobalt-soft text-cobalt">
              <s.icon className="size-5" aria-hidden />
            </span>
            <div>
              <span className="num text-xs font-medium text-cobalt">
                {i + 1}. {s.meta}
              </span>
              <p className="mt-0.5 font-medium">{s.title}</p>
              <p className="mt-1 text-ink-2">{s.body}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  )
}

function AttestationsPage() {
  const { items, count, source, isPending, error, refetch } = useRatings()
  const { book, row: featured } = useFeatured()
  const symbol = useSymbols()
  const [q, setQ] = useState('')
  const [page, setPage] = useState(1)
  const filtered = useMemo(
    () =>
      (items ?? []).filter(
        (i) =>
          i.mint.toLowerCase().startsWith(q.trim().toLowerCase()) ||
          (symbol(i.mint) ?? '')
            .toLowerCase()
            .startsWith(q.trim().toLowerCase()),
      ),
    [items, q, symbol],
  )
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE))
  const current = Math.min(page, pages)
  const shown = filtered.slice((current - 1) * PAGE, current * PAGE)
  const first = items?.[0]?.mint ?? null
  const now = Date.now() // only read once data exists, which is after hydration

  return (
    <>
      <PageHero
        eyebrow={<span className="t-eyebrow">Attestations</span>}
        title="Ratings written|to Solana."
        sub="Each rating is a Solana attestation anyone can read without our API."
        visual={<HeroRating mint={first} loading={isPending} />}
      />

      <PageBody>
        <>
          <StatsGrid count={count} source={source} mint={first} />
          <Steps first={first} />

          <section className="rounded-3xl bg-surface p-6 md:p-8">
            <h2 className="t-h3">Checked live</h2>
            <p className="t-meta mt-1 text-ink-3">
              The addresses below are read from the chain when this page loads,
              for the first rated mint.
            </p>
            <div className="mt-6">
              {first ? (
                <LiveCheck mint={first} />
              ) : isPending ? (
                <Skeleton className="h-40 rounded-3xl" />
              ) : (
                <p className="text-ink-2">No rated mint to check yet.</p>
              )}
            </div>
          </section>

          <section
            id="blink"
            className="scroll-mt-28 rounded-3xl bg-surface p-6 md:p-8"
          >
            <h2 className="t-h3">Blink</h2>
            <p className="t-meta mt-1 max-w-[60ch] text-ink-3">
              Every Offerbook offer has a read-only Solana Action that returns
              the attested rating for its collateral and a link back to
              Offerbook. It never builds a transaction.
            </p>
            <div className="mt-5 flex flex-col items-start gap-4">
              {featured ? (
                <>
                  <div>
                    <p className="t-meta text-ink-3">
                      Action for the featured offer
                    </p>
                    <CopyAddress value={actionUrl(featured.offer)} full />
                  </div>
                  <div className="flex flex-wrap gap-3">
                    <ShareBlink offerId={featured.offer} />
                  </div>
                </>
              ) : (
                <p className="text-ink-2">
                  {book.error
                    ? 'The book did not load, so there is no example offer to link.'
                    : 'No featured offer in this snapshot.'}
                </p>
              )}
              <p className="t-meta text-ink-3">
                Pattern: {apiBase}/api/actions/offer/OFFER_ADDRESS
              </p>
            </div>
          </section>

          <section className="rounded-3xl bg-surface p-6 md:p-8">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <h2 className="t-h3">Rated collateral</h2>
                <p className="t-meta mt-1 text-ink-3 num">
                  {count === null ? 'Loading' : `${int(count)} ratings`}
                  {source === 'snapshot'
                    ? '. The live list is empty right now, so this shows the ratings published with the project report.'
                    : '. Newest first.'}
                </p>
              </div>
              <input
                aria-label="Search by symbol or mint prefix"
                value={q}
                onChange={(e) => {
                  setQ(e.target.value)
                  setPage(1)
                }}
                placeholder="Search by symbol or mint"
                maxLength={44}
                spellCheck={false}
                className="mono h-11 w-full rounded-full bg-panel px-5 text-sm outline-none placeholder:text-ink-3 focus-visible:ring-2 focus-visible:ring-cobalt md:w-72"
              />
            </div>
            <div className="mt-6">
              {isPending ? (
                <div className="flex flex-col gap-2">
                  {Array.from({ length: 6 }, (_, i) => (
                    <Skeleton key={i} className="h-12 rounded-xl" />
                  ))}
                </div>
              ) : error ? (
                <ErrorState error={error} onRetry={() => void refetch()} />
              ) : shown.length === 0 ? (
                <EmptyState title="No ratings match" />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full whitespace-nowrap md:min-w-[560px] border-collapse text-[14px]">
                    <caption className="sr-only">
                      Collateral ratings attested on Solana
                    </caption>
                    <thead>
                      <tr className="t-meta text-left text-ink-3">
                        <th scope="col" className="py-2 pr-4 font-medium">
                          Collateral mint
                        </th>
                        <th scope="col" className="px-2 py-2 font-medium">
                          Page
                        </th>
                        <th
                          scope="col"
                          className="hidden px-2 py-2 font-medium md:table-cell"
                        >
                          {source === 'api' ? 'Published' : 'Expires'}
                        </th>
                        <th scope="col" className="px-2 py-2 font-medium">
                          Status
                        </th>
                        <th
                          scope="col"
                          className="py-2 pl-2 text-right font-medium"
                        >
                          Explorer
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((i) => {
                        const t = i.when ? new Date(i.when).getTime() : NaN
                        const stale =
                          source === 'api'
                            ? now - t > STALE_SEC * 1000
                            : t < now
                        return (
                          <tr key={i.mint} className="border-t border-line">
                            <td className="py-2.5 pr-4">
                              {symbol(i.mint) ? (
                                <span className="mr-2 font-medium">
                                  {symbol(i.mint)}
                                </span>
                              ) : null}
                              <CopyAddress value={i.mint} />
                            </td>
                            <td className="px-2 py-2.5">
                              <Link
                                to="/collateral/$mint"
                                params={{ mint: i.mint }}
                                className="text-cobalt underline-offset-4 hover-hover:underline"
                              >
                                Open
                              </Link>
                            </td>
                            <td className="num hidden px-2 py-2.5 md:table-cell">
                              {dateTime(i.when)}
                            </td>
                            <td className="px-2 py-2.5">
                              {Number.isNaN(t) ? (
                                <Tag>Unknown</Tag>
                              ) : stale ? (
                                <Tag tone="watch">
                                  {source === 'api' ? 'Stale' : 'Expired'}
                                </Tag>
                              ) : (
                                <Tag tone="pass">
                                  {source === 'api' ? 'Fresh' : 'Not expired'}
                                </Tag>
                              )}
                            </td>
                            <td className="py-2.5 pl-2 text-right">
                              {i.explorer ? (
                                <ExtLink href={i.explorer}>Explorer</ExtLink>
                              ) : (
                                <span className="text-ink-3">n/a</span>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
            {pages > 1 ? (
              <nav
                aria-label="Pages"
                className="mt-6 flex items-center justify-between"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={current <= 1}
                  onClick={() => setPage(current - 1)}
                >
                  Previous
                </Button>
                <span className="t-meta text-ink-2 num">
                  Page {current} of {pages}
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={current >= pages}
                  onClick={() => setPage(current + 1)}
                >
                  Next
                </Button>
              </nav>
            ) : null}
          </section>
        </>
      </PageBody>
    </>
  )
}
