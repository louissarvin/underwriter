<div align="center">

<img src="../web/public/brand/mark.svg" alt="Underwriter" width="96" height="96" />

# Underwriter API

**Prices Jupiter Offerbook loans from Coingecko onchain data, tests the model against every resolved loan, and publishes ratings on Solana.**

![runtime](https://img.shields.io/badge/runtime-Bun%201.4-111111)
![framework](https://img.shields.io/badge/framework-Fastify%205.12-111111)
![db](https://img.shields.io/badge/db-Postgres%2016%20%2B%20Prisma%207-111111)
![tests](https://img.shields.io/badge/tests-629%20passing-111111)
![openapi](https://img.shields.io/badge/OpenAPI-47%20paths-111111)
![data](https://img.shields.io/badge/data-Coingecko%20%C2%B7%20Jupiter%20%C2%B7%20Offerbook%20%C2%B7%20SAS-111111)

[Root README](../README.md) · [Web README](../web/README.md) · [DEPLOY.md](DEPLOY.md) · [Verify the prereg](docs/VERIFY_PREREG.md) · [On-chain ratings](docs/ONCHAIN_RATINGS.md) · [openapi.json](openapi.json)

</div>

## What it does

The API is the whole engine behind Underwriter. It decodes every Offerbook loan and offer straight from mainnet, builds a market context per collateral mint from Coingecko onchain endpoints and Jupiter quotes, prices each offer (default probability, fair APY, max LTV, exit haircut, expected profit and loss in dollars), and serves the results to the web app, to Solana Actions clients and to anyone with `curl`. A daily worker publishes collateral ratings as Solana Attestation Service (SAS) attestations on devnet, and the pre-registered backtest that justifies the model is verifiable on chain with one command.

There is no hosted URL yet. Everything below runs locally, and the claims table at the end was captured against a local replay instance.

```mermaid
flowchart LR
  subgraph Upstream
    CG[Coingecko Pro API<br/>onchain + simple + key]
    JUP[Jupiter<br/>Swap v2, Price v3, Tokens v2, Lend]
    OB[Offerbook program<br/>mainnet RPC + REST]
    SAS[(SAS devnet)]
  end
  subgraph API[Underwriter API]
    CACHE[Read-through cache<br/>memory, ApiCache, fixtures]
    ENG[Engine<br/>PD, max LTV, haircut, verdict]
    W[Workers<br/>sync, warm, watch, ratings]
  end
  DB[(Postgres)]
  WEB[Web app]
  BL[Blink clients]
  TG[Telegram]
  CG --> CACHE
  JUP --> CACHE
  OB --> W
  CACHE --> ENG
  W --> DB
  ENG --> DB
  W -->|daily ratings| SAS
  API --> WEB
  API --> BL
  W --> TG
```

## Quick start

```sh
cd backend
bun install
cp .env.example .env            # set DATABASE_URL and JWT_SECRET; leave COINGECKO_API_KEY empty for replay
docker compose -f ../docker-compose.yml up -d postgres   # Postgres 16 on 127.0.0.1:5433
bun run db:generate
FIXTURES=1 bun run demo         # migrate, seed, sync the recorded Offerbook snapshot, start on :3700
```

Open `http://localhost:3700/docs` for Swagger UI. The whole stack in one command, from the repo root: `JWT_SECRET=$(openssl rand -hex 32) docker compose up --build` (see [docker-compose.yml](../docker-compose.yml)).

## Replay and live mode

`FIXTURES` picks where upstream data comes from ([`fixtures.ts:12`](src/lib/coingecko/fixtures.ts#L12)):

| Mode | Set with | Behaviour |
|---|---|---|
| live | `FIXTURES=0` (default) | Real Coingecko, Jupiter, Offerbook and RPC calls through the cache |
| replay | `FIXTURES=1` | Serves the 2,032 recorded responses in `fixtures/` (1,691 Coingecko, 328 Jupiter, 9 Offerbook, 4 chain). Every source is strict: a missing fixture is an error, never a live call ([`cache.ts:253`](src/lib/coingecko/cache.ts#L253)). The data clock is frozen at the 2026-12-08 snapshot, so results are reproducible after the hackathon keys expire |
| record / fill | `FIXTURES=record` or `fill` | Local only, for capturing new fixtures. `fill` stops after `FIXTURES_FILL_MAX_CALLS` live calls. Both are refused at boot when `NODE_ENV` is production or unset ([`fixtures.ts:16`](src/lib/coingecko/fixtures.ts#L16)) |

Replay never spends a credit: `/market/credits` reports `null` account figures and `/market/coingecko-usage` shows every hit as a fixture hit (captured below).

## Routes

47 OpenAPI paths. Swagger UI at `/docs`, the spec at `/docs/json`, and a committed copy in [openapi.json](openapi.json) (`bun run openapi` regenerates it). Route groups are registered in [`app.ts:196-207`](src/app.ts#L196-L207). Every response uses the envelope `{ success, error, data }`; errors carry only `code` and `message`.

Per-IP limits come from [`rateLimits.ts:2`](src/config/rateLimits.ts#L2) (longest prefix wins, global default 120/min). Public reads send `Cache-Control` with `stale-while-revalidate` and weak ETags ([`httpCache.ts:22-30`](src/config/httpCache.ts#L22-L30)).

### Ops

| Method | Path | Purpose | Source |
|---|---|---|---|
| GET | `/` | Service name and docs link | [`app.ts:186`](src/app.ts#L186) |
| GET | `/health` | Liveness, no dependencies | [`app.ts:189`](src/app.ts#L189) |
| GET | `/ready` | Readiness: database, schema, synced loans, boot warm-up progress, Jupiter rate | [`app.ts:190`](src/app.ts#L190) |

### Offer and book

| Method | Path | Purpose | Source |
|---|---|---|---|
| GET | `/offer/{offerId}` | One offer in one call: pricing at its terms, rate card, live gate, fee tag, Jupiter Lend benchmark, on-chain rating, similar loans, provenance | [`offerRoutes.ts:15`](src/routes/offerRoutes.ts#L15) |
| GET | `/book/` | Every open offer scored against the model; paging, verdict, gate and search filters, sort by expected profit | [`bookRoutes.ts:42`](src/routes/bookRoutes.ts#L42) |
| GET | `/book.csv` | The filtered book as CSV, no paging | [`bookRoutes.ts:60`](src/routes/bookRoutes.ts#L60) |
| GET | `/rate/` | Price a hypothetical loan: `mint`, `days`, optional `ltv`, `apy`, `principalUsd` | [`rateRoutes.ts:35`](src/routes/rateRoutes.ts#L35) |
| GET | `/rate/card/{mint}` | Rate card across terms and LTVs | [`rateRoutes.ts:48`](src/routes/rateRoutes.ts#L48) |

### Offerbook (decoded from mainnet)

| Method | Path | Purpose | Source |
|---|---|---|---|
| GET | `/offerbook/stats` | Totals, outcomes, default rate with a 95% interval | [`offerbookRoutes.ts:77`](src/routes/offerbookRoutes.ts#L77) |
| GET | `/offerbook/collateral` | Collateral leaderboard | [`offerbookRoutes.ts:85`](src/routes/offerbookRoutes.ts#L85) |
| GET | `/offerbook/collateral/{mint}` | Loan history and outcomes for one mint | [`offerbookRoutes.ts:97`](src/routes/offerbookRoutes.ts#L97) |
| GET | `/offerbook/offers` | Open offers | [`offerbookRoutes.ts:116`](src/routes/offerbookRoutes.ts#L116) |
| GET | `/offerbook/loans/{wallet}` | A wallet's loans as lender or borrower | [`offerbookRoutes.ts:127`](src/routes/offerbookRoutes.ts#L127) |
| GET | `/offerbook/reconcile` | Our chain-decoded outcomes vs Offerbook's `/metrics/outcomes`, with every diff explained | [`offerbookRoutes.ts:140`](src/routes/offerbookRoutes.ts#L140) |
| GET | `/offerbook/loan/{pubkey}` | One loan account | [`offerbookRoutes.ts:149`](src/routes/offerbookRoutes.ts#L149) |

### Market

| Method | Path | Purpose | Source |
|---|---|---|---|
| GET | `/market/token/{mint}` | Token snapshot: pools, liquidity, holders, authorities | [`marketRoutes.ts:87`](src/routes/marketRoutes.ts#L87) |
| GET | `/market/history/{mint}` | Point-in-time OHLCV | [`marketRoutes.ts:120`](src/routes/marketRoutes.ts#L120) |
| GET | `/market/haircut/{mint}` | Exit haircut from Jupiter routes at a size | [`marketRoutes.ts:145`](src/routes/marketRoutes.ts#L145) |
| GET | `/market/live/{mint}` | Live gate and signals for one collateral (not a model input) | [`marketRoutes.ts:181`](src/routes/marketRoutes.ts#L181) |
| GET | `/market/hurdle` | Jupiter Lend hurdle rate | [`marketRoutes.ts:193`](src/routes/marketRoutes.ts#L193) |
| GET | `/market/price-audit` | Offline audit of the backtest's price inputs | [`marketRoutes.ts:202`](src/routes/marketRoutes.ts#L202) |
| GET | `/market/credits` | Coingecko account credits and the floor | [`marketRoutes.ts:220`](src/routes/marketRoutes.ts#L220) |
| GET | `/market/coingecko-usage` | Live calls vs cache hits per endpoint since boot, today's credits, doc links | [`marketRoutes.ts:238`](src/routes/marketRoutes.ts#L238) |

### Backtest and case files

| Method | Path | Purpose | Source |
|---|---|---|---|
| GET | `/backtest/` | Latest backtest summary | [`backtestRoutes.ts:175`](src/routes/backtestRoutes.ts#L175) |
| GET | `/backtest/full` | Full report | [`backtestRoutes.ts:190`](src/routes/backtestRoutes.ts#L190) |
| GET | `/backtest/reliability` | Reliability diagram data | [`backtestRoutes.ts:192`](src/routes/backtestRoutes.ts#L192) |
| GET | `/backtest/lender-returns` | Exploratory ex-post lender returns (not pre-registered) | [`backtestRoutes.ts:208`](src/routes/backtestRoutes.ts#L208) |
| GET | `/backtest/lender-returns.csv` | Same per cohort, formula-safe CSV | [`backtestRoutes.ts:221`](src/routes/backtestRoutes.ts#L221) |
| GET | `/backtest/cases` | Defaulted loans priced below break-even at origination | [`backtestRoutes.ts:238`](src/routes/backtestRoutes.ts#L238) |
| GET | `/backtest/similar` | Loans like this one: base rate from resolved loans | [`backtestRoutes.ts:252`](src/routes/backtestRoutes.ts#L252) |
| GET | `/backtest/cases/{pubkey}` | One loan as a case file | [`backtestRoutes.ts:265`](src/routes/backtestRoutes.ts#L265) |
| GET | `/backtest/prereg` | Pre-registration records with devnet links | [`backtestRoutes.ts:285`](src/routes/backtestRoutes.ts#L285) |

### Attestations

| Method | Path | Purpose | Source |
|---|---|---|---|
| GET | `/attestations/` | Published attestations, newest first | [`attestRoutes.ts:38`](src/routes/attestRoutes.ts#L38) |
| GET | `/attestations/rating/{mint}` | Verify the latest rating on chain: PDA, credential, schema, signer, expiry | [`attestRoutes.ts:66`](src/routes/attestRoutes.ts#L66) |
| GET | `/attestations/{address}` | Decode any attestation account | [`attestRoutes.ts:82`](src/routes/attestRoutes.ts#L82) |

### Wallet, alerts and auth

| Method | Path | Purpose | Source |
|---|---|---|---|
| POST | `/auth/nonce` | Sign In With Solana: issue a nonce | [`authRoutes.ts:28`](src/routes/authRoutes.ts#L28) |
| POST | `/auth/verify` | Verify the signed message, return a JWT | [`authRoutes.ts:46`](src/routes/authRoutes.ts#L46) |
| GET | `/auth/me` | Current user (JWT) | [`authRoutes.ts:82`](src/routes/authRoutes.ts#L82) |
| GET | `/watch/loans/{wallet}` | Live health of a wallet's active loans | [`watchRoutes.ts:22`](src/routes/watchRoutes.ts#L22) |
| GET | `/watch/summary` | Book-wide loan health | [`watchRoutes.ts:33`](src/routes/watchRoutes.ts#L33) |
| POST | `/watch/subscribe` | Subscribe the signed-in wallet to alerts (JWT) | [`watchRoutes.ts:49`](src/routes/watchRoutes.ts#L49) |
| POST | `/watch/telegram/link` | One-click Telegram link with a single-use 10 minute token (JWT) | [`telegramRoutes.ts:42`](src/routes/telegramRoutes.ts#L42) |
| GET | `/watch/me` | Link status, opt-ins and thresholds (JWT) | [`telegramRoutes.ts:61`](src/routes/telegramRoutes.ts#L61) |
| PATCH | `/watch/me` | Turn new-offer alerts on or off (JWT) | [`telegramRoutes.ts:99`](src/routes/telegramRoutes.ts#L99) |
| DELETE | `/watch/telegram` | Unlink the chat (JWT) | [`telegramRoutes.ts:114`](src/routes/telegramRoutes.ts#L114) |

### Solana Actions (Blinks)

| Method | Path | Purpose | Source |
|---|---|---|---|
| GET | `/actions.json` | Actions rules file | [`actionsRoutes.ts:142`](src/routes/actionsRoutes.ts#L142) |
| GET | `/api/actions/icon.svg` | Action icon | [`actionsRoutes.ts:145`](src/routes/actionsRoutes.ts#L145) |
| GET | `/api/actions/offer/{offerId}` | Read-only Action: the attested rating for an offer's collateral | [`actionsRoutes.ts:151`](src/routes/actionsRoutes.ts#L151) |
| POST | `/api/actions/offer/{offerId}` | External link to Offerbook, the Explorer attestation or the full analysis; never builds a transaction | [`actionsRoutes.ts:195`](src/routes/actionsRoutes.ts#L195) |

`OPTIONS` is answered on both Actions paths without preflight headers, as the Actions spec asks ([`actionsRoutes.ts:141`](src/routes/actionsRoutes.ts#L141), [`:149`](src/routes/actionsRoutes.ts#L149)).

## Workers

Started from [`index.ts:29-38`](index.ts#L29-L38) when `WORKERS_ENABLED` is on. Cron workers run only in the process holding a Postgres advisory lock ([`leader.ts:66`](src/workers/leader.ts#L66)), so several API replicas never double spend.

| Worker | Schedule | What it does | Source |
|---|---|---|---|
| Offerbook sync | every 2 min, plus at start | Reads loan, offer and config accounts from mainnet (Helius `getProgramAccountsV2` with `changedSinceSlot` when keyed) into `ObLoan` and `ObOffer` | [`offerbookSync.ts:4`](src/workers/offerbookSync.ts#L4) |
| Book boot warm-up | once per deploy, own advisory lock | Phases in order: `rug_universe`, `book`, `live`, `watch`, `cards`. Not gated on the worker lease, so a new deploy warms during its own healthcheck | [`bookWarm.ts:90-114`](src/workers/bookWarm.ts#L90-L114) |
| Book keep-warm | `*/BOOK_KEEP_WARM_MIN` (default 20) | Refreshes curves older than 25 min and contexts older than 70 min, then live gates and offer rate cards | [`bookWarm.ts:197`](src/workers/bookWarm.ts#L197) |
| Loan watch | every minute | Live health of active loans, PD to maturity, Telegram loan alerts | [`loanWatch.ts:34`](src/workers/loanWatch.ts#L34) |
| Ratings | daily 01:00 UTC | Rates the top 30 plus open-offer collaterals, attests changed v1 ratings and refreshes v2 ratings on devnet | [`ratings.ts:7`](src/workers/ratings.ts#L7) |
| Telegram bot | long polling, offer alerts every 5 min | Consumes link tokens and sends new-offer alerts; no-op without `TELEGRAM_BOT_TOKEN` | [`telegramBot.ts:132`](src/workers/telegramBot.ts#L132) |
| Attestation index | at boot, then every 6 h | Rebuilds `/attestations` from devnet reads (no signer), behind its own lock; never in replay | [`attestationIndex.ts:30`](src/workers/attestationIndex.ts#L30) |
| ApiCache cleanup | hourly at :23 | Deletes cache rows expired for more than 24 h in batches; immutable OHLCV pages stay | [`apiCacheCleanup.ts:44`](src/workers/apiCacheCleanup.ts#L44) |
| Error log cleanup | hourly | Caps `ErrorLog` at 10,000 rows | [`errorLogCleanup.ts:59`](src/workers/errorLogCleanup.ts#L59) |
| Market refresh | hourly at :07, opt-in `MARKET_REFRESH=1` | Off by default: a live smoke showed it filled only caches with 2 min TTLs that no request read, at about 130 credits an hour | [`marketRefresh.ts:111`](src/workers/marketRefresh.ts#L111) |

Every process also builds the rug cohort universe at boot and right after each UTC midnight ([`index.ts:79-90`](index.ts#L79-L90)). Until it exists, requests that need a new mint context wait at most `RUG_UNIVERSE_WAIT_MS` (8 s) and then answer `503 MODEL_WARMING` with `Retry-After: 30` ([`engine.ts:147`](src/lib/underwriter/engine.ts#L147), [`http.ts:19`](src/lib/underwriter/http.ts#L19)). The web retries on that code.

## Readiness and warm-up

`/ready` returns 503 with a reason (`database_unreachable`, `schema_missing`, `offerbook_empty`, `book_warming`) until the database answers, `ObLoan` has rows and the boot warm-up finishes, or until `READY_WARM_DEADLINE_SEC` passes, whichever comes first ([`app.ts:82`](src/app.ts#L82)). The deadline defaults to 240 s and is capped 60 s inside Railway's 300 s healthcheck, so a slow warm-up never fails a deploy. The body always carries `warmup.phase`, progress and `jupiter.rps`.

Measured live on 2026-12-10 and 2026-12-13 (details in [DEPLOY.md](DEPLOY.md#boot-and-warm-up)):

| Step | Keyless Jupiter (0.5 RPS) | With `JUPITER_API_KEY` (1 RPS) |
|---|---|---|
| Full boot warm-up (84 to 94 book mints) | about 9 min (543 s on 2026-12-13) | about 4.5 min |
| `/ready` turns 200 | at the 240 s deadline | at the 240 s deadline or when warm-up ends |
| Offer-page rate cards phase | about 2.5 min for 18 cards | |

Jupiter is the floor: three quotes per mint, one shared rate bucket for Swap, Price, Tokens and Lend ([`client.ts:7-10`](src/lib/jupiter/client.ts#L7-L10)). Warm-ups yield whenever user requests have queued for more than 6 s ([`bookWarm.ts:22`](src/workers/bookWarm.ts#L22)).

## Coingecko client

Every Coingecko call goes through one raw GET on the official SDK (`@coingecko/coingecko-typescript` 9.1.0), so the recorded path and query in provenance are exactly what was requested.

| Piece | What it does | Source |
|---|---|---|
| `cgGet` | SDK GET with the Pro key, 2 retries, 30 s timeout; counts every live call | [`client.ts:79`](src/lib/coingecko/client.ts#L79) |
| Token bucket | `COINGECKO_RPM` (default 400 of the Analyst plan's 500/min), burst 20, whole process pauses 15 s after a 429 | [`client.ts:22`](src/lib/coingecko/client.ts#L22), [`:62`](src/lib/coingecko/client.ts#L62) |
| Read-through cache | Memory LRU (64 MB), then fixtures in replay, then the `ApiCache` table, then live. Identical in-flight requests share one call; 4xx answers are cached negatively (10 min, 404 for 6 h, at most 5,000 entries); an upstream failure serves the last good body marked `stale` | [`cache.ts:221`](src/lib/coingecko/cache.ts#L221) |
| TTLs | Each TTL is at least the upstream cache from the docs, so identical data is never paid twice. Closed OHLCV pages are immutable | [`cache.ts:20`](src/lib/coingecko/cache.ts#L20) |
| Credit floor | Reads `/key` (memo 60 s), subtracts calls made since, refuses spend that would cross `CREDIT_FLOOR` | [`client.ts:155`](src/lib/coingecko/client.ts#L155) |
| Cold guard | Every uncached build reserves estimated credits first: anonymous users may price Offerbook collateral only (403 `MINT_NOT_ALLOWED`), all callers share `COLD_CREDITS_PER_HOUR` (429 `COLD_BUDGET_EXHAUSTED`), signed-in users get `USER_COLD_MINTS_PER_HOUR` outside the set (429 `USER_COLD_LIMIT`), anonymous traffic stops at `ANON_CREDIT_FLOOR`, and an unverifiable budget fails closed | [`budget.ts:61`](src/lib/coingecko/budget.ts#L61), [`coldGuard.ts:10`](src/middlewares/coldGuard.ts#L10) |
| Usage counters | Live calls, errors, cache hits and fixture hits per endpoint pattern (addresses collapsed), served by `/market/coingecko-usage` | [`usage.ts:28`](src/lib/coingecko/usage.ts#L28) |
| Provenance | Each cached body carries source, endpoint without query or key, params, sha256 of the canonical JSON and fetch time; computed results list them with `include=provenance` | [`provenance.ts:4`](src/lib/coingecko/provenance.ts#L4), [`cache.ts:49`](src/lib/coingecko/cache.ts#L49) |
| Fixture replay | Fixtures are keyed by sha256 of the cache key, gzipped for Coingecko, scrubbed of API keys on write | [`fixtures.ts:51`](src/lib/coingecko/fixtures.ts#L51) |

Endpoints called, from the list the usage route serves ([`usage.ts:6`](src/lib/coingecko/usage.ts#L6)):

| Endpoint | Used for | Our TTL |
|---|---|---|
| [`/onchain/networks/solana/tokens/{address}`](https://docs.coingecko.com/reference/token-data-contract-address) | Top pools, liquidity, spoofed-pool screen | 120 s |
| [`/onchain/networks/solana/tokens/{address}/pools`](https://docs.coingecko.com/reference/top-pools-contract-address) | Wider pool list when the token call has too few | 120 s |
| [`/onchain/networks/solana/tokens/{address}/ohlcv/{timeframe}`](https://docs.coingecko.com/reference/token-ohlcv-token-address) | Hourly history for volatility | 60 s, closed pages immutable |
| [`/onchain/networks/solana/pools/{address}/ohlcv/{timeframe}`](https://docs.coingecko.com/reference/pool-ohlcv-contract-address) | Pinned pool history for reproducible backtests | 60 s, closed pages immutable |
| [`/onchain/networks/solana/tokens/{address}/info`](https://docs.coingecko.com/reference/token-info-contract-address) | Authorities, launchpad, holder split | 15 min |
| [`/onchain/networks/solana/tokens/{address}/top_holders`](https://docs.coingecko.com/reference/top-token-holders-token-address) | Holder concentration and holder PnL | 15 to 60 min |
| [`/onchain/networks/solana/tokens/{address}/holders_chart`](https://docs.coingecko.com/reference/token-holders-chart-token-address) | Holder count trend | 60 min |
| [`/onchain/networks/solana/pools/{address}/liquidity_events`](https://docs.coingecko.com/reference/pool-liquidity-events-contract-address) | LP removals as rug signals | 10 min |
| [`/onchain/simple/networks/solana/token_price/{addresses}`](https://docs.coingecko.com/reference/onchain-simple-price) | Live collateral and principal prices | 30 s |
| [`/onchain/networks/solana/pools/multi/{addresses}`](https://docs.coingecko.com/reference/pools-addresses) | Locked liquidity, buy and sell volume | 120 s |
| [`/onchain/networks/solana/wallets/{address}/trades`](https://docs.coingecko.com/reference/wallet-trades) | Developer wallet sells (live caution only) | |
| [`/onchain/networks/solana/wallets/{address}/transfers`](https://docs.coingecko.com/reference/wallet-token-transfers) | Developer wallet transfers (live caution only) | |
| [`/global/fear_and_greed_chart`](https://docs.coingecko.com/reference/global-fear-and-greed-chart) | Market regime | 60 min |
| [`/simple/token_price/solana`](https://docs.coingecko.com/reference/simple-token-price) | Aggregated price for the deviation check, one batched call per refresh | |
| [`/key`](https://docs.coingecko.com/reference/api-usage) | Credit usage and the floor | memo 60 s |

### Credit burn

Deployed steady state was measured at 5.3 calls a minute (about 7.6K a day) plus hourly keep-warm passes, for about **15K credits a day** projected on 2026-12-13. Before the round 7 fixes the same leader burned about 24K a day. `CREDIT_FLOOR` (25,000) stops batch work and `ANON_CREDIT_FLOOR` (50,000) stops anonymous spend long before the account runs dry. DEPLOY.md recommends `BOOK_KEEP_WARM_MIN=60` in production for fewer credits than the default 20.

## Solana

| Piece | What it does | Source |
|---|---|---|
| Offerbook decoding | Fixed-offset zero-copy layouts behind 8-byte Anchor discriminators for Loan (808 bytes), Offer (1,224), User, Config and YieldMarket. Offsets come from the on-chain IDL, not a Borsh decoder; see [OFFERBOOK_DECODING.md](../underwriter/OFFERBOOK_DECODING.md) | [`layout.ts:7`](src/lib/offerbook/layout.ts#L7), [`layout.ts:202`](src/lib/offerbook/layout.ts#L202) |
| Program reads | Program `offerbkFMvVfpQhL8ZQ5iromnjct5rz3r52B9ewu3ie`, read-only. Helius `getProgramAccountsV2` (1 credit per page, `changedSinceSlot`) when `HELIUS_API_KEY` is set, plain `getProgramAccounts` otherwise | [`rpc.ts:142`](src/lib/offerbook/rpc.ts#L142), [`solanaUtils.ts:8`](src/utils/solanaUtils.ts#L8) |
| Reconciliation | Compares our decoded outcomes with Offerbook's REST `/metrics/outcomes` and explains each diff | [`reconcile.ts:183`](src/lib/offerbook/reconcile.ts#L183) |
| SAS attestations | Credential `underwriter`, prereg schema v1, rating v2 schema. A hot signer authorized on the credential publishes; the credential authority key stays offline | [`attest.ts:551`](src/lib/solana/attest.ts#L551) |
| Rating verification | Re-derives the PDA and checks owner, discriminator, credential, schema, nonce, expiry and that the signer is still authorized | [`attestRoutes.ts:66`](src/routes/attestRoutes.ts#L66), [ONCHAIN_RATINGS.md](docs/ONCHAIN_RATINGS.md) |
| Attestation index | `getProgramAccounts` on the credential and v2 schema, decoded with the on-chain schema | [`attest.ts:689`](src/lib/solana/attest.ts#L689) |
| Sign In With Solana | Server-issued input, 10 min TTL, 60 s clock skew, verified with `@solana/wallet-standard-util`, returns an HS256 JWT (issuer and audience checked) | [`siws.ts:93`](src/lib/solana/siws.ts#L93), [`authRoutes.ts:69`](src/routes/authRoutes.ts#L69) |
| Actions | Spec CORS headers, `X-Action-Version: 2.4`, mainnet blockchain id, 429 returned as an ActionError. Read only: POST answers with an external link, never a transaction | [`actionsRoutes.ts:25`](src/routes/actionsRoutes.ts#L25), [`app.ts:93`](src/app.ts#L93) |

## Jupiter and Telegram

Jupiter base `https://api.jup.ag`: Swap v2 `/swap/v2/order` for exit quotes ([`liquidity.ts:215`](src/lib/market/liquidity.ts#L215)), Price v3 and Tokens v2 ([`tokens.ts:8-9`](src/lib/jupiter/tokens.ts#L8-L9)), Lend `/lend/v1/earn/tokens` for the hurdle rate ([`lendRate.ts:26`](src/lib/jupiter/lendRate.ts#L26)) and `/lend/v1/borrow/vaults` for the benchmark ([`lendVaults.ts:8`](src/lib/jupiter/lendVaults.ts#L8)). All share one slot queue; background work runs in its own lane so it never starves requests, and a request that would wait more than `JUPITER_MAX_QUEUE_MS` fails fast with 503 ([`client.ts:22`](src/lib/jupiter/client.ts#L22), [`:48`](src/lib/jupiter/client.ts#L48)).

Telegram linking is one click: `/watch/telegram/link` mints 128 random bits, stores only the sha256, and returns a `t.me` deep link. The bot consumes the token atomically (unused and unexpired only) ([`link.ts:53`](src/lib/telegram/link.ts#L53), [`link.ts:113`](src/lib/telegram/link.ts#L113)). `/watch/subscribe` refuses a raw chat id with 400 `TELEGRAM_LINK_REQUIRED`, so nobody can point alerts at someone else's chat ([`watchRoutes.ts:45`](src/routes/watchRoutes.ts#L45)). Sends are capped at 20 per chat per hour ([`api.ts:11`](src/lib/telegram/api.ts#L11)).

## Configuration

Read and validated in [`main-config.ts`](src/config/main-config.ts); the template is [.env.example](.env.example). Secrets are marked; never commit their values.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | required | Postgres connection |
| `JWT_SECRET` | required, secret | HS256 key; outside development it must be 32+ characters and not the placeholder |
| `JWT_EXPIRES_IN` | `24h` | JWT lifetime |
| `APP_PORT` / `PORT` | `3700` | `PORT` (Railway) wins |
| `NODE_ENV` | `production` when unset | Unset counts as production on purpose |
| `LOG_LEVEL` | `info` (`silent` in test) | pino level |
| `CORS_ORIGIN` | `*` | Comma list of web origins; Actions routes always allow `*` |
| `TRUST_PROXY_CIDRS` | empty | CIDRs of the proxy in front; empty ignores `X-Forwarded-For` |
| `RATE_LIMIT_GLOBAL_MAX` | `120` | Requests per minute per IP for routes without an override |
| `SIWS_DOMAIN` | `localhost:3200` | Domain the sign-in message must name |
| `PUBLIC_BASE_URL` | empty | API origin for Blink icon URLs |
| `WEB_BASE_URL` | `http://localhost:3200` | Web origin for "full analysis" links; non-http(s) values fall back |
| `HISTORY_PIN_MODE` | `readonly` | `write` only for `scripts/pin-history-pools.ts`; the pin file backs the attested plan |
| `COINGECKO_API_KEY` | empty, secret | Pro (Analyst) key |
| `COINGECKO_RPM` | `400` | Client rate, clamped 30 to 500 |
| `FIXTURES` | `0` | `1` replay, `record` and `fill` local only |
| `FIXTURES_FILL_MAX_CALLS` | `200` | Live call cap in fill mode |
| `FIXTURES_FILL_ALLOW` | unset | Regex of cache keys fill may record |
| `CREDIT_FLOOR` | `25000` | Remaining credits below which batch work stops |
| `ANON_CREDIT_FLOOR` | `2 x CREDIT_FLOOR` | Higher floor for anonymous traffic |
| `COLD_CREDITS_PER_HOUR` | `1200` | Credits all HTTP callers may spend on uncached data per hour |
| `USER_COLD_MINTS_PER_HOUR` | `10` | Mints outside Offerbook a signed-in user may price per hour |
| `SOLANA_RPC_URL` | public mainnet | Offerbook reads (may embed a key; treat as secret) |
| `HELIUS_API_KEY` | empty, secret | Turns on `getProgramAccountsV2` |
| `SAS_CLUSTER` | `devnet` | `mainnet` to publish there |
| `SAS_RPC_URL` | public devnet | SAS reads and writes (may embed a key) |
| `SAS_CREDENTIAL_AUTHORITY` | devnet authority `DhSg...SkyTq` | Public key of the offline authority |
| `ATTESTER_SIGNER_SECRET_KEY` | empty, secret | Hot signer, 64-byte JSON array, funded with a little SOL |
| `ATTESTER_AUTHORITY_PATH` | `~/.config/underwriter/attester.json` | Offline authority keypair, admin scripts only, never on the server |
| `RATING_V2_TTL_HOURS` | `36` | v2 rating expiry, clamped 2 to 336 (Railway uses 192) |
| `JUPITER_API_KEY` | empty, secret | 1 RPS instead of 0.5 |
| `JUPITER_RPS` | `0.5` keyless, `1` keyed | Override for paid tiers; capped at 0.5 without a key |
| `JUPITER_MAX_QUEUE_MS` | `20000` | Longest a request waits for a Jupiter slot |
| `TELEGRAM_BOT_TOKEN` | empty, secret | Enables linking and alerts |
| `WORKERS_ENABLED` | `1` | `0` for scripts and read-only replicas |
| `MARKET_REFRESH` | unset | `1` turns on the hourly market refresh |
| `READY_WARM_DEADLINE_SEC` | `240` | Longest `/ready` waits on the boot warm-up; capped at healthcheck minus 60 |
| `RAILWAY_HEALTHCHECK_TIMEOUT_SEC` | `300` | Set only if you changed Railway's timeout |
| `BOOK_KEEP_WARM_MIN` | `20` | Keep-warm cadence, `0` disables |
| `BOOK_REQUEST_DEADLINE_MS` | `8000` | A `/book` page answers within this; unpriced rows show as pending |
| `RUG_UNIVERSE_WAIT_MS` | `8000` | How long a request waits on the rug universe before `MODEL_WARMING` |

Production logs `UNSAFE PRODUCTION CONFIG` at boot for each missing safety setting (proxy CIDRs, CORS, SIWS domain, public URLs, pin mode) instead of failing the deploy ([`app.ts:110`](src/app.ts#L110)).

## Scripts

| Command | What it does |
|---|---|
| `bun run dev` / `bun run start` | Watch mode / plain start of `index.ts` |
| `bun run demo` | `db:deploy`, `db:seed`, `db:sync`, then start (sync failure leaves `/ready` at 503 until the worker retries) |
| `bun run db:generate` | Generate the Prisma client |
| `bun run db:deploy` | Apply pending migrations (`0001_init`, `0002_telegram_link`); never resets |
| `bun run db:status` | Migration status |
| `bun run db:seed` | Idempotent seed of attested model runs, attestation records and final reports from `reports/` |
| `bun run db:sync` | One-off Offerbook sync (`--full` for a full read) |
| `bun run verify:prereg` | Independent prereg check: needs only a devnet RPC |
| `bun run sas:close-expired` | Lists lapsed v2 ratings and reclaimable rent; dry run unless `--execute` |
| `bun run openapi` | Regenerate `openapi.json` |
| `bun run test` / `typecheck` / `lint` | `bun test`, `tsc --noEmit`, ESLint |
| `bun scripts/ratings-once.ts [N] [--open-offers] [--ttl-hours=H] [--no-publish]` | Run the daily ratings job now (no package.json alias) |

Other one-off scripts in [scripts/](scripts) cover the backtest, lender returns, price audit, pool pinning, SAS setup and signer rotation, and smoke tests.

## Testing

```sh
bun test                 # 629 pass, 4 skip, 0 fail, 633 tests across 75 files (94 s)
FIXTURES=1 bun test      # 629 pass, 4 skip, 0 fail (91 s)
bun run verify:prereg    # 22 PASS against devnet
```

Measured 2026-12-14 on a laptop at load average 13 to 24. The first `FIXTURES=1` run that day showed 628 pass and 1 fail while TypeScript and ESLint ran alongside it; the rerun was clean, so treat that as a timing flake under load. `test/setup.ts` is preloaded for every run (see [bunfig.toml](bunfig.toml)).

`verify:prereg` recomputes the v1 and v1.1 config hashes, hashes every pinned code file (13 under `reports/code-v1`, 14 in the live `src/`), reads the pre and post attestations on devnet and asserts pre block time < report `generatedAt` < post block time. If anyone edits a pinned model file, it fails. Details: [VERIFY_PREREG.md](docs/VERIFY_PREREG.md).

## Caching and latency

| Measurement | Number | Where from |
|---|---|---|
| `/book?limit=1` cached vs recompute (replay) | 1 ms cached, 1.4 s recompute (was 2.5 to 3 s) | build plan, 2026-12-09 |
| `/health` during a `/book` recompute | 50 ms or less (was 2.25 s) | build plan, 2026-12-09 |
| Cold `/offer/{id}` live | 0.1 to 4.4 s, median about 2 s (was 8 to 14.5 s); warm 55 to 171 ms | build plan round 9, 2026-12-13 |
| Cold live pages after round 7 | rate card 10 to 11 s, `/rate` 5 s, haircut 6 s, watch summary 0.5 s; warm under 60 ms | build plan round 7, 2026-12-10 |
| `/book?limit=1` today (replay, load avg 24) | 0.34 s first, 0.013 s next | measured for this README |

Repeated pages also benefit from HTTP caching: `max-age` 30 s for synced data, 60 s for priced and chain data, 300 s for attestations, 3,600 s for reports, each with `stale-while-revalidate` and `stale-if-error`. Credentialed requests, errors and snapshot fallbacks get `no-store`.

## Security

- **No stack traces to clients.** Bodies carry only `code` and `message` in every `NODE_ENV`; error text and stacks go to logs and the `ErrorLog` table with secrets scrubbed ([`errorHandler.ts:24`](src/utils/errorHandler.ts#L24), [`logger.ts:45`](src/utils/logger.ts#L45)).
- **CORS.** The API allows only `CORS_ORIGIN`; only the Actions paths answer `*`, as the spec requires ([`app.ts:91-107`](src/app.ts#L91-L107)).
- **Rate limits** per IP on every route, tighter on paid paths (`/rate/card` 10/min, `/offer` 20/min) ([`rateLimits.ts:2`](src/config/rateLimits.ts#L2)).
- **Trust proxy.** Only the immediate peer is trusted, and only inside `TRUST_PROXY_CIDRS`; otherwise `request.ip` is the socket address ([`trustProxy.ts:7`](src/utils/trustProxy.ts#L7)).
- **Credit drain.** Callers cannot choose which mints the API pays for: anonymous pricing is limited to Offerbook collateral, uncached spend has an hourly budget, and aggregated prices are fetched only for the sorted collateral set as one cache key ([`priceCheck.ts:89`](src/lib/market/priceCheck.ts#L89), [`budget.ts:110`](src/lib/coingecko/budget.ts#L110)).
- **Telegram** link tokens are single use, hashed at rest and expire after 10 minutes.
- **Keys.** The SAS credential authority lives offline at `~/.config/underwriter/attester.json`. The server holds only a hot signer that the authority can rotate out; `ATTESTER_SECRET_KEY` in env triggers a warning. Secrets never reach the web bundle.
- **Input** is validated with zod at every handler; body limit 64 KB, request timeout 60 s ([`app.ts:127-132`](src/app.ts#L127-L132)).

## Deploy

Railway with the committed [railway.json](railway.json): Dockerfile build, `db:deploy && db:seed` before each deploy, `/ready` healthcheck for up to 300 s, 15 s draining. Variables, CDN, CLI quirks and measured warm-up are in [DEPLOY.md](DEPLOY.md).

## Claims and how to check them

Captured on 2026-12-14 against a local replay API (`FIXTURES=1`, `WORKERS_ENABLED=0`) on `http://localhost:3700`. Outputs are trimmed.

| Claim | Command | Captured output |
|---|---|---|
| The API is up and in replay | `curl -s localhost:3700/ready` | `"status":"ready","fixtureMode":true,"workerLeader":false,...,"jupiter":{"keyed":false,"rps":0.5}` |
| 47 documented paths | `curl -s localhost:3700/docs/json \| jq '.paths \| length'` | `47` |
| Replay spends no Coingecko credits | `curl -s localhost:3700/market/coingecko-usage` | `"fixtureMode":"replay","servedFrom":"recorded-fixtures",...,"liveCalls":0,"errors":0,"cacheHits":3621,"fixtureHits":3621` |
| Account credits are not read in replay | `curl -s localhost:3700/market/credits` | `"fixtureMode":"replay","monthlyCredits":null,"remaining":null,"creditFloor":25000,"liveCallsThisProcess":0` |
| Every Offerbook loan is decoded | `curl -s localhost:3700/offerbook/stats` | `"loans":7337,"outcomes":{"repaid":6331,"defaultedClaimed":650,"overdueUnclaimed":32,"active":324},"defaultRate":0.0972,"openOffers":828` |
| The book is scored | `curl -s 'localhost:3700/book?limit=1'` | `"modelVersion":"uw-v1.1","counts":{"open":826,"funded":663,"scored":663,"priced":663,"pending":0,...,"verdicts":{"over_limit":118,"underpriced":0,"fair":1,"generous":544}` |
| Every number names its source | `curl -s localhost:3700/offer/Bao9ohMc7S9aTdDvALHnswyccjx4BTZUNZsiT76Va7jQ \| jq '.data.provenance[0]'` | `{"source":"jupiter","endpoint":"https://api.jup.ag/lend/v1/borrow/vaults","params":{},"sha256":"447637...6aea","fetchedAt":"2026-12-08T16:57:36.959Z"}` (22 entries) |
| Errors never leak internals | `curl -s localhost:3700/offer/not-a-pubkey` | `{"success":false,"error":{"code":"VALIDATION_ERROR","message":"Invalid request parameters"},"data":null,...}` |
| Public reads are cacheable | `curl -sI localhost:3700/offerbook/stats` | `cache-control: public, max-age=30, stale-while-revalidate=120, stale-if-error=600`, `etag: W/"..."`, `x-ratelimit-limit: 60` |
| Actions follow the spec | `curl -sI localhost:3700/actions.json` | `access-control-allow-origin: *`, `x-action-version: 2.4`, `x-blockchain-ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` |
| A rating verifies on chain | `curl -s localhost:3700/attestations/rating/Dz9mQ9NzkBcCsuGPFJ3r1bS4wgqKMHBPiVuniW8Mbonk` | `"valid":true,"checks":{"owner":true,"discriminator":true,"pda":true,"credential":true,"schema":true,"nonce":true,"notExpired":true,"signerAuthorized":true}` |
| The prereg came before the results | `curl -s localhost:3700/backtest/prereg` | `"phase":"post","model":"uw-v1.1",...,"address":"E7591mvoLTUrg6eo71gprwocUkpgbNu55XFRv5dZjdUf"` with devnet Explorer links |
| The same, without trusting the API | `bun run verify:prereg` | `PASS: every check passed` |
