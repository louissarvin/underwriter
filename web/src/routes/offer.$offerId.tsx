import { useQuery } from '@tanstack/react-query'
import {
  Link,
  createFileRoute,
  notFound,
  rootRouteId,
} from '@tanstack/react-router'
import { ArrowLeft, Check, X } from 'lucide-react'
import type { OfferView } from '@/lib/api/queries'
import type { ReactNode } from 'react'
import type { ApiSource } from '@/lib/xray'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { Card, Rows } from '@/components/ui/Facts'
import { BrowserVerified } from '@/components/offer/BrowserVerified'
import { similarSchema } from '@/lib/api/similar'
import { SimilarBody } from '@/components/offer/SimilarLoans'
import { PdNote } from '@/components/offer/PdNote'
import { PriceCheck } from '@/components/offer/PriceCheck'
import { RateCard } from '@/components/offer/RateCard'
import { Sources } from '@/components/offer/Sources'
import { ShareBlink } from '@/components/offer/ShareBlink'
import { Attribution } from '@/components/ui/Attribution'
import { ExternalButton } from '@/components/ui/Button'
import { CopyAddress } from '@/components/ui/CopyAddress'
import { ExtLink } from '@/components/ui/ExtLink'
import { GatePill, Tag, VerdictPill } from '@/components/ui/Pills'
import { ErrorState, Skeleton } from '@/components/ui/States'
import { config } from '@/config'
import { haircutBasisText } from '@/lib/copy'
import { fromProvenance, uw } from '@/lib/xray'
import { headlinePd, lossText } from '@/lib/pd'
import { siteMeta } from '@/lib/seo'
import { humanChecks } from '@/lib/attest'
import { tokenQuery } from '@/lib/api/collateral'
import { offerQuery } from '@/lib/api/queries'
import { isPubkey, safeExplorerUrl, safeOfferbookUrl } from '@/lib/solana'
import { age, apyText, dateTime, edgeText, pct, usd } from '@/utils/format'

const META_WAIT_MS = 2500

const timeout = (ms: number) =>
  new Promise<null>((resolve) => setTimeout(resolve, ms, null))

export const Route = createFileRoute('/offer/$offerId')({
  beforeLoad: ({ params }) => {
    if (!isPubkey(params.offerId)) throw notFound({ routeId: rootRouteId })
  },
  // Warms the query cache so SSR renders the offer; a slow or failed API falls back to generic meta
  loader: async ({ context, params }) => {
    const view = await Promise.race([
      context.queryClient.ensureQueryData(offerQuery(params.offerId)),
      timeout(META_WAIT_MS),
    ]).catch(() => null)
    return { summary: view ? offerSummary(view) : null }
  },
  head: ({ params, loaderData }) => ({
    meta: siteMeta({
      title: loaderData?.summary?.title ?? 'Offer | Underwriter',
      description: loaderData?.summary?.description ?? config.description,
      path: `/offer/${params.offerId}`,
    }),
  }),
  component: OfferPage,
})

function offerSummary(v: OfferView) {
  const p = v.pricing.data
  if (!p) return null
  const symbol = v.collateral.symbol ?? 'Unknown collateral'
  return {
    title: `${symbol} offer, ${p.verdict} | Underwriter`,
    description: `${symbol} loan of ${usd(v.sizing.data?.principalUsd, true)} for ${v.offer.termDays} days. Offered APY ${apyText(p.apy)} against a break-even of ${apyText(p.breakEvenApy)}, default probability ${pct(p.pd, 2)}.`,
  }
}

type Part<T> = {
  status: 'ok' | 'pending' | 'unavailable' | 'not_applicable'
  reason: string | null
  data: T | null
}

const statusText = {
  pending: 'Still computing',
  unavailable: 'Unavailable',
  not_applicable: 'Not applicable',
} as const

/** Renders ok data, or the section's own status and reason. A missing value is never shown as zero. */
function PartCard<T>({
  title,
  part,
  children,
  className,
  api,
}: {
  title: string
  part: Part<T>
  children: (d: T) => ReactNode
  className?: string
  api?: Array<ApiSource>
}) {
  if (part.status === 'ok' && part.data)
    return (
      <Card title={title} className={className} api={api}>
        {children(part.data)}
      </Card>
    )
  const s = part.status === 'ok' ? 'unavailable' : part.status
  return (
    <Card title={title} className={className} api={api}>
      <div className="flex flex-col items-start gap-2">
        <Tag tone={s === 'not_applicable' ? 'neutral' : 'watch'}>
          {statusText[s]}
        </Tag>
        <p className="text-ink-2">{part.reason ?? 'No reason was given.'}</p>
      </div>
    </Card>
  )
}

