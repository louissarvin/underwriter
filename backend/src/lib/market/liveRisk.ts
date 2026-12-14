/**
 * Live risk overlay: current-only snapshots from Jupiter Tokens V2 / Price V3 and Coingecko token info, pools/multi
 * and top holders. None of it feeds PD, calibration, the backtest or cohorts; applying it to a past loan is lookahead.
 */
import { z } from 'zod';
import { cgCached, TTL } from '../coingecko/cache.ts';
import { assertCreditFloor, CreditFloorError, NETWORK } from '../coingecko/client.ts';
import { ProvenanceCollector, type Provenance } from '../coingecko/provenance.ts';
import { isFrozenClock, nowDate } from '../clock.ts';
import { getJupPrices, getJupTokens, type JupToken } from '../jupiter/tokens.ts';
import { COHORT_RULE } from '../underwriter/cohort.ts';
import { mapLimit, TtlCache } from '../underwriter/limits.ts';
import { USDC_MINT } from '../../utils/solanaUtils.ts';
import { buildDevPanel, emptyDevPanel, fetchDevWallet, type DevWalletPanel, type DevWalletRaw } from './devWallet.ts';
import { assertMint, getTokenPools, MIN_UNIQUE_TRADERS, num, rankPools, type PoolSummary } from './liquidity.ts';
import { getPoolScreen, type ScreenedPool } from './poolScreen.ts';
import { getPoolsMulti, type PoolLive } from './poolsMulti.ts';

export const LIVE_LABEL =
  'Live snapshot (current only). Not a model input: PD, max LTV and break-even ignore it, and it is not used in the backtest, where it would be lookahead.';

const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const MAJORS = new Set<string>([...COHORT_RULE.majors, USDC_MINT, USDT_MINT]);

/** Thresholds for the live gate; judgment calls, not fitted (no history exists for these fields). */
export const LIVE_RULE = {
  poolsPerMint: 3,
  holders: 40, // Solana max for top_holders
  organicScoreMin: 30,
  organicShareMin: 0.01,
  topHoldersPctMax: 50,
  devHoldingPctMax: 10,
  gtHoldersScoreMin: 30,
  lockedShareMin: 0.5,
  thinExitUsd: 25_000,
  sellPressureH1: 0.05,
  sellPressureH24: 0.25,
  overhangElevated: 1,
  overhangHigh: 3,
} as const;

// Base tokens whose pools can be trusted as exit venues when the collateral is the quote side
const TRUSTED_BASE = MAJORS;
const POOL_LABELS = /^(lp|pool authority)$/i;

/** partial: nothing fired, but some signals could not be read, so the token is not shown as clean. */
export type LiveGate = 'clean' | 'partial' | 'caution' | 'block';
export type GateSeverity = 'block' | 'caution' | 'partial';

export interface GateReason {
  code: string;
  severity: GateSeverity;
  source: 'jupiter' | 'coingecko' | 'underwriter';
  message: string;
}

export interface Exemptions {
  /** Majors, stables and tokenized equities keep authorities by design. */
  authority: boolean;
  /** Majors: holder concentration and organic volume are not rug signals for them. */
  distribution: boolean;
}

export const exemptionsFor = (mint: string): Exemptions => {
  const rwa = COHORT_RULE.rwaPrefixes.some((p) => mint.startsWith(p)) || COHORT_RULE.rwaSuffixes.some((s) => mint.endsWith(s));
  const major = MAJORS.has(mint);
  return { authority: major || rwa, distribution: major };
};

const YesNo = z.union([z.string(), z.boolean()]).nullish();
const InfoLive = z.object({
  data: z.object({
    attributes: z.object({
      mint_authority: YesNo,
      freeze_authority: YesNo,
      is_honeypot: YesNo,
      developer_holding_percentage: z.union([z.string(), z.number()]).nullish(),
      developer_address: z.string().nullish(),
      categories: z.array(z.string()).nullish(),
      gt_category_ids: z.array(z.string()).nullish(),
      gt_score: z.number().nullish(),
      gt_score_details: z
        .object({ pool: z.number().nullish(), transaction: z.number().nullish(), creation: z.number().nullish(), info: z.number().nullish(), holders: z.number().nullish() })
        .nullish(),
      launchpad_details: z
        .object({
          graduation_percentage: z.number().nullish(),
          completed: z.boolean().nullish(),
          completed_at: z.string().nullish(),
          migrated_destination_pool_address: z.string().nullish(),
        })
        .nullish(),
    }),
  }),
});

export interface TokenInfoLive {
  mintAuthority: boolean | null;
  freezeAuthority: boolean | null;
  /** Solana is usually 'unknown' upstream. */
  isHoneypot: boolean | 'unknown' | null;
  developerHoldingPct: number | null;
  developerAddress: string | null;
  categories: string[];
  gtCategoryIds: string[];
  gtScore: number | null;
  gtScoreDetails: { pool: number | null; transaction: number | null; creation: number | null; info: number | null; holders: number | null } | null;
  launchpad: { graduationPct: number | null; completed: boolean | null; completedAt: string | null; migratedPool: string | null } | null;
}

