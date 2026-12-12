import { ApiError } from '@/lib/api/client'

export const isWarming = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.code === 'MODEL_WARMING'

export const WARMING_TRIES = 4
const WARMING_DEFAULT_SEC = 15

/** For queries that must not retry on ordinary failures: only a warming model is worth waiting out. */
export const retryWhenWarming = (failures: number, error: Error): boolean =>
  isWarming(error) && failures < WARMING_TRIES

/** A warming model says when to come back; other failures use the default backoff. */
export const retryDelay = (failures: number, error: Error): number =>
  isWarming(error)
    ? Math.min(60, Math.max(2, error.retryAfter ?? WARMING_DEFAULT_SEC)) * 1000
    : Math.min(1000 * 2 ** failures, 30_000)
