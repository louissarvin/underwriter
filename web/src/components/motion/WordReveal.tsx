import { motion } from 'motion/react'
import { easeExpo, springNav } from '@/lib/motion'
import { cnm } from '@/utils/style'

interface Props {
  /** Words separated by spaces. "|" breaks a line, "{U}" places the brand mark inline. */
  text: string
  as?: 'h1' | 'h2' | 'h3' | 'p'
  className?: string
  delay?: number
  /** Number of trailing words set in the accent colour. */
  accentWords?: number
}

const viewport = { once: true, amount: 0.6 } as const

/** Word-by-word headline reveal; the plain text stays in the DOM for readers and crawlers. */
export function WordReveal({
  text,
  as = 'h2',
  className,
  delay = 0,
  accentWords = 0,
}: Props) {
  const Tag = motion[as]
  // The h1 is the LCP element: it must be visible in the server HTML, so it only moves
  const fade = as !== 'h1'
  const from = fade ? { opacity: 0 } : {}
  const to = fade ? { opacity: 1 } : {}
  const tokens = text.split(' ').flatMap((t) => {
    const parts = t.split('|')
    return parts.flatMap((p, i) => (i < parts.length - 1 ? [p, '|'] : [p]))
  })
  const real = tokens.filter((t) => t !== '|')
  const accentFrom = real.length - accentWords
  let n = -1
  return (
    <Tag className={className} style={{ perspective: 600 }}>
      {tokens.map((tok, i) => {
        if (tok === '|') return <br key={`br-${i}`} />
        n += 1
        const idx = n
        const t = { delay: delay + idx * 0.05 }
        if (tok === '{U}')
          return (
            <span key={`m-${i}`}>
              <motion.img
                data-reveal
                src="/brand/mark-3d-160.webp"
                alt=""
                width={160}
                height={160}
                className="inline-block size-[0.92em] translate-y-[0.1em] select-none align-baseline"
                initial={{ ...from, scale: 0.4, rotate: -14 }}
                whileInView={{ ...to, scale: 1, rotate: 0 }}
                viewport={viewport}
                transition={{ ...springNav, delay: t.delay + 0.15 }}
              />{' '}
            </span>
          )
        return (
          <span key={`${i}-${tok}`}>
            <motion.span
              data-reveal
              className={cnm(
                'inline-block origin-bottom',
                idx >= accentFrom && accentWords > 0 && 'text-cobalt',
              )}
              initial={{ ...from, y: '50%', rotateX: -45 }}
              whileInView={{ ...to, y: 0, rotateX: 0 }}
              viewport={viewport}
              transition={{ duration: 0.9, ease: easeExpo, delay: t.delay }}
            >
              {tok}
            </motion.span>{' '}
          </span>
        )
      })}
    </Tag>
  )
}
