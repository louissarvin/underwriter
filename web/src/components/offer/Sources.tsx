import { dateTime } from '@/utils/format'

interface Source {
  source: string
  endpoint: string
  sha256: string
  fetchedAt: string
}

const label: Record<string, string> = {
  coingecko: 'Coingecko',
  jupiter: 'Jupiter',
  offerbook: 'Offerbook',
}

/** Host and path only; the query string can carry long lists of mints. */
function shortEndpoint(url: string): string {
  try {
    const u = new URL(url)
    return `${u.host}${u.pathname}`
  } catch {
    return url
  }
}

/** Every external input the API used for this answer, with when it was fetched and its hash. */
export function Sources({ items }: { items: Array<Source> }) {
  if (items.length === 0) return null
  return (
    <details className="t-meta px-2 text-ink-3">
      <summary className="cursor-pointer select-none">
        Sources ({items.length})
      </summary>
      <ul className="mt-3 flex flex-col gap-3">
        {items.map((s, i) => (
          <li key={`${s.sha256}-${i}`} className="min-w-0">
            <p className="text-ink-2">
              <span className="font-medium">{label[s.source] ?? s.source}</span>
              , fetched {dateTime(s.fetchedAt)}
            </p>
            <p className="mono truncate text-[12px]" title={s.endpoint}>
              {shortEndpoint(s.endpoint)}
            </p>
            <p className="mono text-[12px]">sha256 {s.sha256.slice(0, 16)}</p>
          </li>
        ))}
      </ul>
    </details>
  )
}
