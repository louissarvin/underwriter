// Rate card sanity check on synthetic fat-tailed histories. Usage: bun scripts/model-sanity.ts
import { DEFAULT_BEHAVIOUR, makeDefaultRule } from '../src/lib/model/behaviour.ts';
import { offerbookQuote } from '../src/lib/model/baseline.ts';
import { configHash, MODEL_VERSION } from '../src/lib/model/config.ts';
import { simulateTermReturnsWithInfo } from '../src/lib/model/fhs.ts';
import { mulberry32, randn } from '../src/lib/model/math.ts';
import { priceLoan } from '../src/lib/model/pricing.ts';

const HURDLE = 0.0387;
const APY = 0.25;
const PRINCIPAL_USD = 1000;
const TERMS = [1, 7, 30];
const LTVS = [0.3, 0.5, 0.7];

// Student-t(4) hourly returns scaled to the target daily vol (t4 variance = 2).
const syntheticHistory = (dailyVol: number, days: number, seed: number): Float64Array => {
  const rng = mulberry32(seed);
  const h = dailyVol / Math.sqrt(24) / Math.SQRT2;
  return Float64Array.from({ length: days * 24 }, () => {
    let chi2 = 0;
    for (let i = 0; i < 4; i++) chi2 += randn(rng) ** 2;
    return (h * randn(rng)) / Math.sqrt(chi2 / 4);
  });
};

const assets = [
  { name: 'memecoin (daily vol 8%)', dailyVol: 0.08, haircut: 0.05, rug: 0, tier: 'Tier3' as const },
  { name: 'major (daily vol 3%)', dailyVol: 0.03, haircut: 0.005, rug: 0, tier: 'Tier1' as const },
];

const pct = (x: number | null, d = 2): string => (x === null ? 'n/a' : `${(100 * x).toFixed(d)}%`);

console.log(`model ${MODEL_VERSION} config sha256 ${configHash()}`);
console.log(`APY ${pct(APY, 0)}, hurdle ${pct(HURDLE)}, principal $${PRINCIPAL_USD}, M = 4000, 90 days of synthetic t(4) hourly history\n`);

let timed = 0;
let elapsed = 0;
for (const a of assets) {
  const hist = syntheticHistory(a.dailyVol, 90, a.dailyVol === 0.08 ? 101 : 202);
  console.log(`${a.name}, haircut ${pct(a.haircut, 1)}, rug intensity ${a.rug}/yr`);
  console.log('days  LTV  | PD      PD ruthless  EL       break-even APY  max LTV  | Gaussian PD  Gaussian EL | Offerbook LTV/APY');
  for (const days of TERMS) {
    const { scenarios, info } = simulateTermReturnsWithInfo({ hourlyLogReturns: hist, termHours: days * 24, seed: 7 + days, rugIntensityPerYear: a.rug });
    console.log(`  ${days}d: ${info.method}, sigma token ${pct(info.sigmaToken)} post ${pct(info.sigmaPost)} (annual)`);
    const ob = offerbookQuote({ sigma: info.sigmaPost, tier: a.tier, days, riskFreePct: 100 * HURDLE });
    const rule = makeDefaultRule(DEFAULT_BEHAVIOUR, { principalUsd: PRINCIPAL_USD, days });
    for (const ltv of LTVS) {
      const t0 = performance.now();
      const r = priceLoan({ termReturns: scenarios, ltv, apy: APY, days, haircut: a.haircut, hurdleApy: HURDLE, behaviour: rule, sigmaAnnual: info.sigmaPost });
      elapsed += performance.now() - t0;
      timed++;
      console.log(
        `${String(days).padStart(4)}  ${ltv.toFixed(1)}  | ${pct(r.pd).padEnd(7)} ${pct(r.pdRuthless).padEnd(12)} ${pct(r.el, 3).padEnd(8)} ${pct(r.breakEvenApy).padEnd(15)} ${pct(r.maxLtv, 1).padEnd(8)} | ${pct(r.gaussian.pd, 3).padEnd(12)} ${pct(r.gaussian.el, 4).padEnd(11)} | ${pct(ob.ltv, 0)} / ${ob.apyPct}%`,
      );
    }
  }
  console.log('');
}
// Rug overlay effect: a cohort intensity of 0.5 rugs/yr alone costs about 0.5 x (1 - 0.05 k / L) a year, far above eps = 5%.
{
  const hist = syntheticHistory(0.08, 90, 101);
  const rule = makeDefaultRule(DEFAULT_BEHAVIOUR, { principalUsd: PRINCIPAL_USD, days: 30 });
  for (const rug of [0, 0.05, 0.5]) {
    const R = simulateTermReturnsWithInfo({ hourlyLogReturns: hist, termHours: 720, seed: 37, rugIntensityPerYear: rug }).scenarios;
    const r = priceLoan({ termReturns: R, ltv: 0.5, apy: APY, days: 30, haircut: 0.05, hurdleApy: HURDLE, behaviour: rule });
    console.log(`memecoin 30d LTV 0.5, rug ${rug}/yr: PD ${pct(r.pd)}, EL ${pct(r.el, 3)}, break-even ${pct(r.breakEvenApy)}, max LTV ${pct(r.maxLtv, 1)}`);
  }
  const credited = priceLoan({ termReturns: simulateTermReturnsWithInfo({ hourlyLogReturns: hist, termHours: 168, seed: 14 }).scenarios, ltv: 0.5, apy: APY, days: 7, haircut: 0.05, hurdleApy: HURDLE, behaviour: makeDefaultRule(DEFAULT_BEHAVIOUR, { principalUsd: PRINCIPAL_USD, days: 7 }), creditItmSurplus: true });
  console.log(`memecoin 7d LTV 0.5 with ITM surplus credited (doc G as written): break-even ${pct(credited.breakEvenApy)}\n`);
}
console.log(`priceLoan mean ${(elapsed / timed).toFixed(2)} ms over ${timed} calls`);
