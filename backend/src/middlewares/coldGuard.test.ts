import { afterAll, describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import jwt from 'jsonwebtoken';
import { JWT_AUDIENCE, JWT_ISSUER, JWT_SECRET } from '../config/main-config.ts';
import type { ColdDenial, ColdGuard, ColdRequest } from '../lib/coingecko/budget.ts';
import { guardCold } from './coldGuard.ts';

const seen: Array<string | null> = [];
let next: ColdDenial | null = null;
const fake: ColdGuard = {
  admit: async (r: ColdRequest) => {
    seen.push(r.userId);
    return next;
  },
  stats: () => ({ windowStart: 0, spent: 0, admitted: 0, users: 0 }),
};

const app = Fastify();
let handlerRan = 0;
app.get('/x', async (request, reply) => {
  if (await guardCold(request, reply, { key: 'k', mint: 'm', cost: 1, warmMs: 0 }, fake)) return reply;
  handlerRan++;
  return reply.send({ ok: true });
});
afterAll(() => app.close());

const sign = (opts: jwt.SignOptions) => jwt.sign({ userId: 'u1' }, JWT_SECRET, { algorithm: 'HS256', expiresIn: '5m', ...opts });
const get = (token?: string) => app.inject({ method: 'GET', url: '/x', headers: token ? { authorization: `Bearer ${token}` } : {} });

describe('guardCold', () => {
  test('passes through when admitted', async () => {
    next = null;
    expect((await get()).json<{ ok: boolean }>()).toEqual({ ok: true });
  });

  test('valid SIWS token identifies the user; wrong audience or bad signature is anonymous', async () => {
    seen.length = 0;
    await get(sign({ issuer: JWT_ISSUER, audience: JWT_AUDIENCE }));
    await get(sign({ issuer: JWT_ISSUER, audience: 'someone-else' }));
    await get(jwt.sign({ userId: 'u1' }, 'not-the-secret-not-the-secret-123', { algorithm: 'HS256', issuer: JWT_ISSUER, audience: JWT_AUDIENCE }));
    await get();
    expect(seen).toEqual(['u1', null, null, null]);
  });

  test('denials carry status, code and Retry-After', async () => {
    next = { status: 429, code: 'COLD_BUDGET_EXHAUSTED', message: 'Hourly budget for new market data is used up', retryAfterSec: 42 };
    const res = await get();
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('42');
    expect(res.json().error.code).toBe('COLD_BUDGET_EXHAUSTED');
    next = { status: 403, code: 'MINT_NOT_ALLOWED', message: 'no' };
    const ran = handlerRan;
    expect((await get()).statusCode).toBe(403);
    expect(handlerRan).toBe(ran);
  });
});
