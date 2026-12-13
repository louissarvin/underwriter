import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useId, useState } from 'react'
import { z } from 'zod'
import type { HistoryLoan, WatchedLoan } from '@/lib/api/wallet'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { Button } from '@/components/ui/Button'
import { Card, Rows } from '@/components/ui/Facts'
import { GatePill, Tag } from '@/components/ui/Pills'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import { Attribution } from '@/components/ui/Attribution'
import { CopyAddress } from '@/components/ui/CopyAddress'
import { bookQuery } from '@/lib/api/queries'
import {
  WALLET_HISTORY,
  walletLoansQuery,
  watchLoansQuery,
  watchSummaryQuery,
} from '@/lib/api/wallet'
import { useSymbols } from '@/lib/api/symbols'
import { walletSources } from '@/lib/xraySources'
import { siteMeta } from '@/lib/seo'
import { isPubkey, shortAddr } from '@/lib/solana'
import {
  dateOnly,
  dateTime,
  int,
  pct,
  usd,
  usdCompact,
  withoutFieldName,
} from '@/utils/format'
import { cnm } from '@/utils/style'

const searchSchema = z.object({
  address: z.string().max(64).optional().catch(undefined),
})

export const Route = createFileRoute('/wallet')({
  validateSearch: searchSchema,
  head: () => ({
    meta: siteMeta({
      title: 'Check a wallet | Underwriter',
      description:
        'Paste a Solana address to see its Offerbook loans and how close each active one is to default. Read only.',
      path: '/wallet',
    }),
  }),
  component: WalletPage,
})

function AddressForm({ initial }: { initial: string }) {
  const navigate = useNavigate({ from: Route.fullPath })
  const uid = useId()
  const [value, setValue] = useState(initial)
  const [err, setErr] = useState<string | null>(null)
  const sample = useQuery({ ...bookQuery(), enabled: initial === '' })
  const lender = sample.data?.rows.find((r) => isPubkey(r.creator))?.creator

  return (
    <div className="rounded-[28px] bg-surface p-6 shadow-[0_0_0_1px_var(--color-line),0_24px_60px_rgba(21,23,26,0.08)] md:p-8">
      <p className="t-h3">Wallet address</p>
      <p className="t-meta mt-1 text-ink-3">
        Any public Solana address. Nothing to connect or sign.
      </p>
      <form
        className="mt-5"
        onSubmit={(e) => {
          e.preventDefault()
          const v = value.trim()
          if (!isPubkey(v))
            return setErr(
              'That does not look like a wallet address. It should be 32 to 44 base58 characters.',
            )
          setErr(null)
          void navigate({ search: { address: v } })
        }}
      >
        <label htmlFor={uid} className="sr-only">
          Wallet address
        </label>
        <div className="flex h-14 items-center gap-2 rounded-full bg-panel p-1.5">
          <input
            id={uid}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="Wallet address"
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={err !== null}
            aria-describedby={err ? `${uid}-err` : undefined}
            className="mono h-full min-w-0 flex-1 rounded-full bg-transparent px-5 text-[15px] outline-none placeholder:text-ink-3"
          />
          <Button type="submit" size="sm">
            Check
          </Button>
        </div>
        {err ? (
          <p
            id={`${uid}-err`}
            role="alert"
            className="t-meta mt-2 px-2 text-fail"
          >
            {err}
          </p>
        ) : null}
      </form>
      {lender ? (
        <p className="t-meta mt-3 px-2 text-ink-3">
          No address handy?{' '}
          <Link
            to="/wallet"
            search={{ address: lender }}
            className="text-cobalt underline-offset-4 hover-hover:underline"
          >
            Try a lender from the book
          </Link>
          .
        </p>
      ) : null}
    </div>
  )
}

function LoanStatus({ l }: { l: WatchedLoan }) {
  if (l.overdue) return <Tag tone="fail">Overdue</Tag>
  if (l.likelyDefault) return <Tag tone="fail">Likely default</Tag>
  if (l.health != null && l.health < 1.5) return <Tag tone="watch">Watch</Tag>
  return <Tag tone="pass">Covered</Tag>
}

