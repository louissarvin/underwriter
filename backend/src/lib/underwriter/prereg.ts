/**
 * Pre-registration gate: the eval plan and config hashes are attested on devnet (phase 'pre') before the final
 * backtest, and the results hash after it (phase 'post'). Files are written as canonical JSON, so sha256sum of the
 * file equals the attested hash.
 */
import { findAttestationPda } from '@solana/attestation';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, sha256Hex } from '../model/config.ts';
import { deriveNonce, getSasAddresses, loadAttesterSigner, preregNonceSeed, readAttestation, type DecodedAttestation } from '../solana/attest.ts';
import { REPORTS_DIR } from './backtest.ts';

// v1 plan stays at reports/eval-plan.json (attested); later versions get their own file
export const EVAL_PLAN_PATH = path.join(REPORTS_DIR, 'eval-plan-v1.1.json');

export const reportPath = (configSha: string, mode: 'final' | 'dry-run'): string =>
  path.join(REPORTS_DIR, `backtest-${configSha.slice(0, 8)}${mode === 'final' ? '' : '.dryrun'}.json`);

/** Atomic write of canonical JSON; returns its sha256. */
export const writeCanonical = async (file: string, value: unknown): Promise<string> => {
  const text = canonicalJson(value);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, file);
  return sha256Hex(text);
};

export const fileSha256 = (file: string): string | null => (existsSync(file) ? sha256Hex(readFileSync(file, 'utf8')) : null);

/** Attestation PDA for a prereg phase, derived from the attester's credential and the deterministic nonce. */
export const preregAddress = async (phase: 'pre' | 'post', configSha: string): Promise<{ address: string; attester: string; nonceSeed: string }> => {
  const signer = await loadAttesterSigner();
  const addrs = await getSasAddresses(signer.address);
  const nonceSeed = preregNonceSeed({ phase, config_sha256: configSha });
  const [address] = await findAttestationPda({ credential: addrs.credential, schema: addrs.schemas.prereg, nonce: deriveNonce(nonceSeed) });
  return { address, attester: signer.address, nonceSeed };
};

export class PreregMissingError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'PreregMissingError';
  }
}

/** Throws unless an on-chain 'pre' attestation by our attester binds this config hash to this plan hash. */
export const verifyPreAttestation = async (configSha: string, planSha: string): Promise<DecodedAttestation> => {
  const onDisk = fileSha256(EVAL_PLAN_PATH);
  if (onDisk !== planSha) throw new PreregMissingError(`eval-plan.json hash ${onDisk ?? 'missing'} does not match the current plan ${planSha}`);
  const { address, attester } = await preregAddress('pre', configSha);
  const att = await readAttestation(address as Parameters<typeof readAttestation>[0]);
  if (!att) throw new PreregMissingError(`No 'pre' attestation at ${address} for config ${configSha}`);
  const d = att.data;
  // SAS only lets signers authorized on the credential create attestations, so binding to our credential authority is enough (hot signer rotates)
  if (att.credentialAuthority !== attester) throw new PreregMissingError('pre attestation is not under our credential');
  if (d.phase !== 'pre' || d.config_sha256 !== configSha || d.eval_plan_sha256 !== planSha) {
    throw new PreregMissingError(`pre attestation at ${address} binds plan ${String(d.eval_plan_sha256)}, current plan is ${planSha}`);
  }
  return att;
};
