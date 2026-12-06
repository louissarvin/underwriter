// Shared helpers for the SAS admin scripts. Secrets are read and written to disk only, never printed.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createKeyPairSignerFromBytes, generateKeyPairSigner, writeKeyPairSigner, type KeyPairSigner } from '@solana/kit';
import { parseSecretKey } from '../src/lib/solana/attest.ts';

export const BACKEND_DIR = fileURLToPath(new URL('..', import.meta.url));
/** Default authority keypair path, kept outside the repo; ATTESTER_AUTHORITY_PATH or --authority overrides. */
export const authorityPath = (env: NodeJS.ProcessEnv = process.env): string => {
  if (env.ATTESTER_AUTHORITY_PATH) return env.ATTESTER_AUTHORITY_PATH;
  // Without HOME the default would resolve to /.config at the filesystem root
  if (!env.HOME) throw new Error('HOME is not set: pass --authority=<file> or set ATTESTER_AUTHORITY_PATH');
  return `${env.HOME}/.config/underwriter/attester.json`;
};
export const SIGNER_PATH = `${BACKEND_DIR}.attester-signer.json`;
export const ENV_PATH = `${BACKEND_DIR}.env`;
export const SIGNER_ENV = 'ATTESTER_SIGNER_SECRET_KEY';

export const arg = (name: string): string | undefined =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

export const readKeypairFile = (path: string): Promise<KeyPairSigner> => {
  if (!existsSync(path)) throw new Error(`Keypair file not found: ${path}`);
  return createKeyPairSignerFromBytes(parseSecretKey(readFileSync(path, 'utf8'), path));
};

/** Offline credential authority. Override the path with --authority=<file>. */
export const loadAuthority = (): Promise<KeyPairSigner> => readKeypairFile(arg('authority') ?? authorityPath());

/** Generates a signer into `path` (solana-keygen format, mode 0600, refuses to overwrite). */
export const generateSignerFile = async (path: string): Promise<KeyPairSigner> => {
  const signer = await generateKeyPairSigner(true);
  await writeKeyPairSigner(signer, path);
  return signer;
};

/** Copies the keypair file's JSON array into backend/.env as the server signer secret. */
export const syncSignerEnv = (path: string): void => {
  const bytes = parseSecretKey(readFileSync(path, 'utf8'), path);
  // Single-line form so dotenv parses it
  setEnvVar(SIGNER_ENV, JSON.stringify(Array.from(bytes)));
};

/** Sets KEY=value in backend/.env in place (or appends), keeping every other line untouched. */
export const setEnvVar = (key: string, value: string): void => {
  const lines = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, 'utf8').split('\n') : [];
  const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (idx >= 0) lines[idx] = `${key}=${value}`;
  else {
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push(`${key}=${value}`, '');
  }
  const tmp = `${ENV_PATH}.tmp`;
  writeFileSync(tmp, lines.join('\n'), { mode: 0o600 });
  renameSync(tmp, ENV_PATH);
};

export const retire = (path: string, address: string): string => {
  const dest = `${BACKEND_DIR}.attester-signer.retired-${address}.json`;
  renameSync(path, dest);
  return dest;
};
