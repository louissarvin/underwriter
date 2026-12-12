import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { Button, ExternalButton } from '@/components/ui/Button'
import { Card } from '@/components/ui/Facts'
import { Tag } from '@/components/ui/Pills'
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/States'
import {
  fetchMe,
  safeTelegramUrl,
  setOfferAlerts,
  startTelegramLink,
  unlinkTelegram,
} from '@/lib/api/alerts'
import { siteMeta } from '@/lib/seo'
import { shortAddr } from '@/lib/solana'
import { useHydrated } from '@/lib/hydrated'
import { useSession } from '@/lib/wallet/session'
import { dateTime } from '@/utils/format'
import { cnm } from '@/utils/style'

export const Route = createFileRoute('/alerts')({
  head: () => ({
    meta: siteMeta({
      title: 'Alerts | Underwriter',
      description:
        'Get a Telegram message when one of your Offerbook loans nears default, or when a new offer fits what you lend against.',
      path: '/alerts',
    }),
  }),
  component: AlertsPage,
})

const plainReason = (r: string): string =>
  r.includes('TELEGRAM_BOT_TOKEN')
    ? 'Telegram alerts are not set up on this server yet, so there is nothing to link.'
    : r

function Switch({
  on,
  busy,
  label,
  onChange,
}: {
  on: boolean
  busy: boolean
  label: string
  onChange: (next: boolean) => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={busy}
      onClick={() => onChange(!on)}
      className={cnm(
        'relative h-7 w-12 shrink-0 rounded-full transition-colors duration-[400ms] disabled:opacity-60',
        on ? 'bg-cobalt' : 'bg-line-strong',
      )}
    >
      <span
        aria-hidden
        className={cnm(
          'absolute left-0.5 top-0.5 size-6 rounded-full bg-white shadow transition-transform duration-[400ms] ease-out-quint',
          on && 'translate-x-5',
        )}
      />
    </button>
  )
}

