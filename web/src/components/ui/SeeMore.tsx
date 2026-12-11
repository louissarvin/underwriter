import { Link } from '@tanstack/react-router'
import { ArrowUpRight } from 'lucide-react'
import type { LinkProps } from '@tanstack/react-router'

export function SeeMore({ to, hash }: Pick<LinkProps, 'to' | 'hash'>) {
  return (
    <Link
      to={to}
      hash={hash}
      className="inline-flex h-9 items-center gap-1.5 rounded-full bg-line px-4 text-sm font-medium text-ink-2 transition-[transform,background-color,color] duration-[400ms] ease-out-quint hover-hover:bg-cobalt-soft hover-hover:text-cobalt active:scale-[0.985]"
    >
      See more
      <ArrowUpRight className="size-3.5" aria-hidden />
    </Link>
  )
}