const yesNo = (v: string | boolean | null | undefined): boolean | null => (v === true || v === 'yes' ? true : v === false || v === 'no' ? false : null);

export const parseTokenInfoLive = (body: unknown): TokenInfoLive | null => {
  const p = InfoLive.safeParse(body);
  if (!p.success) return null;
  const a = p.data.data.attributes;
  const d = a.gt_score_details;
  const l = a.launchpad_details;
  return {
    mintAuthority: yesNo(a.mint_authority),
    freezeAuthority: yesNo(a.freeze_authority),
    isHoneypot: a.is_honeypot === 'unknown' ? 'unknown' : yesNo(a.is_honeypot),
    developerHoldingPct: num(a.developer_holding_percentage),
    developerAddress: a.developer_address || null,
    categories: a.categories ?? [],
    gtCategoryIds: a.gt_category_ids ?? [],
    gtScore: a.gt_score ?? null,
    gtScoreDetails: d ? { pool: d.pool ?? null, transaction: d.transaction ?? null, creation: d.creation ?? null, info: d.info ?? null, holders: d.holders ?? null } : null,
    launchpad: l
      ? { graduationPct: l.graduation_percentage ?? null, completed: l.completed ?? null, completedAt: l.completed_at ?? null, migratedPool: l.migrated_destination_pool_address ?? null }
      : null,
  };
};

const NumLike = z.union([z.string(), z.number()]).nullish();
const HoldersPnl = z.object({
  data: z.object({
    attributes: z.object({
      last_updated_at: z.string().nullish(),
      holders: z.array(
        z.object({
          rank: z.number(),
          address: z.string(),
          label: z.string().nullish(),
          percentage: NumLike,
          value: NumLike,
          unrealized_pnl_usd: NumLike,
          realized_pnl_usd: NumLike,
          total_sell_count: z.number().nullish(),
        })
      ),
    }),
  }),
});

export interface HolderRow {
  rank: number;
  address: string;
  label: string | null;
  pct: number | null;
  valueUsd: number | null;
  unrealizedPnlUsd: number | null;
}

export const parseHoldersPnl = (body: unknown): { holders: HolderRow[]; updatedAt: string | null } | null => {
  const p = HoldersPnl.safeParse(body);
  if (!p.success) return null;
  const a = p.data.data.attributes;
  return {
    updatedAt: a.last_updated_at ?? null,
    holders: a.holders.map((h) => ({ rank: h.rank, address: h.address, label: h.label ?? null, pct: num(h.percentage), valueUsd: num(h.value), unrealizedPnlUsd: num(h.unrealized_pnl_usd) })),
  };
};

/** Pools a lender could sell into: collateral as base, or as quote against a major/stable base; enough real traders. */
export const credibleExitPools = (mint: string, pools: PoolSummary[], n: number = LIVE_RULE.poolsPerMint): PoolSummary[] =>
  rankPools(
    pools.filter(
      (p) =>
        !(p as Partial<ScreenedPool>).suspect &&
        (p.baseMint === mint || (p.quoteMint === mint && p.baseMint !== null && TRUSTED_BASE.has(p.baseMint))) &&
        (p.uniqueTraders24h ?? 0) >= MIN_UNIQUE_TRADERS
    ),
    mint
  ).slice(0, n);

/** USD on the other side of the pool from the collateral: what a seller receives at most. */
export const exitSideUsd = (p: PoolLive, mint: string): number | null => {
  const side = p.baseMint === mint ? p.quoteLiquidityUsd : p.quoteMint === mint ? p.baseLiquidityUsd : null;
  if (side === null || !(side >= 0)) return null;
  // Composition can disagree with the reserve on fake pools; never trust more than the reserve
  return p.reserveUsd !== null && p.reserveUsd >= 0 ? Math.min(side, p.reserveUsd) : side;
};

export interface LiquidityPool {
  address: string;
  name: string | null;
  dex: string | null;
  collateralSide: 'base' | 'quote';
  exitSideUsd: number | null;
  lockedLiquidityPct: number | null;
  uniqueTraders24h: number | null;
  netBuyUsdH1: number | null;
  netBuyUsdH24: number | null;
}

export interface LiquidityPanel {
  pools: LiquidityPool[];
  /** Sum of exit-side USD over the credible pools (Coingecko composition); null when it could not be read. */
  exitLiquidityUsd: number | null;
  /** True when pool data failed, so a null exit means unknown rather than no credible pool. */
  exitUnknown: boolean;
  /** Jupiter's total liquidity across all pools (both sides), for comparison. */
  jupiterLiquidityUsd: number | null;
  /** Exit-side weighted share of locked or burned LP, 0..1, over pools that report it. */
  lockedShare: number | null;
  netBuyUsd: { m5: number | null; h1: number | null; h6: number | null; h24: number | null };
  /** Net selling as a share of exit liquidity (positive = selling, negative = buying). */
  sellPressure: { h1: number | null; h24: number | null };
}

