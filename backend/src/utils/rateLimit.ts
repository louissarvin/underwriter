import { isIPv6 } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';

interface Bucket {
  count: number;
  resetAt: number;
}

const MAX_KEYS = 50_000;
const SWEEP_EVERY_MS = 1_000;

/** IPv6 clients usually own a whole /64, so key on it; IPv4 and IPv4-mapped addresses stay as is. */
export const clientKey = (ip: string): string => {
  if (!isIPv6(ip) || ip.includes('.')) return ip;
  const [head, tail = ''] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const full = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  return `${full.slice(0, 4).map((x) => parseInt(x || '0', 16).toString(16)).join(':')}::/64`;
};

/**
 * Fixed-window in-memory limiter keyed by IP. Single-process only; use a shared store when scaling out.
 * request.ip is the socket address unless Fastify trustProxy is enabled behind a proxy.
 */
export const createRateLimiter = (limit: number, windowMs: number, now: () => number = Date.now) => {
  const buckets = new Map<string, Bucket>();
  let lastSweep = 0;

  // Throttled so a full map of live keys cannot turn every request into an O(n) walk
  const sweep = (t: number): void => {
    if (t - lastSweep < SWEEP_EVERY_MS) return;
    lastSweep = t;
    for (const [k, b] of buckets) if (b.resetAt <= t) buckets.delete(k);
  };

  /** Returns seconds to wait when the key is over the limit, else 0. */
  const hit = (key: string): number => {
    const t = now();
    if (buckets.size >= MAX_KEYS) sweep(t);
    const b = buckets.get(key);
    if (!b || b.resetAt <= t) {
      buckets.set(key, { count: 1, resetAt: t + windowMs });
      return 0;
    }
    b.count += 1;
    return b.count > limit ? Math.ceil((b.resetAt - t) / 1000) : 0;
  };

  const preHandler = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
    const retryAfter = hit(`${request.routeOptions.url ?? request.url}|${clientKey(request.ip)}`);
    if (retryAfter > 0) {
      reply.header('Retry-After', String(retryAfter));
      return reply.code(429).send({
        success: false,
        error: { code: 'RATE_LIMITED', message: 'Too many requests' },
        data: null,
        timestamp: new Date().toISOString(),
      });
    }
  };

  return { hit, preHandler, size: (): number => buckets.size };
};