function List({ items, empty }: { items: Array<string>; empty?: string }) {
  if (items.length === 0)
    return empty ? <p className="text-ink-3">{empty}</p> : null
  return (
    <ul className="flex flex-col gap-2 text-ink-2">
      {items.map((t, i) => (
        <li key={`${i}-${t}`} className="flex gap-2">
          <span
            aria-hidden
            className="mt-2 size-1 shrink-0 rounded-full bg-ink-3"
          />
          {t}
        </li>
      ))}
    </ul>
  )
}

function Attestation({
  part,
  mint,
}: {
  part: OfferView['attestation']
  mint: string | null
}) {
  return (
    <PartCard
      title="On-chain rating"
      part={part}
      api={[
        uw('GET /offer/{offerId}', 'attestation part'),
        {
          provider: 'Solana',
          endpoint: 'Rating attestation account on devnet (RPC read)',
          note: 'checked by the API, and by your browser in the block below',
        },
      ]}
    >
      {(a) => {
        const explorer = safeExplorerUrl(a.explorer)
        return (
          <div className="flex flex-col gap-5">
            <div className="flex flex-wrap gap-2">
              <Tag tone={a.valid ? 'pass' : 'fail'}>
                {a.valid ? 'Valid' : 'Failed checks'}
              </Tag>
              {a.stale ? <Tag tone="watch">Stale</Tag> : <Tag>Fresh</Tag>}
              <Tag>{a.cluster}</Tag>
            </div>
            <Rows
              items={[
                ['Rated', a.ratedAt ? dateTime(a.ratedAt) : 'n/a'],
                ['Age', age(a.ageSec)],
                [
                  'Expires',
                  a.expiry
                    ? dateTime(new Date(a.expiry * 1000).toISOString())
                    : 'n/a',
                ],
                [
                  'PD, 7 day',
                  a.rating ? pct(a.rating.pd7_ppm / 1e6, 2) : 'n/a',
                ],
                [
                  'Max LTV, 7 day',
                  a.rating ? pct(a.rating.max_ltv7_bps / 1e4, 1) : 'n/a',
                ],
                [
                  'Break-even, 7 day',
                  a.rating ? pct(a.rating.break_even_apy7, 1) : 'n/a',
                ],
              ]}
            />
            <ul className="flex flex-col gap-2">
              {humanChecks(a.checks, a.expiry, a.rating !== null).map((c) => (
                <li key={c.label} className="flex items-center gap-2 text-sm">
                  {c.ok ? (
                    <Check className="size-4 shrink-0 text-pass" aria-hidden />
                  ) : (
                    <X className="size-4 shrink-0 text-fail" aria-hidden />
                  )}
                  <span className="text-ink-2">{c.label}</span>
                </li>
              ))}
            </ul>
            <p className="t-meta text-ink-3">
              Checked on chain by our API just now. The block below is the same
              check run by your browser.
            </p>
            <BrowserVerified mint={mint} />
            <details className="t-meta text-ink-3">
              <summary className="cursor-pointer select-none">
                Technical details
              </summary>
              <div className="mt-2 flex flex-wrap gap-2">
                {Object.entries(a.checks).map(([k, ok]) => (
                  <Tag key={k} tone={ok ? 'pass' : 'fail'}>
                    {k}: {ok ? 'ok' : 'failed'}
                  </Tag>
                ))}
              </div>
            </details>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <CopyAddress value={a.address} />
              {explorer ? (
                <ExtLink href={explorer}>View on Solana Explorer</ExtLink>
              ) : null}
            </div>
          </div>
        )
      }}
    </PartCard>
  )
}

/** The offer view omits the price check, so the collateral's own endpoint fills it in. */
function OfferPriceCheck({ v }: { v: OfferView }) {
  const own = v.rateCard.data?.priceCheck
  const mint = v.collateral.mint
  const q = useQuery({
    ...tokenQuery(mint ?? ''),
    enabled: !own && mint !== null,
  })
  return <PriceCheck check={own ?? q.data?.priceCheck} />
}

