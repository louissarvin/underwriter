import { FileKey2, ScanSearch, ShieldCheck } from 'lucide-react'
import { Panel } from '@/components/layout/Panel'
import { FadeUp } from '@/components/motion/FadeUp'
import { Num } from '@/components/motion/Num'
import { ScrollHeading } from '@/components/motion/ScrollHeading'
import { RouteButton } from '@/components/ui/Button'
import { SeeMore } from '@/components/ui/SeeMore'
import { Skeleton } from '@/components/ui/States'
import { useRatings } from '@/lib/api/useRatings'
import { SRC } from '@/lib/xraySources'

export const attestSteps = [
  {
    icon: FileKey2,
    meta: 'Derive',
    title: 'Find the address',
    body: 'It is a program derived address from our credential, the rating schema and the collateral mint.',
  },
  {
    icon: ScanSearch,
    meta: 'Read',
    title: 'Read the account',
    body: 'Fetch it from any devnet RPC. The fields are fixed width, so another program can read them directly.',
  },
  {
    icon: ShieldCheck,
    meta: 'Check',
    title: 'Check signer and expiry',
    body: 'The signer must be authorized on the credential, and the rating must not have expired.',
  },
]

export function AttestSteps() {
  const { count, isPending } = useRatings()
  return (
    <Panel
      className="section-pad"
      api={{ title: 'Ratings you can verify', sources: SRC.attestations }}
    >
      <div className="wrap flex flex-col items-center gap-5 text-center">
        <ScrollHeading
          text="Ratings you can {U} verify."
          className="t-section"
        />
        <p className="t-lead max-w-[36rem] text-ink-2">
          Every rating is an account on Solana. Read it without asking us.
        </p>
        <SeeMore to="/attestations" />
      </div>
      <div className="wrap mt-12 grid grid-cols-1 gap-6 md:grid-cols-[1fr_1.15fr] md:gap-12">
        <FadeUp>
          <div className="flex h-full flex-col justify-center gap-8 py-4 md:py-8">
            <div>
              <div className="num text-[96px] font-[550] leading-none tracking-[-0.05em] text-cobalt">
                {isPending || count === null ? (
                  <Skeleton className="h-24 w-40" />
                ) : (
                  <Num value={count} />
                )}
              </div>
              <p className="t-h3 mt-3 text-ink-2">
                collateral ratings attested on Solana devnet
              </p>
            </div>
            <div>
              <RouteButton to="/attestations">See the list</RouteButton>
            </div>
          </div>
        </FadeUp>
        <FadeUp index={1}>
          <div className="rounded-[32px] bg-[#fbfbfb] px-6 py-6 shadow-[0_0_0_1px_rgba(21,23,26,0.05)] md:px-8 dark:bg-panel">
            <div className="mb-6 flex items-center justify-between">
              <p className="font-medium tracking-[-0.02em]">
                Check it yourself
              </p>
              <span className="inline-flex h-7 items-center gap-1.5 rounded-full bg-cobalt-soft px-3 text-xs font-medium text-cobalt">
                <span aria-hidden className="size-1.5 rounded-full bg-cobalt" />
                Live on devnet
              </span>
            </div>
            <ol className="flex flex-col">
              {attestSteps.map((s, i) => (
                <li
                  key={s.title}
                  className="relative flex gap-5 pb-7 last:pb-2"
                >
                  {i < attestSteps.length - 1 ? (
                    <span
                      aria-hidden
                      className="absolute bottom-1 left-[15px] top-9 w-px bg-line-strong"
                    />
                  ) : null}
                  <span className="num flex size-8 shrink-0 items-center justify-center rounded-full bg-surface text-sm font-medium text-cobalt shadow-[0_0_0_1px_rgba(21,23,26,0.08)]">
                    {i + 1}
                  </span>
                  <div>
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-cobalt">
                      <s.icon className="size-3.5" aria-hidden />
                      {s.meta}
                    </span>
                    <p className="mt-0.5 font-medium">{s.title}</p>
                    <p className="mt-1 text-ink-2">{s.body}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </FadeUp>
      </div>
    </Panel>
  )
}
