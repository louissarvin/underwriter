// Devnet proof that a v2 refresh (CloseAttestation + CreateAttestation for the same PDA) lands in ONE transaction.
// Uses a throwaway nonce, never a real mint, and closes it at the end so no test rating is left on chain.
// Usage: bun scripts/sas-refresh-test.ts
import { createHash } from 'node:crypto';
import { generateKeyPairSigner, getBase58Encoder, type Address, type Signature } from '@solana/kit';
import { SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS } from '@solana/attestation';
import { SAS_CLUSTER } from '../src/config/main-config.ts';
import { closeRatingV2, explorerUrl, getAttesterClient, publishRatingV2, verifyRating, type RatingV2Input } from '../src/lib/solana/attest.ts';

if (SAS_CLUSTER !== 'devnet') {
  console.error('sas-refresh-test only runs against devnet.');
  process.exit(1);
}

const h = (s: string): string => createHash('sha256').update(s).digest('hex');
const nonce = (await generateKeyPairSigner()).address;
const base: RatingV2Input = {
  mint: nonce,
  asof_unix: Math.floor(Date.now() / 1000),
  pd7_ppm: 1,
  max_ltv7_bps: 1,
  break_even_apy7_bps: 1,
  pd30_ppm: 1,
  max_ltv30_bps: 1,
  break_even_apy30_bps: 1,
  haircut_bps: 1,
  ref_ltv_bps: 5000,
  calibrated: false,
  config_sha256: h('uw-refresh-test'),
  inputs_sha256: h(`uw-refresh-test:${nonce}`),
  model: 'uw-refresh-test',
};

const client = await getAttesterClient();
const txInstructions = async (sig: string): Promise<number[]> => {
  const tx = await client.rpc.getTransaction(sig as Signature, { maxSupportedTransactionVersion: 1, commitment: 'confirmed', encoding: 'json' }).send();
  if (!tx) throw new Error(`tx ${sig} not found`);
  const keys = tx.transaction.message.accountKeys;
  // First data byte is the SAS instruction discriminator: 6 = CreateAttestation, 7 = CloseAttestation
  return tx.transaction.message.instructions.map((ix) => {
    const prog = keys[ix.programIdIndex];
    return prog === SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS ? getBase58Encoder().encode(ix.data)[0]! : -1;
  });
};

console.log(`Throwaway nonce ${nonce}`);
const first = await publishRatingV2(base, { persist: false });
console.log(`1. ${first.status}: ${first.txExplorer}`);

const refreshed = await publishRatingV2({ ...base, pd7_ppm: 2, asof_unix: base.asof_unix + 1 }, { persist: false });
console.log(`2. ${refreshed.status}: ${refreshed.txExplorer}`);
const ixs = await txInstructions(refreshed.signature!);
console.log(`   SAS instruction discriminators in that one tx: ${JSON.stringify(ixs.filter((d) => d >= 0))}`);

const v = await verifyRating(nonce as Address);
console.log(`3. verify: valid=${v?.valid} pd7_ppm=${v?.rating?.pd7_ppm} checks=${JSON.stringify(v?.checks)}`);

const unchanged = await publishRatingV2({ ...base, pd7_ppm: 2, asof_unix: base.asof_unix + 2 }, { persist: false });
console.log(`4. same claim again: ${unchanged.status}`);

// Public devnet RPC nodes can lag; one retry keeps the cleanup from leaving the test rating behind
const closed = await closeRatingV2(nonce as Address).catch(async () => {
  await new Promise((r) => setTimeout(r, 3000));
  return closeRatingV2(nonce as Address);
});
console.log(`5. closed: ${closed ? explorerUrl('tx', closed) : 'nothing to close'}`);
console.log(`6. verify after close: ${JSON.stringify(await verifyRating(nonce as Address))}`);
const ok = refreshed.status === 'refreshed' && ixs.includes(7) && ixs.includes(6) && v?.valid && v.rating?.pd7_ppm === 2 && unchanged.status === 'unchanged';
console.log(ok ? 'PASS: close + create fit in one transaction' : 'FAIL');
process.exit(ok ? 0 : 1);
