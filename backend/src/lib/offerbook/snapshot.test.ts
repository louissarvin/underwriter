import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { decodeConfig, decodeLoan, decodeOffer, decodeUser } from './layout.ts';
import {
  buildSnapshot,
  decodeEnrichment,
  decodeSnapshot,
  encodeSnapshot,
  ENRICHMENT_PATH,
  readEnrichment,
  SNAPSHOT_PATH,
  type SnapshotFile,
} from './snapshot.ts';

const BACKEND = path.resolve(import.meta.dir, '../../..');
const gz = readFileSync(SNAPSHOT_PATH);
const snap = decodeSnapshot(gz);
const DAY = 86_400;

const rewrite = (edit: (s: SnapshotFile) => void): Buffer => {
  const s = JSON.parse(gunzipSync(gz).toString('utf8')) as SnapshotFile;
  edit(s);
  return gzipSync(JSON.stringify(s));
};

describe('committed Offerbook snapshot', () => {
  test('stays small enough for a plain git clone', () => {
    expect(gz.length).toBeLessThan(3 * 1024 * 1024);
  });

  test('every account decodes with zero failures', () => {
    expect(snap.accounts.Loan.length).toBeGreaterThan(7000);
    expect(snap.accounts.User.length).toBeGreaterThan(3000);
    expect(snap.accounts.Config).toHaveLength(1);
    for (const a of snap.accounts.Loan) decodeLoan(a.pubkey, a.data, snap.asOfSec);
    for (const a of snap.accounts.Offer) decodeOffer(a.pubkey, a.data);
    for (const a of snap.accounts.User) decodeUser(a.pubkey, a.data);
    const cfg = decodeConfig(snap.accounts.Config[0]!.pubkey, snap.accounts.Config[0]!.data);
    expect([cfg.interestFeeBps, cfg.repayFeeBps, cfg.liquidationFeeBps]).toEqual([2500, 1000, 10]);
  });

  test('decimals and funding cover what the sync path asks for', () => {
    for (const a of snap.accounts.Loan) {
      const l = decodeLoan(a.pubkey, a.data, snap.asOfSec);
      if (l.principal.mint) expect(snap.mintDecimals.has(l.principal.mint)).toBe(true);
      if (l.collateral.kind === 'Token' && l.collateral.mint) expect(snap.mintDecimals.has(l.collateral.mint)).toBe(true);
    }
    const open = snap.accounts.Offer.map((a) => decodeOffer(a.pubkey, a.data)).filter((o) => o.expiredAt > snap.asOfSec);
    expect(open.every((o) => snap.offerFunding.has(o.pubkey))).toBe(true);
  });

  test('outcomes are pinned to the snapshot time, not the wall clock', () => {
    const count = (now: number) => {
      const m: Record<string, number> = {};
      for (const a of snap.accounts.Loan) {
        const o = decodeLoan(a.pubkey, a.data, now).outcome;
        m[o] = (m[o] ?? 0) + 1;
      }
      return m;
    };
    const atSnapshot = count(snap.asOfSec);
    expect(atSnapshot).toEqual({ repaid: 6331, defaulted_claimed: 650, active: 324, overdue_unclaimed: 32 });
    // A month later every one of today's active loans would read as overdue: the drift replay must avoid.
    expect(count(snap.asOfSec + 91 * DAY).active ?? 0).toBe(0);
  });

  test('rejects a tampered account', () => {
    const bad = rewrite((s) => {
      const a = s.sections.Loan.accounts[0]!;
      const bytes = Buffer.from(a.data, 'base64');
      bytes[700] = (bytes[700]! + 1) % 256;
      a.data = bytes.toString('base64');
    });
    expect(() => decodeSnapshot(bad)).toThrow('Loan sha256 mismatch');
  });

  test('rejects a truncated section', () => {
    const bad = rewrite((s) => {
      s.sections.Offer.accounts.pop();
    });
    expect(() => decodeSnapshot(bad)).toThrow('Offer count');
  });

  test('rejects an account of the wrong kind even with a matching digest', () => {
    const s = JSON.parse(gunzipSync(gz).toString('utf8')) as SnapshotFile;
    const reads = Object.fromEntries(
      Object.entries(s.sections).map(([k, sec]) => [
        k,
        { slot: BigInt(sec.slot), accounts: sec.accounts.slice(0, 2).map((a) => ({ pubkey: a.pubkey, data: new Uint8Array(Buffer.from(a.data, 'base64')) })) },
      ])
    ) as Parameters<typeof buildSnapshot>[0]['reads'];
    reads.User = { slot: 1n, accounts: [reads.Loan.accounts[0]!] };
    const built = buildSnapshot({ programId: s.programId, commitment: 'finalized', fetchedAt: s.fetchedAt, asOfSec: s.asOfSec, reads, mintDecimals: new Map(), offerFunding: new Map() });
    expect(() => decodeSnapshot(encodeSnapshot(built))).toThrow('is not a User account');
  });

  test('build, encode and decode round trip', () => {
    const reads = Object.fromEntries(
      Object.entries(snap.accounts).map(([k, accounts]) => [k, { slot: snap.slots[k as keyof typeof snap.slots], accounts: accounts.slice(0, 3) }])
    ) as Parameters<typeof buildSnapshot>[0]['reads'];
    const out = decodeSnapshot(
      encodeSnapshot(
        buildSnapshot({ programId: snap.programId, commitment: 'finalized', fetchedAt: snap.fetchedAt, asOfSec: snap.asOfSec, reads, mintDecimals: snap.mintDecimals, offerFunding: snap.offerFunding })
      )
    );
    expect(out.accounts.Loan.map((a) => a.pubkey).sort()).toEqual(reads.Loan.accounts.map((a) => a.pubkey).sort());
    expect(out.asOfSec).toBe(snap.asOfSec);
    expect(out.mintDecimals.size).toBe(snap.mintDecimals.size);
  });
});

