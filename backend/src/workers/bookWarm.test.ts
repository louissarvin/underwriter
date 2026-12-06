import { describe, expect, test } from 'bun:test';
import { readyResponse } from '../app.ts';
import type { BookWarmProgress, WarmAllOpts } from '../lib/underwriter/book.ts';
import { createBookWarm, type BookWarmDeps, type ReadyGate } from './bookWarm.ts';
import type { LockedRun } from './leader.ts';

const PROGRESS: BookWarmProgress = { total: 3, done: 3, ready: 3, failed: 0, budgetExhausted: false };

/** Controllable clock, lock and warm run. */
const harness = (opts: { lockFreeAfter?: number; deadlineMs?: number } = {}) => {
  let now = 1_000_000;
  let lockAttempts = 0;
  let finish: (p: BookWarmProgress) => void = () => undefined;
  let fail: (e: Error) => void = () => undefined;
  const warmCalls: WarmAllOpts[] = [];
  const deps: BookWarmDeps = {
    lock: async <T>(fn: () => Promise<T>): Promise<LockedRun<T>> => {
      lockAttempts++;
      if (lockAttempts <= (opts.lockFreeAfter ?? 0)) return { acquired: false };
      return { acquired: true, value: await fn() };
    },
    warm: (o) => {
      warmCalls.push(o);
      o.onProgress?.({ total: 3, done: 1, ready: 1, failed: 0, budgetExhausted: false });
      return new Promise<BookWarmProgress>((res, rej) => {
        finish = res;
        fail = rej;
      });
    },
    sleep: async () => undefined,
    now: () => now,
    jupWaitMs: () => 0,
  };
  const w = createBookWarm(deps, { deadlineMs: opts.deadlineMs ?? 180_000, keepWarmMin: 20 });
  return {
    w,
    warmCalls,
    advance: (ms: number) => (now += ms),
    finish: (p: BookWarmProgress) => finish(p),
    fail: (e: Error) => fail(e),
    lockAttempts: () => lockAttempts,
  };
};

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('boot warm-up gate', () => {
  test('a process without workers never blocks readiness', () => {
    const { w } = harness();
    expect(w.gate()).toMatchObject({ blocking: false, deadlineAt: null, status: { state: 'disabled' } });
  });

  test('blocks while running, reports progress, releases when done', async () => {
    const h = harness();
    const done = h.w.startBoot();
    await tick();
    const g = h.w.gate();
    expect(g.blocking).toBe(true);
    expect(g.status.state).toBe('running');
    expect(g.status.progress).toMatchObject({ total: 3, done: 1 });
    h.finish(PROGRESS);
    await done;
    expect(h.w.gate()).toMatchObject({ blocking: false, status: { state: 'done', progress: PROGRESS } });
  });

  test('stops blocking at the deadline even if the warm-up is still running', async () => {
    const h = harness({ deadlineMs: 180_000 });
    void h.w.startBoot();
    await tick();
    h.advance(179_999);
    expect(h.w.gate().blocking).toBe(true);
    h.advance(1);
    const g = h.w.gate();
    expect(g).toMatchObject({ blocking: false, deadlinePassed: true, status: { state: 'running' } });
  });

  test('waits for the warm lock held by another process, then warms', async () => {
    const h = harness({ lockFreeAfter: 2 });
    const done = h.w.startBoot();
    await tick();
    await tick();
    expect(h.lockAttempts()).toBe(3);
    expect(h.w.gate().status.state).toBe('running');
    h.finish(PROGRESS);
    await done;
    expect(h.w.gate().status.state).toBe('done');
  });

  test('a failed warm-up stops blocking and records why', async () => {
    const h = harness();
    const done = h.w.startBoot();
    await tick();
    h.fail(new Error('database unreachable'));
    await done;
    expect(h.w.gate()).toMatchObject({ blocking: false, status: { state: 'failed', error: 'database unreachable' } });
  });

  test('keep-warm refreshes before the book limits and skips while the boot pass runs', async () => {
    const h = harness();
    void h.w.startBoot();
    await tick();
    await h.w.keepWarm();
    expect(h.warmCalls).toHaveLength(1);
    h.finish(PROGRESS);
    await tick();
    const kw = h.w.keepWarm();
    await tick();
    expect(h.warmCalls).toHaveLength(2);
    expect(h.warmCalls[1]).toMatchObject({ refreshOlderThanMs: 25 * 60_000, maxCurveAgeMs: 25 * 60_000, contextMaxAgeMs: 70 * 60_000 });
    h.finish(PROGRESS);
    await kw;
    expect(h.w.status().keepWarm.last).toEqual(PROGRESS);
  });
});

