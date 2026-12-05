import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { fileRuns, latestFileRun, SEED_FILE, sha256File } from './reportFiles.ts';
import path from 'node:path';

describe.if(existsSync(SEED_FILE))('report-file fallback', () => {
  test('latest final backtest is the hash-checked v1.1 report', async () => {
    const run = await latestFileRun();
    expect(run?.kind).toBe('backtest');
    expect(run?.report.mode).toBe('final');
    expect(run?.model).toBe('uw-v1.1');
    expect(await sha256File(path.join(path.dirname(SEED_FILE), 'backtest-692b9df2.json'))).toBe(run?.resultsHash as string);
  });

  test('dry-run mode picks a dry-run report', async () => {
    const run = await latestFileRun('dry-run');
    expect(run?.report.mode).toBe('dry-run');
  });

  test('prereg rows carry the attestation addresses', async () => {
    const regs = (await fileRuns()).filter((r) => r.kind === 'prereg');
    expect(regs.length).toBe(4);
    expect(regs.every((r) => typeof r.report.address === 'string' && typeof r.report.signature === 'string')).toBe(true);
  });
});
