/**
 * Independent pre-registration check that needs only a devnet RPC: no database, no API, no keys.
 *   bun run verify:prereg            (SAS_RPC_URL from the shell env, else public devnet)
 * Recomputes the plan, report, config and pinned code hashes, reads the pre and post attestations on devnet with
 * their creation signatures and block times, and asserts pre < report generatedAt < post. Exit code 1 on any FAIL.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { address, createSolanaRpc, fetchEncodedAccount, getAddressDecoder, type Address } from '@solana/kit';
import {
  SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS,
  decodeAttestation,
  deserializeAttestationData,
  fetchMaybeCredential,
  fetchSchema,
  findAttestationPda,
  findCredentialPda,
  findSchemaPda,
} from '@solana/attestation';

const ROOT = path.resolve(import.meta.dir, '..');
const REPORTS = path.join(ROOT, 'reports');
const RPC_URL = process.env.SAS_RPC_URL || 'https://api.devnet.solana.com';

// Public trust anchors (docs/ONCHAIN_RATINGS.md section 2)
const AUTHORITY = address('DhSgXdcf5DtVVquuMPEZkXmDbfPUJfWckLQEHq9SkyTq');
const CREDENTIAL_NAME = 'underwriter';
const PREREG_SCHEMA = { name: 'uw-model-prereg-v1', version: 1 };

interface Version {
  label: string;
  role: string;
  plan: string;
  report: string;
  /** Root the plan's codeSha256 paths are relative to. */
  codeRoot: string;
  /** Module exporting configHash() for this version's model config. */
  configModule: string;
}

const VERSIONS: Version[] = [
  {
    label: 'uw-v1',
    role: 'primary pre-registration',
    plan: 'eval-plan.json',
    report: 'backtest-6233811c.json',
    codeRoot: path.join(REPORTS, 'code-v1'),
    configModule: path.join(REPORTS, 'code-v1/src/lib/model/config.ts'),
  },
  {
    label: 'uw-v1.1',
    role: 'disclosed rerun, registered after v1 results',
    plan: 'eval-plan-v1.1.json',
    report: 'backtest-692b9df2.json',
    codeRoot: ROOT,
    configModule: path.join(ROOT, 'src/lib/model/config.ts'),
  },
];

type Status = 'PASS' | 'FAIL' | 'INFO';
const rows: Array<{ version: string; check: string; status: Status; detail: string }> = [];
const add = (version: string, check: string, ok: boolean | null, detail: string): void => {
  rows.push({ version, check, status: ok === null ? 'INFO' : ok ? 'PASS' : 'FAIL', detail });
};

const sha256 = (buf: Buffer | string): string => createHash('sha256').update(buf).digest('hex');
const fileSha = (file: string): string | null => (existsSync(file) ? sha256(readFileSync(file)) : null);
const short = (h: string | null | undefined): string => (h ? `${h.slice(0, 12)}...` : 'missing');
const iso = (unix: number | null): string => (unix === null ? 'unknown' : new Date(unix * 1000).toISOString());
const nonceFor = (seed: string): Address => getAddressDecoder().decode(createHash('sha256').update(seed, 'utf8').digest());

const rpc = createSolanaRpc(RPC_URL);

interface OnChain {
  address: Address;
  data: Record<string, unknown> | null;
  authority: string | null;
  /** Oldest first. */
  sigs: Array<{ signature: string; blockTime: number | null; err: unknown }>;
}

const readPrereg = async (credential: Address, schema: Address, phase: 'pre' | 'post', configSha: string): Promise<OnChain> => {
  const [pda] = await findAttestationPda({ credential, schema, nonce: nonceFor(`prereg:${phase}:${configSha}`) });
  const sigs = (await rpc.getSignaturesForAddress(pda, { limit: 1000 }).send())
    .map((s) => ({ signature: s.signature as string, blockTime: s.blockTime === null ? null : Number(s.blockTime), err: s.err }))
    .reverse();
  const acc = await fetchEncodedAccount(rpc, pda);
  if (!acc.exists || acc.programAddress !== SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS || acc.data[0] !== 2) return { address: pda, data: null, authority: null, sigs };
  const att = decodeAttestation(acc).data;
  if (att.credential !== credential || att.schema !== schema) return { address: pda, data: null, authority: null, sigs };
  const s = await fetchSchema(rpc, schema);
  const cred = await fetchMaybeCredential(rpc, credential);
  return {
    address: pda,
    data: deserializeAttestationData<Record<string, unknown>>(s.data, att.data),
    authority: cred.exists ? cred.data.authority : null,
    sigs,
  };
};

const knownSignatures = (): Map<string, string> => {
  const file = path.join(REPORTS, 'seed-records.json');
  if (!existsSync(file)) return new Map();
  const seed = JSON.parse(readFileSync(file, 'utf8')) as { attestationRecords?: Array<{ address: string; signature: string }> };
  return new Map((seed.attestationRecords ?? []).map((a) => [a.address, a.signature]));
};

