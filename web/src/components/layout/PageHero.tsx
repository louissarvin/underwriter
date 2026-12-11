import type { ComponentProps, ReactNode } from 'react'
import type { PanelTone } from '@/components/layout/Panel'
import { Panel } from '@/components/layout/Panel'
import { FadeUp } from '@/components/motion/FadeUp'
import { WordReveal } from '@/components/motion/WordReveal'
import { cnm } from '@/utils/style'

interface Props {
  eyebrow?: ReactNode
  title: string
  sub?: ReactNode
  actions?: ReactNode
  /** Large visual on the right, built from real components. */
  visual?: ReactNode
  before?: ReactNode
}

/** Subpage hero panel. With a visual: text left, visual right. Without: title left, tagline right on one baseline. */
export function PageHero({
  eyebrow,
  title,
  sub,
  actions,
  visual,
  before,
}: Props) {
  return (
    <Panel air="sky" className="pb-14 pt-32 md:pb-20 md:pt-[168px]">
      <div
        className={cnm(
          'mx-auto grid max-w-[1160px] grid-cols-1 gap-10 px-5 md:px-12',
          visual
            ? 'items-center md:grid-cols-[1.05fr_1fr] md:gap-16'
            : 'items-end md:grid-cols-[1.25fr_1fr] md:gap-16',
        )}
      >
        <div className="min-w-0">
          {before}
          {eyebrow ? (
            <FadeUp>
              <div className="mb-5 flex flex-wrap items-center gap-3">
                {eyebrow}
              </div>
            </FadeUp>
          ) : null}
          <WordReveal as="h1" text={title} className="t-h1 text-ink-1" />
          {visual && sub ? (
            <FadeUp index={3}>
              <div className="t-lead mt-5 max-w-[34rem] text-ink-2">{sub}</div>
            </FadeUp>
          ) : null}
          {actions ? (
            <FadeUp index={4}>
              <div className="mt-8 flex flex-wrap gap-3">{actions}</div>
            </FadeUp>
          ) : null}
        </div>
        {visual ? (
          <FadeUp index={2} y={24} className="min-w-0">
            {visual}
          </FadeUp>
        ) : sub ? (
          <FadeUp index={2}>
            <div className="t-lead max-w-[30rem] text-ink-2 md:pb-1">{sub}</div>
          </FadeUp>
        ) : null}
      </div>
    </Panel>
  )
}

/** Content panel under a subpage hero: white cards on a tinted panel. */
export function PageBody({
  children,
  wide = false,
  tone = 'tint',
  api,
}: {
  children: ReactNode
  wide?: boolean
  tone?: PanelTone
  api?: ComponentProps<typeof Panel>['api']
}) {
  return (
    <Panel tone={tone} className="px-4 py-10 md:px-8 md:py-16" api={api}>
      <div
        className={cnm(
          'mx-auto flex min-w-0 flex-col gap-4 md:gap-6 [&>*]:min-w-0',
          wide ? 'max-w-[1280px]' : 'max-w-[1080px]',
        )}
      >
        {children}
      </div>
    </Panel>
  )
}
