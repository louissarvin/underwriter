<div align="center">

<img src="web/public/brand/mark.svg" alt="Underwriter" width="120" height="120" />

# Underwriter

**Credit risk for Jupiter Offerbook loans, priced from Coingecko onchain data and published on Solana.**

Offerbook lends at fixed rates with no price liquidations, so a lender's whole risk is the LTV and rate they accept on day one. Underwriter prices every open offer for that decision: default probability, max LTV, break-even APY, exit haircut, and expected profit and loss in dollars. It tests the model against every resolved Offerbook loan, says plainly where it falls short, and publishes its ratings as Solana attestations that anyone can verify without us.

![network](https://img.shields.io/badge/network-Solana%20mainnet%20data%20%2B%20devnet%20attestations-111111)
![data](https://img.shields.io/badge/data-Coingecko%20API%20onchain-111111)
![SAS](https://img.shields.io/badge/SAS-rating%20v2-111111)
![actions](https://img.shields.io/badge/Solana%20Actions-2.4-111111)
![tests](https://img.shields.io/badge/tests-629%20passing-111111)
![license](https://img.shields.io/badge/license-MIT-111111)

Live demo: [underwriter-web.vercel.app](https://underwriter-web.vercel.app) · API: [underwriter-api.vercel.app](https://underwriter-api.vercel.app/docs) (replay of the Dec 8 snapshot) · Video: [demo, 2:58](https://youtu.be/QnJVC9S8ba4) · [Demo script](docs/DEMO_SCRIPT.md) · [Verify prereg](backend/docs/VERIFY_PREREG.md) · [DEPLOY.md](backend/DEPLOY.md)

</div>

## Contents

- [The problem](#the-problem)
- [The solution](#the-solution)
- [The honest result](#the-honest-result)
- [What each party gets](#what-each-party-gets)
- [Try it in two minutes](#try-it-in-two-minutes)
- [The full lifecycle, one real offer](#the-full-lifecycle-one-real-offer)
- [Live deployment](#live-deployment)
- [Live evidence](#live-evidence)
- [The stack](#the-stack)
- [Integrations](#integrations)
- [Repo layout](#repo-layout)
- [Run locally](#run-locally)
- [If something is down](#if-something-is-down)
- [Architecture](#architecture)
- [Claims and how to check them](#claims-and-how-to-check-them)
- [What it costs](#what-it-costs)
- [What is real and what is not](#what-is-real-and-what-is-not)
- [Security](#security)
- [Hackathon](#hackathon)
- [Screenshots](#screenshots)
- [Disclaimers, license, AI use](#disclaimers)

## The problem

Offerbook is Jupiter's peer-to-peer lending market on Solana. Rates and terms are fixed, and nothing watches the collateral price during the loan. If the borrower walks away at maturity, the lender claims the collateral at whatever it is worth by then and has to sell it into whatever liquidity exists. There is no liquidation engine to save a bad decision, so the lender's risk is set once, at origin, by the LTV and rate they accept.

Offerbook's own UI shows suggested terms but no default probability, no break-even rate and no view of how hard the collateral is to sell. Long-tail collateral is where that matters most, and it is also where market data lies most often.

| What we found | Source | Date |
|---|---|---|
| "There are no price oracles, no price-based liquidations, and no intermediaries." | [Offerbook docs, Security and risks](https://docs.jup.ag/user-docs/earn/offerbook/security-and-risks) | read 2026-12-14 |
| "A rational borrower may choose not to repay." The collateral is the lender's only recourse, so it has to be priced into the LTV and rate. | [same page](https://docs.jup.ag/user-docs/earn/offerbook/security-and-risks) | read 2026-12-14 |
| Loans run 1 to 30 days at a fixed APY, USDC or USDT against onchain collateral. | [Offerbook docs, overview](https://docs.jup.ag/user-docs/earn/offerbook) | read 2026-12-08 |
| 7,337 Offerbook loans ever made, 650 defaulted and claimed. Default rate 4.95% of ended principal, 9.3% by count: small loans default more often. | Our decode of every Loan account; `GET /offerbook/reconcile` | snapshot 2026-12-08 16:47 UTC |
| Our counts match Offerbook's own outcome API to within 3 loans (7,337 vs 7,334), and rolling our data back 40 minutes reproduces all three of its counts exactly. The gap is indexer lag. | `GET /offerbook/reconcile` against `api.offerbook.jup.ag/api/v1/metrics/outcomes` | 2026-12-08 |
| Coingecko's top pools for wrapped SOL were three MONERO / SOL pools claiming $1.7B to $1.9B of liquidity with 12 to 122 unique traders. Two days later the same pools showed $0.96B to $1.94B with about $183K of real SOL on their SOL side. A naive exit-liquidity model would call these the deepest SOL markets on Solana. | Coingecko `tokens/{mint}?include=top_pools`, live; rule in [poolScreen.ts](backend/src/lib/market/poolScreen.ts#L1) | 2026-12-08 and 2026-12-10 |
| Across 132 listed collateral mints and 555,318 hours, Coingecko's aggregated price and the pool close our backtest used differ by a median 0.24%. About 2% of hours differ by more than 10%, concentrated in 68 mints. | [`backend/reports/price-audit.json`](backend/reports/price-audit.json) | 2026-12-08 |
| 4,941 resolved token loans from 263 borrowers with 222 defaults, June to November 2026, are enough to test a model out of sample. | [`backend/reports/backtest-6233811c.json`](backend/reports/backtest-6233811c.json) | 2026-12-08 |

## The solution

1. **Decode Offerbook from chain.** Every Loan, Offer, Config and User account of program `offerbkFMvVfpQhL8ZQ5iromnjct5rz3r52B9ewu3ie`, read with `getProgramAccounts` and decoded from the published IDL layout. The decoder was checked on 14,075 accounts with 0 failures.
2. **Price each offer with Coingecko onchain data.** Hourly OHLCV from pinned pools gives the collateral's own return distribution; token info, holders, liquidity events and pool data feed a rug-pull jump; pool liquidity and a Jupiter sell quote at the real collateral size give the exit haircut. Out comes a calibrated default probability, max LTV, break-even APY, expected loss, and expected profit and loss in dollars for the offer's remaining size.
3. **Live risk gate.** Mint and freeze authority, holder concentration, developer wallet selling and LP removals, labelled current-only so they never leak into the backtest.
4. **Spoofed pool screen.** Each pool's reported liquidity is checked against its verifiable SOL, USDC or USDT side with `include_composition=true`, plus activity rules. Fake pools are flagged and dropped from live views.
5. **Price check.** One Coingecko `/simple/token_price/solana` call prices every collateral mint; each is compared with Jupiter and the best verified pool and flagged above 5%.
6. **"Loans like this one."** For any offer, the resolved Offerbook loans on the same mint (or cohort), within 10 LTV points and the same term bucket: default rate with a Wilson interval and realized lender APY with a borrower-clustered bootstrap.
7. **Publish ratings on Solana.** One Solana Attestation Service attestation per collateral mint on devnet, keyed by the mint, with fixed-offset fields a program can read. The backtest itself was pre-registered on chain before it ran.
8. **Blink.** A read-only Solana Action per offer that shows the rating in any Blink client.
9. **Wallet sign-in and Telegram alerts.** Sign In With Solana through Wallet Standard, see your Offerbook loans, link Telegram in one click for near-default warnings and new generous offers.

In plain terms:

- Before you fund an offer, you see whether its rate pays for its risk, and by how much in dollars.
- You see how sellable the collateral really is, with fake liquidity removed.
- You see what happened to loans like it before.
- You can check the rating on Solana yourself, and check that we did not change the test after seeing the results.

## The honest result

We pre-registered five hypotheses on Solana before running the final backtest. **Only one held (H4).**

The test replays every eligible Offerbook loan point in time with monthly out-of-sample refits from June to November 2026: 4,941 loans, 222 defaults, 263 borrowers. Intervals are 95% borrower-clustered bootstrap.

| | Claim | Estimate [95% CI] | Verdict |
|---|---|---|---|
| H1 | Ranks defaults better than LTV alone (AUC difference) | +0.089 [-0.008, +0.182] | not supported |
| H2 | Ranks defaults better than our reconstruction of Offerbook's suggested terms | +0.009 [-0.047, +0.080] | not supported |
| H3 | Calibrated PD beats the base rate (Brier difference) | -0.0013 [-0.0051, +0.0014] | not supported |
| H4 | Calibrated PD beats a Gaussian volatility model (Brier difference) | -0.0373 [-0.0625, -0.0197] | **holds** |
| H5 | Declining loans by the model beats declining the same number of highest-LTV loans (net USD) | -$6,652 [-$19,513, +$14,340] | not supported |

Figures are from `uw-v1`, the primary registration ([`backend/reports/backtest-6233811c.json`](backend/reports/backtest-6233811c.json)). `uw-v1.1` is a disclosed rerun registered after the v1 results were known: it pins the price-history pools and changes the rug draw, keeps H1 to H5 unchanged, and reaches the same verdicts (H1 there is +0.089 [-0.014, +0.193]).

In plain words: the model's default probabilities are better calibrated than a volatility-only model, and its total predicted loss was close to what happened ($25.9K predicted, $25.0K realized). We could not show that it ranks risky loans better than LTV alone or Offerbook's own suggestion. Use the verdicts as one input, not a decision.

### What lenders actually earned (exploratory)

Written after the results, not pre-registered, and it changes no verdict above. Same window, 4,940 loans, 221 defaults, $6.22M principal ([`backend/reports/lender-returns.json`](backend/reports/lender-returns.json)). Recovery on a default is capped at what the borrower owed.

| Principal-weighted | APY |
|---|---|
| Offered | 36.7% |
| Realized | 23.5% [10.0%, 44.7%] |
| Underwriter break-even | 12.9% |
| Realized minus break-even | +13.9 pts [+1.1, +32.8] |

75% of loans beat their break-even. Grouped by the verdict Underwriter would have given at origination:

| Verdict at origination | Loans | Realized APY | Break-even APY |
|---|---|---|---|
| Generous | 3,737 | 30.8% | 8.0% |
| Fair | 240 | 5.0% | 8.9% |
| Underpriced | 963 | -25.3% [-89.2%, +16.1%] | 71.9% |

Weak spots: 14 to 30 day loans realized -13.3%, and several cohorts have intervals that include zero.

## What each party gets

| Party | What they get |
|---|---|
| Lender | A verdict on every open offer (generous, fair, underpriced, over limit), the break-even APY and max LTV behind it, expected profit and loss in dollars, how sellable the collateral is, the track record of similar loans, and Telegram warnings when a loan they hold is likely to default. |
| Borrower | The rate and LTV a lender's model would accept for their collateral (rate card by term and LTV), so they can post offers that fill. |
| Offerbook and Jupiter | An independent risk layer on top of their book that reconciles with their own outcome API, sends users back to Offerbook to act, and uses Jupiter Swap and Lend as inputs. Nothing is custodial and no transaction is ever built. |
| Anyone verifying | Ratings on Solana with documented byte offsets and Rust and TypeScript verifiers, plus a pre-registration whose block times prove the test was fixed before the results existed. |
| Coingecko | A credit use case for its onchain data: price history, liquidity, holders, token security, wallet activity and aggregated prices all drive a number a lender acts on, with attribution next to every figure and the spoofed-pool finding as feedback. |

## Try it in two minutes

There is no hosted API yet. Everything below runs either against a local replay of a recorded snapshot, which needs no keys, or straight against Solana devnet, which needs nothing from us at all.

### A. Against the local replay API

Start it from the repo root. `FIXTURES=1` is the default: it replays the Offerbook snapshot of 2026-12-08 16:47 UTC and recorded Coingecko responses, and makes no Coingecko calls.

```sh
JWT_SECRET=$(openssl rand -hex 32) docker compose up
export API=http://localhost:3700
```

The outputs below were captured on 2026-12-14 against a replay instance. Every number is from the snapshot, not from today's market.

Is it ready?

```sh
curl -s $API/ready | jq -c '.data | {status, fixtureMode}'
```
```json
{"status":"ready","fixtureMode":true}
```

The three generous offers with the most expected profit:

```sh
curl -s "$API/book?limit=3&sort=profit_desc&verdict=generous" | jq -c '.data | {asOf, total: .page.total, verdicts: .counts.verdicts}, (.rows[] | {symbol, termDays, apy, breakEvenApy: (.breakEvenApy*1e4|round/1e4), maxLtv: (.maxLtv*1e4|round/1e4), ltv: (.impliedLtv*1e4|round/1e4), expectedProfitUsd, expectedLossUsd, verdict})'
```
```json
{"asOf":"2026-12-08T16:47:08.000Z","total":544,"verdicts":{"over_limit":118,"underpriced":0,"fair":1,"generous":544}}
{"symbol":"RAY","termDays":7,"apy":0.4,"breakEvenApy":0.0509,"maxLtv":0.7585,"ltv":0.6156,"expectedProfitUsd":50.21,"expectedLossUsd":1.61,"verdict":"generous"}
{"symbol":"JUP","termDays":3,"apy":0.38,"breakEvenApy":0.0487,"maxLtv":0.8049,"ltv":0.4543,"expectedProfitUsd":46.56,"expectedLossUsd":1.3,"verdict":"generous"}
{"symbol":"HYPE","termDays":3,"apy":0.38,"breakEvenApy":0.0514,"maxLtv":0.8487,"ltv":0.4644,"expectedProfitUsd":46.19,"expectedLossUsd":1.64,"verdict":"generous"}
```

The RAY offer in full: pricing, live gate, on-chain rating and similar loans, in one call:

```sh
curl -s $API/offer/4R7LPJKk8voWC8DfkTiFwsDU2pm3DJVSzwS6zJAAXzVX | jq '.data | {pricing: (.pricing.data | {pdCalibrated, breakEvenApy, maxLtv, haircut, verdict, reasons}), gate: .live.data.gate, rating: (.attestation.data | {address, valid}), similar: (.similar.data | {scope, n, defaults, realizedApy: .realizedApyCappedPrincipalWeighted.estimate})}'
```
```json
{
  "pricing": {
    "pdCalibrated": 0.014351323862351557,
    "breakEvenApy": 0.0509002685546875,
    "maxLtv": 0.758460340499878,
    "haircut": 0.005790922615259165,
    "verdict": "generous",
    "reasons": [
      "Offered 40.00% vs break-even 5.09% (edge +34.91%)"
    ]
  },
  "gate": "clean",
  "rating": {
    "address": "33FF9tXYDchZoNvRxiE37pvhBR4rJKozBJGkUbzbQ5kD",
    "valid": true
  },
  "similar": {
    "scope": "mint",
    "n": 35,
    "defaults": 0,
    "realizedApy": 0.31250689128541637
  }
}
```

The rating check is not replayed: the API reads the attestation from devnet on each call.

Case files: real defaulted loans, grouped by the verdict the model would have given at origin:

```sh
curl -s $API/backtest/cases | jq -c '.data | {underpriced: (.belowBreakEven | {defaultedLoans, totalLossUsd, realizedApy: .bucket.realizedApyCappedPrincipalWeighted.estimate}), generous: (.generous | {defaultedLoans, totalLossUsd, realizedApy: .bucket.realizedApyCappedPrincipalWeighted.estimate}), worst: (.cases[0] | {symbol, principalUsd, offeredApy, breakEvenApyCal, outcome, lossUsd})}'
```
```json
{"underpriced":{"defaultedLoans":77,"totalLossUsd":6012.1,"realizedApy":-0.25306204898233325},"generous":{"defaultedLoans":131,"totalLossUsd":7816.67,"realizedApy":0.30779011256089},"worst":{"symbol":"Jimothy","principalUsd":9999.5,"offeredApy":0.55,"breakEvenApyCal":1.2300935745239256,"outcome":"defaulted_claimed","lossUsd":2310.34}}
```

Our loan counts against Offerbook's own API:

```sh
curl -s $API/offerbook/reconcile | jq -c '.data | {ours: .totals.ours, api: .totals.api, status: .totals.status, buckets: [.buckets[] | {bucket, ours: .ours.count, api: .api.count, status}]}'
```
```json
{"ours":7337,"api":7334,"status":"timing","buckets":[{"bucket":"repaid","ours":6331,"api":6329,"status":"timing"},{"bucket":"defaulted","ours":650,"api":650,"status":"match"},{"bucket":"active","ours":356,"api":355,"status":"timing"}]}
```

Swagger UI is at `$API/docs`; the full spec is in [`backend/openapi.json`](backend/openapi.json) (46 paths).

### B. No backend at all

Read the RAY rating straight from Solana devnet. The owner is the SAS program and the first byte is `2`, the attestation discriminator:

```sh
curl -s https://api.devnet.solana.com -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getAccountInfo","params":["33FF9tXYDchZoNvRxiE37pvhBR4rJKozBJGkUbzbQ5kD",{"encoding":"base64"}]}' \
  | jq -c '.result.value | {owner, space, lamports, discriminator: (.data[0] | @base64d | explode | .[0])}'
```
```json
{"owner":"22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG","space":297,"lamports":1094375,"discriminator":2}
```

Byte offsets for every field, and Rust and TypeScript verifiers, are in [`backend/docs/ONCHAIN_RATINGS.md`](backend/docs/ONCHAIN_RATINGS.md).

Check the pre-registration. This needs only a devnet RPC and the repo:

```sh
cd backend && bun install && bun run verify:prereg
```
```
uw-v1     pre creation tx                    PASS    fvhes9mi9mtU...EYuxNjaEvNiS at 2026-12-08T05:52:51.000Z
uw-v1     pre < report generatedAt           PASS    2026-12-08T05:52:51.000Z < 2026-12-08T05:56:52.041Z
uw-v1     report generatedAt < post          PASS    2026-12-08T05:56:52.041Z < 2026-12-08T05:57:09.000Z
uw-v1.1   pre < report generatedAt           PASS    2026-12-08T06:14:40.000Z < 2026-12-08T06:17:57.749Z
uw-v1.1   report generatedAt < post          PASS    2026-12-08T06:17:57.749Z < 2026-12-08T06:18:05.000Z

PASS: every check passed
```

Trimmed to 5 of its 22 PASS rows (run 2026-12-14). The public devnet RPC rate limits; if you get a 429, set `SAS_RPC_URL` to your own devnet RPC.

## The full lifecycle, one real offer

The walk-through follows lend offer [`4R7LPJKk8voWC8DfkTiFwsDU2pm3DJVSzwS6zJAAXzVX`](https://offerbook.jup.ag/borrow?offerId=4R7LPJKk8voWC8DfkTiFwsDU2pm3DJVSzwS6zJAAXzVX) (7,500 USDC against RAY for 7 days at 40% APY) through each step, then uses a real defaulted loan to show the outcome side. All values are from the 2026-12-08 snapshot in replay.

```mermaid
sequenceDiagram
  autonumber
  participant OB as Offerbook program (mainnet)
  participant BE as Underwriter API
  participant CG as Coingecko API
  participant JUP as Jupiter
  participant SAS as SAS (devnet)
  participant L as Lender
  BE->>OB: getProgramAccounts (Offer, Loan, Config, User)
  OB->>BE: raw accounts, decoded from the IDL layout
  BE->>CG: pool OHLCV, token data, info, holders, liquidity events
  BE->>JUP: Swap V2 sell quote at the collateral size, Lend hurdle
  BE->>BE: PD, max LTV, break-even APY, haircut, expected P and L
  BE->>CG: live gate inputs, include_composition screen, aggregated price
  BE->>BE: verdict, similar loans from the attested report
  BE->>SAS: daily worker: close and create rating attestation for the mint
  L->>BE: GET /offer/{id}
  BE->>L: pricing, gate, verdict, base rate, rating checks
  L->>SAS: browser reads the rating PDA with @solana/kit and re-runs 8 checks
  L->>OB: Open on Offerbook to fund it
```

1. **Decode.** The offer account gives 7,500 USDC principal, 10,261.36 RAY collateral and a 7 day term at 40% APY. At the snapshot RAY price of $1.187 the collateral is worth $12,183, so LTV is 61.6%.
   > Real: `GET /offer/4R7LPJKk8voWC8DfkTiFwsDU2pm3DJVSzwS6zJAAXzVX`, fields `.data.offer` and `.data.sizing`
2. **Inputs, with provenance.** 20 upstream responses feed this page, 13 from Coingecko and 7 from Jupiter. Each carries its endpoint, parameters, fetch time and the sha256 of the response body.
   > Real: same call, `.data.provenance` (each entry has `source`, `endpoint`, `sha256`, `fetchedAt`)
3. **Pricing.** Calibrated default probability 1.44% over the term, break-even APY 5.09%, max LTV 75.8%, exit haircut 0.58% from a Jupiter quote at the real collateral size. Expected profit $50.21 and expected loss $1.61 on the remaining $7,500.
   > Real: `.data.pricing.data`; dollars on the book row via `GET /book?q=RAY`
4. **Live gate.** Clean: no authority, holder, developer-wallet or LP-removal flag. The gate is current-only and never feeds the PD.
   > Real: `.data.live.data.gate`
5. **Verdict.** Generous: 40% offered against a 5.09% break-even (edge +34.91 points), and the 61.6% LTV sits inside the 75.8% max.
   > Real: `.data.pricing.data.reasons`
6. **On-chain rating.** The RAY rating PDA [`33FF9tXYDchZoNvRxiE37pvhBR4rJKozBJGkUbzbQ5kD`](https://explorer.solana.com/address/33FF9tXYDchZoNvRxiE37pvhBR4rJKozBJGkUbzbQ5kD?cluster=devnet) passes all 8 checks (owner, discriminator, PDA, credential, schema, nonce, expiry, authorized signer). It rates RAY at a 50% reference LTV for 7 days: PD 1.24%, max LTV 76.62%, break-even 4.99%, rated 2026-12-08 18:09:51 UTC. It differs slightly from step 3 because it is priced at the reference LTV, not this offer's.
   > Real: `.data.attestation.data`, `GET /attestations/rating/4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R`, or the devnet `getAccountInfo` above
7. **Base rate.** 35 resolved RAY loans at 51.6% to 71.6% LTV with 3 to 7 day terms: 0 defaults (95% upper bound 9.9%), realized lender APY 31.3% [27.2%, 38.3%], principal-weighted. Exploratory, not pre-registered.
   > Real: `.data.similar.data`, or `GET /backtest/similar?mint=4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R&ltv=0.6156&days=7&apy=0.4`
8. **Blink.** The same offer as a Solana Action, with `X-Action-Version: 2.4`, showing the published rating and three links: Open on Offerbook, Verify on Explorer, View full analysis.
   > Real: `GET /api/actions/offer/4R7LPJKk8voWC8DfkTiFwsDU2pm3DJVSzwS6zJAAXzVX`
9. **Outcome.** The RAY offer was still open at the snapshot, so for the outcome side take the worst case file. On 2026-09-01 a lender funded $9,999.50 against Jimothy for 14 days at 55% APY and 63.9% LTV. At origin the model gave a 41.8% default probability and no break-even at that LTV (the calibrated break-even was 123%), so the verdict was underpriced. The borrower defaulted. The collateral was worth $7,934.90 at expiry, $7,689.16 after the haircut, and the lender lost $2,310.34. Loans like it: 46 in the full report, 12 defaults [15.6%, 40.3%].
   > Real: `GET /backtest/cases/qeePHSnVJhDWKCVghFKVzFn1Mc5UYifwHEnmDzghWQ3`; `GET /backtest/similar?mint=Ge87EtsjwRQbHaqQmKRno69RFTwh9bfSsm99XNxTpump&ltv=0.639&days=14&apy=0.55`

## Live deployment

| What | Where |
|---|---|
| Offerbook program (mainnet, read only) | [`offerbkFMvVfpQhL8ZQ5iromnjct5rz3r52B9ewu3ie`](https://explorer.solana.com/address/offerbkFMvVfpQhL8ZQ5iromnjct5rz3r52B9ewu3ie) |
| SAS program (same address on every cluster) | [`22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG`](https://explorer.solana.com/address/22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG?cluster=devnet) |
| Credential `underwriter` (devnet) | [`3vifvM9pmhV8wFUvJC1g96DFeCTmUq4V3jRbXuRvsCcx`](https://explorer.solana.com/address/3vifvM9pmhV8wFUvJC1g96DFeCTmUq4V3jRbXuRvsCcx?cluster=devnet) |
| Credential authority (offline key, public key only) | `DhSgXdcf5DtVVquuMPEZkXmDbfPUJfWckLQEHq9SkyTq` |
| Server signer (hot, rotatable) | `FQZwynQqt2P64VTkAk5AnAwNJdzwQ8GjFKxdCxRRZdA` |
| Schema `uw-collateral-rating-v2` | [`4Pie8dnkmDV9DuEALHpRisr9YFzN1hkEbde3Ln6bgVK8`](https://explorer.solana.com/address/4Pie8dnkmDV9DuEALHpRisr9YFzN1hkEbde3Ln6bgVK8?cluster=devnet) |
| Schema `uw-collateral-rating-v1` (daily history) | `B29GH3dMLpLLDVPJmrQXL87Ufjie71Lkr4B3j9wupC8y` |
| Schema `uw-model-prereg-v1` | [`j3MQSyGp4yvg2F8XKx86dszJ6i6cgWnrKaGvSxQBf9s`](https://explorer.solana.com/address/j3MQSyGp4yvg2F8XKx86dszJ6i6cgWnrKaGvSxQBf9s?cluster=devnet) |
| Example rating: SOL | [`5MCS8NomVrM2pcbEaWPbGBbhwUHJrj9VMHQgTDy4mSw8`](https://explorer.solana.com/address/5MCS8NomVrM2pcbEaWPbGBbhwUHJrj9VMHQgTDy4mSw8?cluster=devnet) |
| Example rating: RAY | [`33FF9tXYDchZoNvRxiE37pvhBR4rJKozBJGkUbzbQ5kD`](https://explorer.solana.com/address/33FF9tXYDchZoNvRxiE37pvhBR4rJKozBJGkUbzbQ5kD?cluster=devnet) |
| All 91 v2 ratings | [`backend/reports/published-v2-ratings.json`](backend/reports/published-v2-ratings.json) |
| Prereg v1 pre / post | [`8Gd97kpc...`](https://explorer.solana.com/address/8Gd97kpcU2hVYnfkbm9ATC9Qf2AsTXNg7c1bsZeY8EyT?cluster=devnet) ([tx](https://explorer.solana.com/tx/fvhes9mi9mtUmokkhmTHCho7pyis6YLr7LpeTkpeR96PquPUZny7N36QAhYQ9nZKP9eyTzQjGPXEYuxNjaEvNiS?cluster=devnet)) / [`4Q6jHr4R...`](https://explorer.solana.com/address/4Q6jHr4R7Q5MeXNdDu3WV4SLixCEdGkSdiA28StedwAJ?cluster=devnet) ([tx](https://explorer.solana.com/tx/4Pvjf1GPzsbKuuoHRCsATeRebLDpgnLzJ1AmBYkEUrLXGFXCWWSbL2dvTNKaJuCdp4zmnkC9ARTvzzhrrtcLbGrz?cluster=devnet)) |
| Prereg v1.1 pre / post | [`FKFg8yhN...`](https://explorer.solana.com/address/FKFg8yhNtvgq7PaYaMHk5T9PXSRTcy5Lm8exepJepDbA?cluster=devnet) ([tx](https://explorer.solana.com/tx/5kTpFHYccad69LmBRBvphcj345eXBSvvieSXQekJaLwDYRXqHcR2qeE45wqsApNHWW68XtcdUPwg4Zanw5XEBZns?cluster=devnet)) / [`E7591mvo...`](https://explorer.solana.com/address/E7591mvoLTUrg6eo71gprwocUkpgbNu55XFRv5dZjdUf?cluster=devnet) ([tx](https://explorer.solana.com/tx/4oEtQaXxsT2Vgdg76pLgUAWZeG93uxBfKUrrsjTeSQKos7SStAq8zggQVzmLMDkt5YdX51kMckEBDuipdGs6Pv93?cluster=devnet)) |
| API | [https://underwriter-api.vercel.app](https://underwriter-api.vercel.app/docs) (Vercel container, replay mode, Neon Postgres) |
| Web | [https://underwriter-web.vercel.app](https://underwriter-web.vercel.app) (Vercel) |

## Live evidence

| Claim | Evidence |
|---|---|
| The v1 plan was on chain before the run | pre created [2026-12-08 05:52:51 UTC](https://explorer.solana.com/tx/fvhes9mi9mtUmokkhmTHCho7pyis6YLr7LpeTkpeR96PquPUZny7N36QAhYQ9nZKP9eyTzQjGPXEYuxNjaEvNiS?cluster=devnet), results generated 05:56:52, post created [05:57:09](https://explorer.solana.com/tx/4Pvjf1GPzsbKuuoHRCsATeRebLDpgnLzJ1AmBYkEUrLXGFXCWWSbL2dvTNKaJuCdp4zmnkC9ARTvzzhrrtcLbGrz?cluster=devnet) |
| The v1.1 rerun followed the same order | pre [06:14:40](https://explorer.solana.com/tx/5kTpFHYccad69LmBRBvphcj345eXBSvvieSXQekJaLwDYRXqHcR2qeE45wqsApNHWW68XtcdUPwg4Zanw5XEBZns?cluster=devnet), results 06:17:57, post [06:18:05](https://explorer.solana.com/tx/4oEtQaXxsT2Vgdg76pLgUAWZeG93uxBfKUrrsjTeSQKos7SStAq8zggQVzmLMDkt5YdX51kMckEBDuipdGs6Pv93?cluster=devnet) |
| Both registrations still verify | `bun run verify:prereg`: 22 PASS, 0 FAIL on 2026-12-14 |
| 91 v2 ratings are live on devnet | `bun run sas:close-expired` (read-only dry run) on 2026-12-14: "91 total, 0 lapsed, 91 valid; 0.099588 SOL rent held in all"; next expiry 2026-12-22 18:07:47 UTC |
| Ratings are readable without our API | SOL rating `5MCS8Nom...` decoded from raw bytes on 2026-12-14: discriminator 2, data length 124, PD7 12,308 ppm, max LTV7 78.57%, expiry 2026-12-22 18:10:42 UTC |
| Our loan data matches Offerbook's | `/offerbook/reconcile`: defaulted 650 = 650; totals 7,337 vs 7,334, all three gaps reproduced by a 40 minute indexer lag; USD-weighted default rate 4.9499% on both sides |

## The stack

| Layer | What | Version |
|---|---|---|
| Runtime | Bun | 1.4.4 (CI, `oven/bun:1.4` image) |
| API | Fastify, `fastify-type-provider-zod`, `@fastify/rate-limit`, `@fastify/swagger` | 5.12.8, 7.x, 11.3, 9.9 |
| Validation | Zod | 4.6.7 |
| Database | PostgreSQL, Prisma with `@prisma/adapter-pg` | 16, 7.10.1 |
| Coingecko | `@coingecko/coingecko-typescript` | 9.1.0 |
| Solana | `@solana/kit`, `@solana/attestation`, `@solana/wallet-standard-util` | 8.6.0, 2.1.0, 1.2.0 |
| Logging | pino (structured JSON, key redaction) | 10.1.0 |
| Web | TanStack Start, Router, Query, Table | 1.149.0, 1.147.3, 5.90.16, 8.21 |
| UI | React, Tailwind CSS, Vite, Nitro | 19.2.3, 4.1.18, 7.3.1, nightly |
| Wallets | `@wallet-standard/app`, `@wallet-standard/base` | 1.1.1, 1.1.0 |
| Language | TypeScript | 5.9.3 (backend), 5.7+ (web) |

## Integrations

### How Coingecko API is used

**What it does.** Coingecko onchain data is the model's input, the live gate's input, the backtest's price history and the price check. Fifteen endpoints at runtime plus two for the price audit, all called from the server through one client.

| Endpoint | Why | Code |
|---|---|---|
| `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | Hourly price history from a pinned pool, so backtests reproduce | [history.ts:222](backend/src/lib/market/history.ts#L222), [poolPins.ts:57](backend/src/lib/market/poolPins.ts#L57) |
| `/onchain/networks/solana/tokens/{mint}/ohlcv/hour` | Token history to fill the window before a young pool's first candle, accepted only if continuous | [history.ts:198](backend/src/lib/market/history.ts#L198) |
| `/onchain/networks/solana/tokens/{mint}?include=top_pools` | Liquidity and pool ranking for the exit haircut | [liquidity.ts:117](backend/src/lib/market/liquidity.ts#L117), [liquidity.ts:146](backend/src/lib/market/liquidity.ts#L146) |
| same, with `include_composition=true` | Spoofed pool screen: each side's USD value | [poolScreen.ts:258](backend/src/lib/market/poolScreen.ts#L258) |
| `/onchain/networks/solana/tokens/{mint}/pools` | Widened pool list when every top pool is suspect or has too few traders | [liquidity.ts:158](backend/src/lib/market/liquidity.ts#L158), [poolScreen.ts:232](backend/src/lib/market/poolScreen.ts#L232) |
| `/onchain/networks/solana/pools/multi/{pools}` | Locked liquidity and buy and sell volume, 50 pools per call | [poolsMulti.ts:101](backend/src/lib/market/poolsMulti.ts#L101) |
| `/onchain/networks/solana/tokens/{mint}/info` | Mint and freeze authority, launchpad, holder split | [overlays.ts:241](backend/src/lib/market/overlays.ts#L241), [liveRisk.ts:507](backend/src/lib/market/liveRisk.ts#L507) |
| `/onchain/networks/solana/tokens/{mint}/top_holders` | Holder concentration, holder PnL for the overhang check | [overlays.ts:242](backend/src/lib/market/overlays.ts#L242), [liveRisk.ts:508](backend/src/lib/market/liveRisk.ts#L508) |
| `/onchain/networks/solana/tokens/{mint}/holders_chart` | Holder count trend | [overlays.ts:243](backend/src/lib/market/overlays.ts#L243) |
| `/onchain/networks/solana/pools/{pool}/liquidity_events` | LP removals as rug signals (pumpswap, meteora-damm-v2) | [overlays.ts:189](backend/src/lib/market/overlays.ts#L189) |
| `/onchain/simple/networks/solana/token_price/{mints}` | Live collateral and principal prices, batched | [livePrices.ts:34](backend/src/lib/market/livePrices.ts#L34) |
| `/onchain/networks/solana/wallets/{dev}/trades` and `/transfers` | Developer wallet selling, live caution only | [devWallet.ts:167](backend/src/lib/market/devWallet.ts#L167) |
| `/global/fear_and_greed_chart` | Market regime | [regime.ts:31](backend/src/lib/market/regime.ts#L31) |
| `/simple/token_price/solana` | Aggregated price for every collateral mint in one call, for the price check | [priceCheck.ts:19](backend/src/lib/market/priceCheck.ts#L19), [priceCheck.ts:212](backend/src/lib/market/priceCheck.ts#L212) |
| `/coins/list`, `/coins/solana/contract/{mint}/market_chart/range` | Price audit of the backtest's inputs | [price-audit.ts:160](backend/scripts/price-audit.ts#L160), [price-audit.ts:224](backend/scripts/price-audit.ts#L224) |
| `/key` | Credit usage for the credit floor | [client.ts:125](backend/src/lib/coingecko/client.ts#L125) |

**Why it is non-obvious.**

- *One client, one cache, one budget.* Every call goes through [`cgGet`](backend/src/lib/coingecko/client.ts#L79) behind a token bucket and a read-through cache ([cache.ts:221](backend/src/lib/coingecko/cache.ts#L221)): memory, then Postgres, then live, with concurrent identical requests sharing one upstream call. A credit floor ([client.ts:155](backend/src/lib/coingecko/client.ts#L155), default 25,000 in [main-config.ts:78](backend/src/config/main-config.ts#L78)) stops non-essential calls before the monthly budget runs out, anonymous traffic stops at twice that, and a cold-build guard ([budget.ts:61](backend/src/lib/coingecko/budget.ts#L61)) only lets anonymous callers price mints that Offerbook actually uses.
- *Replay is exact.* `FIXTURES=1` serves every call from recorded responses ([fixtures.ts:74](backend/src/lib/coingecko/fixtures.ts#L74)) on the snapshot clock, so the demo and CI make zero Coingecko calls and give the same numbers every time.
- *Provenance per input.* Each response is stored with its endpoint, parameters, fetch time and sha256 ([provenance.ts:17](backend/src/lib/coingecko/provenance.ts#L17)). Offer pages return them, and each on-chain rating commits to the sorted hash of its inputs (`inputs_sha256`).
- *Fake liquidity is screened, not trusted.* Coingecko ranks top pools partly by reported reserve, and documents no spoof flag. [`screenPool`](backend/src/lib/market/poolScreen.ts#L173) marks a pool suspect when its reserve is more than 10x its verifiable SOL, USDC or USDT side, when a reserve above $10M is more than 50x its 24h volume, or when it has fewer than 50 unique traders ([rule](backend/src/lib/market/poolScreen.ts#L20)). On 2026-12-10, wSOL's reported $16.06B of total reserve became $25.96M verified after the screen.
- *The aggregated price checks the pool price.* One `/simple/token_price/solana` call covers every collateral mint (153 mints, 96 listed, on 2026-12-10). [`PRICE_CHECK_RULE`](backend/src/lib/market/priceCheck.ts#L28) flags deviations above 5% between Coingecko, Jupiter and the best verified pool. The same aggregated price audited the backtest's inputs: [`price-audit.json`](backend/reports/price-audit.json).
- *Attribution sits next to the data.* "Data provided by Coingecko" and "On-chain data provided by GeckoTerminal" come from the API ([engine.ts:26](backend/src/lib/underwriter/engine.ts#L26), [offerView.ts:470](backend/src/lib/underwriter/offerView.ts#L470)) and render beside each figure in the app ([Attribution.tsx:38](web/src/components/ui/Attribution.tsx#L38)) and in the Blink. Every computed number is labelled as an Underwriter estimate, not a Coingecko field.
- *Show the API.* A toggle in the web app ([XrayToggle.tsx:109](web/src/components/layout/XrayToggle.tsx#L109), sources in [xraySources.ts:22](web/src/lib/xraySources.ts#L22)) overlays each card with the endpoints that fed it.

**Live.** `GET /market/coingecko-usage` lists live calls, cache hits and fixture hits per endpoint pattern ([usage.ts:7](backend/src/lib/coingecko/usage.ts#L7)). In replay on 2026-12-14 it reported 0 live calls and 3,649 fixture hits across 13 endpoint patterns. On a live scratch copy running as worker leader (2026-12-13), steady state was 5.3 calls a minute plus an hourly keep-warm pass of at most 443 calls, about 15K credits a day projected.

### How Solana is used

**Offerbook account decoding.**
- *What it does.* Reads every Offerbook account from mainnet and decodes it from the program's published layout: loan terms and outcomes, open offers, escrow funding, per-user fee profiles.
- *Why it is non-obvious.* There is no public SDK for this. Fee-profile users (5 wallets, 148 loans) pay different fees, origination is billed at the borrower's rate and repay at the lender's, and the outcome API lags chain by about 40 minutes, which the reconciliation detects and explains.
- *Key files.* [solanaUtils.ts:8](backend/src/utils/solanaUtils.ts#L8), [layout.ts:202](backend/src/lib/offerbook/layout.ts#L202) (`decodeLoan`), [layout.ts:233](backend/src/lib/offerbook/layout.ts#L233) (`decodeOffer`), [rpc.ts:189](backend/src/lib/offerbook/rpc.ts#L189), [rpc.ts:142](backend/src/lib/offerbook/rpc.ts#L142) (Helius `getProgramAccountsV2` when a key is set), [reconcile.ts:317](backend/src/lib/offerbook/reconcile.ts#L317).
- *Live.* `GET /offerbook/reconcile` and the [problem table](#the-problem). 14,075 accounts decoded with 0 failures.

**SAS ratings and the pre-registration.**
- *What it does.* One rating per collateral mint under schema `uw-collateral-rating-v2`, nonce = the mint, fixed-width fields first, expiry always set. Two pre-registration attestations per model version: "pre" fixed the config and plan hashes, "post" fixed the results hash.
- *Why it is non-obvious.* SAS has no update instruction, so a refresh is `CloseAttestation` and `CreateAttestation` for the same PDA in one atomic transaction and readers never see a gap. Verification also requires the signer to still be in the credential's authorized set, so rotating the hot key revokes everything it signed. The credential authority key never touches the server.
- *Key files.* [attest.ts:551](backend/src/lib/solana/attest.ts#L551) (`publishRatingV2`), [attest.ts:828](backend/src/lib/solana/attest.ts#L828) (`verifyRating`), [scripts/verify-prereg.ts](backend/scripts/verify-prereg.ts), [ONCHAIN_RATINGS.md](backend/docs/ONCHAIN_RATINGS.md), [VERIFY_PREREG.md](backend/docs/VERIFY_PREREG.md).
- *Live.* [Live evidence](#live-evidence).

**Browser-side verification.**
- *What it does.* The offer page reads the rating account from a devnet RPC with `@solana/kit` and runs the same 8 checks as the API, labelled "verified by your browser".
- *Key files.* [web/src/lib/sas.ts:56](web/src/lib/sas.ts#L56).

**Attestation index from chain.**
- *What it does.* Live API processes rebuild the attestation list from devnet with `getProgramAccounts` on the credential and schema, check each PDA and signer, and look up creation signatures with 429 backoff. Nothing depends on our database being the source of truth.
- *Key files.* [attest.ts:689](backend/src/lib/solana/attest.ts#L689), [attestationIndex.ts:59](backend/src/lib/solana/attestationIndex.ts#L59).
- *Live.* 91 of 91 rows and signatures rebuilt on a scratch database (2026-12-13).

**Solana Actions and Blink.**
- *What it does.* `GET /api/actions/offer/{offerId}` returns a read-only Action with the offer's published rating and three external links. The web app serves `/actions.json` for discovery.
- *Why it is non-obvious.* Every Actions response carries `X-Action-Version: 2.4` and `X-Blockchain-Ids` for mainnet with the CORS headers exposed, errors and 429s come back as `ActionError`, and an unreachable RPC shows as "unreachable" rather than a false "no rating". It never builds a transaction.
- *Key files.* [actionsRoutes.ts:25](backend/src/routes/actionsRoutes.ts#L25), [actionsRoutes.ts:35](backend/src/routes/actionsRoutes.ts#L35), [actions.json route](web/src/routes/actions%5B.%5Djson.ts#L17).
- *Live.* Header check in [Claims](#claims-and-how-to-check-them).

**Wallet Standard sign-in (SIWS).**
- *What it does.* The web app connects any wallet that supports `solana:signIn` (Phantom, Solflare, Backpack). The API verifies the signed message against the input it stored, checks domain, nonce and expiry, consumes the nonce once, and issues a session. One message, never a transaction.
- *Key files.* [connect.ts:124](web/src/lib/wallet/connect.ts#L124), [siws.ts:93](backend/src/lib/solana/siws.ts#L93).
- *Live.* Signed in with Phantom on mainnet against the hosted app on 2026-12-15: one Sign In With Solana message, no transaction, then My loans. It is in the [demo video](https://youtu.be/QnJVC9S8ba4) at 2:32. Automated tests use wallet fakes.

### Jupiter

- *What it does.* Swap V2 `/order` quotes without a taker give the exit haircut at the collateral's real size; Jupiter Lend Earn gives the lender's USDC hurdle rate; Jupiter Lend Borrow vaults are a benchmark column on the book.
- *Why it is non-obvious.* Haircut is not monotone in size when an RFQ maker wins a quote, so the curve enforces a running maximum. Keyless Jupiter allows 0.5 requests a second, so warm-ups run in a background lane that yields to user requests.
- *Key files.* [liquidity.ts:218](backend/src/lib/market/liquidity.ts#L218) (`quoteExit`), [liquidity.ts:268](backend/src/lib/market/liquidity.ts#L268) (`haircutCurve`), [lendRate.ts:39](backend/src/lib/jupiter/lendRate.ts#L39), [lendVaults.ts:95](backend/src/lib/jupiter/lendVaults.ts#L95).
- *Live.* The RAY offer's haircut basis is `jupiter-no-rfq` (`/offer/4R7L...`, `.data.pricing.data.haircutBasis`).

### Telegram alerts

- *What it does.* A signed-in wallet gets a one-click `t.me` deep link. The bot receives `/start <token>` by long polling and links that private chat. Alerts cover likely defaults on loans the wallet holds and, opt-in, new generous offers with a clean gate on collateral it has used.
- *Why it is non-obvious.* Tokens are 128 random bits, stored as sha256, valid 10 minutes and single use. Long polling runs only in the worker leader, so no webhook or public callback URL is needed. Alerts are deduplicated and capped per chat.
- *Key files.* [link.ts:54](backend/src/lib/telegram/link.ts#L54), [telegramBot.ts:42](backend/src/workers/telegramBot.ts#L42), [telegramRoutes.ts:45](backend/src/routes/telegramRoutes.ts#L45).
- *Live.* The real @UnderwriterAlertsBot runs on the hosted API (`TELEGRAM_STANDALONE=1`). On 2026-12-15 a chat was linked end to end: Connect Telegram, Start in the bot chat, the bot's "Linked wallet" reply, and the Alerts card turning Linked. It is in the [demo video](https://youtu.be/QnJVC9S8ba4) at 2:38; that recording signed in with a recording-only demo wallet. Automated tests use a fake Telegram client. Without `TELEGRAM_BOT_TOKEN` the routes answer 503 `TELEGRAM_UNAVAILABLE`.

### Helius RPC

Optional. With `HELIUS_API_KEY` set, Offerbook reads use `getProgramAccountsV2` with pagination ([rpc.ts:142](backend/src/lib/offerbook/rpc.ts#L142)); it returned exactly the same accounts as plain `getProgramAccounts`. A Helius devnet URL in `SAS_RPC_URL` avoids the public devnet rate limit.

## Repo layout

| Path | What |
|---|---|
| [`backend/`](backend/README.md) | API, workers, model, backtest and scripts. See [backend/README.md](backend/README.md) |
| [`web/`](web/README.md) | TanStack Start app. See [web/README.md](web/README.md) |
| [`backend/docs/ONCHAIN_RATINGS.md`](backend/docs/ONCHAIN_RATINGS.md) | Rating account layout, lifecycle, Rust and TypeScript verifiers |
| [`backend/docs/VERIFY_PREREG.md`](backend/docs/VERIFY_PREREG.md) | Pre-registration checks, creation transactions, by-hand recipe |
| [`backend/DEPLOY.md`](backend/DEPLOY.md) | Railway deployment, environment checklist, warm-up timings |
| [`backend/reports/`](backend/reports) | Attested backtest reports, eval plans, lender returns, price audit, published ratings |
| [`backend/fixtures/`](backend/fixtures) | Recorded Offerbook snapshot and Coingecko responses for offline replay |
| [`backend/openapi.json`](backend/openapi.json) | OpenAPI spec (46 paths) |
| [`docs/DEMO_SCRIPT.md`](docs/DEMO_SCRIPT.md) | Manual test and three-minute demo script |
| [`docs/screenshots/`](docs/screenshots) | README screenshots of the current build |
| [`docker-compose.yml`](docker-compose.yml) | Postgres plus API, one command |

## Run locally

### One command

```sh
JWT_SECRET=$(openssl rand -hex 32) docker compose up
```

Postgres and the API come up on `http://localhost:3700` (Swagger at `/docs`). No keys needed: `FIXTURES=1` replays the 2026-12-08 snapshot. To run on live data, also set `FIXTURES=0` and `COINGECKO_API_KEY` (and optionally `HELIUS_API_KEY`, `JUPITER_API_KEY`). After changing backend code, rebuild with `docker compose build`.

### Manual

```sh
docker compose up -d postgres
cd backend
cp .env.example .env     # set JWT_SECRET; FIXTURES=1, or add COINGECKO_API_KEY
bun install
bun run db:generate      # Prisma 7 does not generate the client on install
bun run db:deploy && bun run db:seed && bun run db:sync
bun dev                  # API on :3700
```

`db:deploy` applies migrations, `db:seed` loads the attested backtest records from `backend/reports/`, and `db:sync` loads Offerbook loans and offers (from the snapshot in replay, from mainnet otherwise). All three are safe to rerun. `bun run demo` chains them and starts the server.

### Web

```sh
cd web
bun install
bun dev                  # http://localhost:3200
```

Production build and preview:

```sh
cd web
VITE_API_URL=http://localhost:3700 VITE_SITE_URL=http://localhost:3201 bun run build
PORT=3201 node .output/server/index.mjs
```

The API only allows the origin in `CORS_ORIGIN` (compose default `http://localhost:3200`), and wallet sign-in checks `SIWS_DOMAIN` (default `localhost:3200`). When previewing on 3201, start the API with `CORS_ORIGIN=http://localhost:3201 SIWS_DOMAIN=localhost:3201`.

### Checks

```sh
cd backend && bun run typecheck && bun test
```

629 pass, 4 skip, 0 fail on 2026-12-14. CI runs both with and without `FIXTURES=1`.

## If something is down

| Symptom | Cause | What to do |
|---|---|---|
| First page is slow | The hosted API scales to zero after 5 idle minutes and cold starts in a few seconds | Wait a moment or reload; later pages are fast |
| `503 MODEL_WARMING` with `Retry-After: 30` | A fresh live process is still building the rug cohort model (about 3 minutes on an empty cache) | Retry after the header's delay; the web app does this for you |
| `503 CREDIT_FLOOR`, "Market data budget exhausted" | Coingecko credits are below the floor, so non-essential calls stop | Cached pages keep working; replay mode never hits it |
| `verify:prereg` or the rating check fails with 429 | The public devnet RPC rate limits | Set `SAS_RPC_URL` to your own devnet RPC |
| `/watch/telegram/link` answers 503 `TELEGRAM_UNAVAILABLE` | No `TELEGRAM_BOT_TOKEN` | Set one from @BotFather; everything else works without it |
| Book rows show as pending on a first live boot | Keyless Jupiter allows 0.5 requests a second, so warming the whole book takes about 9 minutes | Wait, or set `JUPITER_API_KEY`; `/book` never blocks once any row is priced |
| `/ready` is 503 | No Offerbook loans synced yet, or warm-up still running | Check `data.reason` and `data.warmup` on `/ready` |

## Architecture

```mermaid
flowchart LR
  CG[Coingecko API] ==> CLIENT
  subgraph BE[Backend: Bun, Fastify, Prisma]
    CLIENT[Coingecko client: cache, fixtures, credit floor] ==> ENGINE[Pricing engine]
    SYNC[Offerbook sync] ==> ENGINE
    ENGINE ==> BOOK[Scored book, offer view, rate cards]
    ENGINE ==> RATINGS[Ratings worker]
    REPORTS[Attested reports] ==> CASES[Case files, similar loans]
    LIVE[Live gate, pool screen, price check] ==> BOOK
    WATCH[Loan watch] ==> TG[Telegram bot]
  end
  CG ==> LIVE
  OB[Offerbook program, mainnet] ==> SYNC
  JUP[Jupiter Swap and Lend] ==> ENGINE
  BE <==> PG[(Postgres)]
  RATINGS ==> SAS[SAS on devnet]
  WEB[Web: TanStack Start] ==> BE
  WEB -.->|browser-side check| SAS
  BLINK[Blink clients] ==> BE
  TG ==> USER[Telegram]
```

Workers sync Offerbook every 2 minutes, keep the scored book and live gates warm, refresh the loan watch and re-sign ratings daily. One process holds each worker's Postgres advisory lock, so replicas do not double the work. The model is a no-liquidation put: only the collateral's value at expiry matters, priced from the token's own hourly returns, a rug-pull jump from its cohort, an inattention floor for borrowers who forget to repay, and the haircut a lender pays to sell.

## Claims and how to check them

| # | Claim | Check command | Result (2026-12-14) |
|---|---|---|---|
| 1 | Both pre-registrations hold | `cd backend && bun run verify:prereg` | `PASS: every check passed` (22 PASS) |
| 2 | 91 ratings are live on devnet | `cd backend && bun run sas:close-expired` | `91 total, 0 lapsed, 91 valid; 0.099588 SOL rent held in all` |
| 3 | Ratings are SAS attestations | devnet `getAccountInfo` on `33FF9tXY...` (above) | owner `22zoJMtd...`, 297 bytes, discriminator 2 |
| 4 | Results files match the on-chain hashes | `cd backend && shasum -a 256 reports/backtest-6233811c.json reports/backtest-692b9df2.json` | `73602e37...` and `26dc78a5...`, as in the post attestations |
| 5 | Loan counts match Offerbook's API | `curl -s $API/offerbook/reconcile \| jq -c .data.totals` | 7,337 vs 7,334, `status: "timing"`, explained by a 40 minute lag |
| 6 | The replay makes no Coingecko calls | `curl -s $API/market/coingecko-usage \| jq -c '.data.today'` | `liveCalls: 0`, every hit a fixture |
| 7 | The Blink follows Actions 2.4 | `curl -sI $API/api/actions/offer/4R7LPJKk8voWC8DfkTiFwsDU2pm3DJVSzwS6zJAAXzVX \| grep -i x-action` | `x-action-version: 2.4` |
| 8 | Expected profit is size times edge times term | `/book` RAY row: 7,500 x 0.3491 x 7 / 365 | $50.21, as returned |
| 9 | Tests pass | `cd backend && bun test` | 629 pass, 4 skip, 0 fail |

## What it costs

| Item | Cost | Basis |
|---|---|---|
| Replay demo | 0 Coingecko credits | measured: `liveCalls: 0` |
| Cold mint, first page view | about 10 to 12 credits for a full model context, 5 to 6 for token or history pages, then 0 while cached | `COLD_COST` estimates in [budget.ts:13](backend/src/lib/coingecko/budget.ts#L13); measured live: history 3 calls, token 5 calls, then 0 |
| Running live as worker leader | about 15K credits a day | measured 2026-12-13: 5.3 calls a minute steady plus at most 443 per hourly keep-warm pass |
| Spending headroom | 300K of the 500K Analyst credits were left on 2026-12-13 | `/key` reading |
| One rating account | 297 bytes, 0.00109 SOL rent on devnet (1,094,375 lamports, read 2026-12-14), about 0.00216 SOL on mainnet; refunded on close | [ONCHAIN_RATINGS.md](backend/docs/ONCHAIN_RATINGS.md) |
| All 91 ratings | 0.099588 SOL rent held | `sas:close-expired` dry run |
| Transaction fees | paid in devnet SOL, which has no market value; not measured | |
| Hosting (planned) | Railway Hobby plan | [DEPLOY.md](backend/DEPLOY.md); not deployed |

## What is real and what is not

| Part | Status |
|---|---|
| Offerbook data | Real mainnet accounts. The local demo replays a snapshot taken 2026-12-08 16:47 UTC; live mode reads mainnet. |
| Coingecko data | Real responses. Replay serves recordings made 2026-12-08 and 2026-12-09; live mode calls the API. |
| Ratings and pre-registration | Real attestations on Solana **devnet**, not mainnet. Republishing the pre-registration on mainnet now would postdate the results and prove nothing. Devnet can be reset. |
| Backtest verdicts (H1 to H5) | Pre-registered. Only H4 held. |
| Lender returns, case files, similar loans | Real loans, but exploratory and post hoc. Not pre-registered. |
| Live gate, pool screen, price check | Live only and current-only; never used in the backtest. The attested model's exit haircut still reads the unscreened top pool, but only as a fallback when Jupiter has no sell route; the fix needs a new registration (v1.2). |
| In replay | No aggregated Coingecko price exists at the snapshot time, so the price check shows null rather than a made-up value. The spoofed-pool composition call was not recorded, so only the activity rules run. |
| Wallet sign-in and Telegram | Real Phantom sign-in on mainnet and a real bot link recorded on 2026-12-15 (demo video 2:32 and 2:38). Automated tests use fakes. No alert has fired for a real likely default yet. |
| Hosted deploy | Web and API on Vercel in replay mode (the Dec 8, 16:47 UTC snapshot), API database on Neon Postgres. See [Live deployment](#live-deployment). Live mode runs locally with a Coingecko key. |
| Collateral scope | Token collateral only. NFT and trading-card loans are out of scope. |

## Security

### Keys

- The SAS credential authority key lives offline at `~/.config/underwriter/attester.json` and is only used by admin scripts. The server holds a separate hot signer (`ATTESTER_SIGNER_SECRET_KEY`) that can be rotated out, which invalidates everything it signed.
- No keys are in the repository. `.env*` and `*.attester*.json` are ignored, `.dockerignore` and `.railwayignore` drop them, and the Coingecko and Jupiter keys are sent as headers from the server only. The fixture writer refuses to record a body that contains a key.
- No HTTP route can trigger a SAS write or spend SOL. Ratings are published only by the worker and admin scripts.

### Threat model

| Threat | Mitigation |
|---|---|
| Draining Coingecko credits with cold mints or cache-busting parameters | Credit floor, a higher floor for anonymous traffic, cold builds limited to Offerbook mints, an hourly cold budget, `before` snapped so it cannot mint new cache keys, and aggregated prices fetched only for the sorted collateral set (an audit proof of concept made 7 paid calls before the fix, 1 after) |
| Spoofed pools inflating liquidity | Composition and activity screen on live paths; disclosed fallback in the attested model |
| Stack traces or internal errors reaching clients | One error handler returns only a code and message in every `NODE_ENV`, tested in subprocesses |
| Cross-origin abuse | CORS allowlist from `CORS_ORIGIN`; Actions routes use the Actions CORS headers by spec |
| XSS and framing in the web app | CSP, `X-Frame-Options: DENY`, `nosniff` and a strict referrer policy via Nitro route rules ([vite.config.ts:37](web/vite.config.ts#L37)) |
| Sign-in replay or phishing | SIWS checks domain, nonce and expiry against the stored input; the nonce is consumed once; the same 401 for every failure |
| Telegram account takeover | 128-bit single-use link tokens, sha256 at rest, 10 minute TTL, private chats only |
| SSRF | Every outbound host is a constant; addresses are validated before use |
| Rate-limit bypass behind a proxy | `trustProxy` only trusts configured CIDRs; production logs an error when they are missing |
| Keys leaking into logs | pino redaction of URL fields; RPC hosts are printed, never URLs |
| Tampering with the pre-registration | Block-time ordering, plus published creation signatures so a closed and recreated attestation cannot pass as the original |
| Postgres exposed by compose | Published on `127.0.0.1` only |

### Audits

We ran AI-driven audits against OWASP and the official docs, not a professional third-party audit. The 2026-12-09 backend audit found 1 high (anonymous credit burn through `/rate`), 7 medium and 10 low findings. The high and mediums were fixed: credit guard and allowlist, cache-key snapping, Jupiter queue cap, `fastify` upgraded past the advisories (now 5.12.8), log redaction, read-only pin file by default, a proxy warning and a loopback-only Postgres port. Later rounds fixed paid-call selection in the price check, per-wallet caching and leaked error details in development mode. An independent judge-style review on 2026-12-10 led to the `/offer` and `/book` pricing agreement fix and clearer Blink wording.

Limits: devnet only; any authorized signer can close an attestation (detected, not prevented); JWTs are not revocable; there is no professional audit.

## Hackathon

### Submission

| | |
|---|---|
| Hackathon | Coingecko API x Superteam, "Long Tail" |
| Track | Trading & Financial Markets |
| Deadline | 2026-12-15 23:59 UTC |
| Winners announced | 2026-12-22 12:00 UTC |
| Live app | [https://underwriter-web.vercel.app](https://underwriter-web.vercel.app) |
| Repo | [github.com/louissarvin/underwriter](https://github.com/louissarvin/underwriter) |
| Demo video | [https://youtu.be/QnJVC9S8ba4](https://youtu.be/QnJVC9S8ba4) (2:58, [script](docs/DEMO_SCRIPT.md)) |

### What to submit

| Item | Where |
|---|---|
| Live app or demo link | [https://underwriter-web.vercel.app](https://underwriter-web.vercel.app), API [https://underwriter-api.vercel.app](https://underwriter-api.vercel.app/docs) |
| Public GitHub repo | [github.com/louissarvin/underwriter](https://github.com/louissarvin/underwriter) |
| Demo video, 3 minutes or less | [https://youtu.be/QnJVC9S8ba4](https://youtu.be/QnJVC9S8ba4) (2:58) |
| README setup steps | [Run locally](#run-locally), [Try it in two minutes](#try-it-in-two-minutes) |
| `.env.example` | [`backend/.env.example`](backend/.env.example) |
| "How Coingecko API is used" | [How Coingecko API is used](#how-coingecko-api-is-used) |
| "How Solana is used" | [How Solana is used](#how-solana-is-used) |
| 2 to 4 screenshots | [Screenshots](#screenshots) |
| Attribution wherever data is shown | App cards, offer page, Blink ([Attribution.tsx:38](web/src/components/ui/Attribution.tsx#L38)) |

### Judging criteria

| Criterion | How Underwriter meets it |
|---|---|
| Usefulness | A lender deciding whether to fund an Offerbook offer gets a verdict, break-even rate, max LTV, dollars at stake and a base rate before signing. Offerbook has no liquidations, so this is the only point where risk can be managed. |
| Coingecko data at work | Fifteen runtime endpoints drive the model, the live gate, the price check and the backtest; spoofed pools are found with `include_composition`; every input carries a sha256 and every card can show its endpoints. |
| Execution | One command runs the whole API offline; 629 backend tests pass; every number in this README was captured from a command you can run. |
| Solana integration | Mainnet Offerbook decoding, SAS ratings with program-readable layouts, an on-chain pre-registration, browser-side verification, a Blink, Wallet Standard sign-in. |
| Design and demo | Web app with book, offer, collateral, wallet, case files and method pages; [demo script](docs/DEMO_SCRIPT.md); [screenshots](#screenshots). |
| Track lens: are the numbers right, and is the risk handled? | Pre-registered test with the failures reported, reconciliation against Offerbook's own API, a Coingecko price audit, spoofed-pool screen, price deviation flags, and a plain "what is real" table. |

### Eligibility

- All code was written from 2026-12-01 onward.
- Entered in one track only.
- The Coingecko key was never committed; it is used server-side only.
- Every computed score, verdict and rating is labelled as an Underwriter model estimate, not a Coingecko field.

## Screenshots

Captured 2026-12-14 from the production build against the replay API, 1440 px wide. Older frames, including mobile and dark mode, are in [`web/design-src/screens/v3/`](web/design-src/screens/v3).

Home: the book summary, one priced offer and its on-chain rating, read from Solana devnet:

![Home](docs/screenshots/home.png)

The scored book, sorted by expected profit, with the live risk gate and over-limit offers held back:

![Book](docs/screenshots/book.png)

One offer: offered against break-even APY, default probability, expected loss, max LTV, break-even by term and similar past loans:

![Offer](docs/screenshots/offer.png)

The same offer with Show the API on: every card lists the Coingecko, GeckoTerminal and Jupiter calls behind it:

![Show the API](docs/screenshots/offer-show-api.png)

## Disclaimers

Underwriter is independent and not affiliated with Jupiter, Offerbook or Coingecko. Its probabilities, LTVs, APYs, verdicts and ratings are model estimates, not Coingecko or Jupiter fields, and not financial advice. The model does not tell you which borrower will default; it tells you whether an offer pays for its risk.

## License

[MIT](LICENSE).

## AI use

Built with Claude Code: a lead session coordinated specialised agents for architecture, backend, web, Solana, security audits, testing and docs. People chose the idea, the model design, the pre-registered hypotheses and every product decision. No language model runs in the product: pricing, verdicts, ratings and alerts are deterministic code.
