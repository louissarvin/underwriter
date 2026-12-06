import { afterAll, describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { authRoutes } from './authRoutes.ts';

// DB-free paths only: validation, generic 401, rate limit, missing bearer
const app = Fastify();
app.register(authRoutes, { prefix: '/auth' });
afterAll(() => app.close());

describe('auth routes without DB', () => {
  test('nonce rejects a non-pubkey', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/nonce', payload: { walletAddress: 'abc' } });
    expect(res.statusCode).toBe(400);
  });

  test('verify returns the constant 401 for malformed bodies', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/verify', payload: { input: {}, output: {} } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toEqual({ code: 'SIWS_FAILED', message: 'Sign-in failed' });
  });

  test('me requires a bearer token', async () => {
    const res = await app.inject({ method: 'GET', url: '/auth/me' });
    expect(res.statusCode).toBe(401);
  });

  test('per-IP limit returns 429 with Retry-After', async () => {
    let last = 0;
    let retry: string | undefined;
    for (let i = 0; i < 25; i++) {
      const res = await app.inject({ method: 'POST', url: '/auth/verify', payload: {}, remoteAddress: '10.9.9.9' });
      last = res.statusCode;
      retry = res.headers['retry-after'] as string | undefined;
    }
    expect(last).toBe(429);
    expect(Number(retry)).toBeGreaterThan(0);
  });
});
