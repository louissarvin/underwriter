import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { prismaQuery } from '../lib/prisma.ts';
import { explorerUrl } from '../lib/solana/attest.ts';
import { buildCases, CASES_LABEL, CASES_SELECTION, defaultTokenLookup, isDefault, loadCaseReport, MAX_CASES, ReportMismatchError, toCase } from '../lib/underwriter/caseFiles.ts';
import { similarFor } from '../lib/underwriter/similarLoans.ts';
import { peekMintContext } from '../lib/underwriter/engine.ts';
import { EXPLORATORY_LABEL, readLenderReturns } from '../lib/underwriter/lenderReturns.ts';
import { isPubkey } from '../utils/solanaUtils.ts';
import { fileRuns, latestFileRun } from '../lib/underwriter/reportFiles.ts';
import { sendCsv, toCsv, type CsvCell } from '../utils/csv.ts';
import { handleError, handleNotFoundError } from '../utils/errorHandler.ts';

const querySchema = z.object({ mode: z.enum(['final', 'dry-run']).optional() });
const casesQuery = z.object({ limit: z.coerce.number().int().min(1).max(MAX_CASES).default(20) }).strict();
const caseParams = z.object({ pubkey: z.string().refine(isPubkey, 'invalid pubkey') });
export const SimilarQuerySchema = z
  .object({
    mint: z.string().refine(isPubkey, 'invalid mint'),
    ltv: z.coerce.number().min(0.01).max(2),
    days: z.coerce.number().gt(0).max(365),
    apy: z.coerce.number().min(0).max(5).optional(),
  })
  .strict();
const tokenLookup = defaultTokenLookup;
const lenderReturnsQuery = z.object({ view: z.enum(['summary', 'full']).optional() });

type Json = Record<string, any>;
interface RunRow {
  id: string;
  model: string;
  configHash: string;
  planHash: string | null;
  resultsHash: string | null;
  createdAt: Date;
  report: Json;
}

/** db: seeded ModelRun rows; report-file: reports/*.json (hash-checked) because the DB had none or was unreachable. */
type RunSource = 'db' | 'report-file';

const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; hit: { row: RunRow; source: RunSource } | null }>();

/** Test helper. */
export const _resetBacktestCache = (): void => cache.clear();

const logWarn = (msg: string, err: unknown): void =>
  console.warn(JSON.stringify({ level: 'warn', mod: 'backtestRoutes', msg, err: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) }));

const latestDbRun = async (mode?: 'final' | 'dry-run'): Promise<RunRow | null> => {
  const pick = (m: string) =>
    prismaQuery.modelRun.findFirst({ where: { kind: 'backtest', report: { path: ['mode'], equals: m } }, orderBy: { createdAt: 'desc' } });
  const row = mode ? await pick(mode) : ((await pick('final')) ?? (await pick('dry-run')));
  return row ? ({ ...row, report: row.report as Json } as RunRow) : null;
};

const preregDbRows = () =>
  Promise.all([
    prismaQuery.modelRun.findMany({ where: { kind: 'prereg' }, orderBy: { createdAt: 'desc' }, take: 20 }),
    prismaQuery.modelRun.findMany({ where: { kind: 'backtest', report: { path: ['mode'], equals: 'final' } }, orderBy: { createdAt: 'desc' }, take: 5 }),
  ]);

/** DB readers behind the report-file fallback; tests swap them to simulate an outage. */
export const backtestDb = { latest: latestDbRun, prereg: preregDbRows };

/** Latest backtest run; a final run wins over any dry run unless mode is given. Falls back to the report files. */
const latestRun = async (mode?: 'final' | 'dry-run'): Promise<{ row: RunRow; source: RunSource } | null> => {
  const key = mode ?? 'any';
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.hit;
  let row: RunRow | null = null;
  try {
    row = await backtestDb.latest(mode);
  } catch (err) {
    logWarn('ModelRun read failed, serving report files', err);
  }
  const file = row ? null : await latestFileRun(mode);
  const out = row ? { row, source: 'db' as const } : file ? { row: file, source: 'report-file' as const } : null;
  cache.set(key, { at: Date.now(), hit: out });
  return out;
};

