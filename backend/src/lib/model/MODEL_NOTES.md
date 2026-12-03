# Model uw-v1 and uw-v1.1: deviations from DEEP_RESEARCH.md

Both corrections below are config values in `config.ts`; changing either changes `configHash()`.

## 1. `pricing.creditItmSurplus = false`

DEEP_RESEARCH 2.4 defines `G = E[(1 - pi)(1 + 0.9 r tau) + pi k X]`, which credits the lender with `kX` when an inattentive borrower defaults in the money. With the inattention floor `q` near 2.5% and a surplus of about `1/L - 1`, that credit outweighs the hurdle at almost any LTV, so break-even APY collapses to 0 for most rate-card cells (a synthetic memecoin at 7 days, LTV 0.5 prices at 0.00% with the credit on). The observed mark surplus is also dominated by anomalous loans: the top 10 carry 82% of it (DEEP_RESEARCH 1.3). The default therefore caps a default's payoff at the repaid amount `1 + 0.9 r tau`. PD, EL and expected shortfall are unaffected; only G and break-even APY change. The doc's formula remains available with `true`.

## 2. `fhs.drift = 'martingale'`

DEEP_RESEARCH 2.6 C step 4 sums raw standardized residuals, which carries the history's sample mean into the simulated term return. On synthetic zero-drift data with 90 days of history, this leaked +0.32 and +0.78 into the 30-day log mean, about the same size as the 30-day vol (0.42). PD then tracked noise: FHS gave 7% where the same-sigma Gaussian gave 28%. The default demeans the residuals and applies an empirical martingale shift (`E[exp R] = 1`) before the rug overlay. This matches closed form A with `mu = -sigma^2/2` and the Gaussian fallback. The rug jump is not compensated. The doc's version is available as `'historical'`.

## Other deviations

- Offerbook reconstruction (2.9): the expected-loss premium is 0.6% to 3.3% above live values, so ANSEM 30d gives 48.5% APY against a live 47.5% (the other 5 rows match). The liquidity premium formula is not reconstructable, so it defaults to live per-tier values (0.038 / 3.02 / 8.5%), and `z_score` is unused.
- Short-term inattention floor `qShortLogOdds = 0.72` (q about 5% at terms of 3 days or less) is derived from the 7.1% vs 3.4% default-rate ratio in 1.2; the doc gives no direct value, and `fitBehaviour` refits it.
- Merton B truncates the jump sum at `nMax = 10` as in the doc and returns `truncatedMass`. Empirical Bayes `kappa` uses the Pearson moment estimator `rho = (Q - (G - 1)) / (N - G)`.
- `avoidedLoss` reports the doc's net, plus `surplusForgoneUsd` and `netAllPnlUsd`, because the doc's net ignores profitable in-the-money defaults that were declined. Hurdle income is added on every declined loan (section 6).
- `fitBehaviour` search space lives in `MODEL_CONFIG.behaviourFit` (hashed): `e` is capped at 0.2 because at the old 0.5 cap a sparse deep-underwater tail roughly halved EL, and size/term shifts are fitted only when both sides of the split have 30+ loans and 10+ defaults.

## 3. uw-v1.1: `fhs.rugMode = 'conditional'`

In uw-v1 each simulated path drew its own rug jump count. With M = 4,000 and a small cohort intensity (BONK, 0.009 a year), one path that happens to draw a rug moves EL by about (1 - 0.05 k / L) / M, which is about 1 APY point of break-even at 7 days. Break-even could then fall as the term lengthened (BONK: 7d 5.0% vs 14d 3.8%). Conditional mode reuses the same diffusion paths and mixes the no-jump and n-jump scenarios with exact Poisson weights (`FhsResult.scenarios`), lumping P(N > K) into K once it drops below `rugTailMass`. Sampled and conditional modes agree in expectation (tested over 60 seeds); conditional break-even, EL and ruthless PD are monotone in term. The legacy `FhsResult.returns` (equal weights, sampled rug) is bit-identical to uw-v1, and pricing an equal-weight array reproduces uw-v1 exactly, so uw-v1 numbers remain reproducible from this code by pricing `FhsResult.returns`. The uw-v1 config hash (6233811c...) needs the archived uw-v1 `config.ts`. Pricing cost rises with K + 1 (2x to 4x scenarios; about 2 to 7 ms per priceLoan).
