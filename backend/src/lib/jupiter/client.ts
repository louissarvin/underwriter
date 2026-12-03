import { AsyncLocalStorage } from 'node:async_hooks';
import { JUPITER_API_KEY, JUPITER_MAX_QUEUE_MS } from '../../config/main-config.ts';
import { sleep } from '../../utils/miscUtils.ts';

export const JUP_BASE_URL = 'https://api.jup.ag';

// Swap, Price, Tokens and Lend share one bucket: keyless 0.5 RPS, free key 1 RPS. JUPITER_RPS overrides for a paid
// tier; it is capped at 0.5 without a key, since the keyless limit does not change with config.
const JUPITER_RPS = Number(process.env.JUPITER_RPS) || (JUPITER_API_KEY ? 1 : 0.5);
export const JUPITER_EFFECTIVE_RPS = Math.max(0.1, Math.min(JUPITER_API_KEY ? 50 : 0.5, JUPITER_RPS));
const MIN_INTERVAL_MS = Math.round(1000 / JUPITER_EFFECTIVE_RPS);

/** The rate-slot queue is full; callers should answer 503 instead of waiting past the request timeout. */
export class JupiterBusyError extends Error {
  constructor(readonly waitMs: number) {
    super(`Jupiter queue full: next slot in ${waitMs} ms`);
    this.name = 'JupiterBusyError';
  }
}

/** Evenly spaced request slots; reserve() returns the wait for the next one or throws when it exceeds maxWaitMs. */
export const createSlotQueue = (intervalMs: number, maxWaitMs: number, now: () => number = Date.now) => {
  let nextSlot = 0;
  return {
    reserve: (): number => {
      const t = now();
      const at = Math.max(t, nextSlot);
      // Unbounded queueing let a few clients stall every pricing path, so refuse once the wait passes the cap
      if (at - t > maxWaitMs) throw new JupiterBusyError(at - t);
      nextSlot = at + intervalMs;
      return at - t;
    },
    waitMs: (): number => Math.max(0, nextSlot - now()),
  };
};

const slots = createSlotQueue(MIN_INTERVAL_MS, JUPITER_MAX_QUEUE_MS);

/** Milliseconds until a new caller would get a slot. */
export const jupQueueWaitMs = (): number => slots.waitMs();

// Background work (warm-ups, watch refreshes, workers) only takes a slot when the queue is this close to empty, so a
// page request never queues behind a warm-up burst (live smoke 2026-12-10: 20 to 40 s cold pages at 0.5 RPS)
export const BACKGROUND_HEADROOM_MS = MIN_INTERVAL_MS * 2;
const lane = new AsyncLocalStorage<'background'>();

/** Runs fn with every Jupiter call inside it in the background lane. */
export const inBackground = <T>(fn: () => Promise<T>): Promise<T> => lane.run('background', fn);

/** Slot wait for one call: background callers first wait for headroom, foreground callers reserve at once. */
export const takeSlotWith = async (q: Pick<ReturnType<typeof createSlotQueue>, 'reserve' | 'waitMs'>, background: boolean, wait: (ms: number) => Promise<void>, headroomMs = BACKGROUND_HEADROOM_MS): Promise<void> => {
  if (background) while (q.waitMs() > headroomMs) await wait(Math.min(500, Math.max(50, q.waitMs() - headroomMs)));
  const ms = q.reserve();
  if (ms > 0) await wait(ms);
};

const takeSlot = (): Promise<void> => takeSlotWith(slots, lane.getStore() === 'background', sleep);

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly bodySnippet: string
  ) {
    super(`HTTP ${status} from ${url}`);
    this.name = 'HttpError';
  }
}

/** Rate limited GET against api.jup.ag; retries 429 and 5xx twice. */
export const jupGet = async <T>(path: string, query: Record<string, string> = {}): Promise<T> => {
  const qs = new URLSearchParams(query).toString();
  const url = `${JUP_BASE_URL}${path}${qs ? `?${qs}` : ''}`;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (JUPITER_API_KEY) headers['x-api-key'] = JUPITER_API_KEY;

  for (let attempt = 0; ; attempt++) {
    await takeSlot();
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
    if (res.ok) return (await res.json()) as T;
    const text = (await res.text()).slice(0, 300);
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      const waitMs = reset > 0 ? Math.min(60_000, Math.max(1000, reset * 1000 - Date.now())) : 2000 * (attempt + 1);
      await sleep(waitMs);
      continue;
    }
    throw new HttpError(res.status, url, text);
  }
};
