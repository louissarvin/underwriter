import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { buildApp } from '../app.ts';
import { SEED_FILE, sha256File } from '../lib/underwriter/reportFiles.ts';
import { _resetBacktestCache, backtestDb } from './backtestRoutes.ts';

// The DB is made to fail, so these run without Postgres; the routes must serve the hash-checked report files
const app = buildApp();
const real = { ...backtestDb };
let dbCalls = 0;
const dbDown = (): void => {
  const fail = async (): Promise<never> => {
    dbCalls++;
    throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
  };
  backtestDb.latest = fail;
  backtestDb.prereg = fail;
};

beforeAll(() => app.ready());
afterAll(() => app.close());
afterEach(() => {
  Object.assign(backtestDb, real);
  _resetBacktestCache();
});

describe.if(existsSync(SEED_FILE))('/backtest report-file fallback over HTTP', () => {
  test('GET /backtest serves the final v1.1 report with source report-file', async () => {
    dbDown();
    _resetBacktestCache();
    const res = await app.inject({ method: 'GET', url: '/backtest' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toContain('max-age=3600');
    const d = res.json().data;
    expect(d.source).toBe('report-file');
    expect(d.mode).toBe('final');
    expect(d.model).toBe('uw-v1.1');
    expect(d.resultsSha256).toBe(await sha256File(path.join(path.dirname(SEED_FILE), 'backtest-692b9df2.json')));
    expect(dbCalls).toBeGreaterThan(0);
  });

  test('GET /backtest?mode=dry-run and /backtest/reliability fall back too', async () => {
    dbDown();
    _resetBacktestCache();
    const dry = await app.inject({ method: 'GET', url: '/backtest?mode=dry-run' });
    expect(dry.statusCode).toBe(200);
    expect(dry.json().data.mode).toBe('dry-run');
    const rel = await app.inject({ method: 'GET', url: '/backtest/reliability' });
    expect(rel.statusCode).toBe(200);
    expect(rel.json().data.source).toBe('report-file');
  });

  test('GET /backtest/prereg lists the four attestations from the seed file', async () => {
    dbDown();
    const res = await app.inject({ method: 'GET', url: '/backtest/prereg' });
    expect(res.statusCode).toBe(200);
    const d = res.json().data;
    expect(d.source).toBe('report-file');
    expect(d.attestations.length).toBe(4);
    expect(d.attestations.every((a: { address: string; explorer: string }) => a.address && a.explorer.includes(a.address))).toBe(true);
  });

  test('an invalid mode is still a 400, not a fallback', async () => {
    const res = await app.inject({ method: 'GET', url: '/backtest?mode=everything' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });
});
