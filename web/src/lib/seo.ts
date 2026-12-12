import { env } from '@/env'

export const siteUrl = env.VITE_SITE_URL.replace(/\/+$/, '')
export const ogImage = `${siteUrl}/og.png`

interface Meta {
  title: string
  description: string
  path: string
}

/** Title, description and social card tags with absolute URLs. */
export function siteMeta({ title, description, path }: Meta) {
  return [
    { title },
    { name: 'description', content: description },
    { property: 'og:type', content: 'website' },
    { property: 'og:site_name', content: 'Underwriter' },
    { property: 'og:title', content: title },
    { property: 'og:description', content: description },
    { property: 'og:url', content: `${siteUrl}${path}` },
    { property: 'og:image', content: ogImage },
    { property: 'og:image:width', content: '1200' },
    { property: 'og:image:height', content: '630' },
    { name: 'twitter:card', content: 'summary_large_image' },
    { name: 'twitter:title', content: title },
    { name: 'twitter:description', content: description },
    { name: 'twitter:image', content: ogImage },
  ]
}
