import { describe, expect, test } from 'bun:test';
import { createSlotQueue, inBackground, JupiterBusyError, takeSlotWith } from './client.ts';

describe('Jupiter slot queue', () => {
  test('spaces slots and fails fast once the wait passes the cap', () => {
    let t = 0;
    const q = createSlotQueue(1_000, 3_000, () => t);
    expect([q.reserve(), q.reserve(), q.reserve(), q.reserve()]).toEqual([0, 1_000, 2_000, 3_000]);
    expect(() => q.reserve()).toThrow(JupiterBusyError);
    // A refused caller does not take a slot, so the queue drains on schedule
    t = 1_000;
    expect(q.reserve()).toBe(3_000);
  });
});

describe('background lane', () => {
  test('a background caller waits for headroom, so a foreground caller arriving meanwhile goes first', async () => {
    let t = 0;
    const q = createSlotQueue(2_000, 20_000, () => t);
    const order: string[] = [];
    const wait = async (ms: number) => {
      t += ms;
      await Promise.resolve();
    };
    // A warm-up burst already holds the next 6 s of slots
    q.reserve();
    q.reserve();
    q.reserve();
    const bg = takeSlotWith(q, true, wait, 4_000).then(() => order.push(`bg@${t}`));
    const fg = takeSlotWith(q, false, async (ms) => void (t += 0 * ms)).then(() => order.push('fg'));
    await Promise.all([bg, fg]);
    expect(order[0]).toBe('fg');
    expect(order[1]).toMatch(/^bg@/);
  });

  test('with an empty queue the background caller does not wait for headroom', async () => {
    let waited = 0;
    const q = createSlotQueue(2_000, 20_000, () => 0);
    await takeSlotWith(q, true, async (ms) => void (waited += ms), 4_000);
    expect(waited).toBe(0);
  });

  test('inBackground marks only the calls inside it', async () => {
    expect(await inBackground(async () => 'x')).toBe('x');
  });
});
