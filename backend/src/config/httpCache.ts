/**
 * Cache-Control and weak ETags for public read routes (RFC 9111, RFC 5861 stale-while-revalidate / stale-if-error).
 * Only 200 GET/HEAD responses on listed routes without credentials are cacheable; everything else gets no-store,
 * so errors, auth, per-wallet and degraded (snapshot) responses are never stored.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

export interface CachePolicy {
  maxAge: number;
  staleWhileRevalidate: number;
  staleIfError: number;
}

/** Tells clients where offer data came from; the fallback value also keeps the response out of every cache. */
export const DATA_SOURCE_HEADER = 'x-data-source';
const FALLBACK = 'snapshot-fallback';

export const dataSourceValue = (s: { source: 'rpc' | 'snapshot'; fallback: boolean }): string => (s.fallback ? FALLBACK : s.source);

// Offerbook sync runs every 2 min; DB aggregates are memoised 30 s
const SYNCED: CachePolicy = { maxAge: 30, staleWhileRevalidate: 120, staleIfError: 600 };
// Engine results are cached 5 min per input bucket
const PRICED: CachePolicy = { maxAge: 60, staleWhileRevalidate: 300, staleIfError: 3_600 };
// Ratings re-read the chain; signer rotation or revocation must show within minutes
const CHAIN: CachePolicy = { maxAge: 60, staleWhileRevalidate: 300, staleIfError: 3_600 };
// An attestation account's data never changes; it can only be closed
const ATTESTATION: CachePolicy = { maxAge: 300, staleWhileRevalidate: 3_600, staleIfError: 86_400 };
// Backtest and lender-return reports are hash-pinned files, replaced only by a new model version
const REPORT: CachePolicy = { maxAge: 3_600, staleWhileRevalidate: 86_400, staleIfError: 604_800 };

/** Route pattern (as registered, no trailing slash) to policy. Unlisted routes are not cached. */
export const CACHE_POLICIES: Record<string, CachePolicy> = {
  '/book': SYNCED,
  '/book.csv': SYNCED,
  '/offer/:offerId': SYNCED,
  '/api/actions/offer/:offerId': SYNCED,
  '/actions.json': REPORT,
  '/offerbook/stats': SYNCED,
  '/offerbook/collateral': SYNCED,
  '/offerbook/collateral/:mint': SYNCED,
  '/offerbook/offers': SYNCED,
  '/offerbook/reconcile': SYNCED,
  '/offerbook/loan/:pubkey': SYNCED,
  '/rate': PRICED,
  '/rate/card/:mint': PRICED,
  '/market/token/:mint': PRICED,
  '/market/haircut/:mint': PRICED,
  '/market/live/:mint': SYNCED,
  '/market/hurdle': PRICED,
  '/market/coingecko-usage': PRICED,
  '/market/history/:mint': ATTESTATION,
  '/market/price-audit': REPORT,
  '/attestations': CHAIN,
  '/attestations/rating/:mint': CHAIN,
  '/attestations/:address': ATTESTATION,
  '/backtest': REPORT,
  '/backtest/full': REPORT,
  '/backtest/reliability': REPORT,
  '/backtest/lender-returns': REPORT,
  '/backtest/lender-returns.csv': REPORT,
  '/backtest/cases': REPORT,
  '/backtest/similar': REPORT,
  '/backtest/cases/:pubkey': REPORT,
  '/backtest/prereg': ATTESTATION,
};

const normalize = (url: string): string => (url.length > 1 ? url.replace(/\/+$/, '') : url);

export const policyFor = (method: string, routeUrl: string | undefined): CachePolicy | null =>
  (method === 'GET' || method === 'HEAD') && routeUrl ? (CACHE_POLICIES[normalize(routeUrl)] ?? null) : null;

export const cacheControl = (p: CachePolicy): string =>
  `public, max-age=${p.maxAge}, stale-while-revalidate=${p.staleWhileRevalidate}, stale-if-error=${p.staleIfError}`;

/** Shared caches must not reuse a response for credentialed requests unless told to (RFC 9111 3.5), so never offer one. */
const hasCredentials = (request: FastifyRequest): boolean => !!(request.headers.authorization || request.headers.cookie);

export const weakEtag = (payload: string | Buffer): string => `W/"${createHash('sha256').update(payload).digest('base64url').slice(0, 27)}"`;

const opaque = (tag: string): string => tag.trim().replace(/^W\//, '');

/** If-None-Match uses weak comparison (RFC 9110 13.1.2): '*' or any listed tag with the same opaque value. */
export const ifNoneMatchHits = (header: string | undefined, etag: string): boolean => {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const want = opaque(etag);
  return header.split(',').some((t) => opaque(t) === want);
};

const noStore = (reply: FastifyReply): void => {
  reply.header('cache-control', 'no-store');
};

/** Adds the onSend hook; call before routes are registered. */
export const registerHttpCache = (app: FastifyInstance): void => {
  app.addHook('onSend', async (request, reply, payload) => {
    const policy = policyFor(request.method, request.routeOptions.url);
    const degraded = reply.getHeader(DATA_SOURCE_HEADER) === FALLBACK;
    if (!policy || reply.statusCode !== 200 || hasCredentials(request) || degraded) {
      // Keep a handler's own header only on a successful unlisted response (e.g. the Action icon, docs assets)
      if (policy || reply.statusCode !== 200 || hasCredentials(request) || degraded || !reply.hasHeader('cache-control')) noStore(reply);
      return payload;
    }
    reply.header('cache-control', cacheControl(policy));
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    const etag = weakEtag(payload);
    reply.header('etag', etag);
    if (!ifNoneMatchHits(request.headers['if-none-match'], etag)) return payload;
    // 304 repeats Cache-Control and ETag (RFC 9110 15.4.5) but carries no body
    reply.code(304);
    reply.removeHeader('content-type');
    reply.removeHeader('content-length');
    return null;
  });
};
