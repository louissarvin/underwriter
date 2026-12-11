import { cnm } from '@/utils/style'
import { Button } from '@/components/ui/Button'

export function Skeleton({ className }: { className?: string }) {
  // A span so it stays valid inside <p>; invalid nesting is a hydration error
  return <span aria-hidden className={cnm('skeleton block', className)} />
}

export function ErrorState({
  error,
  onRetry,
  compact = false,
  className,
}: {
  error: Error | null
  onRetry: () => void
  compact?: boolean
  className?: string
}) {
  return (
    <div
      role="alert"
      className={cnm(
        'flex flex-col items-start gap-3 rounded-3xl bg-panel text-ink',
        compact ? 'p-4' : 'gap-4 p-6 md:p-8',
        className,
      )}
    >
      <div>
        <p className={compact ? 'text-[15px] font-medium' : 't-h3'}>
          Could not load this data
        </p>
        <p className={cnm('mt-1 text-ink-2', compact && 'text-sm')}>
          {error?.message ?? 'Something went wrong.'}
        </p>
      </div>
      <Button variant="ghost" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  )
}

export function EmptyState({
  title,
  children,
  compact = false,
  className,
}: {
  title: string
  children?: React.ReactNode
  compact?: boolean
  className?: string
}) {
  return (
    <div
      className={cnm(
        'rounded-3xl bg-panel text-ink',
        compact ? 'p-4' : 'p-6 md:p-8',
        className,
      )}
    >
      <p className={compact ? 'text-[15px] font-medium' : 't-h3'}>{title}</p>
      {children ? (
        <div className={cnm('mt-1 text-ink-2', compact && 'text-sm')}>
          {children}
        </div>
      ) : null}
    </div>
  )
}
