import { afterAll, describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { marketRoutes } from './marketRoutes.ts';

// Serves the committed reports/price-audit.json; no upstream calls
const app = Fastify();
app.register(marketRoutes, { prefix: '/market' });
afterAll(() => app.close());

const AUDITED = '1zJX5gRnjLgmTpq5sVwkq69mNDQkCemqoasyjaPW6jm';
const get = (url: string) => app.inject({ method: 'GET', url, remoteAddress: '10.9.0.1' });

describe('GET /market/price-audit', () => {
  test('full report with summary and per-mint rows', async () => {
    const res = await get('/market/price-audit');
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d.version).toBe('uw-price-audit-v1');
    expect(d.summary.pinnedMints).toBe(d.mints.length);
    expect(d.label).toContain('Reporting-only');
  });

  test('summary view drops the per-mint rows', async () => {
    const d = (await get('/market/price-audit?view=summary')).json().data;
    expect(d.mints).toBeUndefined();
    expect(typeof d.summary.medianOfMintMedianAbsGap).toBe('number');
  });

  test('mint filter returns one row with provenance', async () => {
    const d = (await get(`/market/price-audit?mint=${AUDITED}`)).json().data;
    expect(d.mints).toHaveLength(1);
    expect(d.mints[0].provenance[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('bad input is 400, unknown mint is 404', async () => {
    expect((await get('/market/price-audit?view=raw')).statusCode).toBe(400);
    expect((await get('/market/price-audit?mint=abc')).statusCode).toBe(400);
    expect((await get('/market/price-audit?mint=So11111111111111111111111111111111111111111')).statusCode).toBe(404);
  });
});
