import { createHash } from 'node:crypto';
import type { Prisma } from '../../../prisma/generated/client.js';
import { prismaQuery } from '../prisma.ts';
import { CG_BASE_URL, cgGet, errorStatus, liveCallCount, type Query } from './client.ts';
import { FILL_MAX_CALLS, FIXTURE_MODE, FixtureMissingError, fillAllows, readFixture, writeFixture } from './fixtures.ts';
import type { DataSource, Provenance } from './provenance.ts';
import { recordCacheHit } from './usage.ts';

export const SOURCE_BASE: Record<DataSource, string> = {
  coingecko: CG_BASE_URL,
  jupiter: 'https://api.jup.ag',
  offerbook: 'https://api.offerbook.jup.ag/api/v1',
};

const DAY = 86_400;
/** Responses that cannot change (OHLCV pages ending well in the past). */
export const IMMUTABLE_TTL = 365 * DAY;

/** Our TTLs in seconds; each is >= the upstream cache from the verified docs, so we never pay for identical data. */
export const TTL = {
  ohlcvRecent: 60, // upstream 10 s
  ohlcvClosed: IMMUTABLE_TTL,
  tokenData: 120, // upstream 10 s
  tokenInfo: 15 * 60, // upstream 60 s; authorities and holder split move slowly
  topHolders: 15 * 60, // upstream 60 s
  holdersChart: 60 * 60, // upstream 60 s; daily points
  liquidityEvents: 10 * 60, // upstream 0 s
  livePrice: 30, // upstream 0 s on paid
  fearGreed: 60 * 60, // upstream 60 s; daily series
  jupQuote: 60,
  jupLend: 5 * 60,
  jupTokens: 5 * 60, // audit and organic stats are aggregates; no upstream cache documented
  jupPrice: 30,
  poolsMulti: 120, // upstream 10 s paid; locked liquidity only updates daily
  topHoldersPnl: 60 * 60, // upstream 60 s; one call per mint, so keep repeat views free
  offerbookRec: 10 * 60,
} as const;

