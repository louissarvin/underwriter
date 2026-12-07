/**
 * Records the offline Offerbook fixture: every program account (finalized gPA, raw bytes) plus mint decimals,
 * offer funding and the /metrics/outcomes response used by /offerbook/reconcile. Read-only on chain; writes files only.
 * Usage: bun scripts/snapshot-offerbook.ts   (FIXTURES must be unset or 0)
 */
import '../dotenv.ts';
import { cacheKey, canonicalJson, sha256Hex } from '../src/lib/coingecko/cache.ts';
import { FIXTURE_MODE, writeFixture } from '../src/lib/coingecko/fixtures.ts';
import { decodeLoan, decodeOffer, decodeUser, type AccountKind } from '../src/lib/offerbook/layout.ts';
import { fetchOutcomesLive, OUTCOMES_PATH, apiOutcomesSchema } from '../src/lib/offerbook/reconcile.ts';
import { checkOfferFunding, fetchMintDecimals, fetchProgramAccountsLive, getRpc, type ProgramAccountsResult } from '../src/lib/offerbook/rpc.ts';
import { ACCOUNT_KINDS, buildSnapshot, decodeSnapshot, encodeSnapshot, SNAPSHOT_PATH, writeGzAtomic } from '../src/lib/offerbook/snapshot.ts';
import { OFFERBOOK_PROGRAM_ID } from '../src/utils/solanaUtils.ts';

const log = (msg: string, extra: Record<string, unknown> = {}): void =>
  console.log(JSON.stringify({ level: 'info', mod: 'snapshot-offerbook', msg, ...extra }));

const main = async (): Promise<void> => {
  if (FIXTURE_MODE === 'replay') throw new Error('FIXTURES=1 would replay the old snapshot; unset it to record');

  const reads = {} as Record<AccountKind, ProgramAccountsResult>;
  // Sequential: the public RPC rate-limits gPA hard.
  for (const kind of ACCOUNT_KINDS) {
    reads[kind] = await fetchProgramAccountsLive(kind, { commitment: 'finalized' });
    log('read', { kind, count: reads[kind].accounts.length, slot: reads[kind].slot.toString() });
  }

  const loanSlot = reads.Loan.slot;
  const blockTime = await getRpc()
    .getBlockTime(loanSlot)
    .send()
    .catch(() => null);
  const asOfSec = blockTime !== null ? Number(blockTime) : Math.floor(Date.now() / 1000);

  // Abort on any decode failure: a snapshot replay must never silently drop accounts.
  const loans = reads.Loan.accounts.map((a) => decodeLoan(a.pubkey, a.data, asOfSec));
  const offers = reads.Offer.accounts.map((a) => decodeOffer(a.pubkey, a.data));
  const users = reads.User.accounts.map((a) => decodeUser(a.pubkey, a.data));

  const mints = [
    ...loans.flatMap((l) => [l.principal.mint, l.collateral.kind === 'Token' ? l.collateral.mint : null]),
    ...offers.flatMap((o) => [o.principal.mint, o.collateral.kind === 'Token' ? o.collateral.mint : null]),
  ].filter((m): m is string => m !== null);
  const decimals = await fetchMintDecimals(mints);
  const mintDecimals = new Map([...decimals].filter((e): e is [string, number] => e[1] !== null));
  log('mint decimals', { mints: decimals.size, resolved: mintDecimals.size });

  const open = offers.filter((o) => o.expiredAt > asOfSec);
  const offerFunding = await checkOfferFunding(open);
  log('offer funding', { open: open.length, funded: [...offerFunding.values()].filter((v) => v === true).length });

  const snapshot = buildSnapshot({
    programId: OFFERBOOK_PROGRAM_ID,
    commitment: 'finalized',
    fetchedAt: new Date().toISOString(),
    asOfSec,
    reads,
    mintDecimals,
    offerFunding,
  });
  const gz = encodeSnapshot(snapshot);
  decodeSnapshot(gz); // verify before replacing the committed file
  await writeGzAtomic(SNAPSHOT_PATH, gz);

  // Recorded right after the chain read so reconcile compares two near-simultaneous views.
  const body = await fetchOutcomesLive();
  apiOutcomesSchema.parse(body);
  const key = cacheKey('offerbook', OUTCOMES_PATH, {});
  await writeFixture({ key, source: 'offerbook', path: OUTCOMES_PATH, query: {}, sha256: sha256Hex(canonicalJson(body)), fetchedAt: new Date().toISOString(), body });

  log('done', {
    file: SNAPSHOT_PATH,
    bytes: gz.length,
    asOf: new Date(asOfSec * 1000).toISOString(),
    counts: Object.fromEntries(ACCOUNT_KINDS.map((k) => [k, reads[k].accounts.length])),
    outcomes: loans.reduce<Record<string, number>>((m, l) => ((m[l.outcome] = (m[l.outcome] ?? 0) + 1), m), {}),
    feeProfileUsers: users.filter((u) => u.feeProfile !== null).length,
  });
};

main().catch((e) => {
  console.error(JSON.stringify({ level: 'error', mod: 'snapshot-offerbook', err: (e as Error).message }));
  process.exitCode = 1;
});
