import type { ComponentProps } from 'react'
import type { Palette } from '@/components/ui/Airbrush'
import type { ApiSource } from '@/lib/xray'
import { Airbrush } from '@/components/ui/Airbrush'
import { useXrayCard } from '@/lib/xray'
import { cnm } from '@/utils/style'

export type PanelTone = 'white' | 'tint' | 'dark'

interface Props extends ComponentProps<'section'> {
  tone?: PanelTone
  /** Draws the animated airbrush behind the content. */
  air?: Palette
  /** Classes for the rounded panel itself. */
  panelClassName?: string
  /** Label and API calls for the "Show the API" view. */
  api?: { title: string; sources: Array<ApiSource> }
}

const tones: Record<PanelTone, string> = {
  white: 'bg-surface',
  tint: 'bg-tint',
  dark: 'bg-night',
}

/** Aave style frame: a rounded panel inset 24px (16 on mobile) from the viewport, stacked with 24px gaps. */
export function Panel({
  tone = 'white',
  air,
  className,
  panelClassName,
  api,
  children,
  ...rest
}: Props) {
  const x = useXrayCard(api?.title ?? '', api?.sources)
  return (
    <section
      {...rest}
      className="px-4 pb-4 first:pt-4 md:px-6 md:pb-6 md:first:pt-6"
    >
      <div
        data-theme={tone === 'dark' ? 'dark' : undefined}
        className={cnm(
          'relative isolate overflow-hidden rounded-[24px] text-ink md:rounded-[32px]',
          tones[tone],
          x.className,
          panelClassName,
        )}
      >
        {x.badge}
        {air ? <Airbrush palette={air} /> : null}
        <div className={cnm('relative', className)}>{children}</div>
      </div>
    </section>
  )
}

/** Content column: 1080px wide with 20px side padding on mobile, 48px on desktop. */
export function Wrap({ className, ...rest }: ComponentProps<'div'>) {
  return <div {...rest} className={cnm('wrap', className)} />
}
