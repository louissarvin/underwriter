import { motion } from 'motion/react'
import type { ReactNode } from 'react'
import { easeQuint } from '@/lib/motion'

interface Props {
  children: ReactNode
  index?: number
  y?: number
  className?: string
}

/** Fade up once in view. Pass index to stack siblings 80ms apart. */
export function FadeUp({ children, index = 0, y = 12, className }: Props) {
  return (
    <motion.div
      data-reveal
      className={className}
      initial={{ opacity: 0, y }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.2 }}
      transition={{ duration: 0.35, ease: easeQuint, delay: index * 0.08 }}
    >
      {children}
    </motion.div>
  )
}