/** Recursively key-sorted JSON so equal bodies hash equally. */
export const canonicalJson = (v: unknown): string => {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonicalJson(x))).join(',')}]`;
  const entries = Object.entries(v as Record<string, unknown>)
    .filter(([, x]) => x !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonicalJson(x)}`).join(',')}}`;
};

export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Drops undefined values and stringifies the rest, sorted by key. */
export const normalizeQuery = (q: Query): Record<string, string> =>
  Object.fromEntries(
    Object.entries(q)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, String(v)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );

export const cacheKey = (source: DataSource, path: string, query: Query): string => {
  const qs = new URLSearchParams(normalizeQuery(query)).toString();
  return `${source}:${path}${qs ? `?${qs}` : ''}`;
};

export interface Cached<T> {
  body: T;
  sha256: string;
  fetchedAt: string;
  endpoint: string;
  provenance: Provenance;
  from: 'memory' | 'db' | 'fixture' | 'live';
  /** True when served past TTL because the live call failed. */
  stale: boolean;
}

interface Entry {
  body: unknown;
  sha256: string;
  fetchedAt: number;
  ttlSec: number;
  bytes: number;
}

interface NegEntry {
  err: unknown;
  until: number;
}

const MAX_MEM_BYTES = 64 * 1024 * 1024;
const mem = new Map<string, Entry>();
const neg = new Map<string, NegEntry>();
const inflight = new Map<string, Promise<Cached<unknown>>>();
let memBytes = 0;

const memSet = (key: string, e: Entry): void => {
  const old = mem.get(key);
  if (old) memBytes -= old.bytes;
  mem.delete(key);
  mem.set(key, e);
  memBytes += e.bytes;
  for (const [k, v] of mem) {
    if (memBytes <= MAX_MEM_BYTES) break;
    mem.delete(k);
    memBytes -= v.bytes;
  }
};

const memGet = (key: string): Entry | undefined => {
  const e = mem.get(key);
  if (e) {
    mem.delete(key);
    mem.set(key, e);
  }
  return e;
};

const isFresh = (e: { fetchedAt: number; ttlSec: number }): boolean => Date.now() - e.fetchedAt < e.ttlSec * 1000;

// Degrade to memory-only if the ApiCache table is missing or the DB is unreachable
let dbDisabled = false;

const onDbError = (err: unknown): void => {
  const code = (err as { code?: string }).code;
  const msg = err instanceof Error ? err.message : String(err);
  if (code === 'P2021' || code === 'P1001' || code === 'ECONNREFUSED' || /does not exist|ECONNREFUSED|connect/i.test(msg)) {
    if (!dbDisabled) console.warn(JSON.stringify({ level: 'warn', mod: 'apiCache', msg: 'DB cache disabled, memory only', code }));
    dbDisabled = true;
    return;
  }
  console.warn(JSON.stringify({ level: 'warn', mod: 'apiCache', msg: 'DB cache error', code, err: msg.slice(0, 200) }));
};

// Postgres btree rows max out at 2704 bytes; 100-mint price paths are ~4.3 KB (pkey and the [source, path] index)
const MAX_DB_TEXT = 512;

/** ApiCache primary key: the readable cache key, or a sha256 of it when too long to index. */
export const dbKeyFor = (source: DataSource, key: string): string =>
  key.length > MAX_DB_TEXT ? `${source}:sha256:${sha256Hex(key)}` : key;

/** ApiCache.path: shortened with a hash when too long to index; the full request is in the fixture/provenance. */
export const dbPathFor = (path: string): string =>
  path.length > MAX_DB_TEXT ? `${path.slice(0, 256)}...[${path.length} chars sha256:${sha256Hex(path)}]` : path;

const dbRead = async (source: DataSource, key: string): Promise<Entry | null> => {
  if (dbDisabled) return null;
  try {
    const row = await prismaQuery.apiCache.findUnique({ where: { key: dbKeyFor(source, key) } });
    if (!row) return null;
    return { body: row.body, sha256: row.sha256, fetchedAt: row.fetchedAt.getTime(), ttlSec: row.ttlSec, bytes: 0 };
  } catch (err) {
    onDbError(err);
    return null;
  }
};

const dbWrite = async (key: string, source: DataSource, path: string, e: Entry): Promise<void> => {
  if (dbDisabled) return;
  const id = dbKeyFor(source, key);
  const data = {
    source,
    path: dbPathFor(path),
    body: e.body as Prisma.InputJsonValue,
    sha256: e.sha256,
    fetchedAt: new Date(e.fetchedAt),
    ttlSec: e.ttlSec,
  };
  try {
    await prismaQuery.apiCache.upsert({ where: { key: id }, create: { key: id, ...data }, update: data });
  } catch (err) {
    onDbError(err);
  }
};

const reportedMissing = new Set<string>();

/** Logs each missing fixture key once, so a replay gap is visible without a stack trace per request. */
const missingFixture = (key: string): FixtureMissingError => {
  if (!reportedMissing.has(key) && reportedMissing.size < 10_000) {
    reportedMissing.add(key);
    console.warn(JSON.stringify({ level: 'warn', mod: 'apiCache', msg: 'fixture missing', mode: FIXTURE_MODE, key: key.slice(0, 400) }));
  }
  return new FixtureMissingError(key);
};

/** Client errors that will not change on retry; cached briefly so bad input cannot burn credits. */
const NEG_STATUSES = new Set([400, 404, 422]);
const NEG_TTL_MS = 10 * 60 * 1000;
// Unknown to Coingecko (unlisted or unindexed collateral): retried every 10 min it cost a credit a cycle per mint for
// nothing (67 errors in 13 min on the live smoke). 6 h still picks up a newly indexed launchpad token the same day.
const NOT_FOUND_TTL_MS = 6 * 3600 * 1000;
export const NEG_MAX_ENTRIES = 5_000;

/** Keeps the negative cache bounded: expired entries go first, then the oldest inserted until it fits. */
export const pruneNegative = <V extends { until: number }>(m: Map<string, V>, now: number, max = NEG_MAX_ENTRIES): void => {
  if (m.size <= max) return;
  for (const [k, v] of m) if (v.until <= now) m.delete(k);
  for (const k of m.keys()) {
    if (m.size <= max) break;
    m.delete(k);
  }
};

const toCached = <T>(source: DataSource, path: string, q: Record<string, string>, e: Entry, from: Cached<T>['from'], stale = false): Cached<T> => {
  const endpoint = `${SOURCE_BASE[source]}${path}`;
  const fetchedAt = new Date(e.fetchedAt).toISOString();
  return {
    body: e.body as T,
    sha256: e.sha256,
    fetchedAt,
    endpoint,
    provenance: { source, endpoint, params: q, sha256: e.sha256, fetchedAt },
    from,
    stale,
  };
};

/**
 * Read-through cache: memory LRU, then fixtures (replay mode) or ApiCache row, then the live fetcher.
 * Concurrent identical requests share one upstream call.
 */
export const cached = async <T>(
  source: DataSource,
  path: string,
  query: Query,
  ttlSec: number,
  fetcher: () => Promise<T>
): Promise<Cached<T>> => {
  const q = normalizeQuery(query);
  const key = cacheKey(source, path, q);

  const m = memGet(key);
  if (m && isFresh(m)) {
    // In replay every memory entry came from a fixture
    if (source === 'coingecko') recordCacheHit(path, FIXTURE_MODE === 'replay');
    return toCached<T>(source, path, q, m, 'memory');
  }
  const n = neg.get(key);
  if (n && n.until > Date.now()) throw n.err;

  const pending = inflight.get(key);
  if (pending) return pending as Promise<Cached<T>>;

  const run = async (): Promise<Cached<T>> => {
    if (FIXTURE_MODE === 'replay' || FIXTURE_MODE === 'fill') {
      const f = await readFixture(source, key);
      if (f) {
        const e: Entry = { body: f.body, sha256: f.sha256, fetchedAt: Date.parse(f.fetchedAt), ttlSec: IMMUTABLE_TTL, bytes: 0 };
        e.bytes = canonicalJson(f.body).length;
        memSet(key, e);
        return toCached<T>(source, path, q, e, 'fixture');
      }
      // Every source is strict in replay: a live Jupiter or Offerbook answer would make replayed results drift
      if (FIXTURE_MODE === 'replay' || !fillAllows(key)) throw missingFixture(key);
      if (source === 'coingecko' && FILL_MAX_CALLS !== null && liveCallCount() >= FILL_MAX_CALLS) throw missingFixture(key);
    }

    // fill skips the DB so a fresh row cannot stop the missing fixture from being written
    const d = FIXTURE_MODE === 'fill' ? null : await dbRead(source, key);
    if (d && isFresh(d)) {
      d.bytes = canonicalJson(d.body).length;
      memSet(key, d);
      return toCached<T>(source, path, q, d, 'db');
    }

    let body: T;
    try {
      body = await fetcher();
    } catch (err) {
      const status = errorStatus(err) ?? (err as { status?: number }).status;
      if (status !== undefined && NEG_STATUSES.has(status)) {
        neg.set(key, { err, until: Date.now() + (status === 404 ? NOT_FOUND_TTL_MS : NEG_TTL_MS) });
        pruneNegative(neg, Date.now());
        throw err;
      }
      const stale = m ?? d;
      if (stale) {
        console.warn(JSON.stringify({ level: 'warn', mod: 'apiCache', msg: 'serving stale after upstream error', key, status }));
        return toCached<T>(source, path, q, stale, m ? 'memory' : 'db', true);
      }
      throw err;
    }

    const json = canonicalJson(body);
    const e: Entry = { body, sha256: sha256Hex(json), fetchedAt: Date.now(), ttlSec, bytes: json.length };
    memSet(key, e);
    neg.delete(key);
    await dbWrite(key, source, path, e);
    if (FIXTURE_MODE === 'record' || FIXTURE_MODE === 'fill') {
      await writeFixture({ key, source, path, query: q, sha256: e.sha256, fetchedAt: new Date(e.fetchedAt).toISOString(), body });
    }
    return toCached<T>(source, path, q, e, 'live');
  };

  const p = run()
    .then((r) => {
      if (source === 'coingecko' && r.from !== 'live') recordCacheHit(path, r.from === 'fixture' || FIXTURE_MODE === 'replay');
      return r;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p as Promise<Cached<unknown>>);
  return p;
};

/** Test helper. */
export const _resetMemoryCache = (): void => {
  mem.clear();
  neg.clear();
  memBytes = 0;
};

/** Cached Coingecko GET; path and query are recorded verbatim in provenance. */
export const cgCached = <T>(path: string, query: Query, ttlSec: number): Promise<Cached<T>> =>
  cached<T>('coingecko', path, query, ttlSec, () => cgGet<T>(path, query));