const gate = (over: Partial<ReadyGate> = {}): ReadyGate => ({
  blocking: false,
  deadlineAt: '2026-12-09T00:03:00.000Z',
  deadlinePassed: false,
  status: { state: 'done', phase: null, startedAt: null, finishedAt: null, progress: PROGRESS, error: null, keepWarm: { everyMin: 20, lastRunAt: null, last: null, note: null } },
  ...over,
});

describe('/ready with the warm-up', () => {
  test('503 book_warming while blocking, with progress in the body', async () => {
    const r = await readyResponse({ problem: async () => null, gate: () => gate({ blocking: true, status: { ...gate().status, state: 'running' } }), leader: () => true });
    expect(r.code).toBe(503);
    expect(r.body).toMatchObject({ success: false, error: { code: 'NOT_READY', message: 'Warming the order book' }, data: { reason: 'book_warming', warmup: { state: 'running', progress: PROGRESS } } });
  });

  test('200 once the deadline passed, still reporting the running warm-up', async () => {
    const r = await readyResponse({ problem: async () => null, gate: () => gate({ deadlinePassed: true, status: { ...gate().status, state: 'running' } }), leader: () => false });
    expect(r.code).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'ready', warmup: { state: 'running', deadlinePassed: true } });
  });

  test('200 when warm', async () => {
    const r = await readyResponse({ problem: async () => null, gate: () => gate(), leader: () => true });
    expect(r.code).toBe(200);
    expect(r.body.data.warmup.state).toBe('done');
  });

  test('database problems win over the warm-up reason', async () => {
    const r = await readyResponse({ problem: async () => 'database_unreachable', gate: () => gate({ blocking: true }), leader: () => false });
    expect(r.code).toBe(503);
    expect(r.body.data.reason).toBe('database_unreachable');
  });
});

describe('boot phases', () => {
  test('/ready stays blocked through the rug universe, the book, live gates and the watch snapshot, in that order', async () => {
    const order: string[] = [];
    let releaseUniverse: () => void = () => undefined;
    let releaseWatch: () => void = () => undefined;
    const deps: BookWarmDeps = {
      lock: async <T>(fn: () => Promise<T>): Promise<LockedRun<T>> => ({ acquired: true, value: await fn() }),
      warm: async () => (order.push('book'), PROGRESS),
      before: () => (order.push('universe'), new Promise<void>((r) => (releaseUniverse = r))),
      after: () => (order.push('watch'), new Promise<void>((r) => (releaseWatch = r))),
      live: async () => void order.push('live'),
      cards: async () => void order.push('cards'),
      sleep: async () => undefined,
      now: () => 1_000_000,
      jupWaitMs: () => 0,
    };
    const w = createBookWarm(deps, { deadlineMs: 180_000, keepWarmMin: 20 });
    const done = w.startBoot();
    await tick();
    expect(w.gate()).toMatchObject({ blocking: true, status: { state: 'running', phase: 'rug_universe' } });
    releaseUniverse();
    await tick();
    await tick();
    expect(w.gate()).toMatchObject({ blocking: true, status: { phase: 'watch' } });
    releaseWatch();
    await done;
    expect(order).toEqual(['universe', 'book', 'live', 'watch', 'cards']);
    expect(w.gate()).toMatchObject({ blocking: false, status: { state: 'done', phase: null } });
  });

  test('a failed watch snapshot does not fail the warm-up', async () => {
    const w = createBookWarm(
      {
        lock: async <T>(fn: () => Promise<T>): Promise<LockedRun<T>> => ({ acquired: true, value: await fn() }),
        warm: async () => PROGRESS,
        after: async () => Promise.reject(new Error('watch down')),
        sleep: async () => undefined,
        now: () => 0,
        jupWaitMs: () => 0,
      },
      { deadlineMs: 180_000, keepWarmMin: 20 }
    );
    await w.startBoot();
    expect(w.status().state).toBe('done');
  });
});