const hours = (h: number | null | undefined): string => {
  if (h == null) return 'n/a'
  if (h < 0) return 'Past due'
  return h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`
}

function ActiveLoans({ wallet }: { wallet: string }) {
  const q = useQuery(watchLoansQuery(wallet))
  return (
    <Card
      title="Active loans"
      note="Health is collateral value divided by what is owed."
      api={walletSources.active}
    >
      {q.isPending ? (
        <Skeleton className="h-40 rounded-2xl" />
      ) : q.error ? (
        <ErrorState
          compact
          className="bg-panel"
          error={q.error}
          onRetry={() => void q.refetch()}
        />
      ) : q.data.loans.length === 0 ? (
        <EmptyState compact title="No active loans">
          This wallet has nothing open on Offerbook right now.
        </EmptyState>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] border-collapse text-[14px]">
              <caption className="sr-only">
                Active loans for this wallet
              </caption>
              <thead>
                <tr className="t-meta text-left text-ink-3">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Collateral
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Role
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Owed
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Collateral value
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Health
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Expires in
                  </th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">
                    Default prob.
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Live gate
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Status
                  </th>
                </tr>
              </thead>
              <tbody>
                {q.data.loans.map((l) => (
                  <tr key={l.loan} className="border-t border-line">
                    <th scope="row" className="py-3 pr-3 text-left font-medium">
                      <Link
                        to="/collateral/$mint"
                        params={{ mint: l.collateralMint }}
                        className="hover-hover:text-cobalt"
                      >
                        {l.symbol ?? shortAddr(l.collateralMint)}
                      </Link>
                    </th>
                    <td className="px-3 py-3 capitalize text-ink-2">
                      {l.role ?? 'n/a'}
                    </td>
                    <td className="num px-3 py-3 text-right">
                      {usd(l.owedUsd)}
                    </td>
                    <td className="num px-3 py-3 text-right">
                      {usd(l.collateralUsd)}
                    </td>
                    <td className="num px-3 py-3 text-right">
                      {l.health == null ? 'n/a' : `${l.health.toFixed(2)}x`}
                    </td>
                    <td className="num px-3 py-3 text-right">
                      {hours(l.hoursToExpiry)}
                    </td>
                    <td className="num px-3 py-3 text-right">
                      {pct(l.pdToExpiry, 1)}
                    </td>
                    <td className="px-3 py-3">
                      <GatePill gate={l.live?.gate} />
                    </td>
                    <td className="px-3 py-3">
                      <LoanStatus l={l} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {q.data.rule ? (
            <p className="t-meta mt-4 text-ink-3">
              Rule: {q.data.rule}. Prices as of {dateTime(q.data.asOf)}.
            </p>
          ) : null}
        </>
      )}
    </Card>
  )
}

const outcomeTone = (o: string) =>
  o === 'repaid'
    ? 'pass'
    : o.startsWith('default') || o.startsWith('overdue')
      ? 'fail'
      : 'neutral'

function History({ wallet }: { wallet: string }) {
  const q = useQuery(walletLoansQuery(wallet))
  return (
    <Card
      title="Loan history"
      note="Every Offerbook loan this wallet took part in."
      api={walletSources.history}
    >
      {q.isPending ? (
        <Skeleton className="h-48 rounded-2xl" />
      ) : q.error ? (
        <ErrorState
          compact
          className="bg-panel"
          error={q.error}
          onRetry={() => void q.refetch()}
        />
      ) : q.data.total === 0 ? (
        <EmptyState compact title="No loans found">
          This address has never lent or borrowed on Offerbook.
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-6">
          <Rows
            items={[
              ['Loans', int(q.data.total)],
              ['As lender', int(q.data.asLender)],
              ['As borrower', int(q.data.asBorrower)],
            ]}
          />
          <HistoryTable loans={q.data.loans} />
          {q.data.total > q.data.loans.length ? (
            <p className="t-meta num text-ink-3">
              Showing the latest {int(Math.min(WALLET_HISTORY, q.data.total))}{' '}
              of {int(q.data.total)}.
            </p>
          ) : null}
        </div>
      )}
    </Card>
  )
}

function HistoryTable({ loans }: { loans: Array<HistoryLoan> }) {
  const symbol = useSymbols()
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] border-collapse text-[14px]">
        <caption className="sr-only">Offerbook loans for this wallet</caption>
        <thead>
          <tr className="t-meta text-left text-ink-3">
            <th scope="col" className="py-2 pr-3 font-medium">
              Opened
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Role
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Collateral
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              APY
            </th>
            <th scope="col" className="px-3 py-2 text-right font-medium">
              Term
            </th>
            <th scope="col" className="px-3 py-2 font-medium">
              Outcome
            </th>
          </tr>
        </thead>
        <tbody>
          {loans.map((l) => (
            <tr key={l.pubkey} className="border-t border-line">
              <td className="num py-2.5 pr-3">{dateOnly(l.createdAt)}</td>
              <td className="px-3 py-2.5 capitalize text-ink-2">
                {l.role ?? 'n/a'}
              </td>
              <td className="px-3 py-2.5">
                {l.collateralMint ? (
                  <Link
                    to="/collateral/$mint"
                    params={{ mint: l.collateralMint }}
                    className="hover-hover:text-cobalt"
                  >
                    {symbol(l.collateralMint) ?? (
                      <span className="mono text-[13px]">
                        {shortAddr(l.collateralMint)}
                      </span>
                    )}
                  </Link>
                ) : (
                  <span className="text-ink-3">NFT</span>
                )}
              </td>
              <td className="num px-3 py-2.5 text-right">
                {pct(l.apyBps / 1e4, 0)}
              </td>
              <td className="num px-3 py-2.5 text-right">
                {Math.round(l.durationS / 86_400)}d
              </td>
              <td className="px-3 py-2.5">
                <Tag tone={outcomeTone(l.outcome)}>
                  {l.outcome.replaceAll('_', ' ')}
                </Tag>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const buckets = [
  { key: 'lt1', label: 'Under water', tone: 'bg-fail' },
  { key: '1to1.1', label: '1.0 to 1.1x', tone: 'bg-watch' },
  { key: '1.1to1.5', label: '1.1 to 1.5x', tone: 'bg-cobalt/50' },
  { key: 'gte1.5', label: '1.5x and up', tone: 'bg-cobalt' },
] as const

function BookHealth() {
  const q = useQuery(watchSummaryQuery())
  return (
    <Card
      title="Health of every active loan"
      note="The whole Offerbook, loan by loan, with no wallets or loan ids."
      api={walletSources.health}
    >
      {q.isPending ? (
        <Skeleton className="h-40 rounded-2xl" />
      ) : q.error ? (
        <ErrorState
          compact
          className="bg-panel"
          error={q.error}
          onRetry={() => void q.refetch()}
        />
      ) : (
        <div className="flex flex-col gap-6">
          <Rows
            cols={4}
            items={[
              ['Active loans', int(q.data.activeLoans)],
              ['Likely default', int(q.data.likelyDefault)],
              ['Overdue', int(q.data.overdue)],
              [
                'Expected defaults',
                `${q.data.partial ? 'At least ' : ''}${q.data.expectedDefaults.toFixed(1)}`,
              ],
              ['Collateral value', usdCompact(q.data.collateralUsd)],
              ['Owed', usdCompact(q.data.owedUsd)],
            ]}
          />
          <div>
            <p className="t-meta text-ink-3">Loans by health</p>
            <ul className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
              {buckets.map((b) => (
                <li key={b.key} className="flex items-center gap-2">
                  <span
                    aria-hidden
                    className={cnm('size-2.5 shrink-0 rounded-full', b.tone)}
                  />
                  <span className="t-meta text-ink-2">{b.label}</span>
                  <span className="num ml-auto text-[15px] font-medium">
                    {int(q.data.healthBuckets[b.key])}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          {q.data.partial ? (
            <p role="status" className="t-meta text-watch">
              Still pricing: default probability is ready for{' '}
              {int(Math.round((q.data.pdCoverage ?? 0) * q.data.activeLoans))}{' '}
              of {int(q.data.activeLoans)} loans, so expected defaults is a
              lower bound.
            </p>
          ) : null}
          <p className="t-meta text-ink-3">
            {(q.data.definitions
              ? withoutFieldName(q.data.definitions.activeLoans)
              : null) ??
              'Counts open token loans the watch can price, so it is lower than the open-loan total on the Method page, which counts every loan including NFT collateral.'}{' '}
            As of {dateTime(q.data.asOf)}.
          </p>
        </div>
      )}
    </Card>
  )
}

function WalletPage() {
  const { address } = Route.useSearch()
  const wallet = address && isPubkey(address) ? address : null
  return (
    <>
      <PageHero
        eyebrow={<span className="t-eyebrow">Wallet</span>}
        title="Check a wallet."
        sub="See every Offerbook loan for an address and how close each open one is to default. Read only."
        visual={<AddressForm key={address ?? ''} initial={address ?? ''} />}
      />
      <PageBody>
        <>
          {address && !wallet ? (
            <EmptyState title="That is not a valid address">
              A Solana address is 32 to 44 base58 characters.
            </EmptyState>
          ) : wallet ? (
            <>
              <p className="t-meta flex flex-wrap items-center gap-2 text-ink-3">
                Loans for <CopyAddress value={wallet} />
              </p>
              <ActiveLoans wallet={wallet} />
              <History wallet={wallet} />
            </>
          ) : null}
          <BookHealth />
          <Attribution
            onchain
            className="flex flex-wrap justify-center gap-x-3"
          />
        </>
      </PageBody>
    </>
  )
}
