import { z } from 'zod';
import { cached, TTL } from '../coingecko/cache.ts';
import type { Provenance } from '../coingecko/provenance.ts';
import { USDC_MINT } from '../../utils/solanaUtils.ts';
import { jupGet } from './client.ts';
import { TtlCache } from '../underwriter/limits.ts';

export const LEND_VAULTS_PATH = '/lend/v1/borrow/vaults';

export const JUP_LEND_LABEL =
  'External benchmark, not an Underwriter or Coingecko figure: Jupiter Lend Borrow max LTV (collateral factor) for an open-ended loan that an oracle liquidates at its liquidation threshold. Offerbook loans are fixed-term and cannot be liquidated before maturity. Underwriter max LTV is solved for this offer\'s term, size and exit haircut, so the two answer different questions and either can be higher.';

const Num = z.union([z.string(), z.number()]);
const Vault = z.object({
  id: z.number(),
  address: z.string(),
  supplyToken: z.object({ address: z.string(), symbol: z.string().nullish() }),
  borrowToken: z.object({ address: z.string(), symbol: z.string().nullish() }),
  collateralFactor: Num,
  liquidationThreshold: Num,
  liquidationMaxLimit: Num.nullish(),
  liquidationPenalty: Num.nullish(),
  borrowRate: Num,
  metadata: z.object({ hidden: z.boolean().nullish(), subMarket: z.string().nullish(), pegged: z.boolean().nullish() }).passthrough(),
});
type Vault = z.infer<typeof Vault>;

export interface JupLendBenchmark {
  /** collateralFactor as a decimal (per mille / 1000). */
  maxLtv: number;
  liquidationThreshold: number;
  /** Fully liquidated above this LTV; decimal. */
  liquidationMaxLimit: number | null;
  /** Debt-token (USDC) borrow APR as a decimal; a USDC rate, not a collateral risk signal. */
  borrowRate: number;
  vault: { id: number; address: string; collateralSymbol: string | null; borrowMint: string; pegged: boolean | null };
  product: 'liquidating';
  label: string;
  fetchedAt: string;
}

export interface JupLendVaults {
  byCollateral: Map<string, JupLendBenchmark>;
  fetchedAt: string;
  provenance: Provenance;
}

const perMille = (v: string | number, field: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1000) throw new Error(`Jupiter Lend ${field} out of range: ${v}`);
  return n / 1000;
};

// borrowRate is integer bps (445 = 4.45%), per Jupiter Lend analytics docs and @jup-ag/lend-read
const bps = (v: string | number, field: string): number => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n >= 100_000) throw new Error(`Jupiter Lend ${field} out of range: ${v}`);
  return n / 10_000;
};

/** USDC-debt, main-market, visible vaults keyed by collateral mint; lowest vault id wins on duplicates. */
export const parseVaults = (body: unknown, fetchedAt: string): Map<string, JupLendBenchmark> => {
  const list = z.array(z.unknown()).parse(body);
  const out = new Map<string, JupLendBenchmark>();
  const picked = list
    .map((v) => Vault.safeParse(v))
    .filter((p): p is { success: true; data: Vault } => p.success)
    .map((p) => p.data)
    .filter((v) => v.borrowToken.address === USDC_MINT && v.metadata.hidden !== true && !v.metadata.subMarket)
    .sort((a, b) => a.id - b.id);
  for (const v of picked) {
    const mint = v.supplyToken.address;
    if (out.has(mint)) continue;
    const maxLtv = perMille(v.collateralFactor, 'collateralFactor');
    const lt = perMille(v.liquidationThreshold, 'liquidationThreshold');
    // A CF above the LT would mean a misread unit; skip rather than show a wrong benchmark
    if (maxLtv > lt) continue;
    out.set(mint, {
      maxLtv,
      liquidationThreshold: lt,
      liquidationMaxLimit: v.liquidationMaxLimit == null ? null : perMille(v.liquidationMaxLimit, 'liquidationMaxLimit'),
      borrowRate: bps(v.borrowRate, 'borrowRate'),
      vault: { id: v.id, address: v.address, collateralSymbol: v.supplyToken.symbol ?? null, borrowMint: USDC_MINT, pegged: v.metadata.pegged ?? null },
      product: 'liquidating',
      label: JUP_LEND_LABEL,
      fetchedAt,
    });
  }
  return out;
};

let parsed: { sha256: string; value: JupLendVaults } | null = null;

/** All Jupiter Lend Borrow USDC vaults (one cached GET shared by every mint). */
export const getJupLendVaults = async (): Promise<JupLendVaults> => {
  const r = await cached('jupiter', LEND_VAULTS_PATH, {}, TTL.jupLend, () => jupGet<unknown>(LEND_VAULTS_PATH));
  if (parsed?.sha256 === r.sha256 && parsed.value.fetchedAt === r.fetchedAt) return parsed.value;
  const value = { byCollateral: parseVaults(r.body, r.fetchedAt), fetchedAt: r.fetchedAt, provenance: r.provenance };
  parsed = { sha256: r.sha256, value };
  return value;
};

// Vault parameters move slowly: past the 5 min TTL the last list is served while one refresh queues for a Jupiter slot
const vaults = new TtlCache<JupLendVaults>(TTL.jupLend * 1000, 1);
const VAULTS_STALE_MS = 60 * 60_000;

/** Test helper. */
export const _resetLendVaults = (): void => vaults.clear();

/** Benchmarks for the given mints; failures resolve to an empty result plus an error, never a throw. */
export const jupLendFor = async (mints: string[]): Promise<{ byMint: Record<string, JupLendBenchmark | null>; provenance: Provenance | null; error: string | null }> => {
  try {
    const v = await vaults.getStale('v', getJupLendVaults, VAULTS_STALE_MS);
    return { byMint: Object.fromEntries(mints.map((m) => [m, v.byCollateral.get(m) ?? null])), provenance: v.provenance, error: null };
  } catch (err) {
    return { byMint: Object.fromEntries(mints.map((m) => [m, null])), provenance: null, error: `jupiter lend vaults: ${err instanceof Error ? err.message.slice(0, 160) : 'failed'}` };
  }
};
