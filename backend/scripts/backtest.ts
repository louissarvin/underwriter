/**
 * Point-in-time backtest. `bun scripts/backtest.ts` runs a labelled dry run (never attested).
 * `bun scripts/backtest.ts --final` refuses unless the 'pre' attestation for the current config + eval plan exists on devnet.
 */
import '../dotenv.ts';
import { prismaQuery } from '../src/lib/prisma.ts';
import { buildEvalPlan, planHash, runBacktest, type BacktestMode } from '../src/lib/underwriter/backtest.ts';
import { reportPath, verifyPreAttestation, writeCanonical } from '../src/lib/underwriter/prereg.ts';
import { configHash, MODEL_VERSION } from '../src/lib/model/config.ts';

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];

const main = async (): Promise<void> => {
  const mode: BacktestMode = process.argv.includes('--final') ? 'final' : 'dry-run';
  const cfg = configHash();
  const plan = buildEvalPlan();
  const pHash = planHash(plan);
  if (mode === 'final') {
    const att = await verifyPreAttestation(cfg, pHash);
    console.log(JSON.stringify({ level: 'info', mod: 'backtest', msg: 'pre attestation verified', address: att.address, explorer: att.explorer }));
  }

  const concurrency = Number(arg('concurrency') ?? 6);
  const { report, resultsSha256 } = await runBacktest({ mode, concurrency });
  const file = reportPath(cfg, mode);
  const written = await writeCanonical(file, report);
  if (written !== resultsSha256) throw new Error('report hash mismatch after write');

  await prismaQuery.modelRun.create({
    data: { kind: 'backtest', model: MODEL_VERSION, configHash: cfg, planHash: pHash, resultsHash: resultsSha256, report: report as object },
  });

  const r = report as Record<string, any>;
  const pick = (set: any) =>
    set && set.models
      ? {
          n: set.n,
          defaults: set.defaults,
          borrowers: set.borrowers,
          models: Object.fromEntries(
            Object.entries(set.models as Record<string, any>).map(([k, m]) => [
              k,
              { auc: [m.auc.estimate, m.auc.lo, m.auc.hi], brier: m.brier, bss: m.bss, bssVsBaseRate: m.bssVsBaseRate, logLoss: m.logLoss, meanP: m.meanP, cal: m.calibration },
            ])
          ),
        }
      : null;
  console.log(
    JSON.stringify(
      {
        mode,
        file,
        resultsSha256,
        configSha256: cfg,
        evalPlanSha256: pHash,
        data: r.data,
        rolling: pick(r.rolling),
        fixed: pick(r.fixed),
        policyRolling: r.rolling?.policy ? { model: r.rolling.policy.model, netCi: r.rolling.policy.netCi } : null,
        policyCalRolling: r.rolling?.policyCal ? { model: r.rolling.policyCal.model, netCi: r.rolling.policyCal.netCi } : null,
        hypotheses: r.hypotheses,
        liveModel: r.liveModel,
        credits: r.credits,
        runtimeSec: r.runtimeSec,
      },
      null,
      2
    )
  );
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'backtest', err: (e as Error).message, name: (e as Error).name }));
    process.exitCode = 1;
  })
  .finally(() => prismaQuery.$disconnect());
