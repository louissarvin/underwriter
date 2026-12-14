import { z } from 'zod'
import { apiBase } from '@/lib/api/client'
import { siteUrl } from '@/lib/seo'

/** The read-only Solana Action the API serves for an offer. */
export const actionUrl = (offerId: string): string =>
  `${apiBase}/api/actions/offer/${encodeURIComponent(offerId)}`

/** The page link that unfurls as a Blink where /actions.json is honored. */
export const blinkLink = (offerId: string): string =>
  `${siteUrl}/offer/${encodeURIComponent(offerId)}`

/** Our own Blink preview: dial.to, the usual public viewer, is offline. */
export const blinkPreviewUrl = (offerId: string): string =>
  `${siteUrl}/blink/${encodeURIComponent(offerId)}`

// Solana Actions spec 2.4: ActionGetResponse and the external-link PostResponse our API returns
const linkedAction = z.object({
  type: z.string(),
  href: z.string(),
  label: z.string(),
})
export const actionGetSchema = z.object({
  type: z.literal('action'),
  icon: z.string(),
  title: z.string(),
  description: z.string(),
  label: z.string(),
  disabled: z.boolean().optional(),
  error: z.object({ message: z.string() }).optional(),
  links: z.object({ actions: z.array(linkedAction) }).optional(),
})
export type ActionGet = z.infer<typeof actionGetSchema>

const postSchema = z.object({
  type: z.literal('external-link'),
  externalLink: z.string(),
  message: z.string().optional(),
})

const actionHeaders = { 'X-Accept-Action-Version': '2.4', 'X-Accept-Blockchain-Ids': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }

export async function fetchAction(offerId: string): Promise<ActionGet> {
  const res = await fetch(actionUrl(offerId), { headers: actionHeaders })
  const body: unknown = await res.json().catch(() => null)
  const parsed = actionGetSchema.safeParse(body)
  if (!parsed.success) throw new Error('The Action answered in an unexpected shape.')
  return parsed.data
}

const LINK_HOSTS = ['offerbook.jup.ag', 'explorer.solana.com', new URL(siteUrl).hostname]

/** Only https links to hosts the Action is known to return; anything else is refused. */
export const safeActionLink = (raw: string): string | null => {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && LINK_HOSTS.includes(u.hostname) ? u.toString() : null
  } catch {
    return null
  }
}

/** Runs one button the way a Blink client does: POST the signed-in account, get back an external link. */
export async function runAction(href: string, account: string): Promise<{ url: string; message: string | null }> {
  const target = new URL(href, `${apiBase}/`)
  if (target.origin !== new URL(apiBase).origin) throw new Error('That action points outside the Underwriter API.')
  const res = await fetch(target, {
    method: 'POST',
    headers: { ...actionHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ account }),
  })
  const body: unknown = await res.json().catch(() => null)
  const parsed = postSchema.safeParse(body)
  const url = parsed.success ? safeActionLink(parsed.data.externalLink) : null
  if (!url) throw new Error('The Action did not return a link we can open.')
  return { url, message: parsed.data?.message ?? null }
}
