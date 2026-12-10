import {
  animate,
  motion,
  useInView,
  useMotionValue,
  useMotionValueEvent,
} from 'motion/react'
import { ArrowLeft, ArrowRight } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { headlinePd, lossText } from '@/lib/pd'
import { gateScope } from '@/lib/api/gates'
import { Panel } from '@/components/layout/Panel'
import { ScrollHeading } from '@/components/motion/ScrollHeading'
import { GatePill } from '@/components/ui/Pills'
import { SeeMore } from '@/components/ui/SeeMore'
import { Skeleton } from '@/components/ui/States'
import { actionUrl, dialUrl } from '@/lib/blink'
import { useFeatured } from '@/lib/api/featured'
import { shortAddr } from '@/lib/solana'
import { springDeal, springNav } from '@/lib/motion'
import { age, apyText, int, pct } from '@/utils/format'
import { cnm } from '@/utils/style'
import { SRC } from '@/lib/xraySources'

const tones = {
  sky: 'bg-[#cde7ff] text-[#15171a]',
  mint: 'bg-[#cff3e4] text-[#15171a]',
  sand: 'bg-[#f6e7c8] text-[#15171a]',
  cobalt: 'bg-[#1e40c8] text-white',
  ink: 'bg-[#15171a] text-white',
} as const

type Tone = keyof typeof tones

function Flat({
  tone,
  chip,
  title,
  children,
}: {
  tone: Tone
  chip: string
  title: string
  children: ReactNode
}) {
  return (
    <div
      className={cnm(
        'flex h-[420px] w-[280px] flex-col justify-between gap-6 rounded-[24px] p-6 md:w-[312px]',
        tones[tone],
      )}
    >
      <div>
        <span className="inline-flex h-7 items-center rounded-full bg-black/10 px-3 text-xs font-medium">
          {chip}
        </span>
        <p className="mt-4 text-[26px] font-[550] leading-[1.12] tracking-[-0.035em]">
          {title}
        </p>
      </div>
      <div
        data-theme="light"
        className="rounded-2xl bg-white p-4 text-[#15171a] shadow-[0_8px_24px_rgba(0,0,0,0.12)]"
      >
        {children}
      </div>
    </div>
  )
}

const Meta = ({ children }: { children: ReactNode }) => (
  <p className="t-meta text-ink-3">{children}</p>
)

function Track({
  label,
  value,
  max,
  tone = 'bg-cobalt',
}: {
  label: string
  value: number
  max: number
  tone?: string
}) {
  return (
    <div>
      <div className="flex justify-between text-sm">
        <span className="text-ink-2">{label}</span>
        <span className="num font-medium">{apyText(value)}</span>
      </div>
      <div className="mt-1 h-2 rounded-full bg-line">
        <div
          className={cnm('h-full rounded-full', tone)}
          style={{ width: `${Math.min(100, (value / max) * 100)}%` }}
        />
      </div>
    </div>
  )
}

