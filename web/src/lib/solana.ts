const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

export const isPubkey = (v: string): boolean => BASE58.test(v)

export type Cluster = 'devnet' | 'mainnet-beta'

/** Explorer links are built here from a validated address, never taken from API strings. */
export const explorerAddress = (
  address: string,
  cluster: string,
): string | null => {
  if (!isPubkey(address)) return null
  const base = `https://explorer.solana.com/address/${address}`
  return cluster === 'mainnet-beta' || cluster === 'mainnet'
    ? base
    : `${base}?cluster=${encodeURIComponent(cluster)}`
}

export const explorerTx = (sig: string, cluster: string): string | null => {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(sig)) return null
  const base = `https://explorer.solana.com/tx/${sig}`
  return cluster === 'mainnet-beta'
    ? base
    : `${base}?cluster=${encodeURIComponent(cluster)}`
}

/** Offerbook links: only offerbook.jup.ag over https passes. */
export const safeOfferbookUrl = (url: string | null): string | null => {
  if (!url) return null
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.hostname === 'offerbook.jup.ag'
      ? u.toString()
      : null
  } catch {
    return null
  }
}

export const shortAddr = (a: string, n = 4): string =>
  a.length > n * 2 + 1 ? `${a.slice(0, n)}…${a.slice(-n)}` : a

/** API-provided explorer links pass only for https explorer.solana.com. */
export const safeExplorerUrl = (
  url: string | null | undefined,
): string | null => {
  if (!url) return null
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.hostname === 'explorer.solana.com'
      ? u.toString()
      : null
  } catch {
    return null
  }
}
