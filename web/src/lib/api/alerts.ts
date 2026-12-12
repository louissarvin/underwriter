import { z } from 'zod'
import { ApiError, apiBase } from '@/lib/api/client'
import { getSession, setSession } from '@/lib/wallet/session'

const me = z.object({
  telegram: z.object({
    available: z.boolean(),
    reason: z.string().nullable(),
    botUsername: z.string().nullable(),
    linked: z.boolean(),
    linkedAt: z.string().nullable(),
  }),
  alerts: z.object({
    likelyDefault: z.object({ enabled: z.boolean() }),
    offerAlerts: z.object({ enabled: z.boolean() }),
  }),
  thresholds: z.object({
    likelyDefaultHealth: z.number(),
    likelyDefaultHours: z.number(),
    offerVerdict: z.string(),
    offerLiveGate: z.string(),
    maxMessagesPerHour: z.number(),
  }),
})
export type AlertsMe = z.infer<typeof me>

const link = z.object({
  url: z.string(),
  expiresInSec: z.number(),
})

const envelope = z.object({ data: z.unknown() })

async function authed(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<unknown> {
  const session = getSession()
  if (!session) throw new ApiError('Connect your wallet first.', 401)
  let res: Response
  try {
    res = await fetch(new URL(path, `${apiBase}/`), {
      method,
      headers: {
        authorization: `Bearer ${session.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError('Could not reach the Underwriter API.', 0)
  }
  const json: unknown = await res.json().catch(() => null)
  if (res.status === 401) {
    setSession(null)
    throw new ApiError('Your session ended. Connect your wallet again.', 401)
  }
  if (!res.ok) {
    const msg = z
      .object({ error: z.object({ message: z.string() }) })
      .safeParse(json)
    throw new ApiError(
      msg.success
        ? msg.data.error.message
        : `The API answered with ${res.status}.`,
      res.status,
    )
  }
  const parsed = envelope.safeParse(json)
  if (!parsed.success)
    throw new ApiError('The API answered with an unexpected shape.', res.status)
  return parsed.data.data
}

const shape = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
  const r = schema.safeParse(data)
  if (!r.success)
    throw new ApiError('The API answered with an unexpected shape.', 200)
  return r.data
}

export const fetchMe = async (): Promise<AlertsMe> =>
  shape(me, await authed('GET', '/watch/me'))

export const startTelegramLink = async () =>
  shape(link, await authed('POST', '/watch/telegram/link'))

export const setOfferAlerts = async (offerAlerts: boolean): Promise<void> => {
  await authed('PATCH', '/watch/me', { offerAlerts })
}

export const unlinkTelegram = async (): Promise<void> => {
  await authed('DELETE', '/watch/telegram')
}

/** Only Telegram deep links open from this page. */
export const safeTelegramUrl = (url: string): string | null => {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && u.hostname === 't.me'
      ? u.toString()
      : null
  } catch {
    return null
  }
}
