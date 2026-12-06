// Generates the offline SAS credential authority keypair into ~/.config/underwriter/attester.json (solana-keygen format, mode 0600).
// The secret stays off the server: only its address goes into .env as SAS_CREDENTIAL_AUTHORITY. Never commit the file.
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { authorityPath } from './attester-lib.ts';
import { generateKeyPairSigner, writeKeyPairSigner } from '@solana/kit';

const path = authorityPath();
mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

if (existsSync(path)) {
  console.error(`Refusing to overwrite existing ${path}. Move it away first if you really want a new key.`);
  process.exit(1);
}

const signer = await generateKeyPairSigner(true);
await writeKeyPairSigner(signer, path);

console.log(`Attester address: ${signer.address}`);
console.log(`Secret written to ${path} (mode 0600).`);
console.log('Next: set SAS_CREDENTIAL_AUTHORITY in backend/.env to this address, run scripts/sas-setup.ts, then scripts/attester-signer-add.ts.');