function useCards() {
  const { book, row, view } = useFeatured()
  const sym = row?.symbol ?? 'Collateral'
  const pdv = row ? headlinePd(row) : null
  const sub = row ? `${sym}, ${row.termDays} days` : ''
  const gates = book.data
    ? gateScope(book.data.counts, book.data.rows.length)
    : null
  const a = view.data?.attestation.data ?? null

  const empty = <Skeleton className="h-28 rounded-xl" />
  const cards: Array<{ key: string; node: ReactNode }> = [
    {
      key: 'pd',
      node: (
        <Flat
          tone="sky"
          chip="Default risk"
          title="How likely it is to default."
        >
          {row === null || pdv === null ? (
            empty
          ) : (
            <>
              <Meta>{sub}</Meta>
              <p className="num text-4xl font-[550] tracking-[-0.04em]">
                {pct(pdv, 2)}
              </p>
              <div
                className="mt-3 h-2 rounded-full bg-line"
                role="img"
                aria-label={`Default probability ${pct(pdv, 2)} on a 0 to 10 percent scale`}
              >
                <div
                  className="h-full rounded-full bg-cobalt"
                  style={{ width: `${Math.min(100, (pdv / 0.1) * 100)}%` }}
                />
              </div>
              <Meta>
                Scale 0 to 10%. Expected loss {lossText(row.expectedLoss)}.
              </Meta>
            </>
          )}
        </Flat>
      ),
    },
    {
      key: 'ltv',
      node: (
        <Flat
          tone="mint"
          chip="Loan to value"
          title="The highest LTV that holds."
        >
          {row?.maxLtv == null || row.impliedLtv == null ? (
            empty
          ) : (
            <>
              <Meta>{sub}</Meta>
              <p className="num text-4xl font-[550] tracking-[-0.04em]">
                {pct(row.maxLtv, 0)}
              </p>
              <div
                className="relative mt-4 h-2 rounded-full bg-line"
                role="img"
                aria-label={`Max LTV ${pct(row.maxLtv, 0)}, offer at ${pct(row.impliedLtv, 0)}`}
              >
                <div
                  className="h-full rounded-full bg-pass"
                  style={{ width: `${Math.min(100, row.maxLtv * 100)}%` }}
                />
                <div
                  className="absolute -top-1 size-4 -translate-x-1/2 rounded-full border-2 border-white bg-ink"
                  style={{ left: `${Math.min(100, row.impliedLtv * 100)}%` }}
                />
              </div>
              <Meta>
                Bar: max LTV. Dot: this offer at {pct(row.impliedLtv, 0)}
              </Meta>
            </>
          )}
        </Flat>
      ),
    },
    {
      key: 'be',
      node: (
        <Flat tone="sand" chip="Yield" title="The rate that pays for it.">
          {row?.breakEvenApy == null ? (
            empty
          ) : (
            <div className="flex flex-col gap-3">
              <Meta>{sub}</Meta>
              <Track
                label="Offered"
                value={row.apy}
                max={Math.max(row.apy, row.breakEvenApy)}
              />
              <Track
                label="Break-even"
                value={row.breakEvenApy}
                max={Math.max(row.apy, row.breakEvenApy)}
                tone="bg-watch"
              />
            </div>
          )}
        </Flat>
      ),
    },
    {
      key: 'gate',
      node: (
        <Flat
          tone="cobalt"
          chip="Live gate"
          title="Today's liquidity and holders."
        >
          {!gates ? (
            empty
          ) : gates.pending ? (
            <Meta>Live gate checks are still running for this book.</Meta>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {(['clean', 'caution', 'block'] as const).map((g) => (
                <li key={g} className="flex items-center justify-between">
                  <GatePill gate={g} />
                  <span className="num font-medium">
                    {int(gates.counts[g])}
                  </span>
                </li>
              ))}
              <Meta>Offers per gate, {gates.scope}</Meta>
            </ul>
          )}
        </Flat>
      ),
    },
    {
      key: 'att',
      node: (
        <Flat tone="ink" chip="Attested" title="Signed on Solana.">
          {!view.data ? (
            empty
          ) : a ? (
            <div className="flex flex-col gap-1.5">
              <p className="font-medium">
                {a.valid ? 'Valid rating' : 'Failed checks'}
              </p>
              <Meta>
                {view.data.collateral.symbol}, {a.cluster}
              </Meta>
              <Meta>Rated {age(a.ageSec)} ago</Meta>
              <p className="mono text-[13px] text-ink-2">
                {shortAddr(a.address, 6)}
              </p>
            </div>
          ) : (
            <Meta>{view.data.attestation.reason ?? 'No rating yet.'}</Meta>
          )}
        </Flat>
      ),
    },
    {
      key: 'blink',
      node: (
        <Flat tone="sky" chip="Blink" title="Share any rating.">
          <Meta>Read-only Solana Action</Meta>
          {row ? (
            <a
              href={dialUrl(row.offer)}
              target="_blank"
              rel="noopener noreferrer"
              className="mono mt-1 block break-all text-[12px] leading-snug hover-hover:underline"
            >
              {actionUrl(row.offer)}
            </a>
          ) : book.error ? (
            <Meta>No featured offer to link. The book did not load.</Meta>
          ) : book.data ? (
            <Meta>No featured offer in this snapshot.</Meta>
          ) : (
            empty
          )}
        </Flat>
      ),
    },
  ]
  return { cards }
}