const sumOrNull = (xs: (number | null)[]): number | null => (xs.some((x) => x !== null) ? xs.reduce<number>((s, x) => s + (x ?? 0), 0) : null);

export const buildLiquidityPanel = (mint: string, pools: PoolLive[], jupiterLiquidityUsd: number | null): LiquidityPanel => {
  const rows = pools.map((p) => ({ p, exit: exitSideUsd(p, mint) }));
  const exit = sumOrNull(rows.map((r) => r.exit));
  const locked = rows.filter((r) => r.p.lockedLiquidityPct !== null && r.exit !== null && r.exit > 0);
  const lockedW = locked.reduce((s, r) => s + (r.exit as number), 0);
  const net = (w: 'm5' | 'h1' | 'h6' | 'h24') => sumOrNull(pools.map((p) => p[w].netBuyUsd));
  const netBuyUsd = { m5: net('m5'), h1: net('h1'), h6: net('h6'), h24: net('h24') };
  const pressure = (n: number | null) => (n !== null && exit !== null && exit > 0 ? -n / exit : null);
  return {
    pools: rows.map(({ p, exit: e }) => ({
      address: p.address,
      name: p.name,
      dex: p.dex,
      collateralSide: p.baseMint === mint ? 'base' : 'quote',
      exitSideUsd: e,
      lockedLiquidityPct: p.lockedLiquidityPct,
      uniqueTraders24h: p.h24.uniqueTraders,
      netBuyUsdH1: p.h1.netBuyUsd,
      netBuyUsdH24: p.h24.netBuyUsd,
    })),
    exitLiquidityUsd: exit,
    exitUnknown: false,
    jupiterLiquidityUsd,
    lockedShare: lockedW > 0 ? locked.reduce((s, r) => s + (r.exit as number) * Math.min(100, Math.max(0, r.p.lockedLiquidityPct as number)), 0) / 100 / lockedW : null,
    netBuyUsd,
    sellPressure: { h1: pressure(netBuyUsd.h1), h24: pressure(netBuyUsd.h24) },
  };
};

export interface HolderOverhang {
  holdersConsidered: number;
  /** LP vaults and pool authorities, which are exit liquidity rather than sellers. */
  excludedPoolHolders: number;
  topValueUsd: number;
  /** Top holders sitting on unrealized gains: the most likely sellers. */
  inProfitValueUsd: number;
  inProfitHolders: number;
  unknownPnlValueUsd: number;
  largestHolder: { rank: number; address: string; label: string | null; pct: number | null; valueUsd: number } | null;
  /** Price drop if the largest holder sold into a constant-product pool of the exit liquidity: 1 - (L / (L + Q))^2. */
  largestHolderImpact: number | null;
  exitLiquidityUsd: number | null;
  exitLiquidityBasis: 'coingecko-pools' | 'jupiter-half-liquidity' | null;
  /** inProfitValueUsd / exitLiquidityUsd. */
  overhangRatio: number | null;
  level: 'low' | 'elevated' | 'high' | null;
  updatedAt: string | null;
}

/** Exit liquidity for overhang: the larger of the Coingecko pool sum and half of Jupiter's two-sided total, so thin top-3 pool lists do not overstate overhang. */
export const overhangExitLiquidity = (cgExit: number | null, jupLiquidity: number | null): { usd: number | null; basis: HolderOverhang['exitLiquidityBasis'] } => {
  const half = jupLiquidity !== null && jupLiquidity > 0 ? jupLiquidity / 2 : null;
  if (cgExit !== null && cgExit > 0 && (half === null || cgExit >= half)) return { usd: cgExit, basis: 'coingecko-pools' };
  if (half !== null) return { usd: half, basis: 'jupiter-half-liquidity' };
  return { usd: null, basis: null };
};

export const cpmmImpact = (sellUsd: number, liquidityUsd: number): number | null =>
  liquidityUsd > 0 && sellUsd >= 0 ? 1 - (liquidityUsd / (liquidityUsd + sellUsd)) ** 2 : null;

