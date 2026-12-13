import {
  animate,
  motion,
  useInView,
  useMotionValue,
  useMotionValueEvent,
} from 'motion/react'
import { ArrowLeft, ArrowRight, Check, Copy } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { headlinePd, lossText } from '@/lib/pd'
import { gateScope } from '@/lib/api/gates'
import { Panel } from '@/components/layout/Panel'
import { ScrollHeading } from '@/components/motion/ScrollHeading'
import {
  BlinkVisual,
  GateVisual,
  GaugeVisual,
  Glow,
  PathsVisual,
  SealVisual,
  YieldVisual,
} from '@/components/home/CardVisuals'
import { SeeMore } from '@/components/ui/SeeMore'
import { Skeleton } from '@/components/ui/States'
import { actionUrl, dialUrl } from '@/lib/blink'
import { useFeatured } from '@/lib/api/featured'
import { shortAddr } from '@/lib/solana'
import { springDeal, springNav } from '@/lib/motion'
import { age, apyText, pct } from '@/utils/format'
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

const glows: Record<Tone, [string, string]> = {
  sky: ['#f4faff', '#7fb8ee'],
  mint: ['#f2fff9', '#6fd1a8'],
  sand: ['#fff9e8', '#e8b95a'],
  cobalt: ['#7893ff', '#0f2380'],
  ink: ['#4a58a0', '#05060a'],
}

