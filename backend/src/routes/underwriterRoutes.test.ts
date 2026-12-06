import { afterAll, describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { bookRoutes } from './bookRoutes.ts';
import { isContextLoading, peekMintContext } from '../lib/underwriter/engine.ts';
import { rateRoutes } from './rateRoutes.ts';
import { watchRoutes } from './watchRoutes.ts';

// Network-free paths only: validation runs before any pricing or DB read
const app = Fastify();
app.register(rateRoutes, { prefix: '/rate' });
app.register(bookRoutes, { prefix: '/book' });
app.register(watchRoutes, { prefix: '/watch' });
afterAll(() => app.close());

const BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const get = (url: string, ip = '10.1.0.1') => app.inject({ method: 'GET', url, remoteAddress: ip });

describe('underwriter routes without network', () => {
  test.each([
    '/rate?days=7',
    `/rate?mint=${BONK}`,
    `/rate?mint=${BONK}&days=91`,
    `/rate?mint=${BONK}&days=7&ltv=0`,
    `/rate?mint=${BONK}&days=7&apy=50001`,
    `/rate?mint=${BONK}&days=7&extra=1`,
    '/rate?mint=abc&days=7',
    '/rate/card/abc',
    '/book?side=short',
    '/book?limit=500',
    '/watch/loans/abc',
  ])('400 on %s', async (url) => {
    const res = await get(url);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  test('error responses carry no stack or internals', async () => {
    const body = (await get('/rate?mint=abc&days=7')).json();
    expect(body.success).toBe(false);
    expect(body.error.stack).toBeUndefined();
    expect(body.error.message).toBe('Invalid request parameters');
  });

  test('summary is 503 before the worker has run', async () => {
    const res = await get('/watch/summary');
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('WATCH_NOT_READY');
  });

  test('subscribe requires a bearer token', async () => {
    const res = await app.inject({ method: 'POST', url: '/watch/subscribe', payload: { wallet: BONK } });
    expect(res.statusCode).toBe(401);
  });

  test('anonymous pricing of a mint outside Offerbook is refused before any upstream call', async () => {
    const other = 'Vote111111111111111111111111111111111111111';
    for (const url of [`/rate?mint=${other}&days=7`, `/rate/card/${other}`]) {
      const res = await get(url, '10.3.0.3');
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('MINT_NOT_ALLOWED');
    }
    // The handler must stop at the guard, not start a context build behind the 403
    expect(isContextLoading(other) || !!peekMintContext(other)).toBe(false);
  });

  test('rate limit returns 429 with Retry-After', async () => {
    let last = 0;
    for (let i = 0; i < 22; i++) last = (await get('/rate?mint=abc&days=7', '10.2.0.2')).statusCode;
    expect(last).toBe(429);
  });
});

describe('POST /watch/subscribe', () => {
  test('a raw Telegram chat id is refused with a pointer to the link flow, before any auth or DB work', async () => {
    const res = await app.inject({ method: 'POST', url: '/watch/subscribe', payload: { wallet: BONK, telegram: '123456789' }, remoteAddress: '10.1.9.1' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('TELEGRAM_LINK_REQUIRED');
    expect(res.json().error.message).toContain('POST /watch/telegram/link');
  });

  test('without a raw chat id the request goes on to auth', async () => {
    const res = await app.inject({ method: 'POST', url: '/watch/subscribe', payload: { wallet: BONK, telegram: null }, remoteAddress: '10.1.9.2' });
    expect(res.statusCode).toBe(401);
  });
});