export const holderOverhang = (
  holders: HolderRow[],
  poolAddresses: Set<string>,
  exit: { usd: number | null; basis: HolderOverhang['exitLiquidityBasis'] },
  updatedAt: string | null = null
): HolderOverhang => {
  const isPool = (h: HolderRow) => poolAddresses.has(h.address) || (h.label !== null && POOL_LABELS.test(h.label.trim()));
  const sellers = holders.filter((h) => !isPool(h) && h.valueUsd !== null && h.valueUsd >= 0);
  const top = sellers.reduce((s, h) => s + (h.valueUsd as number), 0);
  const profit = sellers.filter((h) => h.unrealizedPnlUsd !== null && h.unrealizedPnlUsd > 0);
  const inProfit = profit.reduce((s, h) => s + (h.valueUsd as number), 0);
  const unknown = sellers.filter((h) => h.unrealizedPnlUsd === null).reduce((s, h) => s + (h.valueUsd as number), 0);
  const big = [...sellers].sort((a, b) => (b.valueUsd as number) - (a.valueUsd as number))[0];
  const ratio = exit.usd !== null && exit.usd > 0 ? inProfit / exit.usd : null;
  return {
    holdersConsidered: sellers.length,
    excludedPoolHolders: holders.length - holders.filter((h) => !isPool(h)).length,
    topValueUsd: top,
    inProfitValueUsd: inProfit,
    inProfitHolders: profit.length,
    unknownPnlValueUsd: unknown,
    largestHolder: big ? { rank: big.rank, address: big.address, label: big.label, pct: big.pct, valueUsd: big.valueUsd as number } : null,
    largestHolderImpact: big && exit.usd !== null ? cpmmImpact(big.valueUsd as number, exit.usd) : null,
    exitLiquidityUsd: exit.usd,
    exitLiquidityBasis: exit.basis,
    overhangRatio: ratio,
    level: ratio === null ? null : ratio >= LIVE_RULE.overhangHigh ? 'high' : ratio >= LIVE_RULE.overhangElevated ? 'elevated' : 'low',
    updatedAt,
  };
};

export interface ClassHint {
  /** Live-only hint from launchpad facts; the attested model keeps its own mint-suffix rule. */
  hint: 'core' | 'launchpad' | 'other';
  sources: string[];
  launchpad: string | null;
  graduatedAt: string | null;
  /** Cohort the attested model used (cohort.ts), when known. */
  modelCohort: string | null;
  agreesWithModel: boolean | null;
}

// GeckoTerminal category ids that mean a launchpad origin
const LAUNCHPAD_CATEGORY = /^(pump-fun|pumpfun|letsbonk|bonk-fun|moonshot|believe|launchlab|raydium-launchlab|meteora-dbc|boop|bags)/;

export const classHintFor = (mint: string, info: TokenInfoLive | null, jup: JupToken | null, modelCohort: string | null): ClassHint => {
  const sources: string[] = [];
  if (info?.launchpad) sources.push('coingecko launchpad_details');
  const cat = info?.gtCategoryIds.find((c) => LAUNCHPAD_CATEGORY.test(c));
  if (cat) sources.push(`coingecko gt_category_ids: ${cat}`);
  if (jup?.launchpad) sources.push(`jupiter launchpad: ${jup.launchpad}`);
  const exempt = exemptionsFor(mint);
  const hint: ClassHint['hint'] = exempt.authority ? 'core' : sources.length ? 'launchpad' : 'other';
  if (exempt.authority) sources.unshift('major, stable or tokenized equity list');
  // engine fallback labels: 'major' is the core list, 'unknown' means the cohort model did not run
  const raw = modelCohort ? modelCohort.split('/')[0] : null;
  const modelCls = raw === 'major' ? 'core' : raw === 'unknown' ? null : raw;
  return {
    hint,
    sources,
    launchpad: jup?.launchpad ?? (cat ?? null),
    graduatedAt: info?.launchpad?.completedAt ?? jup?.graduatedAt ?? null,
    modelCohort,
    // Pegged tokens are 'core' in the model by volatility, which this hint cannot see
    agreesWithModel: modelCls === null ? null : modelCls === hint || (modelCls === 'core' && hint === 'other'),
  };
};

export interface GateInput {
  exempt: Exemptions;
  jup: JupToken | null;
  /** false when Price V3 omitted the mint; null when Price V3 was not reached. */
  jupPriceReturned: boolean | null;
  info: TokenInfoLive | null;
  liquidity: LiquidityPanel | null;
  overhang: HolderOverhang | null;
  classHint: ClassHint['hint'] | null;
  devWallet?: DevWalletPanel | null;
  /** Signal groups that could not be read this round; any entry keeps the gate from being clean. */
  missing?: string[];
}

const pct = (x: number, dp = 0): string => `${(x * 100).toFixed(dp)}%`;
const usd = (x: number): string => `$${Math.round(x).toLocaleString('en-US')}`;