function Loaded({ v }: { v: OfferView }) {
  const src = (note: string, keep: (p: { source: string }) => boolean) => [
    uw(`GET /offer/${v.offerId}`, note),
    ...fromProvenance(v.provenance, keep),
  ]
  const take = safeOfferbookUrl(v.links.take)
  const o = v.offer
  const pricing = v.pricing.data
  return (
    <>
      <PageHero
        before={
          <Link
            to="/book"
            className="t-meta mb-6 inline-flex items-center gap-1 text-ink-2 hover-hover:text-ink"
          >
            <ArrowLeft className="size-4" aria-hidden /> Book
          </Link>
        }
        eyebrow={
          <>
            {pricing ? (
              <VerdictPill verdict={pricing.verdict} />
            ) : (
              <Tag>Pricing {v.pricing.status}</Tag>
            )}
            <GatePill
              gate={v.live.data?.gate ?? null}
              unavailable={v.live.status === 'unavailable'}
            />
            <Tag>{o.status}</Tag>
            {v.feeProfile.data?.feeProfile ? <Tag>Fee profile</Tag> : null}
          </>
        }
        title={v.collateral.symbol ?? 'Unknown collateral'}
        sub={
          <div className="flex flex-col gap-1.5">
            <p className="t-meta text-ink-3">
              Offer <CopyAddress value={o.pubkey} />
            </p>
            <p className="t-meta text-ink-3">
              Prices from Coingecko onchain data.
            </p>
            {v.collateral.mint ? (
              <p className="t-meta text-ink-3">
                Collateral mint <CopyAddress value={v.collateral.mint} />{' '}
                <Link
                  to="/collateral/$mint"
                  params={{ mint: v.collateral.mint }}
                  className="ml-1 text-cobalt underline-offset-4 hover-hover:underline"
                >
                  All {v.collateral.symbol ?? 'collateral'} loans and offers
                </Link>
              </p>
            ) : null}
            {v.offerSource.fallback ? (
              <p
                role="status"
                className="mt-3 rounded-2xl bg-[color-mix(in_srgb,var(--watch)_14%,transparent)] px-4 py-3 text-sm text-watch"
              >
                Snapshot fallback: the live chain read failed, so this offer is
                from the saved snapshot as of {dateTime(v.offerSource.asOf)}.
                {v.offerSource.reason ? ` ${v.offerSource.reason}` : ''}
              </p>
            ) : v.offerSource.source === 'snapshot' ? (
              <p className="t-meta mt-2 text-ink-3">
                Offer read from a saved snapshot as of{' '}
                {dateTime(v.offerSource.asOf)}.
              </p>
            ) : null}
            {v.partial ? (
              <p
                role="status"
                className="mt-2 rounded-2xl bg-[color-mix(in_srgb,var(--watch)_14%,transparent)] px-4 py-3 text-sm text-watch"
              >
                Some sections are still computing or unavailable. Each says why
                below.
              </p>
            ) : null}
          </div>
        }
        actions={
          <>
            {take ? (
              <ExternalButton href={take}>Open on Offerbook</ExternalButton>
            ) : (
              <p className="t-meta max-w-[28ch] text-ink-3">
                {v.links.takeReason ??
                  'No Offerbook link is available for this offer.'}
              </p>
            )}
            <ShareBlink offerId={o.pubkey} />
          </>
        }
        visual={<RateCard row={null} view={v} />}
      />

      <PageBody>
        <>
          {v.similar ? (
            <PartCard
              title="Loans like this one"
              part={v.similar}
              api={[
                uw(`GET /offer/${v.offerId}`, 'similar part'),
                uw(
                  'GET /backtest/similar',
                  'base rate from reports/lender-returns.json',
                ),
              ]}
            >
              {(d) => {
                const parsed = similarSchema.safeParse(d)
                return parsed.success ? (
                  <SimilarBody d={parsed.data} />
                ) : (
                  <p className="text-ink-2">
                    The base rate came back in a shape this page does not read.
                  </p>
                )
              }}
            </PartCard>
          ) : null}

          <PartCard
            title="Pricing at this offer's terms"
            part={v.pricing}
            api={src('pricing part', (p) => p.source !== 'offerbook')}
          >
            {(p) => (
              <div className="flex flex-col gap-6">
                <Rows
                  items={[
                    ['Offered APY', apyText(p.apy)],
                    ['Break-even APY', apyText(p.breakEvenApy)],
                    ['Edge', edgeText(p.edge)],
                    ['Default probability', pct(headlinePd(p), 2)],
                    ['Expected loss', lossText(p.expectedLoss)],
                    ['LTV of offer', pct(p.ltv, 1)],
                    ['Max LTV', pct(p.maxLtv, 1)],
                    ['Exit haircut', `${pct(p.haircut, 1)}`],
                  ]}
                />
                <List items={p.reasons} />
                {p.riskFlags.length > 0 ? (
                  <div className="flex flex-wrap gap-2">
                    {p.riskFlags.map((f) => (
                      <Tag key={f} tone="fail">
                        {f.replaceAll('_', ' ')}
                      </Tag>
                    ))}
                  </div>
                ) : null}
                {p.warnings.length > 0 ? <List items={p.warnings} /> : null}
                <PdNote />
                <details className="t-meta text-ink-3">
                  <summary className="cursor-pointer select-none">
                    How the default probability is built
                  </summary>
                  <p className="mt-2 max-w-[70ch]">
                    Model before calibration: {pct(p.pd, 2)}.{' '}
                    {p.pdCalibrated == null
                      ? 'No calibrated value is available for this offer, so this is the figure shown above.'
                      : 'The figure above is that value recalibrated on realized Offerbook defaults.'}{' '}
                    Of the raw {pct(p.pd, 2)}, {pct(p.pdRuthless, 3)} is a
                    rational borrower walking away after a price fall; the rest
                    is borrowers who do not repay.
                  </p>
                </details>
                <p className="t-meta text-ink-3">
                  {p.label}. Model {p.modelVersion}, as of {dateTime(p.asOf)}.
                  The exit haircut is {haircutBasisText(p.haircutBasis)}. Price
                  verdict {p.priceVerdict.replaceAll('_', ' ')}.
                </p>
              </div>
            )}
          </PartCard>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 md:gap-6">
            <PartCard
              title="Size and collateral"
              part={v.sizing}
              api={src('sizing part', (p) => p.source === 'coingecko')}
            >
              {(s) => (
                <Rows
                  items={[
                    ['Principal', usd(s.principalUsd)],
                    ['Remaining', usd(s.remainingPrincipalUsd)],
                    ['Collateral value', usd(s.collateralUsd)],
                    ['Implied LTV', pct(s.impliedLtv, 1)],
                    ['Collateral price', usd(s.collateralPriceUsd)],
                    ['Term', `${o.termDays} days`],
                  ]}
                />
              )}
            </PartCard>
            <PartCard
              title="Live risk gate"
              part={v.live}
              api={src('live gate part', (p) => p.source !== 'offerbook')}
            >
              {(l) => (
                <div className="flex flex-col items-start gap-4">
                  <GatePill gate={l.gate} />
                  <List items={l.reasons} empty="No concerns flagged." />
                  {l.errors.length > 0 ? <List items={l.errors} /> : null}
                  <p className="t-meta text-ink-3">{l.label}</p>
                </div>
              )}
            </PartCard>
            <PartCard
              title="Fee profile"
              part={v.feeProfile}
              api={src('fee profile part', (p) => p.source === 'offerbook')}
            >
              {(f) => (
                <div className="flex flex-col items-start gap-4">
                  <Tag tone={f.feeProfile ? 'watch' : 'neutral'}>
                    {f.feeProfile ? 'Custom fee profile' : 'Standard fees'}
                  </Tag>
                  {f.feeProfileReason ? (
                    <p className="text-ink-2">{f.feeProfileReason}</p>
                  ) : null}
                  {f.feeRates ? (
                    <Rows
                      items={[
                        [
                          'Origination',
                          f.feeRates.originationFeeBps === null
                            ? 'n/a'
                            : pct(f.feeRates.originationFeeBps / 1e4, 2),
                        ],
                        [
                          'Repay',
                          f.feeRates.repayFeeBps === null
                            ? 'n/a'
                            : pct(f.feeRates.repayFeeBps / 1e4, 2),
                        ],
                        [
                          'Liquidation',
                          f.feeRates.liquidationFeeBps === null
                            ? 'n/a'
                            : pct(f.feeRates.liquidationFeeBps / 1e4, 2),
                        ],
                      ]}
                    />
                  ) : null}
                  <p className="t-meta text-ink-3">
                    Origination and repay fees are a share of the interest, not
                    of the principal. Origination is billed to the borrower,
                    repay and liquidation to the lender. The liquidation fee is
                    taken from the collateral value when a defaulted loan is
                    claimed.
                  </p>
                </div>
              )}
            </PartCard>
            <PartCard
              title="Jupiter Lend benchmark"
              part={v.jupLend}
              api={src('Jupiter Lend part', (p) => p.source === 'jupiter')}
            >
              {(j) => (
                <div className="flex flex-col items-start gap-4">
                  <Rows
                    items={[
                      ['Max LTV', pct(j.maxLtv, 0)],
                      ['Liquidation threshold', pct(j.liquidationThreshold, 0)],
                      ['USDC borrow rate', pct(j.borrowRate, 2)],
                    ]}
                  />
                  <p className="t-meta text-ink-3">{j.label}</p>
                </div>
              )}
            </PartCard>
          </div>

          <OfferPriceCheck v={v} />

          <Attestation part={v.attestation} mint={v.collateral.mint} />

          <PartCard
            title="Rate card"
            part={v.rateCard}
            api={[
              uw(`GET /offer/${v.offerId}`, 'rate card part'),
              ...fromProvenance(v.rateCard.data?.provenance),
            ]}
          >
            {(r) => {
              const ltvs = r.terms[0]?.breakEvenApyByLtv.map((c) => c.ltv) ?? []
              return (
                <div className="flex min-w-0 flex-col gap-4">
                  <p className="text-ink-2">
                    Break-even APY by term and LTV for {usd(r.principalUsd)} of
                    principal.
                  </p>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[520px] border-collapse text-[14px]">
                      <thead>
                        <tr className="t-meta text-ink-3">
                          <th
                            scope="col"
                            className="py-2 pr-4 text-left font-medium"
                          >
                            Term
                          </th>
                          {ltvs.map((l) => (
                            <th
                              scope="col"
                              key={l}
                              className="num px-2 py-2 text-right font-medium"
                            >
                              LTV {pct(l, 0)}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {r.terms.map((t) => (
                          <tr key={t.days} className="border-t border-line">
                            <th
                              scope="row"
                              className="py-2.5 pr-4 text-left font-normal"
                            >
                              {t.days} {t.days === 1 ? 'day' : 'days'}
                            </th>
                            {t.breakEvenApyByLtv.map((c) => (
                              <td
                                key={c.ltv}
                                className="num px-2 py-2.5 text-right"
                              >
                                {c.breakEvenApy === null
                                  ? 'None'
                                  : apyText(c.breakEvenApy)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="t-meta text-ink-3">
                    Annual volatility {pct(r.sigmaAnnual, 0)}. Rug risk{' '}
                    {pct(r.rug.perYear, 1)} per year, from this token's cohort.
                    Hurdle {pct(r.hurdle.apy, 2)} from{' '}
                    {r.hurdle.source === 'jupiter-lend-jlUSDC'
                      ? 'Jupiter Lend'
                      : 'config'}
                    .
                  </p>
                </div>
              )
            }}
          </PartCard>

          <Sources items={v.provenance} />

          <div className="flex flex-col gap-2 px-2">
            <p className="t-meta text-ink-3">{v.label}</p>
            <p className="t-meta text-ink-3">{v.attribution.nonCoingecko}</p>
            <Attribution onchain onchainUrl={v.attribution.onchainUrl} />
          </div>
        </>
      </PageBody>
    </>
  )
}

function OfferPage() {
  const { offerId } = Route.useParams()
  const { data, isPending, error, refetch } = useQuery({
    ...offerQuery(offerId),
    // Sections still computing fill in on a later request: poll up to 5 times
    refetchInterval: (q) =>
      q.state.data?.partial && q.state.dataUpdateCount < 6 ? 8000 : false,
  })

  if (data) return <Loaded v={data} />
  return (
    <>
      <PageHero
        before={
          <Link
            to="/book"
            className="t-meta mb-6 inline-flex items-center gap-1 text-ink-2"
          >
            <ArrowLeft className="size-4" aria-hidden /> Book
          </Link>
        }
        title="Offer"
        sub={<CopyAddress value={offerId} />}
        visual={
          isPending ? (
            <Skeleton className="h-[480px] rounded-[28px]" />
          ) : (
            <ErrorState error={error} onRetry={() => void refetch()} />
          )
        }
      />
    </>
  )
}
