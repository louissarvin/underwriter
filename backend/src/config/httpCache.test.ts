import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import Fastify from 'fastify';
import { buildApp } from '../app.ts';
import { LENDER_RETURNS_FILE } from '../lib/underwriter/lenderReturns.ts';
import { cacheControl, CACHE_POLICIES, DATA_SOURCE_HEADER, ifNoneMatchHits, policyFor, registerHttpCache, weakEtag } from './httpCache.ts';

// DB-free routes only
const app = buildApp();
beforeAll(() => app.ready());
afterAll(() => app.close());

const get = (url: string, headers: Record<string, string> = {}, ip = '10.40.0.1') => app.inject({ method: 'GET', url, headers, remoteAddress: ip });
const hasReport = existsSync(LENDER_RETURNS_FILE);

describe('policy table', () => {
  test('only GET and HEAD on listed routes are cacheable; trailing slashes from prefixed roots match', () => {
    expect(policyFor('GET', '/book/')).toBe(CACHE_POLICIES['/book']);
    expect(policyFor('HEAD', '/rate/card/:mint')).toBe(CACHE_POLICIES['/rate/card/:mint']);
    expect(policyFor('POST', '/api/actions/offer/:offerId')).toBeNull();
    expect(policyFor('GET', '/auth/me')).toBeNull();
    expect(policyFor('GET', '/watch/loans/:wallet')).toBeNull();
    expect(policyFor('GET', '/offerbook/loans/:wallet')).toBeNull();
    expect(policyFor('GET', undefined)).toBeNull();
  });

  test('reports outlive the synced book, which outlives nothing', () => {
    const book = CACHE_POLICIES['/book'];
    const report = CACHE_POLICIES['/backtest/full'];
    expect(report.maxAge).toBeGreaterThan(book.maxAge);
    expect(cacheControl(book)).toBe('public, max-age=30, stale-while-revalidate=120, stale-if-error=600');
  });

  test('If-None-Match uses weak comparison, lists and *', () => {
    const tag = weakEtag('{"a":1}');
    expect(tag.startsWith('W/"')).toBe(true);
    expect(ifNoneMatchHits(tag, tag)).toBe(true);
    expect(ifNoneMatchHits(tag.slice(2), tag)).toBe(true);
    expect(ifNoneMatchHits(`"x", ${tag}`, tag)).toBe(true);
    expect(ifNoneMatchHits('*', tag)).toBe(true);
    expect(ifNoneMatchHits('W/"other"', tag)).toBe(false);
    expect(ifNoneMatchHits(undefined, tag)).toBe(false);
  });
});

describe('cache headers on real routes', () => {
  test('Actions rules file is public with a weak ETag and keeps the Actions CORS headers', async () => {
    const res = await get('/actions.json', { origin: 'https://dial.to' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe(cacheControl(CACHE_POLICIES['/actions.json']));
    expect(String(res.headers.etag)).toMatch(/^W\/"/);
    expect(res.headers['access-control-allow-origin']).toBe('*');
  });

  test('a matching ETag answers 304 with no body, same validators and CORS', async () => {
    const first = await get('/actions.json');
    const etag = String(first.headers.etag);
    const res = await get('/actions.json', { 'if-none-match': etag, origin: 'https://dial.to' });
    expect(res.statusCode).toBe(304);
    expect(res.body).toBe('');
    expect(res.headers.etag).toBe(etag);
    expect(res.headers['cache-control']).toBe(first.headers['cache-control']);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['content-type']).toBeUndefined();
    const stale = await get('/actions.json', { 'if-none-match': 'W/"stale"' });
    expect(stale.statusCode).toBe(200);
  });

  test.if(hasReport)('immutable report is public for an hour, revalidates to 304', async () => {
    const res = await get('/backtest/lender-returns');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=3600, stale-while-revalidate=86400, stale-if-error=604800');
    const again = await get('/backtest/lender-returns', { 'if-none-match': String(res.headers.etag) });
    expect(again.statusCode).toBe(304);
  });

  test.if(hasReport)('credentials make a cacheable route no-store', async () => {
    for (const h of [{ authorization: 'Bearer x.y.z' }, { cookie: 'session=1' }] as Record<string, string>[]) {
      const res = await get('/backtest/lender-returns', h);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers.etag).toBeUndefined();
    }
  });

  test('error responses on cacheable routes are no-store, never 304', async () => {
    const bad = await get('/backtest/lender-returns?view=everything');
    expect(bad.statusCode).toBe(400);
    expect(bad.headers['cache-control']).toBe('no-store');
    expect(bad.headers.etag).toBeUndefined();
    const invalid = await get('/rate/card/abc');
    expect(invalid.statusCode).toBe(400);
    expect(invalid.headers['cache-control']).toBe('no-store');
    const offer = await get('/offer/not-a-key');
    expect(offer.statusCode).toBe(400);
    expect(offer.headers['cache-control']).toBe('no-store');
  });

  test('auth, per-wallet, probes, unknown routes and writes are no-store', async () => {
    const me = await get('/auth/me');
    expect(me.statusCode).toBe(401);
    expect(me.headers['cache-control']).toBe('no-store');
    const watch = await get('/watch/loans/abc');
    expect(watch.headers['cache-control']).toBe('no-store');
    const health = await get('/health');
    expect(health.statusCode).toBe(200);
    expect(health.headers['cache-control']).toBe('no-store');
    const missing = await get('/nope');
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['cache-control']).toBe('no-store');
    const post = await app.inject({ method: 'POST', url: '/auth/nonce', payload: {}, remoteAddress: '10.40.0.9' });
    expect(post.headers['cache-control']).toBe('no-store');
  });

  test('a handler-set header survives on an unlisted 200 (Action icon)', async () => {
    const res = await get('/api/actions/icon.svg');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=86400');
  });
});

describe('degraded responses', () => {
  const mini = Fastify();
  registerHttpCache(mini);
  mini.get('/offer/:offerId', async (req, reply) => {
    reply.header(DATA_SOURCE_HEADER, (req.query as { s?: string }).s ?? 'rpc');
    return { ok: true };
  });
  afterAll(() => mini.close());

  test('snapshot fallback is never cached; replay snapshot and live reads are', async () => {
    const fb = await mini.inject({ method: 'GET', url: '/offer/x?s=snapshot-fallback' });
    expect(fb.headers['cache-control']).toBe('no-store');
    expect(fb.headers.etag).toBeUndefined();
    const replay = await mini.inject({ method: 'GET', url: '/offer/x?s=snapshot' });
    expect(replay.headers['cache-control']).toContain('public');
    const live = await mini.inject({ method: 'GET', url: '/offer/x' });
    expect(live.headers['cache-control']).toContain('max-age=30');
  });
});
