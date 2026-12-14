import { useMutation, useQuery } from '@tanstack/react-query'
import { createFileRoute, Link, notFound, rootRouteId } from '@tanstack/react-router'
import { ExternalLink } from 'lucide-react'
import { PageBody, PageHero } from '@/components/layout/PageHero'
import { ErrorState, Skeleton } from '@/components/ui/States'
import { actionUrl, fetchAction, runAction, type ActionGet } from '@/lib/blink'
import { siteMeta } from '@/lib/seo'
import { isPubkey, shortAddr } from '@/lib/solana'
import { useHydrated } from '@/lib/hydrated'
import { useSession } from '@/lib/wallet/session'

export const Route = createFileRoute('/blink/$offerId')({
  beforeLoad: ({ params }) => {
    if (!isPubkey(params.offerId)) throw notFound({ routeId: rootRouteId })
  },
  head: ({ params }) => ({
    meta: siteMeta({
      title: 'Blink preview | Underwriter',
      description: 'The offer as a Solana Action, rendered the way a Blink client shows it.',
      path: `/blink/${params.offerId}`,
    }),
  }),
  component: BlinkPage,
})

function BlinkCard({ action, offerId }: { action: ActionGet; offerId: string }) {
  const session = useSession()
  const run = useMutation({
    mutationFn: (href: string) => {
      if (!session) throw new Error('Connect a wallet first: a Blink client always sends your address with the click.')
      return runAction(href, session.address)
    },
    onSuccess: ({ url }) => {
      window.open(url, '_blank', 'noopener,noreferrer')
    },
  })
  const host = new URL(actionUrl(offerId)).host
  return (
    <article className="mx-auto w-full max-w-[460px] overflow-hidden rounded-[24px] bg-surface shadow-[0_0_0_1px_var(--color-line),0_24px_60px_rgba(21,23,26,0.1)]">
      <img src={action.icon} alt="" className="aspect-square w-full bg-panel object-cover" />
      <div className="flex flex-col gap-3 p-5">
        <p className="t-meta flex items-center gap-1.5 text-ink-3">
          <ExternalLink className="size-3.5" aria-hidden />
          {host}
        </p>
        <h2 className="text-[19px] font-medium leading-snug tracking-[-0.02em]">{action.title}</h2>
        <p className="t-meta leading-relaxed text-ink-2">{action.description}</p>
        {action.error ? <p className="t-meta text-fail">{action.error.message}</p> : null}
        <div className="mt-1 flex flex-col gap-2">
          {(action.links?.actions ?? []).map((a) => (
            <button
              key={a.href}
              type="button"
              disabled={action.disabled || run.isPending}
              onClick={() => run.mutate(a.href)}
              className="h-11 rounded-full bg-ink text-[15px] font-medium text-paper transition-[transform,opacity] duration-[400ms] ease-out-quint hover-hover:scale-[0.985] active:scale-[0.985] disabled:opacity-50"
            >
              {a.label}
            </button>
          ))}
        </div>
        <p role="status" className="t-meta min-h-5 text-ink-3">
          {run.isError
            ? run.error.message
            : session
              ? `Clicks send ${shortAddr(session.address, 4)}. No signature, no transaction.`
              : 'Connect a wallet to try the buttons. No signature, no transaction.'}
        </p>
      </div>
    </article>
  )
}

function BlinkPage() {
  const { offerId } = Route.useParams()
  const hydrated = useHydrated()
  const q = useQuery({
    queryKey: ['blink', offerId],
    queryFn: () => fetchAction(offerId),
    enabled: hydrated,
    staleTime: 60_000,
  })
  return (
    <>
      <PageHero
        eyebrow="Blink"
        title="This offer, as a Blink."
        sub="Rendered from the offer's Solana Action, the same GET and POST a Blink client makes. It is read only: every button opens a link."
      />
      <PageBody>
        <div className="mx-auto flex max-w-[720px] flex-col gap-6">
          {q.isError ? (
            <ErrorState error={q.error} onRetry={() => void q.refetch()} />
          ) : q.data ? (
            <BlinkCard action={q.data} offerId={offerId} />
          ) : (
            <Skeleton className="mx-auto h-[640px] w-full max-w-[460px] rounded-[24px]" />
          )}
          <p className="t-meta text-center text-ink-3">
            Action URL{' '}
            <a href={actionUrl(offerId)} target="_blank" rel="noopener noreferrer" className="mono break-all text-ink-2 underline">
              {actionUrl(offerId)}
            </a>
            . dial.to, the public Blink viewer, is offline, so the preview lives here.{' '}
            <Link to="/offer/$offerId" params={{ offerId }} className="text-cobalt">
              Back to the offer
            </Link>
          </p>
        </div>
      </PageBody>
    </>
  )
}
