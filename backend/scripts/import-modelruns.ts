/**
 * Copies the pre-registered ModelRun rows (prereg pre/post and final backtests, uw-v1 and uw-v1.1) and their
 * AttestationRecord index rows from the scratch DB into DATABASE_URL. Source is opened read-only; inserts are
 * idempotent (by id / address), identical rows are skipped and a conflicting row aborts the run.
 *   bun scripts/import-modelruns.ts [--dry-run]     SCRATCH_DATABASE_URL defaults to the local uw_scratch_bt
 */
import '../dotenv.ts';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { prismaQuery } from '../src/lib/prisma.ts';

const SOURCE_URL = process.env.SCRATCH_DATABASE_URL || 'postgresql://macbookair@localhost:5432/uw_scratch_bt';
const REPORTS = path.resolve(import.meta.dir, '../reports');
// The attested runs: config hash -> results hash (sha256 of reports/backtest-<config8>.json)
const EXPECTED: Record<string, string> = {
  '6233811c9ecb00eb0457c50b6b72b1407e7a7a8e897c3c172cfdb808694e4f32': '73602e3720c884f725d7ede34b61973fc9307e2fa5924582cccb9f4adb2a2c50',
  '692b9df2fe47e8338e57d472ffbdddc988208d25ad2027aac9da585a3cd1d20d': '26dc78a580e3a9007bae9565d10f57652ba1fdc4619687ef2590237cd3424223',
};

interface Row {
  id: string;
  kind: string;
  model: string;
  configHash: string;
  planHash: string | null;
  resultsHash: string | null;
  report: Record<string, unknown>;
  createdAt: Date;
}

interface AttRow {
  id: string;
  cluster: string;
  schemaName: string;
  address: string;
  nonce: string;
  signature: string;
  data: Record<string, unknown>;
  createdAt: Date;
}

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
  console.log(JSON.stringify({ level: 'info', mod: 'import-modelruns', msg, ...extra }));

const sameTarget = (a: string, b: string): boolean => {
  const norm = (u: string): string => {
    const x = new URL(u);
    return `${x.hostname}:${x.port || '5432'}/${x.pathname.replace(/^\//, '')}`;
  };
  return norm(a) === norm(b);
};

const main = async (): Promise<void> => {
  const dryRun = process.argv.includes('--dry-run');
  const target = process.env.DATABASE_URL;
  if (!target) throw new Error('DATABASE_URL is not set');
  if (sameTarget(SOURCE_URL, target)) throw new Error('Source and target database are the same');

  const src = new pg.Client({ connectionString: SOURCE_URL, options: '-c default_transaction_read_only=on' });
  await src.connect();
  let rows: Row[];
  let atts: AttRow[];
  try {
    const res = await src.query<Row>(
      `SELECT id, kind, model, "configHash", "planHash", "resultsHash", report, "createdAt" FROM "ModelRun"
       WHERE "configHash" = ANY($1::text[]) AND (kind = 'prereg' OR (kind = 'backtest' AND report->>'mode' = 'final'))
       ORDER BY "createdAt"`,
      [Object.keys(EXPECTED)]
    );
    rows = res.rows;
    const addresses = rows.filter((r) => r.kind === 'prereg').map((r) => String(r.report.address));
    const a = await src.query<AttRow>(
      `SELECT id, cluster, "schemaName", address, nonce, signature, data, "createdAt" FROM "AttestationRecord"
       WHERE address = ANY($1::text[]) ORDER BY "createdAt"`,
      [addresses]
    );
    atts = a.rows;
    if (atts.length !== addresses.length) throw new Error(`expected ${addresses.length} AttestationRecord rows, found ${atts.length}`);
  } finally {
    await src.end();
  }

  // Exactly pre, final, post per config, and the final's results hash must match the report file on disk
  for (const [cfg, results] of Object.entries(EXPECTED)) {
    const mine = rows.filter((r) => r.configHash === cfg);
    const phases = mine.map((r) => (r.kind === 'backtest' ? 'final' : String(r.report.phase))).sort();
    if (phases.join(',') !== 'final,post,pre') throw new Error(`config ${cfg.slice(0, 8)}: expected pre, final, post; found ${phases.join(',') || 'none'}`);
    for (const r of mine) {
      if (r.kind === 'prereg' && r.report.phase === 'pre') continue;
      if (r.resultsHash !== results) throw new Error(`config ${cfg.slice(0, 8)}: row ${r.id} results hash ${r.resultsHash} != ${results}`);
    }
    const file = path.join(REPORTS, `backtest-${cfg.slice(0, 8)}.json`);
    const onDisk = existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
    if (onDisk !== results) throw new Error(`${file} sha256 ${onDisk ?? 'missing'} != attested ${results}`);
  }

  const phaseOf = (r: Row): string => (r.kind === 'backtest' ? 'final' : String(r.report.phase));
  let created = 0;
  let existing = 0;
  for (const r of rows) {
    const found = await prismaQuery.modelRun.findUnique({ where: { id: r.id } });
    const item = { id: r.id, config: r.configHash.slice(0, 8), phase: phaseOf(r) };
    if (found) {
      if (found.resultsHash !== r.resultsHash || found.planHash !== r.planHash || found.configHash !== r.configHash || found.kind !== r.kind) {
        throw new Error(`Target ModelRun ${r.id} exists with different data`);
      }
      existing++;
      log('ModelRun skip (identical)', item);
      continue;
    }
    log(dryRun ? 'ModelRun would create' : 'ModelRun create', item);
    if (!dryRun) {
      await prismaQuery.modelRun.upsert({
        where: { id: r.id },
        create: { id: r.id, kind: r.kind, model: r.model, configHash: r.configHash, planHash: r.planHash, resultsHash: r.resultsHash, report: r.report as object, createdAt: r.createdAt },
        update: {},
      });
    }
    created++;
  }
  let attCreated = 0;
  let attExisting = 0;
  for (const a of atts) {
    const found = await prismaQuery.attestationRecord.findUnique({ where: { address: a.address } });
    const item = { address: a.address, schema: a.schemaName, phase: String(a.data.phase), config: String(a.data.config_sha256).slice(0, 8) };
    if (found) {
      const same =
        found.cluster === a.cluster &&
        found.schemaName === a.schemaName &&
        found.nonce === a.nonce &&
        found.signature === a.signature &&
        canon(found.data) === canon(a.data);
      if (!same) throw new Error(`Target AttestationRecord ${a.address} exists with different data`);
      attExisting++;
      log('AttestationRecord skip (identical)', item);
      continue;
    }
    log(dryRun ? 'AttestationRecord would create' : 'AttestationRecord create', item);
    if (!dryRun) {
      await prismaQuery.attestationRecord.upsert({
        where: { address: a.address },
        create: { id: a.id, cluster: a.cluster, schemaName: a.schemaName, address: a.address, nonce: a.nonce, signature: a.signature, data: a.data as object, createdAt: a.createdAt },
        update: {},
      });
    }
    attCreated++;
  }
  log(dryRun ? 'dry run, nothing written' : 'done', {
    modelRuns: { rows: rows.length, created, existing },
    attestationRecords: { rows: atts.length, created: attCreated, existing: attExisting },
  });
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'import-modelruns', err: (e as Error).message }));
    process.exitCode = 1;
  })
  .finally(() => prismaQuery.$disconnect());
