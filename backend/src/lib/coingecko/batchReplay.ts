import { canonicalJson } from './cache.ts';
import { FIXTURE_MODE, FixtureMissingError, listFixtureFiles, readFixtureFile, type FixtureFile } from './fixtures.ts';
import type { DataSource } from './provenance.ts';

/** Where a batch endpoint carries its comma-separated id list: the path tail, or one query param. */
export type BatchSpec =
  | { source: DataSource; pathPrefix: string; query: Record<string, string | number | boolean> }
  | { source: DataSource; path: string; param: string; query?: Record<string, string | number | boolean> };

export interface BatchCall {
  path: string;
  query: Record<string, string | number | boolean>;
  /** Requested ids this call answers; a recorded call may hold more, which callers ignore. */
  ids: string[];
}

const fixtureCache = new Map<DataSource, Promise<FixtureFile[]>>();

const loadFixtures = (source: DataSource): Promise<FixtureFile[]> => {
  let p = fixtureCache.get(source);
  if (!p) {
    p = (async () => {
      const out: FixtureFile[] = [];
      for (const file of await listFixtureFiles(source)) out.push(await readFixtureFile(file));
      return out;
    })();
    fixtureCache.set(source, p);
  }
  return p;
};

const sameQuery = (a: Record<string, string>, b: Record<string, string | number | boolean>, skip?: string): boolean =>
  canonicalJson(Object.fromEntries(Object.entries(a).filter(([k]) => k !== skip))) ===
  canonicalJson(Object.fromEntries(Object.entries(b).map(([k, v]) => [k, String(v)])));

const recordedIds = (spec: BatchSpec, f: FixtureFile): string[] | null => {
  if (f.source !== spec.source) return null;
  if ('pathPrefix' in spec) return f.path.startsWith(spec.pathPrefix) && sameQuery(f.query, spec.query) ? f.path.slice(spec.pathPrefix.length).split(',') : null;
  const list = f.query[spec.param];
  return f.path === spec.path && list !== undefined && sameQuery(f.query, spec.query ?? {}, spec.param) ? list.split(',') : null;
};

const callFor = (spec: BatchSpec, list: string[], ids: string[]): BatchCall =>
  'pathPrefix' in spec
    ? { path: `${spec.pathPrefix}${list.join(',')}`, query: spec.query, ids }
    : { path: spec.path, query: { ...(spec.query ?? {}), [spec.param]: list.join(',') }, ids };

const chunked = (spec: BatchSpec, ids: string[], max: number): BatchCall[] => {
  const out: BatchCall[] = [];
  for (let i = 0; i < ids.length; i += max) out.push(callFor(spec, ids.slice(i, i + max), ids.slice(i, i + max)));
  return out;
};

/**
 * Calls to make for a batch endpoint whose cache key is the exact id set. Live: plain chunks. Replay: each id is served
 * by the latest recorded call that holds it, so a different mix of ids still replays; ids no recording holds throw.
 * Fill: as replay, plus new chunks for the uncovered ids (recorded by the cache).
 */
export const planBatch = async (spec: BatchSpec, ids: string[], max: number): Promise<BatchCall[]> => {
  if (FIXTURE_MODE !== 'replay' && FIXTURE_MODE !== 'fill') return chunked(spec, ids, max);
  const best = new Map<string, FixtureFile>();
  for (const f of await loadFixtures(spec.source)) {
    const list = recordedIds(spec, f);
    if (!list) continue;
    for (const id of list) {
      const prev = best.get(id);
      if (!prev || f.fetchedAt > prev.fetchedAt || (f.fetchedAt === prev.fetchedAt && f.sha256 > prev.sha256)) best.set(id, f);
    }
  }
  const groups = new Map<FixtureFile, string[]>();
  const missing: string[] = [];
  for (const id of ids) {
    const f = best.get(id);
    if (!f) missing.push(id);
    else groups.set(f, [...(groups.get(f) ?? []), id]);
  }
  if (missing.length && FIXTURE_MODE === 'replay') {
    const where = 'pathPrefix' in spec ? spec.pathPrefix : `${spec.path}?${spec.param}=`;
    throw new FixtureMissingError(`${spec.source}:${where}${missing.join(',')}`);
  }
  if (missing.length) fixtureCache.delete(spec.source);
  const recorded = [...groups].map(([f, g]) => callFor(spec, recordedIds(spec, f) as string[], g));
  return [...recorded, ...chunked(spec, missing, max)];
};

/** Test helper. */
export const _resetBatchReplay = (): void => fixtureCache.clear();
