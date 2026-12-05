import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { canonicalJson, sha256Hex } from '../coingecko/cache.ts';
import { DEFAULT_BEHAVIOUR, type BehaviourParams } from '../model/behaviour.ts';
import { applyCalibration, type LiquidityBand } from '../model/calibration.ts';
import { configHash, MODEL_CONFIG } from '../model/config.ts';
import { prismaQuery } from '../prisma.ts';

export const REPORTS_DIR = path.resolve(import.meta.dir, '../../../reports');
const TTL_MS = 10 * 60_000;

const Finite = z.number().refine(Number.isFinite, 'finite');
const Behaviour = z.object({
  x0: Finite,
  s: Finite.refine((v) => v > 0),
  e: Finite.refine((v) => v >= 0 && v < 1),
  qBase: Finite.refine((v) => v > 0 && v < 1),
  qSmallLogOdds: Finite,
  qShortLogOdds: Finite,
  smallUsd: Finite.refine((v) => v > 0),
  shortDays: Finite.refine((v) => v >= 0),
});
const LiveModelSchema = z.object({
  origin: z.string(),
  behaviour: Behaviour,
  calibration: z.object({ coef: z.array(Finite).min(1), featureNames: z.array(z.string()), converged: z.boolean(), n: z.number(), nDefaults: z.number() }),
  calibrationConfig: z.object({ features: z.array(z.string()), l2: z.number(), pdClip: z.tuple([z.number(), z.number()]), shortTermDays: z.number() }),
});
const ReportSchema = z.object({ mode: z.string(), configSha256: z.string(), liveModel: LiveModelSchema });

export type LiveModelSource = { kind: 'db' | 'file'; ref: string; mode: string; configSha256: string; origin: string; sha256: string };

export interface LiveModel {
  /** True when a final backtest's refit behaviour and calibration coefficients are in use. */
  calibrated: boolean;
  behaviour: BehaviourParams;
  behaviourSource: 'backtest-liveModel' | 'default-config';
  coef: number[] | null;
  source: LiveModelSource | null;
  reason: string | null;
  label: string;
}

const DEFAULT_MODEL = (reason: string): LiveModel => ({
  calibrated: false,
  behaviour: DEFAULT_BEHAVIOUR,
  behaviourSource: 'default-config',
  coef: null,
  source: null,
  reason,
  label: 'Uncalibrated: default behaviour parameters from the model config, no calibration layer',
});

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Validates a report and returns its live model, or a reason it cannot be used with the running config. */
export const parseLiveModel = (report: unknown, ref: { kind: 'db' | 'file'; ref: string }, opts: { allowDryRun?: boolean } = {}): LiveModel | string => {
  const p = ReportSchema.safeParse(report);
  if (!p.success) return `${ref.ref}: no valid liveModel`;
  const r = p.data;
  if (r.mode !== 'final' && !(opts.allowDryRun && r.mode === 'dry-run')) return `${ref.ref}: mode ${r.mode} is not final`;
  if (r.configSha256 !== configHash()) return `${ref.ref}: fitted under config ${r.configSha256.slice(0, 12)}, running ${configHash().slice(0, 12)}`;
  const lm = r.liveModel;
  const cfg = MODEL_CONFIG.calibration;
  if (!sameList(lm.calibrationConfig.features, cfg.features) || !sameList(lm.calibration.featureNames, cfg.features)) return `${ref.ref}: calibration features differ from config`;
  if (lm.calibration.coef.length !== cfg.features.length + 1) return `${ref.ref}: coef length mismatch`;
  if (!lm.calibration.converged) return `${ref.ref}: calibration did not converge`;
  return {
    calibrated: true,
    behaviour: { ...lm.behaviour },
    behaviourSource: 'backtest-liveModel',
    coef: [...lm.calibration.coef],
    source: { ...ref, mode: r.mode, configSha256: r.configSha256, origin: lm.origin, sha256: sha256Hex(canonicalJson(lm)) },
    reason: null,
    label: `Calibrated: behaviour refit and logistic calibration from the ${r.mode} backtest at ${lm.origin} (n=${lm.calibration.n}, ${lm.calibration.nDefaults} defaults)`,
  };
};

const fromDb = async (opts: { allowDryRun?: boolean }): Promise<LiveModel | string> => {
  const modes = opts.allowDryRun ? ['final', 'dry-run'] : ['final'];
  for (const mode of modes) {
    const row = await prismaQuery.modelRun.findFirst({ where: { kind: 'backtest', report: { path: ['mode'], equals: mode } }, orderBy: { createdAt: 'desc' } });
    if (row) return parseLiveModel(row.report, { kind: 'db', ref: `ModelRun ${row.id}` }, opts);
  }
  return 'no backtest ModelRun';
};

const fromFiles = async (opts: { allowDryRun?: boolean }): Promise<LiveModel | string> => {
  const names = (await readdir(REPORTS_DIR).catch(() => [] as string[])).filter((n) => /^backtest-[0-9a-f]{8,64}(\.dryrun)?\.json$/.test(n));
  const reasons: string[] = [];
  for (const n of names.sort((a, b) => Number(a.includes('.dryrun')) - Number(b.includes('.dryrun')))) {
    if (n.includes('.dryrun') && !opts.allowDryRun) continue;
    try {
      const r = parseLiveModel(JSON.parse(await readFile(path.join(REPORTS_DIR, n), 'utf8')), { kind: 'file', ref: `reports/${n}` }, opts);
      if (typeof r !== 'string') return r;
      reasons.push(r);
    } catch {
      reasons.push(`reports/${n}: unreadable`);
    }
  }
  return reasons.join('; ') || 'no final backtest report file';
};

let cache: { at: number; key: string; model: LiveModel } | null = null;

/** Live behaviour + calibration from the latest final backtest (reports/ file, then DB); default behaviour when none fits this config. */
export const loadLiveModel = async (opts: { allowDryRun?: boolean } = {}): Promise<LiveModel> => {
  const key = opts.allowDryRun ? 'dry' : 'final';
  if (cache && cache.key === key && Date.now() - cache.at < TTL_MS) return cache.model;
  let model: LiveModel;
  try {
    // The report file is the byte-exact artifact behind the attested hashes; jsonb round-trips float digits
    const file = await fromFiles(opts);
    const db = typeof file === 'string' ? await fromDb(opts).catch((err) => `db: ${err instanceof Error ? err.message.slice(0, 80) : 'error'}`) : file;
    model = typeof db !== 'string' ? db : DEFAULT_MODEL(`${file}; ${db}`);
  } catch (err) {
    model = DEFAULT_MODEL(err instanceof Error ? err.message.slice(0, 120) : 'load failed');
  }
  cache = { at: Date.now(), key, model };
  return model;
};

export const _resetLiveModel = (): void => {
  cache = null;
};

/** Calibrated PD, or null when uncalibrated or the liquidity band is unknown. */
export const calibratedPd = (m: LiveModel, x: { pd: number; principalUsd: number; days: number; liquidityBand?: LiquidityBand | null }): number | null => {
  if (!m.calibrated || !m.coef || !x.liquidityBand) return null;
  return applyCalibration(m.coef, { pd: x.pd, principalUsd: x.principalUsd, days: x.days, liquidityBand: x.liquidityBand });
};