const LENDER_CSV: Array<[string, (l: Json) => CsvCell]> = [
  ['loan', (l) => l.pubkey],
  ['mint', (l) => l.mint],
  ['cohort', (l) => l.cohort],
  ['liquidity_band', (l) => l.liquidityBand],
  ['created_at', (l) => l.createdAt],
  ['expired_at', (l) => l.expiredAt],
  ['outcome', (l) => l.outcome],
  ['days', (l) => l.days],
  ['principal_usd', (l) => l.principalUsd],
  ['interest_usd', (l) => l.interestUsd],
  ['offered_apy', (l) => l.offeredApy],
  ['ltv_at_open', (l) => l.ltvAtOpen],
  ['haircut', (l) => l.haircut],
  ['repay_fee_bps', (l) => l.fees?.repayFeeBps],
  ['liquidation_fee_bps', (l) => l.fees?.liquidationFeeBps],
  ['lender_fee_profile', (l) => l.fees?.lenderProfile],
  ['collateral_usd_at_expiry', (l) => l.collateralUsdAtExpiry],
  ['recovery_usd', (l) => l.recoveryUsd],
  ['pnl_usd', (l) => l.pnlUsd],
  ['realized_apy', (l) => l.realizedApy],
  ['realized_apy_capped', (l) => l.realizedApyCapped],
  ['break_even_apy', (l) => l.breakEvenApy],
  ['break_even_apy_cal', (l) => l.breakEvenApyCal],
  ['model_expected_net_apy', (l) => l.modelExpectedNetApy],
  ['pd', (l) => l.pd],
  ['pd_cal', (l) => l.pdCal],
  ['price_verdict_at_origin', (l) => l.priceVerdictAtOrigin],
];

const dollarSummary = (d: Json | undefined) => (d ? { principalUsd: d.principalUsd, predictedElUsd: d.predictedElUsd, realizedLossUsd: d.realizedLossUsd } : null);
const policySummary = (p: Json | undefined) =>
  p ? { model: p.model, random: p.random, matched: p.matched, netCi: p.netCi, offerbookPolicy: p.offerbookPolicy, declineReasons: p.declineReasons } : null;

const modelSummary = (set: Json | undefined) =>
  set?.models
    ? {
        n: set.n,
        defaults: set.defaults,
        borrowers: set.borrowers,
        defaultRate: set.defaultRate,
        models: Object.fromEntries(
          Object.entries(set.models as Json).map(([k, m]) => [
            k,
            { auc: m.auc, brier: m.brier, bss: m.bss, bssVsBaseRate: m.bssVsBaseRate, logLoss: m.logLoss, prAuc: m.prAuc, meanP: m.meanP, calibration: m.calibration },
          ])
        ),
        differences: set.differences,
        dollar: dollarSummary(set.dollar),
        dollarCal: dollarSummary(set.dollarCal),
        policy: policySummary(set.policy),
        policyCal: policySummary(set.policyCal),
      }
    : null;

const meta = (row: RunRow, source: RunSource) => ({
  source,
  mode: row.report.mode,
  label: row.report.label,
  model: row.report.model,
  configSha256: row.configHash,
  evalPlanSha256: row.planHash,
  resultsSha256: row.resultsHash,
  generatedAt: row.report.generatedAt,
  snapshot: row.report.snapshot,
});

/**
 * GET /backtest            latest report summary (aggregates only)
 * GET /backtest/full       latest full report
 * GET /backtest/reliability reliability bins per model and dollar calibration
 * GET /backtest/prereg     pre-registration hashes, attestation addresses and explorer links
 * The above accept ?mode=final|dry-run.
 * GET /backtest/lender-returns  exploratory (not pre-registered) ex-post lender returns; ?view=full adds per-loan rows
 * GET /backtest/lender-returns.csv  the per-loan rows as CSV
 * Backtest routes fall back to the hash-checked report files when the DB has no rows (source: report-file).
 * Rate limits come from the global policy (config/rateLimits.ts).
 */