/** Combined live gate: any block reason blocks, any caution cautions, else clean. Reasons are ordered block first. */
export const liveGate = (i: GateInput): { gate: LiveGate; reasons: GateReason[] } => {
  const r: GateReason[] = [];
  const add = (severity: GateSeverity, source: GateReason['source'], code: string, message: string) => r.push({ code, severity, source, message });

  if (i.jup?.isSus) add('block', 'jupiter', 'jupiter_sus', 'Jupiter flags this token as suspicious');
  if (i.info?.isHoneypot === true) add('block', 'coingecko', 'honeypot', 'Coingecko marks this token as a honeypot: it may not be sellable');

  if (!i.exempt.authority) {
    const auth = (cg: boolean | null, jupDisabled: boolean | null | undefined) => {
      const jup = jupDisabled === true ? false : jupDisabled === false ? true : null;
      return { on: cg === true || jup === true, disagree: cg !== null && jup !== null && cg !== jup };
    };
    const mint = auth(i.info?.mintAuthority ?? null, i.jup?.mintAuthorityDisabled);
    const freeze = auth(i.info?.freezeAuthority ?? null, i.jup?.freezeAuthorityDisabled);
    if (mint.on) add('block', 'underwriter', 'mint_authority', 'Mint authority is live: the issuer can print supply and dilute the collateral to zero');
    if (freeze.on) add('block', 'underwriter', 'freeze_authority', 'Freeze authority is live: the issuer can freeze the collateral so a claiming lender cannot sell it');
    if (mint.disagree || freeze.disagree) add('caution', 'underwriter', 'authority_sources_disagree', 'Coingecko and Jupiter disagree on the mint or freeze authority');
  }

  const liq = i.liquidity;
  if (i.jupPriceReturned === false) {
    // Unknown exit (pool data failed) is not evidence of no exit, so it cannot block
    if (liq && !liq.exitUnknown && (liq.exitLiquidityUsd ?? 0) <= 0) add('block', 'underwriter', 'no_price_no_exit', 'Jupiter has no reliable price and no credible pool was found to sell into');
    else add('caution', 'jupiter', 'no_jupiter_price', 'Jupiter Price V3 returned no price: no reliable price or no trade in 7 days');
  }

  if (!i.exempt.distribution && i.jup) {
    const j = i.jup;
    if (j.organicScore !== null && (j.organicScore < LIVE_RULE.organicScoreMin || j.organicScoreLabel === 'low')) {
      add('caution', 'jupiter', 'low_organic_score', `Jupiter organic score is ${j.organicScore.toFixed(0)}/100: trading looks mostly automated`);
    }
    const share = j.h24?.organicShare ?? null;
    if (share !== null && share < LIVE_RULE.organicShareMin) add('caution', 'jupiter', 'inorganic_volume', `Only ${pct(share, 1)} of 24h volume is organic`);
    if (j.topHoldersPct !== null && j.topHoldersPct >= LIVE_RULE.topHoldersPctMax) add('caution', 'jupiter', 'concentrated_holders', `Top holders own ${j.topHoldersPct.toFixed(0)}% of supply`);
  }
  if (!i.exempt.distribution) {
    const dev = Math.max(i.jup?.devBalancePct ?? -1, i.info?.developerHoldingPct ?? -1);
    if (dev >= LIVE_RULE.devHoldingPctMax) add('caution', 'underwriter', 'dev_holding', `Developer wallet holds ${dev.toFixed(1)}% of supply`);
    const gtHolders = i.info?.gtScoreDetails?.holders ?? null;
    if (gtHolders !== null && gtHolders < LIVE_RULE.gtHoldersScoreMin) add('caution', 'coingecko', 'gt_holders_score', `GeckoTerminal holder score is ${gtHolders.toFixed(0)}/100`);
  }

  if (liq) {
    const exit = liq.exitLiquidityUsd;
    if (exit !== null && exit < LIVE_RULE.thinExitUsd) add('caution', 'coingecko', 'thin_exit_liquidity', `Only ${usd(exit)} of exit-side liquidity in credible pools`);
    if (i.classHint === 'launchpad' && liq.lockedShare !== null && liq.lockedShare < LIVE_RULE.lockedShareMin) {
      add('caution', 'coingecko', 'unlocked_liquidity', `Only ${pct(liq.lockedShare)} of pool liquidity is locked or burned: the LP can be pulled`);
    }
    // Majors: a few pools' flow is a sliver of total liquidity, and their price risk is already in the model
    const h1 = i.exempt.distribution ? null : liq.sellPressure.h1;
    const h24 = i.exempt.distribution ? null : liq.sellPressure.h24;
    if (h1 !== null && h1 >= LIVE_RULE.sellPressureH1) add('caution', 'coingecko', 'sell_pressure_h1', `Net selling in the last hour equals ${pct(h1, 1)} of exit liquidity`);
    if (h24 !== null && h24 >= LIVE_RULE.sellPressureH24) add('caution', 'coingecko', 'sell_pressure_h24', `Net selling in the last 24h equals ${pct(h24)} of exit liquidity`);
  }

  const dw = i.devWallet;
  const dwf = dw?.dumpingWindow === '7d' ? dw.d7 : dw?.dumpingWindow === '30d' ? dw.d30 : null;
  if (!i.exempt.distribution && dw && dwf) {
    const share = dwf.netSellShareOfExit;
    add('caution', 'coingecko', 'dev_selling', `Developer wallet net sold ${usd(dwf.netSellUsd)} in the last ${dw.dumpingWindow === '7d' ? '7' : '30'} days${share !== null ? ` (${pct(share)} of exit liquidity)` : ''}`);
  }

  const o = i.overhang;
  if (!i.exempt.distribution && o?.overhangRatio != null && o.level !== 'low') {
    add('caution', 'underwriter', 'holder_overhang', `Top holders in profit hold ${o.overhangRatio.toFixed(1)}x the exit liquidity (${usd(o.inProfitValueUsd)})`);
  }

  if (!i.jup && !i.info && !liq) add('caution', 'underwriter', 'live_data_unavailable', 'Live risk data is unavailable right now');
  else if (i.missing?.length) add('partial', 'underwriter', 'live_data_partial', `Some live signals could not be read: ${i.missing.join(', ')}`);

  const rank = { block: 0, caution: 1, partial: 2 } as const;
  r.sort((a, b) => rank[a.severity] - rank[b.severity]);
  const gate: LiveGate = r.some((x) => x.severity === 'block') ? 'block' : r.some((x) => x.severity === 'caution') ? 'caution' : r.length ? 'partial' : 'clean';
  return { gate, reasons: r };
};

