// Creates the "underwriter" credential and every schema in SCHEMAS on devnet (idempotent), signed by the offline
// authority in ~/.config/underwriter/attester.json. Existing schemas (v1) are only checked, never changed.
// Usage: bun scripts/sas-setup.ts [--authority=<keypair file>] [--test]
//   --test publishes and reads back one phase "test" prereg with the server signer (ATTESTER_SIGNER_SECRET_KEY)
import { createHash } from 'node:crypto';
import { SAS_CLUSTER, SAS_RPC_URL } from '../src/config/main-config.ts';
import { createSolanaRpc } from '@solana/kit';
import { ensureCredentialAndSchemas, explorerUrl, publishPrereg, readAttestation } from '../src/lib/solana/attest.ts';
import { loadAuthority } from './attester-lib.ts';

const MIN_LAMPORTS = 20_000_000n; // 0.02 SOL covers a schema account

if (SAS_CLUSTER !== 'devnet') {
  console.error('sas-setup only runs against devnet (SAS_CLUSTER=devnet).');
  process.exit(1);
}

const authority = await loadAuthority();
console.log(`Authority: ${authority.address}`);
const { value: balance } = await createSolanaRpc(SAS_RPC_URL).getBalance(authority.address).send();
console.log(`Balance: ${Number(balance) / 1e9} SOL`);
if (balance < MIN_LAMPORTS) {
  // The devnet RPC faucet is closed, so fund from the local CLI wallet
  console.error(`Fund it first: solana transfer -ud --allow-unfunded-recipient ${authority.address} 0.1`);
  process.exit(2);
}

const setup = await ensureCredentialAndSchemas(authority);
console.log(`Credential ${setup.credential}  ${explorerUrl('address', setup.credential)}`);
for (const [key, addr] of Object.entries(setup.schemas)) console.log(`Schema ${key} ${addr}  ${explorerUrl('address', addr)}`);
for (const c of setup.created) console.log(`Created ${c.kind}: ${explorerUrl('tx', c.signature)}`);
if (!setup.created.length) console.log('Nothing to create: credential and schemas already exist.');

if (process.argv.includes('--test')) {
  const h = (s: string): string => createHash('sha256').update(s).digest('hex');
  const res = await publishPrereg({
    model: 'uw-test',
    config_sha256: h('underwriter-sas-setup-test-config'),
    eval_plan_sha256: h('underwriter-sas-setup-test-plan'),
    results_sha256: '',
    phase: 'test',
    created: new Date().toISOString(),
  });
  console.log(`Test prereg ${res.status}: ${res.address}  nonce seed "${res.nonceSeed}"  persisted=${res.persisted}`);
  console.log(`  ${res.explorer}`);
  if (res.signature) console.log(`  ${explorerUrl('tx', res.signature)}`);
  const decoded = await readAttestation(res.address);
  console.log('Read back:', JSON.stringify(decoded, null, 2));
}
