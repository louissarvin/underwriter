import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiError } from '@/lib/api/client'
import { isWarming, retryDelay, retryWhenWarming } from '@/lib/api/retry'

/** Client errors (404, 429) will not change on a retry; only network and 5xx failures do. The warming model gets a few spaced retries. */
const retry = (failures: number, error: Error) =>
  isWarming(error)
    ? retryWhenWarming(failures, error)
    : failures < 2 &&
      !(error instanceof ApiError && error.status >= 400 && error.status < 500)

export function getContext() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry, retryDelay, refetchOnWindowFocus: false },
    },
  })
  return {
    queryClient,
  }
}

export function Provider({
  children,
  queryClient,
}: {
  children: React.ReactNode
  queryClient: QueryClient
}) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}
