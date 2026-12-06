import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { buildApp } from './app.ts';
import { actionLinks } from './routes/actionsRoutes.ts';

// DB-free paths only: nothing here reaches Postgres
const app = buildApp();
app.get('/__test/teapot', async () => {
  throw Object.assign(new Error('relation "User" does not exist at db.internal:5432'), { statusCode: 418 });
});

beforeAll(() => app.ready());
afterAll(() => app.close());

describe('app shell', () => {
  test('liveness needs no dependencies', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('ok');
  });

  test('unknown routes get the standard 404 envelope', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ success: false, error: { code: 'NOT_FOUND' }, data: null });
  });

  test('thrown client errors never echo the original message', async () => {
    const body = (await app.inject({ method: 'GET', url: '/__test/teapot' })).json();
    expect(body.error.message).toBe("I'm a Teapot");
    expect(JSON.stringify(body)).not.toContain('db.internal');
    expect(body.error.stack).toBeUndefined();
  });

  test('malformed JSON is a 400 without parser internals', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/nonce', headers: { 'content-type': 'application/json' }, payload: '{"a":' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toBe('Bad Request');
  });

  test('OpenAPI document lists the API with zod derived parameters', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toBe('3.0.3');
    expect(Object.keys(spec.paths)).toEqual(expect.arrayContaining(['/rate/', '/book/', '/offerbook/offers', '/attestations/{address}', '/health', '/ready']));
    const names = spec.paths['/rate/'].get.parameters.map((p: { name: string }) => p.name);
    expect(names).toEqual(expect.arrayContaining(['mint', 'days']));
    expect(spec.paths['/watch/subscribe'].post.security).toEqual([{ bearerAuth: [] }]);
  });

  test('docs-only schemas leave validation to the handler envelope', async () => {
    const res = await app.inject({ method: 'GET', url: '/rate?days=7', remoteAddress: '10.50.0.1' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  test('plugin rate limit answers 429 with Retry-After in the standard envelope', async () => {
    let res = await app.inject({ method: 'GET', url: '/book?side=short', remoteAddress: '10.60.0.1' });
    for (let i = 0; i < 31; i++) res = await app.inject({ method: 'GET', url: '/book?side=short', remoteAddress: '10.60.0.1' });
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.json()).toMatchObject({ success: false, error: { code: 'RATE_LIMITED' } });
  });

  test('health is exempt from rate limiting', async () => {
    let last = 0;
    for (let i = 0; i < 130; i++) last = (await app.inject({ method: 'GET', url: '/health', remoteAddress: '10.70.0.1' })).statusCode;
    expect(last).toBe(200);
  });

  test('X-Forwarded-For is ignored when no proxy is trusted', async () => {
    const res = await app.inject({ method: 'GET', url: '/nope', remoteAddress: '10.80.0.1', headers: { 'x-forwarded-for': '1.2.3.4' } });
    expect(res.statusCode).toBe(404);
    let last = 0;
    for (let i = 0; i < 32; i++) {
      last = (await app.inject({ method: 'GET', url: '/book?side=short', remoteAddress: '10.90.0.1', headers: { 'x-forwarded-for': `1.2.3.${i}` } })).statusCode;
    }
    expect(last).toBe(429);
  });
  test('Solana Actions paths allow any origin, including preflight', async () => {
    const pre = await app.inject({
      method: 'OPTIONS',
      url: '/actions.json',
      headers: { origin: 'https://dial.to', 'access-control-request-method': 'GET' },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('*');
    expect(String(pre.headers['access-control-allow-headers'])).toContain('Accept-Encoding');
    const res = await app.inject({ method: 'GET', url: '/actions.json', headers: { origin: 'https://dial.to' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.json().rules[0].pathPattern).toBe('/api/actions/offer/*');
  });
});

const OFFER = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const ACCOUNT = 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm';

const expectActionHeaders = (h: Record<string, unknown>): void => {
  expect(h['x-action-version']).toBe('2.4');
  expect(h['x-blockchain-ids']).toBe('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp');
  expect(h['access-control-allow-origin']).toBe('*');
  expect(String(h['access-control-expose-headers'])).toContain('X-Action-Version');
  expect(String(h['access-control-expose-headers'])).toContain('X-Blockchain-Ids');
};

describe('Solana Actions headers and errors', () => {
  test('actions.json carries the version and blockchain headers', async () => {
    const res = await app.inject({ method: 'GET', url: '/actions.json', remoteAddress: '10.100.0.1' });
    expect(res.statusCode).toBe(200);
    expectActionHeaders(res.headers);
  });

  test('preflight allows the X-Accept headers', async () => {
    const pre = await app.inject({
      method: 'OPTIONS',
      url: `/api/actions/offer/${OFFER}`,
      headers: { origin: 'https://dial.to', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-accept-action-version' },
    });
    expect(pre.statusCode).toBe(204);
    const allow = String(pre.headers['access-control-allow-headers']);
    expect(allow).toContain('X-Accept-Action-Version');
    expect(allow).toContain('X-Accept-Blockchain-Ids');
  });

  test('errors are ActionError bodies with the Actions headers', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/actions/offer/not-an-offer', remoteAddress: '10.100.0.2' });
    expect(res.statusCode).toBe(400);
    expect(res.json() as unknown).toEqual({ message: 'Invalid offer address' });
    expectActionHeaders(res.headers);
  });

  test('external links resolve server-side, unknown targets are refused', async () => {
    const post = (to: string, extra = '') =>
      app.inject({ method: 'POST', url: `/api/actions/offer/${OFFER}?to=${to}${extra}`, payload: { account: ACCOUNT }, remoteAddress: '10.100.0.3' });
    const analysis = await post('analysis');
    expect(analysis.statusCode).toBe(200);
    expect(analysis.json()).toMatchObject({ type: 'external-link' });
    expect(analysis.json().externalLink.endsWith(`/offer/${OFFER}`)).toBe(true);
    expectActionHeaders(analysis.headers);
    const explorer = await post('explorer', `&mint=${OFFER}`);
    expect(explorer.json().externalLink).toMatch(/^https:\/\/explorer\.solana\.com\/address\/[1-9A-HJ-NP-Za-km-z]{32,44}/);
    expect((await post('explorer')).statusCode).toBe(400);
    expect((await post('https://evil.example')).json() as unknown).toEqual({ message: 'Unknown link' });
  });

  test('a bare OPTIONS (no Origin or request method) still gets the CORS headers', async () => {
    for (const url of ['/actions.json', `/api/actions/offer/${OFFER}`]) {
      const res = await app.inject({ method: 'OPTIONS', url });
      expect(res.statusCode).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(String(res.headers['access-control-allow-methods'])).toContain('OPTIONS');
    }
  });

  test('framework errors (malformed JSON) are ActionErrors too', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/actions/offer/${OFFER}?to=analysis`,
      headers: { 'content-type': 'application/json' },
      payload: '{bad',
      remoteAddress: '10.100.0.4',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json() as unknown).toEqual({ message: 'Invalid request.' });
    expectActionHeaders(res.headers);
  });

  test('unknown Actions paths are a 404 ActionError', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/actions/nope/1', remoteAddress: '10.100.0.5' });
    expect(res.statusCode).toBe(404);
    expect(res.json() as unknown).toEqual({ message: 'Unknown action' });
    expectActionHeaders(res.headers);
  });

  test('linked action labels start with a verb and stay within five words', () => {
    for (const l of actionLinks(OFFER, OFFER)) {
      expect(l.label.split(' ').length).toBeLessThanOrEqual(5);
      expect(['Open', 'Verify', 'View']).toContain(l.label.split(' ')[0]);
    }
  });

  test('429 on an action route is an ActionError with Retry-After', async () => {
    let res = await app.inject({ method: 'GET', url: '/api/actions/offer/x', remoteAddress: '10.100.0.9' });
    for (let i = 0; i < 31; i++) res = await app.inject({ method: 'GET', url: '/api/actions/offer/x', remoteAddress: '10.100.0.9' });
    expect(res.statusCode).toBe(429);
    expect(Object.keys(res.json())).toEqual(['message']);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expectActionHeaders(res.headers);
  });
});
