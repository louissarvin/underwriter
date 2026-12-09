# Deploying the API on Railway

`railway.json` builds the Dockerfile, runs `bun run db:deploy && bun run db:seed` before each deploy (both are safe to rerun and never reset data), health checks `/ready` for up to 300 s, restarts on failure and gives the old deploy 15 s to drain.

## Service settings

- **Root directory:** `/backend`.
- **Config file:** leave the config file path empty. New services cannot opt into Config as Code, but the builder still reads a `railway.json` at the service or repository root (here `/backend`, or the archive root with `--path-as-root`) until the 2027-01-01 hard cutoff.
- **Postgres:** add the Railway Postgres plugin and reference its URL as `DATABASE_URL`.
- **CDN:** Settings, Edge, turn on **Enable CDN Caching**. Public read routes send `Cache-Control` with `max-age`, `stale-while-revalidate` and weak ETags; errors, credentialed requests and snapshot fallbacks send `no-store`.
- Railway compresses JSON responses at the edge, so the app does not.
- Config as Code is deprecated in favour of Infrastructure as Code (`.railway/railway.ts`, `railway config migrate`). It stops being read on 2027-01-01, after the hackathon. The IaC equivalents are `build: { builder: "DOCKERFILE", dockerfilePath }`, `preDeploy`, `healthcheck` and `healthcheckTimeout`; the IaC reference does not document draining or restart policy yet, so set those in the dashboard if you migrate.

## Deploying with the CLI (`railway up`)

- Outside a git repo the CLI does not apply `.gitignore` (it walks files with the `ignore` crate, which only reads `.gitignore` inside a repo). Only `.railwayignore` plus the hardcoded `.git` and `node_modules` keep files out of the upload. `backend/.railwayignore` and `web/.railwayignore` list `.env*`, `.attester*` and build output for that reason; keep them in sync with `.gitignore`.
- A bare `railway up` uploads the linked project directory, not the current one. Always pass the path: `railway up backend --path-as-root --service api` and `railway up web --path-as-root --service web` from the repo root. With `--path-as-root` the archive root is the subdirectory, so leave the service root directory unset and `railway.json` is read from the archive root.
- Set secrets with `railway variable set KEY --stdin --service api --skip-deploys` so values never appear in argv or output. `railway variable list --kv` prints raw values; pipe it through `cut -d= -f1`.
- CDN: `railway cdn enable --service api` (CLI 5.x), or the dashboard toggle below.

## Web service

`web/Dockerfile` builds with bun and runs `node .output/server/index.mjs` (Nitro node-server, honours `PORT`). `VITE_API_URL` and `VITE_SITE_URL` are inlined at build time: set them as web service variables before the first build (the Dockerfile declares them as `ARG`). Changing either needs a rebuild, not a restart. `web/railway.json` health checks `/robots.txt` so a web deploy does not depend on the API being up.

## Environment checklist

| Variable | Value | Why |
|---|---|---|
| `DATABASE_URL` | Railway Postgres reference | Required |
| `JWT_SECRET` | 32+ random characters (`openssl rand -hex 32`) | Required; the placeholder is refused |
| `TRUST_PROXY_CIDRS` | `100.64.0.0/10` | Railway's private edge range; without it every client shares one IP for rate limits |
| `PUBLIC_BASE_URL` | `https://<api domain>` | Blink icon URLs; otherwise built from the Host header |
| `CORS_ORIGIN` | `https://<web domain>` | API CORS; unset falls back to `*` |
| `WEB_BASE_URL` | `https://<web domain>` | "Full analysis" link in Blinks |
| `SIWS_DOMAIN` | `<web domain>` | Sign In With Solana domain check |
| `RATING_V2_TTL_HOURS` | `192` | v2 ratings stay valid 8 days if the worker stops |
| `BOOK_KEEP_WARM_MIN` | `60` | Keep-warm cadence; fewer Coingecko credits than the default 20 |
| `COINGECKO_API_KEY` | Analyst key | Market data |
| `SOLANA_RPC_URL` | Helius mainnet URL | Offerbook reads |
| `HELIUS_API_KEY` | Helius key | Enables getProgramAccountsV2 |
| `SAS_RPC_URL` | `https://devnet.helius-rpc.com/?api-key=<key>` | SAS reads and writes; the public devnet RPC rate limits hard |
| `ATTESTER_SIGNER_SECRET_KEY` | Hot signer bytes | Only if this service publishes ratings; keep the credential authority key offline |
| `JUPITER_API_KEY` | strongly recommended | 1 RPS instead of 0.5; every quote, price and lend call shares this budget, and cold offer and rate-card pages wait on it |
| `TELEGRAM_BOT_TOKEN` | optional, from @BotFather | Telegram linking and alerts. The worker leader long-polls getUpdates, so do not set a webhook on this bot (getUpdates fails while one is set) and do not run a second poller with the same token. Unset: `GET /watch/me` reports alerts unavailable |