function AlertsBody() {
  const session = useSession()
  const qc = useQueryClient()
  const [waitUntil, setWaitUntil] = useState<number | null>(null)
  const [linkUrl, setLinkUrl] = useState<string | null>(null)
  const [justLinked, setJustLinked] = useState(false)
  const key = ['watch', 'me', session?.address] as const

  const me = useQuery({
    queryKey: key,
    queryFn: fetchMe,
    enabled: session !== null,
    retry: false,
    refetchInterval: waitUntil === null ? false : 2000,
  })
  const linked = me.data?.telegram.linked ?? false

  useEffect(() => {
    if (waitUntil === null) return
    if (linked) {
      setWaitUntil(null)
      setJustLinked(true)
      return
    }
    const t = setTimeout(
      () => setWaitUntil(null),
      Math.max(0, waitUntil - Date.now()),
    )
    return () => clearTimeout(t)
  }, [waitUntil, linked])

  const link = useMutation({
    mutationFn: startTelegramLink,
    onSuccess: (r) => {
      const url = safeTelegramUrl(r.url)
      if (!url) return
      setLinkUrl(url)
      setJustLinked(false)
      setWaitUntil(Date.now() + r.expiresInSec * 1000)
      window.open(url, '_blank', 'noopener,noreferrer')
    },
  })
  const toggle = useMutation({
    mutationFn: setOfferAlerts,
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  })
  const unlink = useMutation({
    mutationFn: unlinkTelegram,
    onSuccess: () => {
      setJustLinked(false)
      setLinkUrl(null)
      return qc.invalidateQueries({ queryKey: key })
    },
  })

  if (!session)
    return (
      <EmptyState title="Connect a wallet to set up alerts">
        Use Connect at the top of the page. You sign one message, no
        transaction.
      </EmptyState>
    )
  if (me.isPending) return <Skeleton className="h-64 rounded-3xl" />
  if (me.error)
    return <ErrorState error={me.error} onRetry={() => void me.refetch()} />

  const { telegram, alerts, thresholds } = me.data
  const waiting = waitUntil !== null
  const actionError = link.error ?? toggle.error ?? unlink.error

  return (
    <>
      <Card
        title="Telegram"
        note={`Signed in as ${shortAddr(session.address, 6)}. Alerts go to one Telegram chat.`}
      >
        {!telegram.available ? (
          <div className="flex flex-col items-start gap-2">
            <Tag tone="watch">Unavailable</Tag>
            <p className="text-ink-2">
              {plainReason(
                telegram.reason ?? 'Telegram alerts are unavailable.',
              )}
            </p>
          </div>
        ) : telegram.linked ? (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-col items-start gap-2">
              <Tag tone="pass">Linked</Tag>
              <p className="text-ink-2">
                {justLinked
                  ? 'Telegram is connected. Alerts will arrive in that chat.'
                  : `Linked ${dateTime(telegram.linkedAt)}.`}
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              disabled={unlink.isPending}
              onClick={() => unlink.mutate()}
            >
              Unlink Telegram
            </Button>
          </div>
        ) : waiting && linkUrl ? (
          <div className="flex flex-col items-start gap-3">
            <p className="text-ink-2" role="status">
              Waiting for Telegram. Open the chat and press Start. This link
              works once and expires in 10 minutes.
            </p>
            <ExternalButton href={linkUrl} variant="soft" size="sm">
              Open Telegram
            </ExternalButton>
          </div>
        ) : (
          <div className="flex flex-col items-start gap-3">
            <p className="text-ink-2">
              Link{' '}
              {telegram.botUsername ? `@${telegram.botUsername}` : 'the bot'} to
              get messages. Nothing is sent until you do.
            </p>
            {linkUrl ? (
              <p className="t-meta text-ink-3">
                The last link expired. Start again.
              </p>
            ) : null}
            <Button
              size="sm"
              disabled={link.isPending}
              onClick={() => link.mutate()}
            >
              Connect Telegram
            </Button>
          </div>
        )}
        {actionError ? (
          <p role="alert" className="t-meta mt-4 text-fail">
            {actionError.message}
          </p>
        ) : null}
      </Card>

      <Card title="What you get">
        <ul className="flex flex-col divide-y divide-line">
          <li className="flex items-start justify-between gap-6 py-4 first:pt-0">
            <div>
              <p className="font-medium">A loan nears default</p>
              <p className="mt-1 text-ink-2">
                When one of your active loans has health under{' '}
                {thresholds.likelyDefaultHealth} within{' '}
                {thresholds.likelyDefaultHours} hours of maturity, or is
                overdue.
              </p>
            </div>
            <Tag tone={alerts.likelyDefault.enabled ? 'pass' : 'neutral'}>
              {alerts.likelyDefault.enabled ? 'On' : 'Off'}
            </Tag>
          </li>
          <li className="flex items-start justify-between gap-6 py-4 last:pb-0">
            <div>
              <p className="font-medium">A new offer fits</p>
              <p className="mt-1 text-ink-2">
                A new {thresholds.offerVerdict} offer with a{' '}
                {thresholds.offerLiveGate} live gate on collateral you have
                already lent against. Off until you turn it on.
              </p>
            </div>
            <Switch
              on={alerts.offerAlerts.enabled}
              busy={toggle.isPending || !telegram.linked}
              label="New offer alerts"
              onChange={(next) => toggle.mutate(next)}
            />
          </li>
        </ul>
        {!telegram.linked ? (
          <p className="t-meta mt-4 text-ink-3">
            Link Telegram first, then these turn on.
          </p>
        ) : (
          <p className="t-meta mt-4 text-ink-3">
            At most {thresholds.maxMessagesPerHour} messages an hour per chat.
          </p>
        )}
      </Card>
    </>
  )
}

function AlertsPage() {
  const hydrated = useHydrated()
  return (
    <>
      <PageHero
        eyebrow={<span className="t-eyebrow">Alerts</span>}
        title="Hear about it first."
        sub="A Telegram message when one of your loans nears default, or a new offer fits what you lend against."
      />
      <PageBody>
        {hydrated ? <AlertsBody /> : <Skeleton className="h-64 rounded-3xl" />}
      </PageBody>
    </>
  )
}
