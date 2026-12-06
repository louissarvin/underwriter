import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { buildApp } from '../app.ts';
import { EXPLORATORY_LABEL, LENDER_RETURNS_FILE } from '../lib/underwriter/lenderReturns.ts';

// Reads reports/lender-returns.json only; no DB
const app = buildApp();
beforeAll(() => app.ready());
afterAll(() => app.close());

describe('GET /backtest/lender-returns', () => {
  test('rejects an unknown view', async () => {
    const res = await app.inject({ method: 'GET', url: '/backtest/lender-returns?view=everything' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  test.if(existsSync(LENDER_RETURNS_FILE))('summary is labelled exploratory and omits per-loan rows', async () => {
    const res = await app.inject({ method: 'GET', url: '/backtest/lender-returns' });
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d.label).toBe(EXPLORATORY_LABEL);
    expect(d.exploratory).toBe(true);
    expect(d.preRegistered).toBe(false);
    expect(d.loans).toBeUndefined();
    expect(d.reproduction.reproduced).toBe(true);
    expect(d.inputs.credits.coingeckoCreditsSpent).toBe(0);
    expect(d.headline.loans).toBe(d.counts.analysed);
  });

  test.if(existsSync(LENDER_RETURNS_FILE))('full view adds one row per analysed loan', async () => {
    const res = await app.inject({ method: 'GET', url: '/backtest/lender-returns?view=full' });
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d.loans.length).toBe(d.counts.analysed);
  });
});
