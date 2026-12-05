import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { applyCalibration } from '../model/calibration.ts';
import { configHash } from '../model/config.ts';
import { calibratedPd, parseLiveModel, REPORTS_DIR, type LiveModel } from './liveModel.ts';

const dry = JSON.parse(readFileSync(path.join(REPORTS_DIR, 'backtest-6233811c.dryrun.json'), 'utf8')) as Record<string, unknown>;
const ref = { kind: 'file' as const, ref: 'reports/backtest-6233811c.dryrun.json' };
const matches = dry.configSha256 === configHash();

describe('parseLiveModel', () => {
  test('dry runs are rejected unless explicitly allowed', () => {
    const r = parseLiveModel(dry, ref);
    expect(typeof r).toBe('string');
    expect(r as string).toContain('not final');
  });

  test.if(matches)('dry run parses when allowed and the config hash matches', () => {
    const m = parseLiveModel(dry, ref, { allowDryRun: true }) as LiveModel;
    expect(m.calibrated).toBe(true);
    expect(m.behaviourSource).toBe('backtest-liveModel');
    expect(m.coef).toHaveLength(6);
    expect(m.source?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a final report fitted under another config is rejected', () => {
    const r = parseLiveModel({ ...dry, mode: 'final', configSha256: '0'.repeat(64) }, ref);
    expect(r as string).toContain('fitted under config');
  });

  test.if(matches)('a final report under this config is accepted', () => {
    expect((parseLiveModel({ ...dry, mode: 'final' }, ref) as LiveModel).calibrated).toBe(true);
  });

  test('malformed liveModel is rejected', () => {
    const lm = dry.liveModel as Record<string, unknown>;
    expect(typeof parseLiveModel({ ...dry, mode: 'final', liveModel: { ...lm, behaviour: { x0: 1 } } }, ref)).toBe('string');
    const cal = lm.calibration as Record<string, unknown>;
    expect(typeof parseLiveModel({ ...dry, mode: 'final', liveModel: { ...lm, calibration: { ...cal, coef: [1, 2] } } }, ref)).toBe('string');
  });
});

describe('calibratedPd', () => {
  test.if(matches)('matches applyCalibration and needs a liquidity band', () => {
    const m = parseLiveModel(dry, ref, { allowDryRun: true }) as LiveModel;
    const x = { pd: 0.05, principalUsd: 1000, days: 7, liquidityBand: 'mid' as const };
    expect(calibratedPd(m, x)).toBeCloseTo(applyCalibration(m.coef as number[], x), 12);
    expect(calibratedPd(m, { ...x, liquidityBand: null })).toBeNull();
  });

  test('uncalibrated model gives null', () => {
    const m = { calibrated: false, coef: null } as unknown as LiveModel;
    expect(calibratedPd(m, { pd: 0.05, principalUsd: 1000, days: 7, liquidityBand: 'high' })).toBeNull();
  });
});

describe('final uw-v1.1 report', () => {
  const file = path.join(REPORTS_DIR, 'backtest-692b9df2.json');
  const final = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  test.if(final.configSha256 === configHash())('loads calibrated from the final report file', () => {
    const m = parseLiveModel(final, { kind: 'file', ref: 'reports/backtest-692b9df2.json' }) as LiveModel;
    expect(m.calibrated).toBe(true);
    expect(m.source?.mode).toBe('final');
    expect(m.coef).toHaveLength(6);
  });
});
