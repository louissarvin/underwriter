import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { fixturePath, readFixtureFile } from './fixtures.ts';

test('fixture files read the same from plain and gzip', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'uw-fx-'));
  const text = JSON.stringify({ key: 'coingecko:/x', source: 'coingecko', path: '/x', query: {}, sha256: 'a'.repeat(64), fetchedAt: '2026-12-08T00:00:00.000Z', body: { v: 1 } });
  writeFileSync(path.join(dir, 'a.json'), text);
  writeFileSync(path.join(dir, 'a.json.gz'), gzipSync(text));
  expect(await readFixtureFile(path.join(dir, 'a.json.gz'))).toEqual(await readFixtureFile(path.join(dir, 'a.json')));
});

test('new Coingecko fixtures are gzipped, other sources stay plain', () => {
  expect(fixturePath('coingecko', 'k').endsWith('.json.gz')).toBe(true);
  expect(fixturePath('jupiter', 'k').endsWith('.json')).toBe(true);
});
