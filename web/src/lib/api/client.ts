import createClient from 'openapi-fetch'
import { z } from 'zod'
import type { paths } from '@/lib/api/schema'
import { env } from '@/env'

export const apiBase = env.VITE_API_URL.replace(/\/+$/, '')

export const api = createClient<paths>({ baseUrl: apiBase })

export class ApiError extends Error {
  status: number
  /** Seconds from Retry-After, when the API sent one. */
  retryAfter: number | null
  /** The API's error code, such as MODEL_WARMING. */
  code: string | null
  constructor(
    message: string,
    status: number,
    retryAfter: number | null = null,
    code: string | null = null,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.retryAfter = retryAfter
    this.code = code
  }
}

/** Retry-After is delta-seconds or an HTTP date. Capped at an hour. */
export function parseRetryAfter(value: string | null): number | null {
  if (!value) return null
  const secs = /^\d+$/.test(value.trim())
    ? Number(value)
    : (Date.parse(value) - Date.now()) / 1000
  return Number.isFinite(secs) && secs > 0
    ? Math.min(3600, Math.ceil(secs))
    : null
}

function failure(
  message: string | null,
  res: Response,
  code: string | null = null,
): ApiError {
  const retryAfter = parseRetryAfter(res.headers.get('retry-after'))
  if (res.status === 429)
    return new ApiError(
      retryAfter
        ? `Too many requests. Try again in ${retryAfter} s.`
        : 'Too many requests. Try again shortly.',
      429,
      retryAfter,
    )
  return new ApiError(
    message ?? `The API answered with status ${res.status}.`,
    res.status,
    retryAfter,
    code,
  )
}

interface Result<TData> {
  data?: { data: TData }
  error?: unknown
  response: Response
}

const messageOf = (error: unknown): string | null => {
  if (typeof error !== 'object' || error === null || !('error' in error))
    return null
  const inner = error.error
  if (typeof inner !== 'object' || inner === null || !('message' in inner))
    return null
  return typeof inner.message === 'string' ? inner.message : null
}

const codeOf = (error: unknown): string | null => {
  if (typeof error !== 'object' || error === null || !('error' in error))
    return null
  const inner = error.error
  if (typeof inner !== 'object' || inner === null || !('code' in inner))
    return null
  return typeof inner.code === 'string' ? inner.code : null
}

/** Unwraps the { success, data } envelope or throws an ApiError with the backend's message. */
export async function unwrap<TData>(
  request: Promise<Result<TData>>,
): Promise<TData> {
  let res: Result<TData>
  try {
    res = await request
  } catch (e) {
    throw new ApiError(
      e instanceof DOMException && e.name === 'TimeoutError'
        ? 'The API took too long to answer.'
        : 'Could not reach the Underwriter API.',
      0,
    )
  }
  if (res.data) return res.data.data
  throw failure(messageOf(res.error), res.response, codeOf(res.error))
}

/** For routes the OpenAPI file does not describe: fetch, then validate the envelope data with zod. */
export async function getValidated<TSchema extends z.ZodType>(
  path: string,
  schema: TSchema,
  query?: Record<string, string | number>,
): Promise<{ data: z.infer<TSchema>; pagination: { total: number } | null }> {
  const url = new URL(path, `${apiBase}/`)
  for (const [k, v] of Object.entries(query ?? {}))
    url.searchParams.set(k, String(v))
  let res: Response
  try {
    res = await fetch(url)
  } catch {
    throw new ApiError('Could not reach the Underwriter API.', 0)
  }
  const body: unknown = await res.json().catch(() => null)
  if (!res.ok) throw failure(messageOf(body), res, codeOf(body))
  const parsed = envelope.safeParse(body)
  if (!parsed.success)
    throw new ApiError('The API answered with an unexpected shape.', res.status)
  const data = schema.safeParse(parsed.data.data)
  if (!data.success)
    throw new ApiError('The API answered with an unexpected shape.', res.status)
  return { data: data.data, pagination: parsed.data.pagination ?? null }
}

const envelope = z.object({
  data: z.unknown(),
  pagination: z.object({ total: z.number() }).optional(),
})