const main = async (): Promise<void> => {
  const [credential] = await findCredentialPda({ authority: AUTHORITY, name: CREDENTIAL_NAME });
  const [schema] = await findSchemaPda({ credential, name: PREREG_SCHEMA.name, version: PREREG_SCHEMA.version });
  const known = knownSignatures();
  const timeline: Record<string, { pre: number | null; post: number | null }> = {};

  for (const v of VERSIONS) {
    const planFile = path.join(REPORTS, v.plan);
    const reportFile = path.join(REPORTS, v.report);
    const planSha = fileSha(planFile);
    const reportSha = fileSha(reportFile);
    add(v.label, 'role', null, v.role);
    if (!planSha || !reportSha) {
      add(v.label, 'files present', false, `${v.plan}: ${planSha ? 'ok' : 'missing'}, ${v.report}: ${reportSha ? 'ok' : 'missing'}`);
      continue;
    }
    const plan = JSON.parse(readFileSync(planFile, 'utf8')) as { configSha256: string; codeSha256: Record<string, string> };
    const report = JSON.parse(readFileSync(reportFile, 'utf8')) as { mode: string; generatedAt: string; configSha256: string; evalPlanSha256: string };
    const configSha = plan.configSha256;

    const { configHash } = (await import(v.configModule)) as { configHash: () => string };
    add(v.label, 'config hash recomputed', configHash() === configSha, `${short(configHash())} vs plan ${short(configSha)}`);

    const code = Object.entries(plan.codeSha256);
    const bad = code.filter(([f, h]) => fileSha(path.join(v.codeRoot, f)) !== h).map(([f]) => f);
    add(v.label, 'pinned code files', bad.length === 0, bad.length ? `mismatch: ${bad.join(', ')}` : `${code.length} files match under ${path.relative(ROOT, v.codeRoot) || '.'}`);
    add(v.label, 'report binds plan and config', report.mode === 'final' && report.evalPlanSha256 === planSha && report.configSha256 === configSha, `mode ${report.mode}, plan ${short(report.evalPlanSha256)}`);

    const [pre, post] = await Promise.all([readPrereg(credential, schema, 'pre', configSha), readPrereg(credential, schema, 'post', configSha)]);
    for (const [phase, a] of [['pre', pre], ['post', post]] as const) {
      const d = a.data;
      const fieldsOk =
        !!d &&
        d.phase === phase &&
        d.config_sha256 === configSha &&
        d.eval_plan_sha256 === planSha &&
        (phase === 'pre' ? d.results_sha256 === '' : d.results_sha256 === reportSha);
      add(v.label, `${phase} attestation hashes`, fieldsOk, d ? `${a.address} plan ${short(String(d.eval_plan_sha256))} results ${d.results_sha256 ? short(String(d.results_sha256)) : '(empty before results)'}` : `${a.address} not found or not a prereg attestation`);
      add(v.label, `${phase} under our credential`, a.authority === AUTHORITY, `authority ${a.authority ?? 'none'}`);
      const first = a.sigs.find((s) => s.err === null) ?? null;
      const expected = known.get(a.address);
      add(v.label, `${phase} creation tx`, first !== null && (!expected || expected === first.signature), first ? `${first.signature} at ${iso(first.blockTime)}${expected && expected !== first.signature ? ` (published ${expected})` : ''}` : 'no successful transaction found');
      if (a.sigs.length > 1) add(v.label, `${phase} later transactions`, null, `${a.sigs.length - 1} more, latest at ${iso(a.sigs[a.sigs.length - 1].blockTime)}`);
    }

    const t = Date.parse(report.generatedAt) / 1000;
    const preTime = pre.sigs.find((s) => s.err === null)?.blockTime ?? null;
    const postTime = post.sigs.find((s) => s.err === null)?.blockTime ?? null;
    // Any transaction on the pre account after the results would mean it was closed and recreated
    const preLast = pre.sigs.length ? pre.sigs[pre.sigs.length - 1].blockTime : null;
    add(v.label, 'pre < report generatedAt', preTime !== null && preTime < t && (preLast === null || preLast < t), `${iso(preTime)} < ${report.generatedAt}`);
    add(v.label, 'report generatedAt < post', postTime !== null && t < postTime, `${report.generatedAt} < ${iso(postTime)}`);
    timeline[v.label] = { pre: preTime, post: postTime };
  }

  const v1 = timeline['uw-v1'];
  const v11 = timeline['uw-v1.1'];
  if (v1?.post && v11?.pre) add('both', 'v1.1 registered after v1 results', null, `v1 post ${iso(v1.post)}, v1.1 pre ${iso(v11.pre)} (disclosed rerun)`);

  const w = { version: 8, check: 33, status: 6 };
  const pad = (s: string, n: number): string => s.padEnd(n);
  console.log(`RPC host: ${new URL(RPC_URL).host}  credential: ${credential}  schema: ${schema}\n`);
  console.log(`${pad('VERSION', w.version)}  ${pad('CHECK', w.check)}  ${pad('RESULT', w.status)}  DETAIL`);
  for (const r of rows) console.log(`${pad(r.version, w.version)}  ${pad(r.check, w.check)}  ${pad(r.status, w.status)}  ${r.detail}`);
  const failed = rows.filter((r) => r.status === 'FAIL').length;
  console.log(`\n${failed ? `FAIL: ${failed} check(s) failed` : 'PASS: every check passed'}`);
  if (failed) process.exitCode = 1;
};

main().catch((e) => {
  console.error(`FAIL: ${(e as Error).message}`);
  process.exitCode = 1;
});