export interface LiveRisk {
  mint: string;
  label: string;
  timing: 'current_only';
  asOf: string;
  gate: LiveGate;
  reasons: GateReason[];
  exemptions: Exemptions;
  jupiter: {
    token: JupToken | null;
    /** false = Price V3 omitted this mint (no reliable price or no trade in 7 days). */
    priceReturned: boolean | null;
    priceUsd: number | null;
  };
  tokenInfo: TokenInfoLive | null;
  liquidity: LiquidityPanel | null;
  overhang: HolderOverhang | null;
  /** Developer wallet trades and transfers in this token, last 30 days (current only). */
  devWallet: DevWalletPanel;
  classHint: ClassHint;
  errors: string[];
  provenance: Provenance[];
}

export interface LiveRiskOpts {
  /** Candidate pools per mint (e.g. MintContext.topPools) so no token call is needed. */
  pools?: Record<string, PoolSummary[] | undefined>;
  /** Model cohort per mint, for the class hint comparison. */
  cohorts?: Record<string, string | null | undefined>;
  /** Mints needing per-mint Coingecko calls beyond this get Jupiter-only signals this round. */
  maxColdMints?: number;
}

const WIDE_POOLS_TTL_MS = 15 * 60_000;
const widePools = new TtlCache<Awaited<ReturnType<typeof getTokenPools>>>(WIDE_POOLS_TTL_MS, 1000);
const LIVE_TTL_MS = 2 * 60_000; // matches the pools/multi TTL; slower inputs keep their own API cache TTLs
const live = new TtlCache<LiveRisk>(LIVE_TTL_MS, 2000);
// info, top_holders (pnl), dev trades + transfers and maybe token pools; pools/multi is shared across mints
const CREDITS_PER_COLD_MINT = 5;
const DEFAULT_MAX_COLD = 25;

const errMsg = (err: unknown): string => (err instanceof Error ? err.message.slice(0, 160) : 'failed');

interface PerMint {
  info: TokenInfoLive | null;
  holders: { holders: HolderRow[]; updatedAt: string | null } | null;
  candidates: PoolSummary[];
  /** False when the pool list could not be read, so empty candidates do not mean no credible pool. */
  poolsKnown: boolean;
  dev: DevWalletRaw | null;
  devError: string | null;
  errors: string[];
  prov: Provenance[];
}

const fetchPerMint = async (mint: string, given: PoolSummary[] | undefined): Promise<PerMint> => {
  const errors: string[] = [];
  const prov: Provenance[] = [];
  const base = `/onchain/networks/${NETWORK}/tokens/${mint}`;
  const [info, holders] = await Promise.all([
    // Same key as overlays.ts, so a warm overlay makes this free
    cgCached<unknown>(`${base}/info`, {}, TTL.tokenInfo).catch((err) => (errors.push(`info: ${errMsg(err)}`), null)),
    cgCached<unknown>(`${base}/top_holders`, { holders: LIVE_RULE.holders, include_pnl_details: true }, TTL.topHoldersPnl).catch(
      (err) => (errors.push(`top_holders: ${errMsg(err)}`), null)
    ),
  ]);
  if (info) prov.push(info.provenance);
  if (holders) prov.push(holders.provenance);

  let pools = given ?? [];
  let poolsKnown = true;
  if (!given) {
    // Pinned token key (shared with the engine), with each pool flagged by the spoof screen
    const m = await getPoolScreen(mint, { composition: false }).catch((err) => (errors.push(`token: ${errMsg(err)}`), null));
    if (m) (pools = m.pools), prov.push(...m.provenance);
    else poolsKnown = false;
  }
  // top_pools ranks by reserve, which fake pools inflate; widen to the volume-sorted list when nothing credible is there.
  // That list changes slowly, so it is memoised 15 min: re-fetching it every 2 min per such mint was the top steady cost.
  if (!credibleExitPools(mint, pools).length) {
    const more = await widePools.get(mint, () => getTokenPools(mint)).catch((err) => (errors.push(`pools: ${errMsg(err)}`), null));
    if (!more) poolsKnown = false;
    if (more) {
      const seen = new Set(pools.map((p) => p.address));
      pools = [...pools, ...more.pools.filter((p) => !seen.has(p.address))];
      prov.push(more.provenance);
    }
  }

  const parsedInfo = info ? parseTokenInfoLive(info.body) : null;
  if (info && !parsedInfo) errors.push('info: unexpected shape');
  const parsedHolders = holders ? parseHoldersPnl(holders.body) : null;
  if (holders && !parsedHolders) errors.push('top_holders: unexpected shape');

  // Majors' developer_address is an issuer or authority, not an insider; skip the 2 credits
  let dev: DevWalletRaw | null = null;
  let devError: string | null = null;
  const devAddr = parsedInfo?.developerAddress ?? null;
  if (devAddr && !exemptionsFor(mint).distribution) {
    try {
      dev = await fetchDevWallet(mint, devAddr);
      prov.push(...dev.provenance);
    } catch (err) {
      devError = errMsg(err);
      errors.push(`dev wallet: ${devError}`);
    }
  }
  return { info: parsedInfo, holders: parsedHolders, candidates: credibleExitPools(mint, pools), poolsKnown, dev, devError, errors, prov };
};