`NODE_ENV=production` and `HISTORY_PIN_MODE=readonly` are set in the Dockerfile. Production logs `UNSAFE PRODUCTION CONFIG` at boot for each missing safety setting; check the first deploy's logs for it.

## Boot and warm-up

Every API process builds the rug cohort universe at boot (4h history for every collateral mint), then rolls it right after each UTC midnight; until it exists, requests that need a new mint context answer `503 MODEL_WARMING` with `Retry-After: 30` after waiting at most `RUG_UNIVERSE_WAIT_MS` (8 s) instead of hanging. With workers on, the warm-lock holder then runs the boot warm-up in order: universe, book, live gates for every book collateral, loan-watch snapshot, then rate cards for the offer pages of the featured and largest offers (`data.warmup.phase` on `/ready`; `data.jupiter` shows the Jupiter rate in use). Keep-warm refreshes the same live gates, so `/book?gate=clean` and `counts.liveGatesBook` cover the whole book. `/ready` stays 503 until that finishes or `READY_WARM_DEADLINE_SEC` (240 s, kept 60 s inside the healthcheck timeout) passes, whichever is first.

Measured 2026-12-10 against mainnet (94 book mints, keyless Jupiter at 0.5 RPS):

| Step | Empty ApiCache (new database) | Warm ApiCache |
|---|---|---|
| Rug universe (162 mints) | about 3 min | seconds |
| Book warm-up | about 9 min for 84 mints at keyless 0.5 RPS (Jupiter-bound: 3 quotes per mint, 4 mints in flight); about 4.5 min with a key | same (curves live in memory) |
| Live gates (book mints not covered by the loan watch) | about 25 s for 59 mints | same |
| Offer-page rate cards (featured and largest offers, book curves, 5 Offerbook calls each) | about 2.5 min for 18 cards | same |
| Loan-watch snapshot | 10 to 40 s | 10 to 40 s |

So `/ready` passes at the 240 s deadline on a first boot while the book is still warming; rows show as pending and fill in, and `/book` never waits for them once any row is priced. A `JUPITER_API_KEY` (1 RPS) roughly halves the book step; set `JUPITER_RPS` too if your Jupiter plan allows more (it is ignored above 0.5 without a key). With `WORKERS_ENABLED=0` there is no boot warm-up and `/ready` passes as soon as the database answers.

`MARKET_REFRESH=1` re-enables the hourly market refresh worker. It is off by default: it filled only caches with TTLs of 2 min or less, and on the 2026-12-10 smoke run its boot pass cost 1,344 Coingecko calls and 22 min of shared Jupiter capacity.

## After the first deploy

1. `GET /ready` returns 200 (`data.warmup` shows book warm-up progress).
2. `GET /backtest` shows `source: "db"` (seeded). `report-file` means the seed did not run.
3. `GET /market/coingecko-usage` shows live calls and cache hits growing as expected.
4. Run `bun run verify:prereg` locally or inside the image (`docker run --rm <image> bun run verify:prereg`); it needs only a devnet RPC.
5. `GET /watch/summary` returns 200. The worker leader keeps the snapshot fresh; any other process (or `WORKERS_ENABLED=0`) refreshes it on demand, at most one refresh at a time.

## Ratings maintenance

The 91 v2 ratings published on 2026-12-09 expire 2026-12-22 about 18:07 UTC unless the worker refreshes them. Lapsed ratings keep their rent (about 0.0011 SOL each) until closed. `bun run sas:close-expired` lists them read-only; `--as-of=2026-12-23` previews a date; `--execute` closes up to `--max` (default 10) with the hot signer and returns the rent to it. Run `--execute` outside the 01:00 UTC ratings worker window: each account is re-read before its close, but the two steps are not atomic.

Rollback: redeploy the previous deployment from the Railway dashboard. Migrations are `0001_init` and `0002_telegram_link`; 0002 only adds three Telegram tables, so an older image runs fine against a migrated database. Before 0002 is applied, the Telegram routes answer 503 `TELEGRAM_NOT_MIGRATED` and everything else works.
