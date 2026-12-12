const CLASS: Record<string, string> = {
  core: 'core tokens',
  launchpad: 'launchpad tokens',
  other: 'other tokens',
}
const BAND: Record<string, string> = {
  high: 'high liquidity',
  mid: 'mid liquidity',
  low: 'low liquidity',
}

/**
 * "launchpad/mid" as plain words. The first part is the token class (core: majors, pegged and tokenized assets;
 * launchpad: pump.fun and letsbonk.fun mints; other: the rest). The second is a liquidity band from 30 day median
 * daily volume: high over $1M, mid over $100K, low below.
 */
export function cohortText(id: string): string {
  const [cls, band] = id.split('/')
  const c = CLASS[cls] ?? cls
  const b = band ? BAND[band] : undefined
  return b ? `${c}, ${b}` : c
}
