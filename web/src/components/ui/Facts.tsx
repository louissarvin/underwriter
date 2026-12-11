import type { ReactNode } from 'react'
import type { ApiSource } from '@/lib/xray'
import { useXrayCard } from '@/lib/xray'
import { cnm } from '@/utils/style'

/** White section card used inside PageBody. */
export function Card({
  title,
  note,
  children,
  className,
  api,
}: {
  title: string
  note?: ReactNode
  children: ReactNode
  className?: string
  /** The API calls behind this card, shown while "Show the API" is on. */
  api?: Array<ApiSource>
}) {
  const x = useXrayCard(title, api)
  return (
    <section
      className={cnm(
        'relative min-w-0 rounded-3xl bg-surface p-6 md:p-8',
        x.className,
        className,
      )}
    >
      {x.badge}
      <h2 className="t-h3">{title}</h2>
      {note ? <div className="t-meta mt-1 text-ink-3">{note}</div> : null}
      <div className="mt-5">{children}</div>
    </section>
  )
}

/** Label and value pairs in a responsive grid. */
export function Rows({
  items,
  cols = 3,
}: {
  items: Array<[string, ReactNode]>
  cols?: 2 | 3 | 4
}) {
  return (
    <dl
      className={cnm(
        'grid grid-cols-2 gap-x-6 gap-y-5',
        cols === 3 && 'md:grid-cols-3',
        cols === 4 && 'md:grid-cols-4',
      )}
    >
      {items.map(([k, v]) => (
        <div key={k} className="min-w-0">
          <dt className="t-meta text-ink-3">{k}</dt>
          <dd className="num mt-0.5 text-[17px] font-medium tracking-[-0.02em]">
            {v}
          </dd>
        </div>
      ))}
    </dl>
  )
}
