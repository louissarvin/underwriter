import { ArrowUpRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { cnm } from '@/utils/style'

/** External link; callers must pass a URL they built or validated. */
export function ExtLink({
  href,
  children,
  className,
}: {
  href: string
  children: ReactNode
  className?: string
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cnm(
        'text-cobalt underline-offset-4 hover-hover:underline',
        className,
      )}
    >
      {children}
      <ArrowUpRight className="ml-1 inline size-3.5 align-[-2px]" aria-hidden />
    </a>
  )
}
