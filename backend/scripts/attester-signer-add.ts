// Creates (or reuses) the hot server signer and authorizes it on the credential, signed by the offline authority.
// Usage: bun scripts/attester-signer-add.ts [--authority=<keypair file>]
// Writes the secret to backend/.attester-signer.json (0600) and backend/.env as ATTESTER_SIGNER_SECRET_KEY. Never prints it.
import { existsSync } from 'node:fs';
import { SAS_CLUSTER } from '../src/config/main-config.ts';
import { explorerUrl, getAuthorizedSigners, getSasAddresses, setAuthorizedSigners } from '../src/lib/solana/attest.ts';
import { SIGNER_ENV, SIGNER_PATH, generateSignerFile, loadAuthority, readKeypairFile, syncSignerEnv } from './attester-lib.ts';

if (SAS_CLUSTER !== 'devnet') {
  console.error('attester-signer-add only runs against devnet (SAS_CLUSTER=devnet).');
  process.exit(1);
}

const authority = await loadAuthority();
const { credential } = await getSasAddresses(authority.address);
const current = await getAuthorizedSigners(credential, { fresh: true });
if (current.authority !== authority.address) throw new Error('Loaded key is not the credential authority');

const fresh = !existsSync(SIGNER_PATH);
const signer = fresh ? await generateSignerFile(SIGNER_PATH) : await readKeypairFile(SIGNER_PATH);
syncSignerEnv(SIGNER_PATH);
console.log(`Server signer ${signer.address} (${fresh ? 'generated' : 'reused'}), secret in ${SIGNER_PATH} and .env ${SIGNER_ENV}`);

if (current.signers.includes(signer.address)) {
  console.log('Already an authorized signer, nothing to change.');
} else {
  const sig = await setAuthorizedSigners(authority, [...current.signers, signer.address]);
  console.log(`Authorized on credential ${credential}: ${explorerUrl('tx', sig)}`);
}
console.log(`Signers now: ${(await getAuthorizedSigners(credential, { fresh: true })).signers.join(', ')}`);
console.log(`Fund it (faucet is closed): solana transfer -ud --allow-unfunded-recipient ${signer.address} 0.5`);
console.log('Restart the backend so it picks up the new env.');
