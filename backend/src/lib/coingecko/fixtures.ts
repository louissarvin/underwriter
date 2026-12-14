import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { COINGECKO_API_KEY, FIXTURES, IS_PROD, JUPITER_API_KEY } from '../../config/main-config.ts';
import type { DataSource } from './provenance.ts';

/** off: live only. replay: serve fixtures/. record: live call, then save. fill: serve existing fixtures, record only missing keys. */
export type FixtureMode = 'off' | 'replay' | 'record' | 'fill';

// main-config parses FIXTURES as a boolean, so 'record' and 'fill' are read here.
export const FIXTURE_MODE: FixtureMode =
  process.env.FIXTURES === 'record' ? 'record' : process.env.FIXTURES === 'fill' ? 'fill' : FIXTURES ? 'replay' : 'off';

// fill and record make live paid calls and write into fixtures/, which a public server must never do
if (IS_PROD && (FIXTURE_MODE === 'fill' || FIXTURE_MODE === 'record')) {
  console.error(`FATAL: FIXTURES=${FIXTURE_MODE} is for local recording only and is refused when NODE_ENV is production (or unset)`);
  process.exit(1);
}

export const FIXTURES_DIR = path.resolve(import.meta.dir, '../../../fixtures');

const fillAllow = process.env.FIXTURES_FILL_ALLOW ? new RegExp(process.env.FIXTURES_FILL_ALLOW) : null;
const DEFAULT_FILL_MAX_CALLS = 200;
const fillMaxCalls = Number(process.env.FIXTURES_FILL_MAX_CALLS ?? '');

/** Fill mode only: keys outside FIXTURES_FILL_ALLOW (a regex) behave as in replay, so a fill run cannot fan out. */
export const fillAllows = (key: string): boolean => !fillAllow || fillAllow.test(key);

/** Fill mode only: hard cap on live Coingecko calls per process (FIXTURES_FILL_MAX_CALLS); a forgotten var must not mean unlimited. */
export const FILL_MAX_CALLS: number =
  process.env.FIXTURES_FILL_MAX_CALLS && Number.isInteger(fillMaxCalls) && fillMaxCalls >= 0 ? fillMaxCalls : DEFAULT_FILL_MAX_CALLS;

export interface FixtureFile {
  key: string;
  source: DataSource;
  path: string;
  query: Record<string, string>;
  sha256: string;
  fetchedAt: string;
  body: unknown;
}

/** Its message reaches API responses (live gate errors), so it stays plain; the key is for logs and FIXTURES=fill. */
export class FixtureMissingError extends Error {
  readonly key: string;
  constructor(key: string) {
    super('not in the recorded replay data');
    this.name = 'FixtureMissingError';
    this.key = key;
  }
}

const SECRETS = [COINGECKO_API_KEY, JUPITER_API_KEY].filter((s) => s.length >= 8);

// Coingecko fixtures are most of the repo's recorded data (OHLCV pages), so they are stored gzipped
const GZ_SOURCES = new Set<DataSource>(['coingecko']);
const fileName = (key: string): string => createHash('sha256').update(key).digest('hex');

/** Path a new fixture is written to: .json.gz for Coingecko, .json otherwise. */
export const fixturePath = (source: DataSource, key: string): string =>
  path.join(FIXTURES_DIR, source, `${fileName(key)}${GZ_SOURCES.has(source) ? '.json.gz' : '.json'}`);

/** Parses a fixture file in either format; the sha256 inside is over the raw response body, so it does not depend on compression. */
export const readFixtureFile = async (file: string): Promise<FixtureFile> => {
  const buf = await readFile(file);
  return JSON.parse((file.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf8')) as FixtureFile;
};

/** Fixture files of a source in either format, sorted by name. */
export const listFixtureFiles = async (source: DataSource): Promise<string[]> => {
  const dir = path.join(FIXTURES_DIR, source);
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith('.json') || n.endsWith('.json.gz')).sort().map((n) => path.join(dir, n));
};

export const readFixture = async (source: DataSource, key: string): Promise<FixtureFile | null> => {
  const base = path.join(FIXTURES_DIR, source, fileName(key));
  // Gzip first, then the legacy plain file, so older recordings keep replaying
  for (const file of [`${base}.json.gz`, `${base}.json`]) {
    try {
      return await readFixtureFile(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return null;
};

export const writeFixture = async (f: FixtureFile): Promise<void> => {
  const text = JSON.stringify(f);
  // Keys travel in headers, never in query or body; this guards against a future regression.
  if (SECRETS.some((s) => text.includes(s))) throw new Error(`Refusing to write fixture for ${f.path}: contains a secret`);
  const file = fixturePath(f.source, f.key);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, file.endsWith('.gz') ? gzipSync(text, { level: 9 }) : text);
  await rename(tmp, file);
};
