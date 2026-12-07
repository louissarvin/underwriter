/**
 * Pre-registration, in this order:
 *   bun scripts/prereg.ts pre [--publish]    freeze reports/eval-plan.json, attest config + plan hashes (devnet)
 *   bun scripts/backtest.ts --final          refuses without the 'pre' attestation
 *   bun scripts/prereg.ts post [--publish]   attest sha256 of the final report
 *   bun scripts/prereg.ts status             hashes and on-chain state
 * Without --publish nothing is sent on chain.
 */
import '../dotenv.ts';
import { readFileSync } from 'node:fs';
import { prismaQuery } from '../src/lib/prisma.ts';
import { configHash, MODEL_VERSION } from '../src/lib/model/config.ts';
import { explorerUrl, publishPrereg, readAttestation, type PublishResult } from '../src/lib/solana/attest.ts';
import { buildEvalPlan, planHash } from '../src/lib/underwriter/backtest.ts';
import { EVAL_PLAN_PATH, fileSha256, preregAddress, reportPath, verifyPreAttestation, writeCanonical } from '../src/lib/underwriter/prereg.ts';

const out = (v: unknown): void => console.log(JSON.stringify(v, null, 2));

const record = async (phase: 'pre' | 'post', cfg: string, plan: string, results: string | null, pub: PublishResult): Promise<void> => {
  await prismaQuery.modelRun.create({
    data: {
      kind: 'prereg',
      model: MODEL_VERSION,
      configHash: cfg,
      planHash: plan,
      resultsHash: results,
      report: { phase, status: pub.status, address: pub.address, nonceSeed: pub.nonceSeed, signature: pub.signature, explorer: pub.explorer, txExplorer: pub.signature ? explorerUrl('tx', pub.signature) : null },
    },
  });
};

const pre = async (publish: boolean): Promise<void> => {
  const cfg = configHash();
  const plan = buildEvalPlan();
  if (publish && !plan.pointInTime.pinnedHistoryPools.sha256) throw new Error(`Pinned pools file ${plan.pointInTime.pinnedHistoryPools.file} is missing`);
  if (publish && JSON.stringify(plan.disclosure).includes('RUG_MODE_CHANGE')) throw new Error('Disclosure placeholder RUG_MODE_CHANGE not filled');
  const pHash = planHash(plan);
  const existing = fileSha256(EVAL_PLAN_PATH);
  const written = await writeCanonical(EVAL_PLAN_PATH, plan);
  if (written !== pHash) throw new Error('eval plan hash mismatch after write');
  const { address } = await preregAddress('pre', cfg).catch(() => ({ address: null }));
  out({ phase: 'pre', model: MODEL_VERSION, configSha256: cfg, evalPlanSha256: pHash, planFile: EVAL_PLAN_PATH, previousPlanSha256: existing, attestationAddress: address, publish });
  if (!publish) return;
  const pub = await publishPrereg({ model: MODEL_VERSION, config_sha256: cfg, eval_plan_sha256: pHash, results_sha256: '', phase: 'pre', created: new Date().toISOString() });
  await record('pre', cfg, pHash, null, pub);
  out(pub);
};

const post = async (publish: boolean): Promise<void> => {
  const cfg = configHash();
  const pHash = planHash();
  await verifyPreAttestation(cfg, pHash);
  const file = reportPath(cfg, 'final');
  const rSha = fileSha256(file);
  if (!rSha) throw new Error(`No final report at ${file}; run scripts/backtest.ts --final first`);
  const rep = JSON.parse(readFileSync(file, 'utf8')) as { mode?: string; configSha256?: string; evalPlanSha256?: string };
  if (rep.mode !== 'final' || rep.configSha256 !== cfg || rep.evalPlanSha256 !== pHash) throw new Error('final report does not match the current config and plan');
  out({ phase: 'post', configSha256: cfg, evalPlanSha256: pHash, resultsSha256: rSha, reportFile: file, publish });
  if (!publish) return;
  const pub = await publishPrereg({ model: MODEL_VERSION, config_sha256: cfg, eval_plan_sha256: pHash, results_sha256: rSha, phase: 'post', created: new Date().toISOString() });
  await record('post', cfg, pHash, rSha, pub);
  out(pub);
};

const status = async (): Promise<void> => {
  const cfg = configHash();
  const pHash = planHash();
  const phases = [];
  for (const phase of ['pre', 'post'] as const) {
    const { address } = await preregAddress(phase, cfg);
    const att = await readAttestation(address as Parameters<typeof readAttestation>[0]).catch(() => null);
    phases.push({ phase, address, exists: att !== null, data: att?.data ?? null, explorer: explorerUrl('address', address) });
  }
  out({ configSha256: cfg, evalPlanSha256: pHash, planFileSha256: fileSha256(EVAL_PLAN_PATH), finalReportSha256: fileSha256(reportPath(cfg, 'final')), phases });
};

const main = async (): Promise<void> => {
  const cmd = process.argv[2];
  const publish = process.argv.includes('--publish');
  if (cmd === 'pre') await pre(publish);
  else if (cmd === 'post') await post(publish);
  else if (cmd === 'status') await status();
  else throw new Error('usage: bun scripts/prereg.ts pre|post|status [--publish]');
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'prereg', err: (e as Error).message, name: (e as Error).name }));
    process.exitCode = 1;
  })
  .finally(() => prismaQuery.$disconnect());
