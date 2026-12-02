import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import Fastify from 'fastify';
import { FixtureMissingError } from '../lib/coingecko/fixtures.ts';
import { handleError, handleServerError } from './errorHandler.ts';

const app = Fastify();
app.get('/fixture', async (_req, reply) =>
  handleError(reply, 503, 'No recorded data for this request', 'FIXTURE_MISSING', new FixtureMissingError('coingecko:/onchain/secret-path?x=1'))
);
app.get('/server', async (_req, reply) => handleServerError(reply, new Error('connect ECONNREFUSED db.internal:5432')));
beforeAll(() => app.ready());
afterAll(() => app.close());

/** Only the envelope keys; no stack, details, or upstream text anywhere in the body. */
const expectClean = (body: { error: Record<string, unknown> }, raw: string): void => {
  expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  expect(raw).not.toMatch(/"stack"|"details"|\n\s+at |secret-path|db\.internal/);
};

describe('error responses never carry internals', () => {
  test('FIXTURE_MISSING has code and message only', async () => {
    const res = await app.inject({ method: 'GET', url: '/fixture' });
    expect(res.statusCode).toBe(503);
    expectClean(res.json(), res.body);
    expect(res.json().error.code).toBe('FIXTURE_MISSING');
  });

  test('server errors hide the original message', async () => {
    const res = await app.inject({ method: 'GET', url: '/server' });
    expect(res.statusCode).toBe(500);
    expectClean(res.json(), res.body);
  });

  // NODE_ENV is read at import time, so each value needs its own process
  test.each(['development', 'production', 'test'])('same under NODE_ENV=%s', (env) => {
    const probe = path.resolve(import.meta.dir, '../../test/error-leak-probe.ts');
    const r = Bun.spawnSync(['bun', probe], { env: { ...process.env, NODE_ENV: env, WORKERS_ENABLED: '0', LOG_LEVEL: 'silent' }, stderr: 'pipe' });
    expect(r.exitCode).toBe(0);
    const line = r.stdout.toString().trim().split('\n').pop() as string;
    const bodies = JSON.parse(line) as { error: Record<string, unknown> }[];
    expect(bodies.map((b) => b.error.code)).toEqual(['FIXTURE_MISSING', 'INTERNAL_ERROR']);
    for (const b of bodies) expectClean(b, JSON.stringify(b));
  }, 30_000);
});