function Flat({
  tone,
  chip,
  title,
  visual,
  children,
}: {
  tone: Tone
  chip: string
  title: string
  visual: ReactNode
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const live = useInView(ref)
  return (
    <div
      ref={ref}
      data-live={live}
      className={cnm(
        'relative flex h-[440px] w-[280px] flex-col gap-3 overflow-hidden rounded-[24px] p-6 md:w-[312px]',
        tones[tone],
      )}
    >
      <div className="relative z-10">
        <span className="inline-flex h-7 items-center rounded-full bg-black/10 px-3 text-xs font-medium">
          {chip}
        </span>
        <p className="mt-4 text-[26px] font-[550] leading-[1.12] tracking-[-0.035em]">
          {title}
        </p>
      </div>
      <div className="relative -mx-6 min-h-0 flex-1">
        <Glow light={glows[tone][0]} dark={glows[tone][1]} />
        <div className="relative mx-auto h-full w-[264px] max-w-full">
          {visual}
        </div>
      </div>
      <div
        data-theme="light"
        className="relative z-10 rounded-2xl bg-white p-3.5 text-[#15171a] shadow-[0_8px_24px_rgba(0,0,0,0.12)]"
      >
        {children}
      </div>
    </div>
  )
}

const Meta = ({ children }: { children: ReactNode }) => (
  <p className="t-meta text-ink-3">{children}</p>
)

const Pending = () => (
  <Skeleton className="mx-auto h-28 w-[220px] rounded-2xl" />
)

function BlinkLink({ offer }: { offer: string }) {
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!done) return
    const t = setTimeout(() => setDone(false), 1600)
    return () => clearTimeout(t)
  }, [done])
  return (
    <div className="flex items-center justify-between gap-2">
      <a
        href={dialUrl(offer)}
        target="_blank"
        rel="noopener noreferrer"
        title={actionUrl(offer)}
        className="mono min-w-0 truncate text-[12px] hover-hover:underline"
      >
        dial.to/?action=…/offer/{shortAddr(offer, 4)}
      </a>
      <button
        type="button"
        aria-label="Copy the dial.to link"
        onClick={() => {
          navigator.clipboard.writeText(dialUrl(offer)).then(
            () => setDone(true),
            () => setDone(false),
          )
        }}
        className="flex size-8 shrink-0 items-center justify-center rounded-full bg-black/5 hover-hover:bg-black/10"
      >
        {done ? (
          <Check className="size-4 text-pass" aria-hidden />
        ) : (
          <Copy className="size-4" aria-hidden />
        )}
        <span role="status" className="sr-only">
          {done ? 'Copied' : ''}
        </span>
      </button>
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

  const cards: Array<{ key: string; node: ReactNode }> = [
    {
      key: 'pd',
      node: (
        <Flat
          tone="sky"
          chip="Default risk"
          title="How likely it is to default."
          visual={
            row === null || row.impliedLtv === null ? (
              <Pending />
            ) : (
              <PathsVisual seed={row.offer} ltv={row.impliedLtv} />
            )
          }
        >
          {row === null || pdv === null ? (
            <Skeleton className="h-16 rounded-xl" />
          ) : (
            <>
              <Meta>{sub}</Meta>
              <p className="num text-[28px] font-[550] leading-tight tracking-[-0.04em]">
                {pct(pdv, 2)}
              </p>
              <Meta>Expected loss {lossText(row.expectedLoss)}</Meta>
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
          visual={
            row?.maxLtv == null || row.impliedLtv == null ? (
              <Pending />
            ) : (
              <GaugeVisual max={row.maxLtv} at={row.impliedLtv} />
            )
          }
        >
          {row?.maxLtv == null || row.impliedLtv == null ? (
            <Skeleton className="h-12 rounded-xl" />
          ) : (
            <>
              <Meta>{sub}</Meta>
              <p className="text-[15px] font-medium">
                Max {pct(row.maxLtv, 0)}, this offer {pct(row.impliedLtv, 0)}
              </p>
            </>
          )}
        </Flat>
      ),
    },
    {
      key: 'be',
      node: (
        <Flat
          tone="sand"
          chip="Yield"
          title="The rate that pays for it."
          visual={
            row?.breakEvenApy == null ? (
              <Pending />
            ) : (
              <YieldVisual offered={row.apy} breakEven={row.breakEvenApy} />
            )
          }
        >
          {row?.breakEvenApy == null ? (
            <Skeleton className="h-12 rounded-xl" />
          ) : (
            <>
              <Meta>{sub}</Meta>
              <p className="text-[15px] font-medium">
                Offered {apyText(row.apy)}, break-even{' '}
                {apyText(row.breakEvenApy)}
              </p>
            </>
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
          visual={
            !gates || gates.pending ? (
              <Pending />
            ) : (
              <GateVisual counts={gates.counts} />
            )
          }
        >
          {!gates ? (
            <Skeleton className="h-10 rounded-xl" />
          ) : gates.pending ? (
            <Meta>Live gate checks are still running for this book.</Meta>
          ) : (
            <Meta>Offers per gate, {gates.scope}</Meta>
          )}
        </Flat>
      ),
    },
    {
      key: 'att',
      node: (
        <Flat
          tone="ink"
          chip="Attested"
          title="Signed on Solana."
          visual={
            !a ? (
              <Pending />
            ) : (
              <SealVisual
                address={a.address}
                credential={a.trusted.credential}
                schema={a.trusted.schema}
                valid={a.valid}
              />
            )
          }
        >
          {!view.data ? (
            <Skeleton className="h-12 rounded-xl" />
          ) : a ? (
            <>
              <p className="text-[15px] font-medium">
                {a.valid ? 'Valid rating' : 'Failed checks'}
              </p>
              <Meta>
                {view.data.collateral.symbol}, {a.cluster}. Rated{' '}
                {age(a.ageSec)} ago
              </Meta>
            </>
          ) : (
            <Meta>{view.data.attestation.reason ?? 'No rating yet.'}</Meta>
          )}
        </Flat>
      ),
    },
    {
      key: 'blink',
      node: (
        <Flat
          tone="sky"
          chip="Blink"
          title="Share any rating."
          visual={
            row && pdv !== null && row.maxLtv !== null ? (
              <BlinkVisual
                symbol={sym}
                line={`Default ${pct(pdv, 2)}, max LTV ${pct(row.maxLtv, 0)}`}
              />
            ) : (
              <Pending />
            )
          }
        >
          {row ? (
            <>
              <Meta>Read-only Solana Action</Meta>
              <BlinkLink offer={row.offer} />
            </>
          ) : book.error ? (
            <Meta>No featured offer to link. The book did not load.</Meta>
          ) : book.data ? (
            <Meta>No featured offer in this snapshot.</Meta>
          ) : (
            <Skeleton className="h-12 rounded-xl" />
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
