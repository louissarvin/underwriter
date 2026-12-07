/**
 * Live smoke test of the market data layer for wSOL and BONK.
 * Usage: bun scripts/smoke-market.ts [--at=<unix s>]   (pin --at to record with FIXTURES=record and replay with FIXTURES=1)
 */
import '../dotenv.ts';
import { getKeyUsage, liveCallCount } from '../src/lib/coingecko/client.ts';
import { FIXTURE_MODE } from '../src/lib/coingecko/fixtures.ts';
import { getHurdleRate } from '../src/lib/jupiter/lendRate.ts';
import { getFourHourCandles, getHourlyCandles, getLogReturns, priceAt, chooseResolution } from '../src/lib/market/history.ts';
import { getTokenMarket, haircutCurve, interpolateHaircut, rankPools, usdToBaseUnits } from '../src/lib/market/liquidity.ts';
import { getLivePrices } from '../src/lib/market/livePrices.ts';
import { getOverlay } from '../src/lib/market/overlays.ts';
import { getFearGreed } from '../src/lib/market/regime.ts';
import { getOfferbookRecommendation } from '../src/lib/offerbookApi/recommendation.ts';
import { WSOL_MINT } from '../src/utils/solanaUtils.ts';

const MINTS = [WSOL_MINT, 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'];
const atArg = process.argv.find((a) => a.startsWith('--at='));
const now = atArg ? Number(atArg.slice(5)) : Math.floor(Date.now() / 1000);
if (!Number.isInteger(now) || now <= 0) throw new Error('--at must be a unix timestamp in seconds');
const fmt = (n: number | null | undefined, d = 4): string => (n === null || n === undefined ? 'null' : Number(n.toPrecision(d)).toString());
const iso = (t: number): string => new Date(t * 1000).toISOString().slice(0, 16);

/** Annualized vol from hourly-equivalent log returns, scaling each return by its gap. */
const annVol = (rs: { r: number; gap: number }[], intervalHours: number): number => {
  const v = rs.reduce((a, x) => a + (x.r * x.r) / x.gap, 0) / rs.length;
  return Math.sqrt((v * 24 * 365) / intervalHours);
};

const main = async (): Promise<void> => {
  const before = await getKeyUsage(0);
  console.log(`mode=${FIXTURE_MODE} credits remaining=${before?.remaining ?? 'n/a'} used=${before?.used ?? 'n/a'}`);

  const live = await getLivePrices(MINTS);
  for (const mint of MINTS) {
    console.log(`\n== ${mint}`);
    const m = await getTokenMarket(mint);
    const lp = live.prices[mint];
    console.log(`token: ${m.symbol} dec=${m.decimals} price=$${fmt(m.priceUsd)} live=$${fmt(lp?.priceUsd)} reserve=$${fmt(m.totalReserveUsd)} vol24h=$${fmt(m.volume24hUsd)}`);
    for (const p of rankPools(m.topPools, mint).slice(0, 3)) {
      console.log(`  pool ${p.address.slice(0, 8)} ${p.name} dex=${p.dex} reserve=$${fmt(p.reserveUsd)} tx24h=${p.tx24h} uniqueTraders24h=${p.uniqueTraders24h}`);
    }

    const h = await getHourlyCandles(mint, { before: now, lookbackDays: 30 });
    const last = h.candles[h.candles.length - 1];
    const rs = getLogReturns(h.candles, h.intervalSec);
    console.log(`1h/30d: ${h.candles.length} candles via ${h.source} ${h.poolAddress?.slice(0, 8) ?? ''} first=${iso(h.candles[0].t)} last=${iso(last.t)} close=${fmt(last.c)} closedBy=${iso(last.t + 3600)} <= before=${iso(h.before)} annVol=${fmt(annVol(rs, 1), 3)} resolution=${chooseResolution(h)}h calls=${h.provenance.length}`);

    const h4 = await getFourHourCandles(mint, { before: now, lookbackDays: 90 });
    console.log(`4h/90d: ${h4.candles.length} candles annVol=${fmt(annVol(getLogReturns(h4.candles, h4.intervalSec), 4), 3)}`);

    const p7 = await priceAt(mint, now - 7 * 86_400);
    console.log(`priceAt(now-7d)=$${fmt(p7?.price)} candle=${p7 ? iso(p7.candleOpen) : 'null'} staleSec=${p7?.staleSec}`);

    const o = await getOverlay(mint);
    console.log(`overlay: mintAuth=${o.mintAuthority} freeze=${o.freezeAuthority} top10=${fmt(o.top10Pct)}% dev=${fmt(o.developerHoldingPct)}% gt=${fmt(o.gtScore, 3)} holders=${o.holderCount} trend30d=${fmt(o.holdersTrend?.changePct ?? null, 3)}% lp=${o.lpRemovals ? `${o.lpRemovals.supported ? o.lpRemovals.count : 'unsupported'}` : 'n/a (dex)'} rug=${fmt(o.rugScore, 3)} errors=${o.errors.length}`);
    for (const r of o.reasons) console.log(`  - ${r}`);

    if (m.priceUsd && m.decimals !== null) {
      const curve = await haircutCurve(mint, usdToBaseUnits(1000, m.priceUsd, m.decimals));
      for (const pt of curve.points) console.log(`  haircut ${pt.multiple}x $${fmt(pt.inUsd)} -> ${pt.haircut !== null ? (pt.haircut * 100).toFixed(3) : 'null'}% impact=${fmt(pt.priceImpactPct)}pp router=${pt.router} ${pt.error ?? ''}`);
      console.log(`  h($5,000)=${fmt((interpolateHaircut(curve.points, 5000) ?? NaN) * 100)}%`);
    }

    const ob = await getOfferbookRecommendation(mint, 7, 1_000_000_000n);
    console.log(`offerbook 7d $1k: ok=${ob.ok} tier=${ob.recommendation?.tier} ltv=${ob.recommendation?.ltv_pct}% apy=${ob.recommendation?.apy_pct}% ${ob.error ?? ''}`);
  }

  const hr = await getHurdleRate();
  console.log(`\nhurdle: ${hr.symbol} totalRate=${hr.totalRateBps}bps apy=${(hr.apy * 100).toFixed(2)}% (supply ${hr.supplyRateBps} + rewards ${hr.rewardsRateBps})`);
  const fg = await getFearGreed(now);
  console.log(`fear&greed: ${fg?.value} ${fg?.classification} day=${fg ? iso(fg.day).slice(0, 10) : 'null'}`);

  const after = await getKeyUsage(0);
  console.log(`\ncoingecko live calls this run=${liveCallCount()} (incl. 2 /key) remaining=${after?.remaining ?? 'n/a'}`);
  process.exit(0);
};

main().catch((err) => {
  console.error('smoke failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
