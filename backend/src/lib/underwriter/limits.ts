/** Runs fn over items with at most `n` in flight; results keep input order. */
export const mapLimit = async <T, R>(items: readonly T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> => {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
};

export const TIMED_OUT = Symbol('timed-out');

/** Races p against a timer without cancelling p, so slow work can still fill a cache in the background. */
export const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
};

/** Concurrent calls with the same key share one run; different keys run independently. */
export const createSingleFlight = <T>() => {
  const inflight = new Map<string, Promise<T>>();
  return (key: string, fn: () => Promise<T>): Promise<T> => {
    const pending = inflight.get(key);
    if (pending) return pending;
    const p = fn().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  };
};

/** Small TTL map with inflight dedupe and a size cap (oldest evicted first). */
export class TtlCache<V> {
  private readonly items = new Map<string, { at: number; value: V }>();
  private readonly inflight = new Map<string, Promise<V>>();

  constructor(
    private readonly ttlMs: number,
    private readonly max: number
  ) {}

  peek(key: string, maxAgeMs = this.ttlMs): V | undefined {
    const e = this.items.get(key);
    return e && Date.now() - e.at < maxAgeMs ? e.value : undefined;
  }

  /** Last value regardless of age, with its age in ms. */
  stale(key: string): { value: V; ageMs: number } | undefined {
    const e = this.items.get(key);
    return e ? { value: e.value, ageMs: Date.now() - e.at } : undefined;
  }

  set(key: string, value: V): void {
    this.items.delete(key);
    this.items.set(key, { at: Date.now(), value });
    while (this.items.size > this.max) {
      const oldest = this.items.keys().next().value as string;
      this.items.delete(oldest);
    }
  }

  async get(key: string, load: () => Promise<V>, maxAgeMs = this.ttlMs): Promise<V> {
    const hit = this.peek(key, maxAgeMs);
    if (hit !== undefined) return hit;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const p = load()
      .then((v) => {
        this.set(key, v);
        return v;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /**
   * Like get, but a value up to staleMs past its TTL is returned at once while one background load refreshes it.
   * A failed background load keeps the old value and goes to onError.
   */
  async getStale(key: string, load: () => Promise<V>, staleMs: number, onError: (err: unknown) => void = () => undefined): Promise<V> {
    const e = this.items.get(key);
    if (e) {
      const age = Date.now() - e.at;
      if (age < this.ttlMs) return e.value;
      if (age < this.ttlMs + staleMs) {
        if (!this.inflight.has(key)) this.get(key, load, 0).catch(onError);
        return e.value;
      }
    }
    return this.get(key, load);
  }

  isLoading(key: string): boolean {
    return this.inflight.has(key);
  }

  clear(): void {
    this.items.clear();
  }
}
