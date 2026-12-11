import { apiBase } from '@/lib/api/client'
import { siteUrl } from '@/lib/seo'

/** The read-only Solana Action the API serves for an offer. */
export const actionUrl = (offerId: string): string =>
  `${apiBase}/api/actions/offer/${encodeURIComponent(offerId)}`

/** The page link that unfurls as a Blink where /actions.json is honored. */
export const blinkLink = (offerId: string): string =>
  `${siteUrl}/offer/${encodeURIComponent(offerId)}`

/** dial.to renders any action URL, so this works before wallets know our domain. */
export const dialUrl = (offerId: string): string =>
  `https://dial.to/?action=${encodeURIComponent(`solana-action:${actionUrl(offerId)}`)}`
