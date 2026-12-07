// Rotates the hot server signer out of the credential, signed by the offline authority.
// Usage: bun scripts/attester-signer-rotate.ts [--revoke-only] [--remove=<pubkey>] [--authority=<keypair file>]
//   default:        new signer replaces the old one in a single ChangeAuthorizedSigners tx; .env is updated
//   --revoke-only:  removes the old signer without a replacement and blanks ATTESTER_SIGNER_SECRET_KEY (leak response)
//   --remove=<pk>:  revoke a signer whose keyfile is not on this machine; the local signer and .env stay as they are
// Every v2 rating the old key signed stops verifying (signerAuthorized=false) until the next refresh.
import { existsSync, renameSync, rmSync } from 'node:fs';
import type { Address } from '@solana/kit';
import { SAS_CLUSTER } from '../src/config/main-config.ts';
import { explorerUrl, getAuthorizedSigners, getSasAddresses, setAuthorizedSigners } from '../src/lib/solana/attest.ts';
import { isPubkey } from '../src/utils/solanaUtils.ts';
import { SIGNER_ENV, SIGNER_PATH, arg, generateSignerFile, loadAuthority, readKeypairFile, retire, setEnvVar, syncSignerEnv } from './attester-lib.ts';

if (SAS_CLUSTER !== 'devnet') {
  console.error('attester-signer-rotate only runs against devnet (SAS_CLUSTER=devnet).');
  process.exit(1);
}

const revokeOnly = process.argv.includes('--revoke-only');
const removeArg = arg('remove');
if (removeArg !== undefined && !isPubkey(removeArg)) throw new Error('--remove must be a base58 public key');

const authority = await loadAuthority();
const { credential } = await getSasAddresses(authority.address);
const current = await getAuthorizedSigners(credential, { fresh: true });
if (current.authority !== authority.address) throw new Error('Loaded key is not the credential authority');

const localOld = existsSync(SIGNER_PATH) ? await readKeypairFile(SIGNER_PATH) : null;
const old = (removeArg as Address | undefined) ?? localOld?.address;
if (!old) throw new Error(`No signer to rotate: ${SIGNER_PATH} is missing and --remove was not given`);
if (old === authority.address) throw new Error('Refusing to remove the authority itself');
if (!current.signers.includes(old)) console.warn(`${old} is not currently authorized; continuing`);
const isLocal = localOld?.address === old;

// Stage the new key so a failed tx leaves the old file, .env and on-chain set consistent
const pending = `${SIGNER_PATH}.pending`;
if (existsSync(pending)) rmSync(pending);
const next = revokeOnly || !isLocal ? null : await generateSignerFile(pending);

const signers = current.signers.filter((s) => s !== old);
if (next) signers.push(next.address);
// Keep the offline authority authorized so the set is never empty
if (!signers.length) signers.push(authority.address);

let sig: string;
try {
  sig = await setAuthorizedSigners(authority, signers);
} catch (err) {
  if (next) rmSync(pending);
  throw err;
}
const retiredPath = isLocal ? retire(SIGNER_PATH, old) : null;
if (next) {
  renameSync(pending, SIGNER_PATH);
  syncSignerEnv(SIGNER_PATH);
} else if (isLocal) setEnvVar(SIGNER_ENV, '');

console.log(`Removed ${old}${retiredPath ? ` (keyfile moved to ${retiredPath})` : ''}`);
if (next) console.log(`New server signer ${next.address}, secret in ${SIGNER_PATH} and .env ${SIGNER_ENV}`);
else if (isLocal) console.log(`${SIGNER_ENV} cleared in .env; run attester-signer-add.ts to issue a new one`);
console.log(`Tx: ${explorerUrl('tx', sig)}`);
console.log(`Signers now: ${(await getAuthorizedSigners(credential, { fresh: true })).signers.join(', ')}`);
if (next) console.log(`Fund it: solana transfer -ud --allow-unfunded-recipient ${next.address} 0.5`);
console.log('Restart the backend so it picks up the new env.');
