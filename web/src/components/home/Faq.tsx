import { AnimatePresence, motion } from 'motion/react'
import { Plus } from 'lucide-react'
import { useId, useState } from 'react'
import { Panel } from '@/components/layout/Panel'
import { FadeUp } from '@/components/motion/FadeUp'
import { ScrollHeading } from '@/components/motion/ScrollHeading'
import { RouteButton } from '@/components/ui/Button'
import { easeQuint } from '@/lib/motion'

const items = [
  {
    q: 'Which hypotheses held?',
    a: 'We pre-registered five before looking at results. Only H4 holds: the calibrated default probability beats a Gaussian volatility model on Brier score. The other four did not clear their bar.',
  },
  {
    q: 'Why do safe tokens share the same PD?',
    a: 'The model has a default probability floor of about 1.23%, so very liquid collateral lands on it. It is a floor, not a measurement.',
  },
  {
    q: 'Are the lender returns a test?',
    a: 'No. They were computed after the results, are exploratory, and have wide intervals. They describe what happened and change no verdict.',
  },
  {
    q: 'Can I trust a rating?',
    a: 'Each one is a Solana attestation. You can derive the address, read the account and check the signer and expiry without our API.',
  },
  {
    q: 'What is the Blink?',
    a: 'A read-only Solana Action that returns the attested rating for an offer’s collateral. It never builds a transaction.',
  },
  {
    q: 'Is this financial advice?',
    a: 'No. Everything here is a model estimate.',
  },
]

function Item({
  q,
  a,
  open,
  onToggle,
}: {
  q: string
  a: string
  open: boolean
  onToggle: () => void
}) {
  const id = useId()
  return (
    <div className="border-b border-line-strong">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={onToggle}
          className="flex w-full items-center justify-between gap-6 py-5 text-left text-lg font-[450] tracking-[-0.02em]"
        >
          {q}
          <motion.span
            animate={{ rotate: open ? 45 : 0 }}
            transition={{ duration: 0.3, ease: easeQuint }}
            className="flex shrink-0 text-ink-3"
          >
            <Plus className="size-5" aria-hidden />
          </motion.span>
        </button>
      </h3>
      <AnimatePresence initial={false}>
        {open ? (
          <motion.div
            id={id}
            role="region"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.35, ease: easeQuint }}
            className="overflow-hidden"
          >
            <p className="max-w-[56ch] pb-5 text-ink-2">{a}</p>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  )
}

export function Faq() {
  const [open, setOpen] = useState<number | null>(0)
  return (
    <Panel className="section-pad">
      <div className="wrap grid grid-cols-1 gap-10 md:grid-cols-[1fr_1.6fr] md:gap-16">
        <div className="flex flex-col items-start gap-6">
          <ScrollHeading text="Honest answers" className="t-h1" />
          <FadeUp>
            <RouteButton to="/method" variant="ghost" size="sm">
              Read the method
            </RouteButton>
          </FadeUp>
        </div>
        <FadeUp>
          <div className="border-t border-line-strong">
            {items.map((it, i) => (
              <Item
                key={it.q}
                {...it}
                open={open === i}
                onToggle={() => setOpen(open === i ? null : i)}
              />
            ))}
          </div>
        </FadeUp>
      </div>
    </Panel>
  )
}