const devPanelFor = (exempt: Exemptions, pm: PerMint | null, jup: JupToken | null, priceUsd: number | null, liquidity: LiquidityPanel | null): DevWalletPanel => {
  const holding = { coingeckoPct: pm?.info?.developerHoldingPct ?? null, jupiterPct: jup?.devBalancePct ?? null };
  const addr = pm?.info?.developerAddress ?? null;
  if (exempt.distribution) return emptyDevPanel('exempt', holding, addr);
  if (!pm) return emptyDevPanel('not_fetched', holding);
  if (pm.devError) return emptyDevPanel('error', holding, addr, pm.devError);
  if (!pm.dev) return emptyDevPanel(pm.info ? 'no_developer' : 'not_fetched', holding);
  return buildDevPanel(pm.dev, { priceUsd, exitLiquidityUsd: liquidity?.exitLiquidityUsd ?? null, holding });
};

/** Signal groups this round could not read; exemptions drop groups that never gate the mint. */
export const missingSignals = (
  exempt: Exemptions,
  pm: PerMint | null,
  jupFailed: boolean,
  priceReturned: boolean | null,
  liquidity: LiquidityPanel | null,
  devWallet: DevWalletPanel
): string[] => {
  const out: string[] = [];
  if (jupFailed) out.push('Jupiter token audit');
  if (priceReturned === null) out.push('Jupiter price');
  if (!pm) return [...out, 'Coingecko token signals (skipped this round)'];
  if (!pm.info) out.push('Coingecko token info');
  if (!pm.holders && !exempt.distribution) out.push('top holders');
  if (liquidity?.exitUnknown) out.push('exit liquidity');
  if (devWallet.status === 'error') out.push('developer wallet');
  return out;
};

const assemble = (
  mint: string,
  pm: PerMint | null,
  jupFailed: boolean,
  jup: JupToken | null,
  price: { returned: boolean | null; usd: number | null },
  poolsLive: Record<string, PoolLive>,
  cohort: string | null,
  extraErrors: string[],
  prov: Provenance[]
): LiveRisk => {
  const exempt = exemptionsFor(mint);
  const pools = (pm?.candidates ?? []).map((c) => poolsLive[c.address]).filter((p): p is PoolLive => !!p);
  let liquidity = pm ? buildLiquidityPanel(mint, pools, jup?.liquidityUsd ?? null) : null;
  if (pm && liquidity && liquidity.exitLiquidityUsd === null) {
    // Known empty candidate list: no credible pool (0). Otherwise pools/multi or composition failed: unknown (null).
    liquidity = pm.candidates.length === 0 && pm.poolsKnown ? { ...liquidity, exitLiquidityUsd: 0 } : { ...liquidity, exitUnknown: true };
  }
  const overhang =
    pm?.holders && liquidity
      ? holderOverhang(pm.holders.holders, new Set(pools.map((p) => p.address)), overhangExitLiquidity(liquidity.exitLiquidityUsd, liquidity.jupiterLiquidityUsd), pm.holders.updatedAt)
      : null;
  const classHint = classHintFor(mint, pm?.info ?? null, jup, cohort);
  const devWallet = devPanelFor(exempt, pm, jup, price.usd, liquidity);
  const missing = missingSignals(exempt, pm, jupFailed, price.returned, liquidity, devWallet);
  const { gate, reasons } = liveGate({ exempt, jup, jupPriceReturned: price.returned, info: pm?.info ?? null, liquidity, overhang, classHint: classHint.hint, devWallet, missing });
  return {
    mint,
    label: LIVE_LABEL,
    timing: 'current_only',
    asOf: nowDate().toISOString(),
    gate,
    reasons,
    exemptions: exempt,
    jupiter: { token: jup, priceReturned: price.returned, priceUsd: price.usd },
    tokenInfo: pm?.info ?? null,
    liquidity,
    overhang,
    devWallet,
    classHint,
    errors: [...extraErrors, ...(pm?.errors ?? [])],
    provenance: new ProvenanceCollector().add(prov, pm?.prov).list(),
  };
};

