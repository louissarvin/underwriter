import { useRouter } from '@tanstack/react-router'
import { Button, RouteButton } from '@/components/ui/Button'

interface ErrorPageProps {
  error?: Error
  reset?: () => void
}

export default function ErrorPage({ error, reset }: ErrorPageProps) {
  const router = useRouter()
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-paper px-6 text-center text-ink">
      <h1 className="t-h1">Something broke</h1>
      <p className="max-w-[48ch] text-ink-2">
        {error?.message || 'An unexpected error occurred.'}
      </p>
      <div className="flex gap-3">
        <Button onClick={() => (reset ? reset() : router.invalidate())}>
          Try again
        </Button>
        <RouteButton to="/" variant="ghost">
          Back to start
        </RouteButton>
      </div>
    </main>
  )
}
