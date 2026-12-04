import { describe, expect, test } from 'bun:test';
import { loadOpenOffers } from '../underwriter/book.ts';
import { OFFERBOOK_PROGRAM_ID } from '../../utils/solanaUtils.ts';
import { decodeOffer } from './layout.ts';
import { offerJson, readOffer, SNAPSHOT_FALLBACK_REASON, snapshotOpenOffers, snapshotSource, type OfferReadDeps } from './offerSource.ts';
import { replaySnapshot } from './snapshot.ts';

const snap = replaySnapshot();
const sample = snap.accounts.Offer[0];
const deps = (over: Partial<OfferReadDeps>): OfferReadDeps => ({
  replay: false,
  fetchLive: async () => ({ exists: true, programAddress: OFFERBOOK_PROGRAM_ID, data: sample.data }),
  snapshot: () => snap,
  timeoutMs: 50,
  ...over,
});

describe('readOffer', () => {
  test('a live read is labelled rpc', async () => {
    const r = await readOffer(sample.pubkey, deps({}));
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.source).toMatchObject({ source: 'rpc', fallback: false, reason: null });
    expect(r.offer.pubkey).toBe(sample.pubkey);
  });

  test('an RPC failure serves the snapshot, labelled snapshot with its asOf', async () => {
    const r = await readOffer(sample.pubkey, deps({ fetchLive: async () => Promise.reject(new TypeError('fetch failed')) }));
    expect(r.kind).toBe('found');
    if (r.kind !== 'found') return;
    expect(r.source).toEqual({ source: 'snapshot', asOf: new Date(snap.asOfSec * 1000).toISOString(), fallback: true, reason: SNAPSHOT_FALLBACK_REASON });
  });

  test('an RPC timeout also falls back', async () => {
    const hang: OfferReadDeps['fetchLive'] = (_id, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const r = await readOffer(sample.pubkey, deps({ fetchLive: hang }));
    expect(r.kind === 'found' && r.source.source === 'snapshot' && r.source.fallback).toBe(true);
  });

  test('live truth wins: a closed account is not an offer even if the snapshot has it', async () => {
    const r = await readOffer(sample.pubkey, deps({ fetchLive: async () => ({ exists: false }) }));
    expect(r.kind).toBe('not_offer');
    const other = await readOffer(sample.pubkey, deps({ fetchLive: async () => ({ exists: true, programAddress: '11111111111111111111111111111111', data: sample.data }) }));
    expect(other.kind).toBe('not_offer');
  });

  test('RPC failure for an offer missing from the snapshot is unavailable, not a guess', async () => {
    const r = await readOffer('Vote111111111111111111111111111111111111111', deps({ fetchLive: async () => Promise.reject(new Error('503')) }));
    expect(r.kind).toBe('unavailable');
  });

  test('replay mode reads the snapshot without the network and is not a fallback', async () => {
    let called = false;
    const r = await readOffer(sample.pubkey, deps({ replay: true, fetchLive: async () => ((called = true), { exists: false }) }));
    expect(called).toBe(false);
    expect(r.kind === 'found' && r.source.source === 'snapshot' && !r.source.fallback).toBe(true);
  });

  test('offerJson carries no bigints and keeps amounts exact', () => {
    const r = offerJson(decodeOffer(sample.pubkey, sample.data));
    expect(() => JSON.stringify(r)).not.toThrow();
    expect(typeof r.principalAmount).toBe('string');
    expect(r.termDays).toBeCloseTo(r.durationS / 86_400);
  });
});

describe('book offers fallback', () => {
  test('snapshot open offers use the getOpenOffers shape and filters', () => {
    const lend = snapshotOpenOffers({ side: 'lend', limit: 10_000 }, snap);
    expect(lend.length).toBeGreaterThan(0);
    expect(lend.every((o) => o.side === 'lend' && o.takeUrl !== null)).toBe(true);
    const mint = lend.find((o) => o.collateralMint)?.collateralMint as string;
    expect(snapshotOpenOffers({ mint, limit: 10_000 }, snap).every((o) => o.collateralMint === mint)).toBe(true);
    expect(snapshotOpenOffers({ limit: 3 }, snap).length).toBeLessThanOrEqual(3);
  });

  test('a DB failure scores from the snapshot and says so', async () => {
    const r = await loadOpenOffers(
      { side: 'lend', limit: 5 },
      {
        fromDb: async () => Promise.reject(new Error('connect ECONNREFUSED')),
        asOf: async () => ({ asOf: new Date(), source: 'rpc' }),
        fromSnapshot: (q) => snapshotOpenOffers(q, snap),
        snapshotSource: () => snapshotSource(snap, true),
      }
    );
    expect(r.source.source).toBe('snapshot');
    expect(r.source.fallback).toBe(true);
    expect(r.source.asOf).toBe(new Date(snap.asOfSec * 1000).toISOString());
    expect(r.source.reason).toContain('not live');
  });

  test('a healthy DB is labelled with the sync source, no fallback', async () => {
    const at = new Date('2026-12-09T00:00:00Z');
    const r = await loadOpenOffers(
      { limit: 5 },
      { fromDb: async () => [], asOf: async () => ({ asOf: at, source: 'rpc' }), fromSnapshot: () => [], snapshotSource: () => snapshotSource(snap, true) }
    );
    expect(r.source).toEqual({ source: 'rpc', asOf: at.toISOString(), fallback: false, reason: null });
  });
});
