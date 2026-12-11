import { cnm } from '@/utils/style'
import { config } from '@/config'
import { ExtLink } from '@/components/ui/ExtLink'

const geckoUrl = (url: string | undefined): string => {
  try {
    const u = new URL(url ?? '')
    if (u.protocol === 'https:' && u.hostname.endsWith('geckoterminal.com'))
      return u.toString()
  } catch {
    // fall through to the configured link
  }
  return config.geckoTerminalUrl
}

/** Required hackathon attribution. Pass onchain where pool or on-chain data is shown. */
export function Attribution({
  onchain = false,
  stacked = false,
  onchainUrl,
  className,
}: {
  onchain?: boolean
  /** API-supplied GeckoTerminal link; used only when it is on geckoterminal.com. */
  onchainUrl?: string
  stacked?: boolean
  className?: string
}) {
  return (
    <p
      className={cnm(
        't-meta text-ink-3',
        stacked && 'flex flex-col items-start gap-2',
        className,
      )}
    >
      <ExtLink href={config.coingeckoUrl} className="text-ink-2">
        Data provided by Coingecko
      </ExtLink>
      {onchain ? (
        <>
          {stacked ? null : <span aria-hidden> · </span>}
          <ExtLink href={geckoUrl(onchainUrl)} className="text-ink-2">
            On-chain data provided by GeckoTerminal
          </ExtLink>
        </>
      ) : null}
    </p>
  )
}
