/**
 * Live smoke of the Underwriter engine: `bun scripts/smoke-engine.ts [--book=N] [--watch=N] [--ratings] [--budget=CALLS]`.
 * Prices wSOL, BONK and the top memecoin collateral at 7 and 30 days (LTV 0.5, $1,000, APY = break-even).
 * Optional flags run the book scorer, one loan watch pass and ratings (no attestation) in the same process,
 * so the cohort universe is built once. Spends Coingecko credits; prints process call count at the end.
 */
import '../dotenv.ts';
import { liveCallCount } from '../src/lib/coingecko/client.ts';
import { prismaQuery } from '../src/lib/prisma.ts';
import { scoreBook } from '../src/lib/underwriter/book.ts';
import { priceCollateral, rateCardFor } from '../src/lib/underwriter/engine.ts';
import { runRatings } from '../src/lib/underwriter/ratings.ts';
import { refreshSnapshot, summarize } from '../src/lib/underwriter/watch.ts';

const MINTS = [
  'So11111111111111111111111111111111111111112', // wSOL
  'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', // BONK
  '9cRCn9rGT8V2imeM2BaKs13yhMEais3ruM3rPvTGpump', // top memecoin collateral by Offerbook loans
];
const TERMS = [7, 30];
const CREDITS_PER_COLD_MINT = 10;

