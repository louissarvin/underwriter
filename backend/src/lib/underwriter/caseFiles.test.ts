import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../../app.ts';
import { buildCases, CASES_LABEL, loadCaseReport, ReportMismatchError, toCase } from './caseFiles.ts';
import { LENDER_RETURNS_FILE } from './lenderReturns.ts';

const src = { file: 'reports/lender-returns.json', sha256: 'x', generatedAt: null, backtestReport: { file: 'reports/b.json', sha256: 'y', verified: true } };
const loan = (pubkey: string, over: Record<string, unknown>) => ({
  pubkey, mint: 'M', createdAt: '2026-10-01T00:00:00Z', expiredAt: '2026-10-08T00:00:00Z', days: 7, principalUsd: 1000, offeredApy: 0.1, breakEvenApy: 0.2,
  breakEvenApyCal: 0.18, ltvAtOpen: 0.5, outcome: 'defaulted_claimed', pnlUsd: -100, realizedApyCapped: -100 / 1000 / (7 / 365), priceVerdictAtOrigin: 'underpriced', ...over,
});

describe('case selection', () => {
  const report = {
    loans: [
      loan('A', { pnlUsd: -50, realizedApyCapped: -50 / 1000 / (7 / 365) }),
      loan('B', { pnlUsd: -400, realizedApyCapped: -400 / 1000 / (7 / 365) }),
      // In-the-money default: whole claim shows a gain, capped is the interest-free cap
      loan('C', { pnlUsd: 300, realizedApyCapped: 0.01 }),
      loan('D', { outcome: 'repaid', pnlUsd: 2 }),
      loan('E', { priceVerdictAtOrigin: 'generous', pnlUsd: -70, realizedApyCapped: -70 / 1000 / (7 / 365) }),
      loan('F', { outcome: 'overdue_unclaimed', pnlUsd: -10, realizedApyCapped: -10 / 1000 / (7 / 365) }),
    ],
    byPriceVerdictAtOrigin: [
      { key: 'underpriced', n: 10, defaults: 4, principalUsd: 10_000, ci: { capped: { principalWeighted: { estimate: -0.2, lo: -0.5, hi: 0.1 } } } },
      { key: 'generous', n: 20, defaults: 1, principalUsd: 20_000, ci: { capped: { principalWeighted: { estimate: 0.3, lo: 0.2, hi: 0.4 } } } },
    ],
  };

  test('defaulted underpriced loans only, largest capped loss first, with both aggregates', () => {
    const r = buildCases(report, src, 20);
    expect(r.cases.map((c) => c.pubkey)).toEqual(['B', 'A', 'F', 'C']);
    expect(r.cases[0]).toMatchObject({ lossUsd: 400, pnlUsdCapped: -400, outcome: 'defaulted_claimed' });
    expect(r.cases.find((c) => c.pubkey === 'C')).toMatchObject({ pnlUsd: 300, lossUsd: 0 });
    expect(r.belowBreakEven).toMatchObject({ defaultedLoans: 4, totalLossUsd: 460 });
    expect(r.belowBreakEven.bucket).toMatchObject({ n: 10, defaults: 4, defaultRate: 0.4 });
    expect(r.belowBreakEven.bucket?.realizedApyCappedPrincipalWeighted).toEqual({ estimate: -0.2, lo: -0.5, hi: 0.1 });
    expect(r.generous).toMatchObject({ defaultedLoans: 1, totalLossUsd: 70 });
    expect(r.label).toBe(CASES_LABEL);
    expect(r.label).toContain('post hoc');
    expect(r).toMatchObject({ exploratory: true, preRegistered: false });
    expect(buildCases(report, src, 2).cases.length).toBe(2);
  });

  test('symbol resolver is used and a missing realizedApyCapped falls back to pnlUsd', () => {
    expect(toCase(loan('Z', { realizedApyCapped: undefined, pnlUsd: -5 }), () => ({ symbol: 'JUP', name: 'Jupiter' }))).toMatchObject({ symbol: 'JUP', name: 'Jupiter', pnlUsdCapped: -5, lossUsd: 5 });
    expect(toCase(loan('N', { breakEvenApy: null }))).toMatchObject({ breakEvenApy: null, noBreakEven: true });
    expect(toCase(loan('Y', {}))).toMatchObject({ noBreakEven: false });
  });
});

describe.if(existsSync(LENDER_RETURNS_FILE))('the real report', () => {
  const app = buildApp();
  let dir = '';
  beforeAll(async () => {
    await app.ready();
    dir = await mkdtemp(path.join(os.tmpdir(), 'uw-cases-'));
  });
  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('GET /backtest/cases: 20 real cases, all defaulted and underpriced at origin, hash-checked source', async () => {
    const res = await app.inject({ method: 'GET', url: '/backtest/cases' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toContain('max-age=3600');
    const d = res.json().data;
    expect(d.cases.length).toBe(20);
    expect(d.cases.every((c: { priceVerdictAtOrigin: string; outcome: string }) => c.priceVerdictAtOrigin === 'underpriced' && c.outcome !== 'repaid')).toBe(true);
    expect(d.cases[0].lossUsd).toBeGreaterThanOrEqual(d.cases[19].lossUsd);
    expect(d.belowBreakEven.defaultedLoans).toBe(77);
    expect(d.generous.defaultedLoans).toBe(131);
    expect(d.source.backtestReport.verified).toBe(true);
    expect(d.exploratory).toBe(true);
    // Every case names its token from recorded data, without the network
    expect(d.cases.every((c: { symbol: string | null }) => typeof c.symbol === 'string' && c.symbol.length > 0)).toBe(true);
    // The first call builds the recorded-token index from every fixture file: seconds, more on a loaded machine
  }, 60_000);

  test('GET /backtest/cases/:pubkey returns one loan; unknown and invalid are 404 and 400', async () => {
    const list = (await app.inject({ method: 'GET', url: '/backtest/cases?limit=1' })).json().data;
    const one = await app.inject({ method: 'GET', url: `/backtest/cases/${list.cases[0].pubkey}` });
    expect(one.json().data).toMatchObject({ isCase: true, loan: { pubkey: list.cases[0].pubkey } });
    expect((await app.inject({ method: 'GET', url: '/backtest/cases/11111111111111111111111111111111' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/backtest/cases/not-a-key' })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/backtest/cases?limit=99' })).statusCode).toBe(400);
  });

  test('a report whose backtest hash does not match, or whose backtest is missing, is refused', async () => {
    const report = JSON.parse(await readFile(LENDER_RETURNS_FILE, 'utf8'));
    const reports = path.join(dir, 'reports');
    await mkdir(reports, { recursive: true });
    const bad = path.join(reports, 'lender-returns.json');
    await writeFile(bad, JSON.stringify({ ...report, inputs: { ...report.inputs, backtestReport: { ...report.inputs.backtestReport, sha256: '0'.repeat(64) } } }));
    await expect(loadCaseReport(bad)).rejects.toBeInstanceOf(ReportMismatchError);
    await cp(path.resolve(path.dirname(LENDER_RETURNS_FILE), 'backtest-692b9df2.json'), path.join(reports, 'backtest-692b9df2.json'));
    await expect(loadCaseReport(bad)).rejects.toThrow('hash mismatch');
    const good = path.join(reports, 'lender-returns-ok.json');
    await writeFile(good, JSON.stringify(report));
    expect((await loadCaseReport(good))?.source.backtestReport.verified).toBe(true);
  });
});