export const backtestRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  const withRun = (handler: (row: RunRow, source: RunSource) => unknown) => async (request: FastifyRequest, reply: FastifyReply) => {
    const q = querySchema.safeParse(request.query);
    if (!q.success) return handleError(reply, 400, 'Invalid query', 'VALIDATION_ERROR');
    try {
      const hit = await latestRun(q.data.mode);
      if (!hit) return handleNotFoundError(reply, 'Backtest report');
      return reply.code(200).send({ success: true, error: null, data: handler(hit.row, hit.source) });
    } catch (err) {
      return handleError(reply, 503, 'Backtest reports unavailable', 'BACKTEST_UNAVAILABLE', err as Error);
    }
  };

  app.get(
    '/',
    withRun((row, source) => ({
      ...meta(row, source),
      data: row.report.data,
      rug: { universe: row.report.rug?.universe ? { mints: row.report.rug.universe.mints, events: row.report.rug.universe.events?.length ?? 0 } : null, cohortTableAtSnapshot: row.report.rug?.cohortTableAtSnapshot },
      rolling: { origins: row.report.rolling?.origins, ...modelSummary(row.report.rolling) },
      fixed: { origin: row.report.fixed?.origin, ...modelSummary(row.report.fixed) },
      hypotheses: row.report.hypotheses ?? null,
      liveModel: row.report.liveModel ?? null,
      credits: row.report.credits,
      runtimeSec: row.report.runtimeSec,
    }))
  );

  app.get('/full', withRun((row, source) => ({ ...meta(row, source), report: row.report })));

  app.get(
    '/reliability',
    withRun((row, source) => {
      const bins = (set: Json | undefined) =>
        set?.models
          ? {
              models: Object.fromEntries(Object.entries(set.models as Json).map(([k, m]) => [k, m.reliability])),
              dollar: set.dollar?.bins ?? null,
              dollarCal: set.dollarCal?.bins ?? null,
            }
          : null;
      return { ...meta(row, source), rolling: bins(row.report.rolling), fixed: bins(row.report.fixed) };
    })
  );

  // Offline report from scripts/lender-returns.ts; exploratory, separate from the attested results
  app.get('/lender-returns', async (request: FastifyRequest, reply: FastifyReply) => {
    const q = lenderReturnsQuery.safeParse(request.query);
    if (!q.success) return handleError(reply, 400, 'Invalid query (view=summary|full)', 'VALIDATION_ERROR');
    try {
      const report = await readLenderReturns();
      if (!report) return handleNotFoundError(reply, 'Lender returns report');
      const { loans: _loans, ...summary } = report as typeof report & { loans?: unknown };
      return reply.code(200).send({ success: true, error: null, data: q.data.view === 'full' ? report : summary });
    } catch (err) {
      return handleError(reply, 500, 'Lender returns report unavailable', 'REPORT_UNAVAILABLE', err as Error, { route: 'lender-returns' });
    }
  });

  app.get('/lender-returns.csv', async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      const report = await readLenderReturns();
      const loans = (report?.loans ?? null) as Json[] | null;
      if (!report || !Array.isArray(loans)) return handleNotFoundError(reply, 'Lender returns report');
      reply.header('x-report-label', EXPLORATORY_LABEL.replace(/[^\x20-\x7E]/g, ''));
      const body = toCsv(
        LENDER_CSV.map(([h]) => h),
        loans.map((l) => LENDER_CSV.map(([, f]) => f(l)))
      );
      return sendCsv(reply, `underwriter-lender-returns-${String(report.generatedAt ?? '').slice(0, 10) || 'report'}.csv`, body);
    } catch (err) {
      return handleError(reply, 500, 'Lender returns report unavailable', 'REPORT_UNAVAILABLE', err as Error, { route: 'lender-returns.csv' });
    }
  });

  // Exploratory, post hoc case files from reports/lender-returns.json (offline, hash-checked against the attested backtest)
  app.get('/cases', async (request: FastifyRequest, reply: FastifyReply) => {
    const q = casesQuery.safeParse(request.query);
    if (!q.success) return handleError(reply, 400, 'Invalid query (limit 1 to 50)', 'VALIDATION_ERROR');
    try {
      const loaded = await loadCaseReport();
      if (!loaded) return handleNotFoundError(reply, 'Lender returns report');
      return reply.code(200).send({ success: true, error: null, data: buildCases(loaded.report, loaded.source, q.data.limit, await tokenLookup()) });
    } catch (err) {
      if (err instanceof ReportMismatchError) return handleError(reply, 503, 'Case files unavailable: report does not match the attested backtest', 'REPORT_MISMATCH', err);
      return handleError(reply, 500, 'Case files unavailable', 'REPORT_UNAVAILABLE', err as Error, { route: 'cases' });
    }
  });

  // Exploratory base rate for an offer: resolved loans like it (mint, then cohort, then all; LTV +-10 pts; same term bucket)
  app.get('/similar', async (request: FastifyRequest, reply: FastifyReply) => {
    const q = SimilarQuerySchema.safeParse(request.query);
    if (!q.success) return handleError(reply, 400, 'Invalid query (mint, ltv 0.01 to 2, days up to 365, apy 0 to 5)', 'VALIDATION_ERROR');
    try {
      const r = await similarFor(q.data);
      if (!r) return handleNotFoundError(reply, 'Lender returns report');
      return reply.code(200).send({ success: true, error: null, data: r });
    } catch (err) {
      if (err instanceof ReportMismatchError) return handleError(reply, 503, 'Similar loans unavailable: report does not match the attested backtest', 'REPORT_MISMATCH', err);
      return handleError(reply, 500, 'Similar loans unavailable', 'REPORT_UNAVAILABLE', err as Error, { route: 'similar' });
    }
  });

  app.get('/cases/:pubkey', async (request: FastifyRequest, reply: FastifyReply) => {
    const p = caseParams.safeParse(request.params);
    if (!p.success) return handleError(reply, 400, 'Invalid loan address', 'VALIDATION_ERROR');
    try {
      const loaded = await loadCaseReport();
      if (!loaded) return handleNotFoundError(reply, 'Lender returns report');
      const loan = ((loaded.report.loans ?? []) as Json[]).find((l) => l.pubkey === p.data.pubkey);
      if (!loan) return handleNotFoundError(reply, 'Loan in the lender returns report');
      const c = toCase(loan, await tokenLookup());
      return reply.code(200).send({
        success: true,
        error: null,
        data: { label: CASES_LABEL, exploratory: true, preRegistered: false, selection: CASES_SELECTION, source: loaded.source, isCase: isDefault(loan) && loan.priceVerdictAtOrigin === 'underpriced', loan: c },
      });
    } catch (err) {
      if (err instanceof ReportMismatchError) return handleError(reply, 503, 'Case files unavailable: report does not match the attested backtest', 'REPORT_MISMATCH', err);
      return handleError(reply, 500, 'Case files unavailable', 'REPORT_UNAVAILABLE', err as Error, { route: 'cases/:pubkey' });
    }
  });

  app.get('/prereg', async (_request: FastifyRequest, reply: FastifyReply) => {
    try {
      type Row = Pick<RunRow, 'model' | 'configHash' | 'planHash' | 'resultsHash' | 'createdAt' | 'report'>;
      let regs: Row[] = [];
      let runs: Row[] = [];
      let source: RunSource = 'db';
      try {
        const [r, f] = await backtestDb.prereg();
        regs = r.map((x) => ({ ...x, report: x.report as Json }));
        runs = f.map((x) => ({ ...x, report: x.report as Json }));
      } catch (err) {
        logWarn('prereg ModelRun read failed, serving report files', err);
      }
      if (!regs.length) {
        const files = await fileRuns();
        regs = files.filter((r) => r.kind === 'prereg').slice(0, 20);
        runs = files.filter((r) => r.kind === 'backtest' && r.report.mode === 'final').slice(0, 5);
        source = 'report-file';
      }
      const data = {
        source,
        attestations: regs.map((r) => {
          const rep = r.report;
          return {
            phase: rep.phase,
            model: r.model,
            configSha256: r.configHash,
            evalPlanSha256: r.planHash,
            resultsSha256: r.resultsHash,
            address: rep.address,
            signature: rep.signature ?? null,
            explorer: rep.address ? explorerUrl('address', rep.address) : null,
            txExplorer: rep.signature ? explorerUrl('tx', rep.signature) : null,
            createdAt: r.createdAt,
          };
        }),
        finalRuns: runs.map((r) => ({ configSha256: r.configHash, evalPlanSha256: r.planHash, resultsSha256: r.resultsHash, createdAt: r.createdAt })),
        verify: 'Run `bun run verify:prereg` (devnet RPC only), or sha256sum backend/reports/eval-plan.json (v1) or eval-plan-v1.1.json and backend/reports/backtest-<config8>.json and compare with the attested eval_plan_sha256 and results_sha256. See backend/docs/VERIFY_PREREG.md.',
      };
      return reply.code(200).send({ success: true, error: null, data });
    } catch (err) {
      return handleError(reply, 503, 'Pre-registration index unavailable', 'PREREG_UNAVAILABLE', err as Error);
    }
  });

  done();
};
