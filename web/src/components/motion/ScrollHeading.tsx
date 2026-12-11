import { motion, useReducedMotion, useScroll, useTransform } from 'motion/react'
import { useRef } from 'react'
import { WordReveal } from '@/components/motion/WordReveal'

interface Props {
  text: string
  as?: 'h1' | 'h2'
  className?: string
  accentWords?: number
}

/** Heading that scales 0.95 to 1 as it rises into view, with the word reveal inside. */
export function ScrollHeading({
  text,
  as = 'h2',
  className,
  accentWords,
}: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const { scrollYProgress } = useScroll({
    target: ref,
    offset: ['start end', 'start 0.8'],
  })
  const scale = useTransform(scrollYProgress, [0, 1], [0.95, 1])
  const reduce = useReducedMotion()
  return (
    <motion.div ref={ref} data-reveal style={reduce ? undefined : { scale }}>
      <WordReveal
        text={text}
        as={as}
        className={className}
        accentWords={accentWords}
      />
    </motion.div>
  )
}