const STEP = 24

export function FeatureCarousel() {
  const { cards } = useCards()
  const wrap = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLUListElement>(null)
  const x = useMotionValue(0)
  const dealt = useInView(wrap, { once: true, amount: 0.4 })
  const [bounds, setBounds] = useState({ min: 0, step: 320 })
  const [edge, setEdge] = useState({ start: true, end: false })

  useEffect(() => {
    const measure = () => {
      const first = track.current?.children[0]
      if (!wrap.current || !track.current || !first) return
      const step = first.getBoundingClientRect().width + STEP
      setBounds({
        min: Math.min(0, wrap.current.clientWidth - track.current.scrollWidth),
        step,
      })
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [cards.length])

  const snap = (v: number) =>
    Math.max(bounds.min, Math.min(0, Math.round(v / bounds.step) * bounds.step))
  useMotionValueEvent(x, 'change', (v) =>
    setEdge({ start: v > -4, end: v <= bounds.min + 4 }),
  )
  const go = (dir: 1 | -1) =>
    void animate(x, snap(x.get() - dir * bounds.step), springNav)

  return (
    <Panel
      className="section-pad overflow-hidden"
      api={{ title: 'Six numbers for every loan', sources: SRC.carousel }}
    >
      <div className="wrap flex flex-col items-center gap-5 text-center">
        <ScrollHeading text="Every offer, {U} priced." className="t-section" />
        <p className="t-lead max-w-[36rem] text-ink-2">
          Six numbers for every loan, from default risk to a signed rating.
        </p>
      </div>
      <div className="wrap mt-12">
        <div className="mb-4 flex items-center justify-between">
          <SeeMore to="/book" />
          <div className="flex gap-2">
            {(
              [
                [-1, ArrowLeft, 'Previous', edge.start],
                [1, ArrowRight, 'Next', edge.end],
              ] as const
            ).map(([d, Icon, label, off]) => (
              <button
                key={label}
                type="button"
                aria-label={label}
                disabled={off}
                onClick={() => go(d)}
                className="flex size-10 items-center justify-center rounded-full bg-line transition-[opacity,background-color] duration-[400ms] ease-out-quint hover-hover:bg-line-strong disabled:opacity-35"
              >
                <Icon className="size-4" aria-hidden />
              </button>
            ))}
          </div>
        </div>
        <div
          ref={wrap}
          className="-mx-5 overflow-hidden px-5 py-4 md:mx-0 md:overflow-visible md:px-0"
        >
          <motion.ul
            ref={track}
            style={{ x, touchAction: 'pan-y' }}
            drag="x"
            dragConstraints={{ left: bounds.min, right: 0 }}
            dragTransition={{
              power: 0.25,
              timeConstant: 220,
              modifyTarget: snap,
              bounceStiffness: 200,
              bounceDamping: 24,
            }}
            className="flex w-max cursor-grab gap-6 active:cursor-grabbing"
          >
            {cards.map((c, i) => (
              <motion.li
                key={c.key}
                className="shrink-0 select-none"
                style={{ zIndex: cards.length - i }}
                animate={
                  dealt
                    ? { x: 0, rotate: 0 }
                    : { x: -i * bounds.step, rotate: i * 2 }
                }
                transition={
                  dealt ? { ...springDeal, delay: i * 0.04 } : { duration: 0 }
                }
              >
                {c.node}
              </motion.li>
            ))}
          </motion.ul>
        </div>
      </div>
    </Panel>
  )
}
