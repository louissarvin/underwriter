/**
 * Loads the attested ModelRun and AttestationRecord rows from reports/seed-records.json and the final backtest
 * reports from reports/backtest-<config8>.json. Idempotent: identical rows are skipped, a conflicting row aborts.
 *   bun scripts/seed.ts [--dry-run]
 */
import '../dotenv.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { prismaQuery } from '../src/lib/prisma.ts';
import { SeedFileSchema as SeedFile } from '../src/lib/underwriter/reportFiles.ts';

const REPORTS = path.resolve(import.meta.dir, '../reports');
/** Key-sorted JSON so jsonb round trips compare equal. */
const canon = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  return `{${Object.keys(v as object)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`)
    .join(',')}}`;
};

const log = (msg: string, extra: Record<string, unknown> = {}): void =>
  console.log(JSON.stringify({ level: 'info', mod: 'seed', msg, ...extra }));

const loadReport = (file: string, expectedSha: string): Record<string, unknown> => {
  const raw = readFileSync(path.join(REPORTS, file));
  const sha = createHash('sha256').update(raw).digest('hex');
  if (sha !== expectedSha) throw new Error(`reports/${file} sha256 ${sha} != attested ${expectedSha}`);
  return JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
};

const main = async (): Promise<void> => {
  const dryRun = process.argv.includes('--dry-run');
  const seed = SeedFile.parse(JSON.parse(readFileSync(path.join(REPORTS, 'seed-records.json'), 'utf8')));
  const stats = { modelRuns: { created: 0, existing: 0 }, attestationRecords: { created: 0, existing: 0 } };

  for (const r of seed.modelRuns) {
    const report = r.kind === 'backtest' ? loadReport(r.reportFile, r.resultsHash) : r.report;
    const row = { id: r.id, kind: r.kind, model: r.model, configHash: r.configHash, planHash: r.planHash, resultsHash: r.resultsHash, report: report as object, createdAt: new Date(r.createdAt) };
    const found = await prismaQuery.modelRun.findUnique({ where: { id: r.id } });
    // Backtest reports are pinned by resultsHash (checked against the file above); jsonb may renormalise floats
    if (found) {
      const same = found.kind === row.kind && found.configHash === row.configHash && found.planHash === row.planHash && found.resultsHash === row.resultsHash && (r.kind === 'backtest' || canon(found.report) === canon(report));
      if (!same) throw new Error(`ModelRun ${r.id} exists with different data`);
      stats.modelRuns.existing++;
      continue;
    }
    if (!dryRun) await prismaQuery.modelRun.create({ data: row });
    stats.modelRuns.created++;
  }

  for (const a of seed.attestationRecords) {
    const found = await prismaQuery.attestationRecord.findUnique({ where: { address: a.address } });
    if (found) {
      const same = found.cluster === a.cluster && found.schemaName === a.schemaName && found.nonce === a.nonce && found.signature === a.signature && canon(found.data) === canon(a.data);
      if (!same) throw new Error(`AttestationRecord ${a.address} exists with different data`);
      stats.attestationRecords.existing++;
      continue;
    }
    if (!dryRun) await prismaQuery.attestationRecord.create({ data: { ...a, data: a.data as object, createdAt: new Date(a.createdAt) } });
    stats.attestationRecords.created++;
  }

  log(dryRun ? 'dry run, nothing written' : 'done', stats);
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'seed', err: (e as Error).message }));
    process.exitCode = 1;
  })
  .finally(() => prismaQuery.$disconnect());
