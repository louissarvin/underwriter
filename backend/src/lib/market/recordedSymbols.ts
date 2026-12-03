/**
 * Token symbols and names from data already recorded under fixtures/coingecko: GeckoTerminal OHLCV responses carry
 * meta.base/meta.quote ({ address, symbol, name }), token data responses carry attributes. Local files only, never the
 * network; built once per process. Covers every mint in reports/lender-returns.json (checked 2026-12-10).
 */
import { listFixtureFiles, readFixtureFile } from '../coingecko/fixtures.ts';

export interface RecordedToken {
  symbol: string | null;
  name: string | null;
}

/** Symbols and names are chosen by token creators: keep a short plain subset. */
export const cleanSymbol = (s: unknown): string | null => {
  const v = typeof s === 'string' ? s.replace(/[^\p{L}\p{N}$._-]/gu, '').slice(0, 16) : '';
  return v.length ? v : null;
};
export const cleanName = (s: unknown): string | null => {
  const v = typeof s === 'string' ? s.replace(/[^\p{L}\p{N} $._'()-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 48) : '';
  return v.length ? v : null;
};

type Json = Record<string, any>;

/** Pure: tokens named in one recorded Coingecko body. */
export const tokensInBody = (body: unknown): Array<[string, RecordedToken]> => {
  const b = body as Json | null;
  const out: Array<[string, RecordedToken]> = [];
  const add = (t: Json | undefined): void => {
    if (typeof t?.address === 'string' && (t.symbol || t.name)) out.push([t.address, { symbol: cleanSymbol(t.symbol), name: cleanName(t.name) }]);
  };
  add(b?.meta?.base);
  add(b?.meta?.quote);
  const a = b?.data?.attributes;
  if (a && !Array.isArray(b?.data)) add(a);
  return out;
};

let index: Promise<Map<string, RecordedToken>> | null = null;

/** Mint to recorded symbol and name; the first recording that names a mint wins (files are sorted by hash). */
export const recordedTokens = (): Promise<Map<string, RecordedToken>> =>
  (index ??= (async () => {
    const out = new Map<string, RecordedToken>();
    for (const file of await listFixtureFiles('coingecko')) {
      const f = await readFixtureFile(file).catch(() => null);
      if (!f) continue;
      for (const [mint, t] of tokensInBody(f.body)) if (!out.has(mint) && t.symbol) out.set(mint, t);
    }
    return out;
  })().catch((err) => {
    index = null;
    throw err;
  }));
