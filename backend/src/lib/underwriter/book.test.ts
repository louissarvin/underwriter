import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { cardTargets, clearScoredBookCache, mintFreshness, rowDollars, filterRows, getScoredBook, pageOf, rowGate, sortRows, warmPolicy, type BookRow, type ScoredBook } from './book.ts';

const row = (offer: string, edge: number | null, verdict: BookRow['verdict'], status: BookRow['status'] = 'priced', symbol: string | null = 'BONK'): BookRow =>
  ({ offer, edge, verdict, status, symbol, collateralMint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' }) as unknown as BookRow;

const ROWS: BookRow[] = [
  row('E', 0.1, 'generous'),
  row('C', 0.1, 'generous'),
  row('A', -0.2, 'underpriced'),
  row('D', 0, 'fair'),
  row('B', 0, 'fair'),
  row('P', null, null, 'pending'),
  row('Z', 0.5, 'over_limit', 'priced', 'WIF'),
];

describe('sortRows', () => {
  test('ties break on the offer pubkey, unpriced rows last', () => {
    expect(sortRows(ROWS, 'edge_desc').map((r) => r.offer)).toEqual(['Z', 'C', 'E', 'B', 'D', 'A', 'P']);
    expect(sortRows(ROWS, 'edge_asc').map((r) => r.offer)).toEqual(['A', 'B', 'D', 'C', 'E', 'Z', 'P']);
  });
  test('order does not depend on input order', () => {
    const a = sortRows(ROWS, 'edge_desc').map((r) => r.offer);
    const b = sortRows([...ROWS].reverse(), 'edge_desc').map((r) => r.offer);
    expect(b).toEqual(a);
  });
});

describe('profit and size sorts', () => {
  const r = (offer: string, profit: number | null, size: number | null, status: BookRow['status'] = 'priced') =>
    ({ offer, status, edge: 0.9, expectedProfitUsd: profit, remainingPrincipalUsd: size }) as unknown as BookRow;
  // Dust at +90% edge must not outrank a large offer with a thin edge
  const rows = [r('dust', 0.25, 97), r('big', 120, 50_000), r('tie2', 5, 1_000), r('tie1', 5, 1_000), r('neg', -3, 2_000), r('nobe', null, 3_000), r('pend', null, 4_000, 'pending'), r('nousd', null, null, 'error')];
  test('profit_desc: dollars first, no break-even after negatives, unpriced last, pubkey tiebreak', () => {
    expect(sortRows(rows, 'profit_desc').map((x) => x.offer)).toEqual(['big', 'tie1', 'tie2', 'dust', 'neg', 'nobe', 'nousd', 'pend']);
  });
  test('size_desc: remaining principal USD, unsized last, priced or not', () => {
    expect(sortRows(rows, 'size_desc').map((x) => x.offer)).toEqual(['big', 'pend', 'nobe', 'neg', 'tie1', 'tie2', 'dust', 'nousd']);
  });
});

describe('rowDollars', () => {
  test('TROLL-style dust: $97 for 1 day at +91% edge is about a quarter of profit', () => {
    expect(rowDollars(97, 0.91, 0.0004, 1)).toEqual({ expectedProfitUsd: 0.24, expectedLossUsd: 0.04 });
  });
  test('no break-even means no profit figure; no USD means neither', () => {
    expect(rowDollars(10_000, null, 0.02, 7)).toEqual({ expectedProfitUsd: null, expectedLossUsd: 200 });
    expect(rowDollars(null, 0.1, 0.02, 7)).toEqual({ expectedProfitUsd: null, expectedLossUsd: null });
  });
});

describe('filterRows', () => {
  test('verdict list keeps only matching priced rows', () => {
    expect(filterRows(ROWS, { verdict: ['fair'] }).map((r) => r.offer).sort()).toEqual(['B', 'D']);
    expect(filterRows(ROWS, { verdict: ['fair', 'over_limit'] })).toHaveLength(3);
  });
  test('no or empty verdict list keeps everything, pending included', () => {
    expect(filterRows(ROWS, {})).toHaveLength(ROWS.length);
    expect(filterRows(ROWS, { verdict: [] })).toHaveLength(ROWS.length);
  });
  test('q matches symbol substring or mint prefix, case-insensitive', () => {
    expect(filterRows(ROWS, { q: 'wi' }).map((r) => r.offer)).toEqual(['Z']);
    expect(filterRows(ROWS, { q: 'dezx' })).toHaveLength(ROWS.length);
    expect(filterRows(ROWS, { q: 'b263' })).toHaveLength(0);
  });
});

describe('pageOf', () => {
  const sorted = sortRows(ROWS, 'edge_desc');
  test('offset, total and nextOffset', () => {
    const p1 = pageOf(sorted, 0, 3, 't');
    expect(p1.rows.map((r) => r.offer)).toEqual(['Z', 'C', 'E']);
    expect(p1.page).toEqual({ offset: 0, limit: 3, total: 7, nextOffset: 3, snapshotAt: 't' });
    const p3 = pageOf(sorted, 6, 3, 't');
    expect(p3.rows.map((r) => r.offer)).toEqual(['P']);
    expect(p3.page.nextOffset).toBeNull();
    expect(pageOf(sorted, 50, 3, 't').rows).toEqual([]);
  });
  test('pages concatenate to the full sorted list with no gaps or repeats', () => {
    const seen: string[] = [];
    for (let off: number | null = 0; off !== null; ) {
      const p: ReturnType<typeof pageOf<BookRow>> = pageOf(sorted, off, 2, 't');
      seen.push(...p.rows.map((r) => r.offer));
      off = p.page.nextOffset;
    }
    expect(seen).toEqual(sorted.map((r) => r.offer));
  });
  test('filtered total counts after the verdict filter', () => {
    expect(pageOf(sortRows(filterRows(ROWS, { verdict: ['fair'] }), 'edge_desc'), 0, 1, 't').page).toMatchObject({ total: 2, nextOffset: 1 });
  });
});

describe('getScoredBook', () => {
  afterEach(() => setSystemTime());
  const fake = (rows: BookRow[]): ScoredBook => ({ open: rows.length, funded: rows.length, fundingUnknown: 0, source: { source: 'rpc', asOf: null, fallback: false, reason: null }, skipped: {}, warnings: [], rows, lm: {} as ScoredBook['lm'], priceProvenance: [], snapshotAt: 't' });

  test('concurrent misses share one computation and later calls hit the cache', async () => {
    clearScoredBookCache();
    let calls = 0;
    const compute = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return fake(ROWS.filter((r) => r.status === 'priced'));
    };
    const q = { side: 'lend' as const, mint: 'TestMint1111111111111111111111111111111111' };
    const [a, b] = await Promise.all([getScoredBook(q, compute), getScoredBook(q, compute)]);
    expect(a).toBe(b);
    await getScoredBook(q, compute);
    expect(calls).toBe(1);
    await getScoredBook({ ...q, side: 'borrow' }, compute);
    expect(calls).toBe(2);
  });

  test('past TTL the stale rows come back at once while one background re-score runs', async () => {
    clearScoredBookCache();
    const t0 = new Date('2026-12-10T00:00:00Z').getTime();
    setSystemTime(new Date(t0));
    let calls = 0;
    let release: () => void = () => undefined;
    const compute = async () => {
      calls++;
      if (calls > 1) await new Promise<void>((r) => (release = r));
      return { ...fake([]), snapshotAt: `run${calls}` };
    };
    const q = { side: 'lend' as const, mint: 'TestMint3333333333333333333333333333333333' };
    expect((await getScoredBook(q, compute)).snapshotAt).toBe('run1');
    setSystemTime(new Date(t0 + 60_000));
    const [a, b] = await Promise.all([getScoredBook(q, compute), getScoredBook(q, compute)]);
    expect(a.snapshotAt).toBe('run1');
    expect(a.stale).toBe(true);
    expect(b.stale).toBe(true);
    expect(calls).toBe(2);
    release();
    await Bun.sleep(0);
    const fresh = await getScoredBook(q, compute);
    expect(fresh.snapshotAt).toBe('run2');
    expect(fresh.stale).toBeUndefined();
  });

  test('past the max staleness the request waits for a fresh score', async () => {
    clearScoredBookCache();
    const t0 = new Date('2026-12-10T00:00:00Z').getTime();
    setSystemTime(new Date(t0));
    let calls = 0;
    const compute = async () => ({ ...fake([]), snapshotAt: `run${++calls}` });
    const q = { side: 'lend' as const, mint: 'TestMint4444444444444444444444444444444444' };
    await getScoredBook(q, compute);
    setSystemTime(new Date(t0 + 31 * 60_000));
    const r = await getScoredBook(q, compute);
    expect(r.snapshotAt).toBe('run2');
    expect(r.stale).toBeUndefined();
  });

  test('a failed computation is not cached', async () => {
    clearScoredBookCache();
    let calls = 0;
    const q = { side: 'lend' as const, mint: 'TestMint2222222222222222222222222222222222' };
    await expect(getScoredBook(q, async () => (calls++, Promise.reject(new Error('db down'))))).rejects.toThrow('db down');
    await getScoredBook(q, async () => (calls++, fake([])));
    expect(calls).toBe(2);
  });
});

describe('warmPolicy: a page request never waits once anything is priced', () => {
  test.each([
    [{ replay: false, model: 'ready', cold: 0, ready: 90 }, 'none'],
    [{ replay: false, model: 'ready', cold: 5, ready: 90 }, 'background'],
    [{ replay: false, model: 'previous_day', cold: 5, ready: 1 }, 'background'],
    [{ replay: false, model: 'ready', cold: 94, ready: 0 }, 'wait_deadline'],
    [{ replay: false, model: 'building', cold: 94, ready: 0 }, 'model_warming'],
    [{ replay: true, model: 'ready', cold: 5, ready: 90 }, 'wait_all'],
  ] as const)('%o -> %s', (input, want) => {
    expect(warmPolicy(input)).toBe(want);
  });
});

describe('gate filter', () => {
  const brief = (gate: 'clean' | 'caution') => ({ gate, reasons: [], codes: [], errors: [], timing: 'current_only' as const });
  const gates: Record<string, ReturnType<typeof brief> | null> = { A: brief('clean'), B: brief('caution'), C: null };
  const lookup = (m: string) => gates[m] ?? null;
  test('priced rows read the cached gate; no round or unpriced is unknown', () => {
    expect(rowGate({ status: 'priced', collateralMint: 'A' }, lookup)).toBe('clean');
    expect(rowGate({ status: 'priced', collateralMint: 'B' }, lookup)).toBe('caution');
    expect(rowGate({ status: 'priced', collateralMint: 'C' }, lookup)).toBe('unknown');
    expect(rowGate({ status: 'pending', collateralMint: 'A' }, lookup)).toBe('unknown');
  });
});

describe('rate card pre-warm targets', () => {
  const r = (offer: string, mint: string, usd: number, verdict: BookRow['verdict'], status: BookRow['status'] = 'priced') =>
    ({ ...row(offer, 0.1, verdict, status), collateralMint: mint, principalUsd: usd, principalUi: 1, remainingUi: 1 }) as BookRow;
  test('featured generous clean offers first, then the largest, one card per mint and principal bucket', () => {
    const rows = [r('a', 'M1', 50_000, 'generous'), r('b', 'M2', 40_000, 'fair'), r('c', 'M1', 48_000, 'generous'), r('d', 'M3', 100, 'generous'), r('e', 'M4', 90_000, 'generous', 'pending')];
    const gate = (x: BookRow) => (x.collateralMint === 'M3' || x.collateralMint === 'M1' ? 'clean' : 'caution') as never;
    const t = cardTargets(rows, gate);
    // a and c share M1 and the 65,536 bucket; e is unpriced
    expect(t).toEqual([
      { mint: 'M1', principalUsd: 65_536 },
      { mint: 'M3', principalUsd: 128 },
      { mint: 'M2', principalUsd: 32_768 },
    ]);
  });
});

describe('mintFreshness: priced rows never vanish while a mint re-warms', () => {
  const M = 60_000;
  const H = 3600_000;
  test('live: fresh inside the ready and context limits, stale (still priced) up to 3 h, then cold', () => {
    expect(mintFreshness({ readyAgeMs: 30 * M, contextAgeMs: 30 * M, replay: false })).toBe('fresh');
    // The old stall: 55 to 60 min after a curve, re-warms returned the same cached curve and the mint stayed unpriced
    expect(mintFreshness({ readyAgeMs: 57 * M, contextAgeMs: 57 * M, replay: false })).toBe('stale');
    expect(mintFreshness({ readyAgeMs: 10 * M, contextAgeMs: 2.5 * H, replay: false })).toBe('stale');
    expect(mintFreshness({ readyAgeMs: 3.1 * H, contextAgeMs: 30 * M, replay: false })).toBe('cold');
    expect(mintFreshness({ readyAgeMs: null, contextAgeMs: 1 * M, replay: false })).toBe('cold');
    expect(mintFreshness({ readyAgeMs: 1 * M, contextAgeMs: null, replay: false })).toBe('cold');
  });
  test('replay: a warmed mint stays fresh however long the process runs', () => {
    for (const age of [57 * M, 2.5 * H, 3.5 * H, 30 * 24 * H]) expect(mintFreshness({ readyAgeMs: age, contextAgeMs: age, replay: true })).toBe('fresh');
    expect(mintFreshness({ readyAgeMs: null, contextAgeMs: null, replay: true })).toBe('cold');
  });
});

