/**
 * Lists lapsed v2 rating attestations under our credential and the rent closing them would reclaim. Dry run by default:
 *   bun run sas:close-expired                     read-only (getProgramAccounts on the SAS program, SAS_RPC_URL)
 *   bun run sas:close-expired --json              same, machine readable
 *   bun run sas:close-expired --as-of=2026-12-23  dry-run preview of what will have lapsed by then
 *   bun run sas:close-expired --execute [--max=N] closes up to N (default 10) with ATTESTER_SIGNER_SECRET_KEY; devnet only
 * CloseAttestation needs an authorized signer and sends the rent to the payer (SAS close_attestation.rs). Each account is
 * re-read just before its close, but the two are not atomic: run --execute outside the ratings worker window (01:00 UTC).
 */
import '../dotenv.ts';
import { SAS_CLUSTER } from '../src/config/main-config.ts';
import { closeLapsedRatingV2, explorerUrl, hasServerSigner, listRatingV2Accounts } from '../src/lib/solana/attest.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
// One signature per close transaction, no priority fee
const BASE_FEE_LAMPORTS = 5_000n;

const arg = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const sol = (lamports: bigint): string => (Number(lamports) / LAMPORTS_PER_SOL).toFixed(6);
const iso = (unix: number): string => (unix > 0 ? new Date(unix * 1000).toISOString() : 'none (0)');

const main = async (): Promise<void> => {
  const execute = process.argv.includes('--execute');
  const json = process.argv.includes('--json');
  const max = Number(arg('max') ?? 10);
  if (!Number.isInteger(max) || max < 1 || max > 200) throw new Error('--max must be an integer in [1, 200]');

  const asOf = arg('as-of');
  if (asOf && execute) throw new Error('--as-of is for dry-run previews only');
  const now = Math.floor((asOf ? Date.parse(asOf) : Date.now()) / 1000);
  if (!Number.isFinite(now)) throw new Error('--as-of must be an ISO date');
  const all = await listRatingV2Accounts(now);
  const lapsed = all.filter((a) => a.lapsed);
  const rent = lapsed.reduce((s, a) => s + a.lamports, 0n);
  const fees = BigInt(lapsed.length) * BASE_FEE_LAMPORTS;
  const summary = {
    cluster: SAS_CLUSTER,
    mode: execute ? 'execute' : 'dry-run',
    checkedAt: new Date(now * 1000).toISOString(),
    ratings: all.length,
    lapsed: lapsed.length,
    valid: all.length - lapsed.length,
    reclaimableLamports: rent.toString(),
    reclaimableSol: sol(rent),
    estimatedFeesLamports: fees.toString(),
    netSol: sol(rent - fees),
    nextExpiry: all.find((a) => !a.lapsed)?.expiry ?? null,
    // Rent across every v2 rating, valid ones included: what closing all of them after expiry would return
    heldSol: sol(all.reduce((s, a) => s + a.lamports, 0n)),
  };

  if (json) {
    console.log(JSON.stringify({ ...summary, accounts: lapsed.map((a) => ({ ...a, lamports: a.lamports.toString(), expiresAt: iso(a.expiry) })) }, null, 2));
  } else {
    console.log(`SAS v2 ratings on ${SAS_CLUSTER}: ${all.length} total, ${lapsed.length} lapsed, ${summary.valid} valid; ${summary.heldSol} SOL rent held in all`);
    for (const a of lapsed) console.log(`  ${a.mint}  expired ${iso(a.expiry)}  ${sol(a.lamports)} SOL  ${explorerUrl('address', a.address)}`);
    console.log(`Closing all lapsed: reclaims ${summary.reclaimableSol} SOL, about ${sol(fees)} SOL in fees, net ${summary.netSol} SOL`);
    if (summary.nextExpiry) console.log(`Next valid rating expires ${iso(summary.nextExpiry)}`);
  }
  if (!execute) {
    if (!json) console.log('Dry run: nothing was sent. Pass --execute to close (devnet, server signer).');
    return;
  }

  if (SAS_CLUSTER !== 'devnet') throw new Error('Refusing to close outside devnet');
  if (!hasServerSigner()) throw new Error('ATTESTER_SIGNER_SECRET_KEY is not set');
  let closed = 0;
  let reclaimed = 0n;
  for (const a of lapsed.slice(0, max)) {
    try {
      const r = await closeLapsedRatingV2(a.address);
      if (!r) {
        console.log(`  skip ${a.mint}: already closed`);
        continue;
      }
      closed++;
      reclaimed += r.lamports;
      console.log(`  closed ${a.mint}  ${sol(r.lamports)} SOL  ${explorerUrl('tx', r.signature)}`);
    } catch (err) {
      console.log(`  skip ${a.mint}: ${err instanceof Error ? err.message.slice(0, 160) : 'failed'}`);
    }
  }
  console.log(`Closed ${closed} of ${Math.min(max, lapsed.length)}; reclaimed ${sol(reclaimed)} SOL to the server signer`);
};

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
);
