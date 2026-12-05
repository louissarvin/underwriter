/**
 * File-backed copies of the attested ModelRun rows: reports/seed-records.json plus the hash-pinned backtest reports.
 * Used by scripts/seed.ts and as the /backtest fallback when the DB has no rows.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

export const REPORTS_DIR = path.resolve(import.meta.dir, '../../../reports');
export const SEED_FILE = path.join(REPORTS_DIR, 'seed-records.json');

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const runBase = {
  id: z.string().min(1),
  model: z.string().min(1),
  configHash: hex64,
  planHash: hex64.nullable(),
  createdAt: z.iso.datetime(),
};

export const SeedFileSchema = z.object({
  modelRuns: z.array(
    z.discriminatedUnion('kind', [
      z.object({ ...runBase, kind: z.literal('prereg'), resultsHash: hex64.nullable(), report: z.record(z.string(), z.unknown()) }),
      z.object({ ...runBase, kind: z.literal('backtest'), resultsHash: hex64, reportFile: z.string().regex(/^backtest-[0-9a-f]{8}\.json$/) }),
    ])
  ),
  attestationRecords: z.array(
    z.object({
      id: z.string().min(1),
      cluster: z.enum(['devnet', 'mainnet']),
      schemaName: z.string().min(1),
      address: z.string().min(32).max(44),
      nonce: z.string().min(1),
      signature: z.string().min(1),
      data: z.record(z.string(), z.unknown()),
      createdAt: z.iso.datetime(),
    })
  ),
});
export type SeedFile = z.infer<typeof SeedFileSchema>;

type Json = Record<string, any>;

/** Same shape as a ModelRun row, so routes can serve either source. */
export interface FileRun {
  id: string;
  kind: 'backtest' | 'prereg';
  model: string;
  configHash: string;
  planHash: string | null;
  resultsHash: string | null;
  createdAt: Date;
  report: Json;
}

export const sha256File = async (file: string): Promise<string> => createHash('sha256').update(await readFile(file)).digest('hex');

export const readSeedFile = async (file = SEED_FILE): Promise<SeedFile> => SeedFileSchema.parse(JSON.parse(await readFile(file, 'utf8')));

const warn = (msg: string, extra: Record<string, unknown>): void => console.warn(JSON.stringify({ level: 'warn', mod: 'reportFiles', msg, ...extra }));

/** Attested backtests (sha256 checked against resultsHash) plus unattested dry runs; mismatched files are skipped. */
const loadRuns = async (dir: string): Promise<FileRun[]> => {
  const seed = await readSeedFile(path.join(dir, 'seed-records.json'));
  const runs: FileRun[] = [];
  for (const r of seed.modelRuns) {
    if (r.kind === 'prereg') {
      runs.push({ id: r.id, kind: 'prereg', model: r.model, configHash: r.configHash, planHash: r.planHash, resultsHash: r.resultsHash, createdAt: new Date(r.createdAt), report: r.report });
      continue;
    }
    const file = path.join(dir, r.reportFile);
    const raw = await readFile(file).catch(() => null);
    if (!raw) {
      warn('attested report file missing', { file: r.reportFile });
      continue;
    }
    const sha = createHash('sha256').update(raw).digest('hex');
    if (sha !== r.resultsHash) {
      warn('report file hash differs from the attested resultsHash, skipped', { file: r.reportFile });
      continue;
    }
    runs.push({ id: r.id, kind: 'backtest', model: r.model, configHash: r.configHash, planHash: r.planHash, resultsHash: r.resultsHash, createdAt: new Date(r.createdAt), report: JSON.parse(raw.toString('utf8')) });
  }
  const dry = (await readdir(dir).catch(() => [] as string[])).filter((n) => /^backtest-[0-9a-f]{8}\.dryrun\.json$/.test(n));
  for (const n of dry) {
    try {
      const raw = await readFile(path.join(dir, n));
      const report = JSON.parse(raw.toString('utf8')) as Json;
      if (report.mode !== 'dry-run') continue;
      runs.push({
        id: `file:${n}`,
        kind: 'backtest',
        model: String(report.model ?? 'unknown'),
        configHash: String(report.configSha256 ?? ''),
        planHash: typeof report.evalPlanSha256 === 'string' ? report.evalPlanSha256 : null,
        resultsHash: createHash('sha256').update(raw).digest('hex'),
        createdAt: new Date(report.generatedAt ?? 0),
        report,
      });
    } catch {
      warn('dry run report unreadable, skipped', { file: n });
    }
  }
  return runs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
};

let memo: { dir: string; runs: Promise<FileRun[]> } | null = null;

/** Report files never change at runtime, so they are read once per process. */
export const fileRuns = (dir = REPORTS_DIR): Promise<FileRun[]> => {
  if (!memo || memo.dir !== dir) {
    const runs = loadRuns(dir);
    memo = { dir, runs };
    runs.catch(() => {
      if (memo?.runs === runs) memo = null;
    });
  }
  return memo.runs;
};

/** Latest backtest from files; a final run wins over any dry run unless mode is given. */
export const latestFileRun = async (mode?: 'final' | 'dry-run', dir = REPORTS_DIR): Promise<FileRun | null> => {
  const backtests = (await fileRuns(dir)).filter((r) => r.kind === 'backtest');
  const pick = (m: string) => backtests.find((r) => r.report.mode === m) ?? null;
  return mode ? pick(mode) : (pick('final') ?? pick('dry-run'));
};