const arg = (name: string): string | undefined => process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`))?.split('=')[1] ?? (process.argv.includes(`--${name}`) ? '' : undefined);
const pct = (x: number | null | undefined, dp = 2): string => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : `${(x * 100).toFixed(dp)}%`);
const num = (x: number | null | undefined, dp = 3): string => (x === null || x === undefined ? 'n/a' : x.toFixed(dp));

const main = async (): Promise<void> => {
  const t0 = Date.now();
  const budget = Number(arg('budget')) || Infinity;
  // Cold mints each cost ~10 Coingecko calls; stop warming new ones once the budget would be crossed
  const coldAllowance = (want: number): number => Math.max(0, Math.min(want, Math.floor((budget - liveCallCount()) / CREDITS_PER_COLD_MINT)));
  let calibration: string | null = null;
  let notes: readonly string[] = [];
  const rows: Record<string, string>[] = [];
  for (const mint of MINTS) {
    for (const days of TERMS) {
      try {
        const r = await priceCollateral({ mint, days, ltv: 0.5, principalUsd: 1000 });
        calibration ??= `calibrated=${r.calibration.calibrated} behaviour=${r.calibration.behaviourSource} source=${r.calibration.source?.ref ?? 'none'} sha256=${r.calibration.source?.sha256.slice(0, 16) ?? '-'} configHash=${r.configHash.slice(0, 8)}${r.calibration.reason ? ` reason=${r.calibration.reason}` : ''}`;
        notes = r.notes;
        rows.push({
          token: r.token.symbol ?? mint.slice(0, 6),
          days: String(days),
          priceUsd: r.token.priceUsd?.toPrecision(5) ?? 'n/a',
          sigma: num(r.fhs.sigmaPost, 2),
          bars: `${r.fhs.barHours}h/${r.fhs.nReturns}`,
          rugYr: num(r.rug.perYear, 3),
          rugK: String(r.fhs.rugMaxJumpCount), // expect 1 to 2; 10 (cap) means the rug intensity is implausibly high
          cohort: r.rug.cohort,
          haircut: `${pct(r.haircut.haircut, 3)} ${r.haircut.basis === 'jupiter-no-rfq' ? 'noRFQ' : r.haircut.basis}`,
          hcAll: pct(r.haircut.allRouters?.haircut, 3),
          pd: pct(r.pd),
          pdCal: pct(r.pdCalibrated),
          pdRuthless: pct(r.pdRuthless),
          elYr: pct(r.expectedLossAnnual),
          breakEven: pct(r.breakEvenApy),
          maxLtv: pct(r.maxLtv, 1),
          gaussPd: pct(r.gaussian.pd),
          obLive: r.offerbook.live.ok ? `${r.offerbook.live.apyPct}% @${r.offerbook.live.ltvPct}% ${r.offerbook.live.tier}` : 'n/a',
          obRecon: r.offerbook.reconstruction ? `${r.offerbook.reconstruction.apyPct}% @${r.offerbook.reconstruction.ltv * 100}%` : 'n/a',
          hurdle: pct(r.hurdle.apy),
          prov: String(r.provenance.length),
        });
      } catch (err) {
        rows.push({ token: mint.slice(0, 6), days: String(days), error: err instanceof Error ? err.message.slice(0, 120) : String(err) });
      }
    }
  }
  console.log(`\nCalibration: ${calibration}`);
  console.log(`Notes on /rate: ${notes.length ? notes.join(' | ') : '(none)'}`);
  console.log('\nRate (LTV 50%, $1,000 principal, APY = break-even; Underwriter model estimate, not financial advice)');
  console.table(rows);

  const card = await rateCardFor(MINTS[1]);
  console.log(`\nRate card ${card.token.symbol}: break-even APY by LTV`);
  console.table(card.terms.map((t) => ({ days: t.days, ...Object.fromEntries(t.breakEvenApyByLtv.map((c) => [`L${c.ltv}`, pct(c.breakEvenApy, 1)])) })));

  console.log(`\nOfferbook vs Underwriter at Offerbook's live terms (${card.token.symbol})`);
  console.table(
    card.offerbook.map((o) => ({
      days: o.days,
      obLive: o.offerbook.live.ok ? `${o.offerbook.live.apyPct}% @${o.offerbook.live.ltvPct}%` : 'n/a',
      obRecon: o.offerbook.reconstruction ? `${o.offerbook.reconstruction.apyPct}% @${(o.offerbook.reconstruction.ltv * 100).toFixed(0)}% (${o.offerbook.reconstruction.ltvSource})` : 'n/a',
      uwBreakEven: pct(o.underwriterAtOfferbookTerms?.breakEvenApy),
      uwPd: pct(o.underwriterAtOfferbookTerms?.pd),
      uwMaxLtv: pct(o.underwriterAtOfferbookTerms?.maxLtv, 1),
    }))
  );
  console.log('Notes:', card.notes.join(' '));

  const bookN = arg('book');
  if (bookN !== undefined) {
    const maxCold = coldAllowance(Number(bookN) || 20);
    console.log(`\nBook: warming up to ${maxCold} cold mints (calls so far ${liveCallCount()})`);
    const b = await scoreBook({ side: 'lend', limit: 5000, sort: 'edge_desc', deadlineMs: 20 * 60_000, maxColdMints: maxCold });
    const priced = b.rows.filter((r) => r.status === 'priced');
    console.log(`\nBook: ${JSON.stringify(b.counts)}`);
    const view = (r: (typeof priced)[number]) => ({
      offer: r.offer.slice(0, 8),
      token: r.symbol,
      days: num(r.termDays, 1),
      sizeUsd: Math.round(r.principalUsd ?? 0),
      ltv: pct(r.impliedLtv, 1),
      apy: pct(r.apy),
      breakEven: pct(r.breakEvenApy),
      edge: pct(r.edge),
      maxLtv: pct(r.maxLtv, 1),
      pd: pct(r.pd),
      elYr: pct(r.expectedLossAnnual),
      haircut: pct(r.haircut, 2),
      verdict: r.verdict,
      flags: r.riskFlags.join(','),
    });
    console.log('Top 5 by edge');
    console.table(priced.slice(0, 5).map(view));
    console.log('Bottom 5 by edge');
    console.table(priced.slice(-5).map(view));
    const verdicts = priced.reduce<Record<string, number>>((a, r) => ({ ...a, [r.verdict as string]: (a[r.verdict as string] ?? 0) + 1 }), {});
    console.log('Verdicts', verdicts, 'example deep link', priced[0]?.deepLink, 'copy', priced[0]?.copyTerms);
  }

  const watchN = arg('watch');
  if (watchN !== undefined) {
    const maxCold = coldAllowance(Number(watchN) || 15);
    console.log(`\nWatch: building up to ${maxCold} cold mint contexts (calls so far ${liveCallCount()})`);
    const s = await refreshSnapshot({ maxCold });
    console.log('\nLoan watch', s.stats, summarize(s));
    const flagged = [...s.loans.values()].filter((l) => l.likelyDefault).slice(0, 5);
    console.table(flagged.map((l) => ({ token: l.symbol, health: num(l.health), hours: num(l.hoursToExpiry, 1), pd: pct(l.pdToExpiry), method: l.pdMethod, overdue: l.overdue })));
  }

  if (arg('ratings') !== undefined) {
    const out = await runRatings({ mints: MINTS, publish: false });
    console.log('\nRatings (not attested)');
    console.table(out.map((o) => ({ token: o.symbol, ok: o.ok, changed: o.changed, inputsHash: o.rating?.inputsHash.slice(0, 16), ...Object.fromEntries((o.rating?.terms ?? []).flatMap((t) => [[`pd${t.days}`, pct(t.pd)], [`be${t.days}`, pct(t.breakEvenApy)], [`maxLtv${t.days}`, pct(t.maxLtv, 1)]])) })));
  }

  console.log(`\nCoingecko live calls this process: ${liveCallCount()}, ${((Date.now() - t0) / 1000).toFixed(0)} s`);
};

main()
  .catch((e) => {
    console.error(JSON.stringify({ level: 'error', mod: 'smoke-engine', err: (e as Error).message }));
    process.exitCode = 1;
  })
  .finally(() => prismaQuery.$disconnect());
