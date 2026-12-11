import { z } from 'zod'
import raw from '@/data/published-v2-ratings.json'

const row = z.object({
  mint: z.string(),
  expiry: z.string(),
  explorer: z.string(),
})

/** Snapshot of backend/reports/published-v2-ratings.json, used only when the API list is empty. */
export const publishedRatings = z.array(row).parse(raw)