describe('loan enrichment sidecar', () => {
  const file = readEnrichment();

  test('is committed and every row is a snapshot loan', () => {
    expect(file).not.toBeNull();
    const loans = new Set(snap.accounts.Loan.map((a) => a.pubkey));
    expect(file!.rows.length).toBeGreaterThan(6000);
    expect(file!.rows.every((r) => loans.has(r.pubkey) && r.priceAtOpen > 0)).toBe(true);
  });

  test('rejects edited rows', () => {
    const raw = JSON.parse(gunzipSync(readFileSync(ENRICHMENT_PATH)).toString('utf8'));
    raw.rows[0].priceAtOpen *= 2;
    expect(() => decodeEnrichment(gzipSync(JSON.stringify(raw)))).toThrow('sha256 mismatch');
  });

  test('a missing sidecar reads as null, not an error', () => {
    expect(readEnrichment(path.join(BACKEND, 'fixtures/chain/does-not-exist.json.gz'))).toBeNull();
  });
});

describe('rpc replay (FIXTURES=1, no network)', () => {
  // FIXTURE_MODE is fixed at import and test/setup.ts forces it off, so replay runs in a child process.
  test('program accounts, decimals and funding come from the snapshot with a dead RPC', async () => {
    const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const script = `
      const rpc = await import('./src/lib/offerbook/rpc.ts');
      const loans = await rpc.fetchProgramAccounts('Loan', 123n);
      const users = await rpc.fetchProgramAccounts('User');
      const dec = await rpc.fetchMintDecimals(['${usdc}']);
      const fund = await rpc.checkOfferFunding([]);
      console.log(JSON.stringify({ loans: loans.accounts.length, incremental: loans.incremental, slot: loans.slot.toString(), users: users.accounts.length, usdc: dec.get('${usdc}'), fund: fund.size }));
    `;
    const proc = Bun.spawn(['bun', '-e', script], {
      cwd: BACKEND,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        FIXTURES: '1',
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://127.0.0.1:9/none',
        JWT_SECRET: 'test-only-secret-not-used-for-anything-0000',
        SOLANA_RPC_URL: 'http://127.0.0.1:9',
        HELIUS_API_KEY: '',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    const r = JSON.parse(out.trim().split('\n').at(-1)!);
    expect(r).toEqual({
      loans: snap.accounts.Loan.length,
      incremental: false,
      slot: snap.slots.Loan.toString(),
      users: snap.accounts.User.length,
      usdc: 6,
      fund: 0,
    });
  });
});
