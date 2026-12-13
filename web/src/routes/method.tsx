import { createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { Check, X } from 'lucide-react'
import type { ReactNode } from 'react'
import type { ApiSource } from '@/lib/xray'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { Attribution } from '@/components/ui/Attribution'
import { CopyAddress } from '@/components/ui/CopyAddress'
import { ExtLink } from '@/components/ui/ExtLink'
import { Tag } from '@/components/ui/Pills'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import {
  backtestQuery,
  coingeckoUsageQuery,
  creditsQuery,
  hurdleQuery,
  preregQuery,
  priceAuditQuery,
  reconcileQuery,
  reliabilityQuery,
} from '@/lib/api/method'
import { explorerAddress, explorerTx } from '@/lib/solana'
import { dateTime, int, pct, withoutFieldName } from '@/utils/format'
import { useXrayCard } from '@/lib/xray'
import { methodSources } from '@/lib/xraySources'
import { cnm } from '@/utils/style'
import { siteMeta } from '@/lib/seo'

export const Route = createFileRoute('/method')({
  head: () => ({
    meta: siteMeta({
      title: 'Method | Underwriter',
      description:
        'How the numbers are made, the pre-registered evaluation, and where the model falls short.',
      path: '/method',
    }),
  }),
  component: MethodPage,
})

function Section({
  title,
  children,
  api,
  id,
}: {
  id?: string
  title: string
  children: ReactNode
  api?: Array<ApiSource>
}) {
  const x = useXrayCard(title, api)
  return (
    <section
      id={id}
      className={cnm(
        'relative scroll-mt-28 rounded-3xl bg-surface p-6 md:p-8',
        x.className,
      )}
    >
      {x.badge}
      <h2 className="t-h3">{title}</h2>
      <div className="mt-4 flex max-w-[70ch] flex-col gap-3 text-ink-2">
        {children}
      </div>
    </section>
  )
}

function Loading() {
  return <Skeleton className="h-40 rounded-2xl" />
}

const signed = (v: number, digits: number): string =>
  `${v >= 0 ? '+' : '\u2212'}${Math.abs(v).toFixed(digits)}`
const plainNumber = (v: number): string => signed(v, 3)

const HYPOTHESES: Partial<
  Record<
    string,
    { title: string; sentence: string; fmt: (v: number) => string }
  >
> = {
  H1: {
    title: 'Ranks defaults better than LTV alone',
    sentence:
      'Does the model put the loans that default nearer the top than a simple loan-to-value rule? Measured by AUC.',
    fmt: (v) => signed(v, 3),
  },
  H2: {
    title: "Ranks defaults better than Offerbook's own formula",
    sentence:
      "Same test against our reconstruction of Offerbook's recommended terms. Measured by AUC.",
    fmt: (v) => signed(v, 3),
  },
  H3: {
    title: 'Predicts better than a flat base rate',
    sentence:
      'Is the calibrated default probability more accurate than giving every loan the same average? Measured by Brier score, where lower is better.',
    fmt: (v) => signed(v, 4),
  },
  H4: {
    title: 'Predicts better than a plain volatility model',
    sentence:
      'Is the calibrated default probability more accurate than a standard price-volatility model? Measured by Brier score, where lower is better.',
    fmt: (v) => signed(v, 4),
  },
  H5: {
    title: 'Declining by the model beats declining the riskiest LTVs',
    sentence:
      'If a lender declines the same number of loans, does following the model make more money than declining the highest-LTV ones? Net result in dollars.',
    fmt: (v) =>
      `${v < 0 ? '\u2212' : '+'}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`,
  },
}

function HurdleNote() {
  const { data } = useQuery(hurdleQuery())
  if (!data) return null
  const parts =
    data.supplyRateBps != null && data.rewardsRateBps != null
      ? ` (${pct(data.supplyRateBps / 1e4, 2)} supply plus ${pct(data.rewardsRateBps / 1e4, 2)} rewards)`
      : ''
  return (
    <p>
      The risk-free hurdle right now is {pct(data.apy, 2)}, the Jupiter Lend{' '}
      {data.symbol ?? 'USDC'} earn rate{parts}
      {data.fetchedAt ? `, read ${dateTime(data.fetchedAt)}` : ''}.
    </p>
  )
}

function PreregSection() {
  const prereg = useQuery(preregQuery())
  const report = useQuery(backtestQuery())
  const error = prereg.error ?? report.error
  const r = report.data
  const atts = prereg.data?.attestations ?? []
  const pick = (phase: string) =>
    atts.find((a) => a.phase === phase && a.configSha256 === r?.configSha256)
  const pre = pick('pre')
  const post = pick('post')
  const t = (iso?: string) => (iso ? new Date(iso).getTime() : NaN)
  const ordered =
    pre && post && r
      ? t(pre.createdAt) < t(r.generatedAt) &&
        t(r.generatedAt) < t(post.createdAt)
      : null
  const hypotheses = r?.hypotheses?.primary ?? []
  return (
    <Section title="Pre-registration and results" api={methodSources.prereg}>
      {prereg.isPending || report.isPending ? error ? null : <Loading /> : null}
      {error ? (
        <ErrorState
          error={error}
          onRetry={() => {
            void prereg.refetch()
            void report.refetch()
          }}
        />
      ) : r ? (
        <>
          <p>
            Before reading results we hashed the model configuration and the
            evaluation plan and attested the hashes on Solana devnet. The report
            below covers {int(r.rolling.n)} resolved token loans and{' '}
            {int(r.rolling.defaults)} defaults, run {dateTime(r.generatedAt)}.
            That is the back-test population: loans with token collateral that
            had a price history. The home page counts every Offerbook loan, NFT
            collateral included.
          </p>
          <p>
            Every figure below is from model {r.model}. The primary registration
            was uw-v1. uw-v1.1 is a disclosed rerun registered after the v1
            results were known. It keeps the same five hypotheses and reaches
            the same verdicts.
          </p>
          <ol className="mt-2 grid grid-cols-1 gap-3 md:grid-cols-3">
            {(
              [
                ['Pre-registered', pre?.createdAt, pre],
                ['Report generated', r.generatedAt, undefined],
                ['Results attested', post?.createdAt, post],
              ] as const
            ).map(([label, at, att]) => (
              <li key={label} className="rounded-2xl bg-panel p-4">
                <p className="t-meta text-ink-3">{label}</p>
                <p className="num mt-0.5 font-medium text-ink">
                  {at ? dateTime(at) : 'Not found'}
                </p>
                {att ? (
                  <div className="mt-2 flex flex-col gap-1 text-sm">
                    {att.address && explorerAddress(att.address, 'devnet') ? (
                      <ExtLink
                        href={explorerAddress(att.address, 'devnet') ?? ''}
                      >
                        Attestation
                      </ExtLink>
                    ) : null}
                    {att.signature && explorerTx(att.signature, 'devnet') ? (
                      <ExtLink href={explorerTx(att.signature, 'devnet') ?? ''}>
                        Transaction
                      </ExtLink>
                    ) : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
          <p className="flex items-center gap-2 text-sm">
            {ordered === null ? (
              <span className="text-ink-3">
                Order check needs both the pre and post attestations.
              </span>
            ) : ordered ? (
              <>
                <Check className="size-4 text-pass" aria-hidden />
                The plan was attested before the report, and the results after.
              </>
            ) : (
              <>
                <X className="size-4 text-fail" aria-hidden />
                The attestation times are not in the order pre, report, post.
              </>
            )}
          </p>
          <dl className="grid grid-cols-1 gap-3 text-sm md:grid-cols-[auto_1fr] md:gap-x-6">
            {(
              [
                ['Config sha256', r.configSha256],
                ['Eval plan sha256', r.evalPlanSha256],
                ['Results sha256', r.resultsSha256],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="contents">
                <dt className="text-ink-3">{k}</dt>
                <dd>{v ? <CopyAddress value={v} full /> : 'n/a'}</dd>
              </div>
            ))}
          </dl>
          {hypotheses.length === 0 ? (
            <EmptyState compact title="No hypotheses in this report" />
          ) : (
            <ul className="mt-2 flex flex-col divide-y divide-line">
              {hypotheses.map((h) => {
                const tx = HYPOTHESES[h.id]
                const f = tx?.fmt ?? plainNumber
                return (
                  <li key={h.id} className="flex items-start gap-4 py-3">
                    <span className="num w-8 shrink-0 font-medium text-ink">
                      {h.id}
                    </span>
                    <span className="flex-1">
                      <span className="font-medium text-ink">
                        {tx?.title ?? h.claim}
                      </span>
                      <span className="mt-0.5 block">
                        {tx?.sentence ?? h.statistic}
                      </span>
                      <span className="t-meta num mt-1 block text-ink-3">
                        Difference {f(h.ci.estimate)}, 95% interval {f(h.ci.lo)}{' '}
                        to {f(h.ci.hi)}. It holds if the interval stays{' '}
                        {h.holdsIf.startsWith('lo') ? 'above' : 'below'} zero.
                      </span>
                    </span>
                    <Tag tone={h.verdict === 'holds' ? 'pass' : 'neutral'}>
                      {h.verdict[0].toUpperCase() + h.verdict.slice(1)}
                    </Tag>
                  </li>
                )
              })}
            </ul>
          )}
          <p>
            The lender returns analysis was run afterwards. It is exploratory
            and does not change any verdict above.
          </p>
        </>
      ) : (
        <EmptyState title="The back-test report is not published on this API">
          The pre-registration proof and hypothesis results appear here once the
          API serves the report.
        </EmptyState>
      )}
    </Section>
  )
}

function ReliabilitySection() {
  const { data, isPending, error, refetch } = useQuery(reliabilityQuery())
  const models = data?.rolling?.models
  const bins = models
    ? 'underwriterCal' in models
      ? models.underwriterCal
      : Object.values(models)[0]
    : null
  return (
    <Section
      title="Reliability of the calibrated PD"
      api={methodSources.reliability}
    >
      {isPending ? (
        <Loading />
      ) : error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : !bins ? (
        <EmptyState compact title="No reliability data">
          The API has no reliability bins for the latest report.
        </EmptyState>
      ) : (
        <>
          <p>
            Loans sorted by predicted default probability into equal bins. If
            the model is calibrated, the observed rate sits near the predicted
            one.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[480px] border-collapse text-[14px]">
              <thead>
                <tr className="t-meta text-ink-3">
                  <th scope="col" className="py-2 pr-4 text-left font-medium">
                    Bin
                  </th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">
                    Loans
                  </th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">
                    Predicted
                  </th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">
                    Observed
                  </th>
                  <th scope="col" className="py-2 pl-2 text-right font-medium">
                    95% interval
                  </th>
                </tr>
              </thead>
              <tbody>
                {bins.map((b, i) => (
                  <tr key={b.pMean} className="num border-t border-line">
                    <th scope="row" className="py-2 pr-4 text-left font-normal">
                      {i + 1}
                    </th>
                    <td className="px-2 py-2 text-right">{int(b.n)}</td>
                    <td className="px-2 py-2 text-right">{pct(b.pMean, 2)}</td>
                    <td className="px-2 py-2 text-right">
                      {pct(b.observed, 2)}
                    </td>
                    <td className="py-2 pl-2 text-right">
                      {pct(b.lo, 1)} to {pct(b.hi, 1)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Section>
  )
}

function IntegritySection() {
  const { data, isPending, error, refetch } = useQuery(reconcileQuery())
  return (
    <Section title="Data integrity" api={methodSources.integrity}>
      {isPending ? (
        <Loading />
      ) : error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : (
        <>
          <p>
            Our loan outcomes are decoded from Solana accounts. Offerbook
            publishes its own totals. Both were read at{' '}
            {dateTime(data.asOf.ours)}.
          </p>
          <ul className="flex flex-col divide-y divide-line">
            {data.buckets.map((b) => (
              <li key={b.bucket} className="flex flex-col gap-1 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium capitalize text-ink">
                    {b.bucket}
                  </span>
                  <span className="num flex items-center gap-3 text-sm">
                    ours {int(b.ours.count)}, Offerbook {int(b.api.count)}
                    <Tag tone={b.status === 'match' ? 'pass' : 'watch'}>
                      {b.status}
                    </Tag>
                  </span>
                </div>
                <p className="t-meta text-ink-3">{b.explanation}</p>
              </li>
            ))}
          </ul>
          <p className="t-meta text-ink-3">
            {(data.definitions
              ? withoutFieldName(data.definitions.activeLoans)
              : null) ??
              'These counts cover every Offerbook loan, token and NFT collateral alike, by outcome.'}
          </p>
          <p className="t-meta text-ink-3">{data.totals.explanation}</p>
        </>
      )}
    </Section>
  )
}

function PriceAuditSection() {
  const { data, isPending, error, refetch } = useQuery(priceAuditQuery())
  return (
    <Section title="Price audit" api={methodSources.priceAudit}>
      {isPending ? (
        <Loading />
      ) : error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : (
        <>
          <p>{data.label}</p>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 md:grid-cols-3">
            {(
              [
                [
                  'Tokens priced',
                  `${int(data.summary.listedOnCoingecko)} of ${int(data.summary.pinnedMints)} on Coingecko`,
                ],
                ['Loans audited', int(data.summary.auditedLoans)],
                ['Typical gap', pct(data.summary.medianOfMintMedianAbsGap, 2)],
                ['Hours off by 5% or more', pct(data.summary.shareOver5pct, 1)],
                [
                  'Hours off by 10% or more',
                  pct(data.summary.shareOver10pct, 1),
                ],
                [
                  'Tokens with a median gap above 5%',
                  `${int(data.summary.mintsWithMedianOver5pct)} (${int(data.summary.loansInMintsWithMedianOver5pct)} loans)`,
                ],
              ] as const
            ).map(([k, v]) => (
              <div key={k}>
                <dt className="t-meta text-ink-3">{k}</dt>
                <dd className="num mt-0.5 font-medium text-ink">{v}</dd>
              </div>
            ))}
          </dl>
          <p className="t-meta text-ink-3">
            Generated {dateTime(data.generatedAt)}. Coingecko aggregated price
            against the pool prices the back-test used.
          </p>
        </>
      )}
    </Section>
  )
}

const coingeckoDoc = (url: string): string | null => {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.hostname.endsWith('coingecko.com')
      ? u.toString()
      : null
  } catch {
    return null
  }
}

function CreditsNote() {
  const { data } = useQuery(creditsQuery())
  if (!data) return null
  if (data.remaining == null)
    return (
      <p className="t-meta text-ink-3">
        The remaining Coingecko credit balance is not reported in this mode.
      </p>
    )
  return (
    <p className="t-meta num text-ink-3">
      {int(data.remaining)} credits left
      {data.monthlyCredits != null
        ? ` of ${int(data.monthlyCredits)} this month`
        : ''}
      {data.creditFloor != null
        ? `. Uncached lookups pause below ${int(data.creditFloor)}`
        : ''}
      .
    </p>
  )
}

function CoingeckoUsageSection() {
  const { data, isPending, error, refetch } = useQuery(coingeckoUsageQuery())
  const replay = data?.servedFrom === 'recorded-fixtures'
  return (
    <Section title="Coingecko usage" api={methodSources.usage}>
      {isPending ? (
        <Loading />
      ) : error ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : (
        <>
          <p>
            {replay
              ? `This API is replaying recorded Coingecko answers, so it makes no live calls and spends no credits. ${int(data.today.fixtureHits ?? data.today.cacheHits)} answers came from the recorded set so far on ${data.today.utcDay}. `
              : `${int(data.today.liveCalls)} live calls and ${int(data.today.cacheHits)} cache hits so far on ${data.today.utcDay}, ${int(data.today.errors)} errors. `}
            {replay ? null : data.note}
          </p>
          <CreditsNote />
          <ul className="flex flex-col divide-y divide-line">
            {data.catalogue.map((c) => {
              const doc = coingeckoDoc(c.doc)
              const used = data.endpoints.find((e) => e.pattern === c.pattern)
              return (
                <li
                  key={c.pattern}
                  className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3"
                >
                  <span>
                    <span className="mono text-[13px] text-ink">
                      {c.pattern}
                    </span>
                    <span className="t-meta block text-ink-3">{c.usedFor}</span>
                  </span>
                  <span className="t-meta num flex items-center gap-3 text-ink-3">
                    {used
                      ? replay
                        ? `${int(used.fixtureHits ?? used.cacheHits)} recorded answers`
                        : `${int(used.live)} live, ${int(used.cacheHits)} cached`
                      : replay
                        ? 'not used in the recording'
                        : 'not called yet'}
                    {doc ? <ExtLink href={doc}>Docs</ExtLink> : null}
                  </span>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </Section>
  )
}

function MethodPage() {
  return (
    <>
      <PageHero
        eyebrow={<span className="t-eyebrow">Method</span>}
        title="How the numbers are made."
        sub="And where they fall short. The configuration and evaluation plan are hashed and attested on Solana before results are read."
      />
      <PageBody>
        <>
          <Section title="The model" api={methodSources.hurdle}>
            <p>
              Offerbook loans cannot be liquidated before they mature, so a
              lender is exposed to the collateral price at expiry. For each
              offer the model simulates the collateral price path using the
              token&rsquo;s own volatility history, adds a jump risk for
              rug-style collapses by cohort, and asks whether a rational
              borrower would walk away at expiry.
            </p>
            <p>
              From that it reports a default probability (PD), the highest LTV
              that keeps expected loss within a target, and the break-even APY:
              the rate at which expected return equals a risk-free hurdle. The
              verdict compares the offered APY with break-even. Over limit means
              the offer&rsquo;s LTV is above the max LTV.
            </p>
            <HurdleNote />
            <p>
              The live risk gate is separate. It looks at current exit
              liquidity, holder concentration and authorities. It is not a model
              input and not part of the back test.
            </p>
          </Section>

          <Section title="Data sources" id="data-sources">
            <p>
              Prices, volatility, pool liquidity and token metadata come from
              the Coingecko API and GeckoTerminal. Exit quotes come from
              Jupiter, the lending benchmark from Jupiter Lend, and loan history
              from Offerbook accounts decoded from Solana mainnet.
            </p>
            <Attribution
              onchain
              className="t-meta flex flex-wrap gap-x-3 text-ink-3"
            />
          </Section>

          <PreregSection />
          <ReliabilitySection />
          <IntegritySection />
          <PriceAuditSection />
          <CoingeckoUsageSection />

          <Section title="Disclosures">
            <ul className="flex flex-col gap-3">
              <li>
                <span className="font-medium text-ink">Cache overwrite.</span>{' '}
                On Dec 8 a later process overwrote 140 expired price cache pages
                covering the 85 hours before the snapshot. No model inputs are
                affected. Sixteen resolved loans, none of them default claims,
                took their expiry price from those hours. The attested report is
                unchanged.
              </li>
              <li>
                <span className="font-medium text-ink">Price gaps.</span> For a
                few tokens, Coingecko&rsquo;s aggregated price and the pool
                price the back test used disagree by a lot. nOPAL is one, with a
                median gap near 24%. A price audit across 132 tokens is in the
                repository.
              </li>
              <li>
                <span className="font-medium text-ink">PD floor.</span> The
                model has a floor of about 1.23% on default probability. Very
                liquid, stable collateral therefore shows identical PDs. That is
                the floor, not a measurement.
              </li>
              <li>
                <span className="font-medium text-ink">Recovery cap.</span> When
                a loan defaults, recovery is capped at what the borrower owed.
                Counting abandoned collateral at full value would inflate
                returns on a few short loans.
              </li>
              <li>
                <span className="font-medium text-ink">Not advice.</span>{' '}
                Everything here is a model estimate, not a Coingecko field and
                not financial advice.
              </li>
            </ul>
          </Section>
        </>
      </PageBody>
    </>
  )
}