/** Live risk for each mint; cached LIVE_TTL_MS per mint. Partial upstream failures degrade to fewer signals plus errors, never a throw. */
export const getLiveRisk = async (mints: string[], opts: LiveRiskOpts = {}): Promise<Record<string, LiveRisk>> => {
  const unique = [...new Set(mints)];
  unique.forEach(assertMint);
  const out: Record<string, LiveRisk> = {};
  const todo: string[] = [];
  for (const m of unique) {
    const hit = live.peek(m);
    if (hit) out[m] = hit;
    else todo.push(m);
  }
  if (!todo.length) return out;

  const shared: string[] = [];
  const prov = new ProvenanceCollector();
  const [jt, jp] = [
    await getJupTokens(todo).catch((err) => (shared.push(`jupiter tokens: ${errMsg(err)}`), null)),
    await getJupPrices(todo).catch((err) => (shared.push(`jupiter price: ${errMsg(err)}`), null)),
  ];
  prov.add(jt?.provenance, jp?.provenance);

  // Replay spends no credits; a per-request cap would make results depend on how many requests came before
  const cold = todo.slice(0, opts.maxColdMints ?? (isFrozenClock() ? Infinity : DEFAULT_MAX_COLD));
  let perMint: (PerMint | null)[] = cold.map(() => null);
  try {
    await assertCreditFloor(CREDITS_PER_COLD_MINT * cold.length);
    perMint = await mapLimit(cold, 3, (m) => fetchPerMint(m, opts.pools?.[m]));
  } catch (err) {
    shared.push(err instanceof CreditFloorError ? 'coingecko: market data budget exhausted, Jupiter signals only' : `coingecko: ${errMsg(err)}`);
  }
  const pm = new Map(cold.map((m, i) => [m, perMint[i]]));

  let poolsLive: Record<string, PoolLive> = {};
  const addrs = [...pm.values()].flatMap((p) => p?.candidates.map((c) => c.address) ?? []);
  if (addrs.length) {
    const r = await getPoolsMulti(addrs).catch((err) => (shared.push(`pools/multi: ${errMsg(err)}`), null));
    if (r) (poolsLive = r.pools), prov.add(r.provenance);
  }

  for (const m of todo) {
    const price = jp && !jp.unrecorded.includes(m) ? { returned: !jp.omitted.includes(m), usd: jp.prices[m]?.usdPrice ?? null } : { returned: null, usd: null };
    const p = pm.get(m) ?? null;
    const errs = p || pm.has(m) ? shared : [...shared, 'coingecko: deferred, too many cold mints in this request'];
    const jupUnread = jt === null || jt.unrecorded.includes(m);
    const lr = assemble(m, p, jupUnread, jt?.tokens[m] ?? null, price, poolsLive, opts.cohorts?.[m] ?? null, errs, prov.list());
    // Only cache complete rounds, so deferred mints retry next request
    if (p) live.set(m, lr);
    out[m] = lr;
  }
  return out;
};

/** Display paths (book rows, offer pages, rate cards) reuse a cached round up to this old; it carries its own asOf. */
export const LIVE_REUSE_MS = 90 * 60_000;

/** Cached live risk for a mint, or undefined; never fetches. maxAgeMs above the 2 min TTL accepts an older round. */
export const peekLiveRisk = (mint: string, maxAgeMs?: number): LiveRisk | undefined => live.peek(mint, maxAgeMs);

/** Age in ms of the cached round for a mint, or null. */
export const liveRiskAgeMs = (mint: string): number | null => live.stale(mint)?.ageMs ?? null;

/** One mint; same cache as the batch call. */
export const getLiveRiskOne = async (mint: string, opts: { pools?: PoolSummary[]; cohort?: string | null } = {}): Promise<LiveRisk> =>
  (await getLiveRisk([mint], { pools: { [mint]: opts.pools }, cohorts: { [mint]: opts.cohort ?? null } }))[mint];

/** Compact form for list rows (book, watch). */
export interface LiveRiskBrief {
  gate: LiveGate;
  reasons: string[];
  codes: string[];
  /** Upstream failures behind a partial gate, so a row never looks clean for lack of data. */
  errors: string[];
  timing: 'current_only';
  /** Age of the cached round in seconds when it was served from cache (book rows); absent when just computed. */
  ageSec?: number;
}

export const briefOf = (r: LiveRisk | undefined): LiveRiskBrief | null =>
  r ? { gate: r.gate, reasons: r.reasons.map((x) => x.message), codes: r.reasons.map((x) => x.code), errors: r.errors, timing: 'current_only' } : null;

/** Test helper. */
export const _resetLiveRisk = (): void => live.clear();
