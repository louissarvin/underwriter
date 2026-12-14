<div align="center">

<img src="../web/public/brand/mark.svg" alt="Underwriter" width="96" height="96" />

# Underwriter Web

**The lender's view of Jupiter Offerbook: every open offer priced, every number traced to its API call, every rating checked in your browser.**

![runtime](https://img.shields.io/badge/runtime-Bun%201.4%20build%20%C2%B7%20Node%2024%20serve-111111)
![framework](https://img.shields.io/badge/framework-TanStack%20Start%201.149-111111)
![react](https://img.shields.io/badge/React-19.2-111111)
![styles](https://img.shields.io/badge/Tailwind-4.1-111111)
![checks](https://img.shields.io/badge/tsc%20%C2%B7%20eslint%20%C2%B7%20build-passing-111111)
![data](https://img.shields.io/badge/data-Underwriter%20API%20%C2%B7%20SAS%20devnet-111111)

[Root README](../README.md) · [API README](../backend/README.md) · [DEPLOY.md](../backend/DEPLOY.md) · [Design system](CLAUDE.md#design-system-v3) · [On-chain ratings](../backend/docs/ONCHAIN_RATINGS.md)

</div>

## What it does

The web app is a server-rendered reader on top of the [Underwriter API](../backend/README.md). It shows the scored Offerbook book, a one-page analysis per offer and per collateral, lender returns, case files, the method and its pre-registration proof, and alerts for signed-in wallets. It never holds a secret, never mocks data and never builds a transaction. The one thing it does without the API is verify on-chain ratings: the browser reads the SAS account from devnet itself.

There is no hosted URL yet. Run it locally against a local API.

```mermaid
flowchart LR
  U[Browser] -->|SSR pages| W[Underwriter Web<br/>TanStack Start on Nitro]
  W -->|openapi-fetch| API[Underwriter API :3700]
  U -->|"@solana/kit, read only"| RPC[(Solana devnet RPC<br/>SAS rating accounts)]
  U -->|Wallet Standard signIn| WAL[Wallet]
  WAL -.->|signed SIWS message| API
  BL[Blink clients] -->|/actions.json| W
  BL -->|/api/actions/*| API
```

## Stack

Installed versions from `bun.lock`:

| Package | Version | Role |
|---|---|---|
| `@tanstack/react-start` | 1.149.0 | SSR framework on Vite and Nitro |
| `@tanstack/react-router` | 1.147.3 | File routes in `src/routes` |
| `@tanstack/react-query` | 5.90.16 | Data fetching, retries, cache |
| `@tanstack/react-table` | 8.21.3 | Book and history tables |
| `react` / `react-dom` | 19.2.3 | UI |
| `tailwindcss` | 4.1.18 | Styles, tokens in `src/styles.css` |
| `motion` | 12.25.0 | Springs, scroll and layout animation |
| `@number-flow/react` | 0.6.2 | Digit rolls |
| `@solana/kit` | 8.6.0 | Browser-side SAS reads |
| `@wallet-standard/app` | 1.1.1 | Wallet discovery for Sign In With Solana |
| `openapi-fetch` | 0.17.0 | Typed client over `src/lib/api/schema.d.ts` |
| `zod` | 4.3.5 | Env and response validation |
| `vite` | 7.3.1 | Build |
| `nitro` | nightly 3.0.1 (2026-01-09) | Server output and `routeRules` headers |
| `typescript` | 5.9.3 | Strict mode |

Fonts are Geist and Geist Mono. Icons are `lucide-react`.

## Run

```sh
bun install
bun dev                    # http://localhost:3200, expects the API on http://localhost:3700
```

Production build and preview:

```sh
VITE_API_URL=http://localhost:3700 VITE_SITE_URL=http://localhost:3201 bun run build
PORT=3201 node .output/server/index.mjs
```

The API only allows its `CORS_ORIGIN` (default `http://localhost:3200`), so set it to the preview origin when you preview on another port, and set the API's `SIWS_DOMAIN` to the same host for wallet sign-in. Port 3200 may already be taken by another local project.

## Environment

All values are public and inlined at build time; never put a secret in a `VITE_` variable. Validated in [`env.ts:6`](src/env.ts#L6), template in [.env.example](.env.example).

| Variable | Required | Default in dev | Purpose |
|---|---|---|---|
| `VITE_API_URL` | production builds | `http://localhost:3700` | Underwriter API origin; also added to CSP `connect-src` |
| `VITE_SITE_URL` | production builds | `http://localhost:3201` | This site's origin for canonical links, OG tags and Blink links |
| `VITE_SOLANA_RPC_URL` | no | `https://api.devnet.solana.com` | Devnet RPC the browser reads ratings from; must allow browser CORS |

A build without the first two fails fast with `VITE_API_URL is required for production builds` ([`vite.config.ts:15`](vite.config.ts#L15)). On Railway they are Docker `ARG`s, so changing one needs a rebuild ([DEPLOY.md](../backend/DEPLOY.md#web-service)).

## Routes

| Route | What it shows | API calls behind it |
|---|---|---|
| `/` ([index.tsx](src/routes/index.tsx)) | Hero with the best generous offers, stats strip, verdict cards, night book, returns and case file leads, how attestation works, FAQ | `/book/`, `/offerbook/stats`, `/backtest/lender-returns`, `/backtest/cases`, `/attestations/` |
| `/book` ([book.tsx](src/routes/book.tsx)) | Every open offer scored: verdict and gate filters, search, sort by expected profit, Load more in pages of 50, CSV export | `/book/` (paged), `/book.csv` |
| `/offer/$offerId` ([offer.$offerId.tsx](src/routes/offer.$offerId.tsx)) | One offer: pricing at its terms, rate card, live gate, fee profile, price check, Jupiter Lend benchmark, loans like this one, rating verified in the browser, Share as Blink, sources | `/offer/{offerId}` (one call), `/market/token/{mint}`, devnet RPC |
| `/collateral/$mint` ([collateral.$mint.tsx](src/routes/collateral.$mint.tsx)) | One collateral: price chart (7, 30, 90 days), open offers, Offerbook loan history, break-even grid, market and holders, exit haircut at $1,000, similar loans, on-chain rating | `/market/history/{mint}`, `/market/token/{mint}`, `/market/haircut/{mint}`, `/offerbook/collateral/{mint}`, `/rate/card/{mint}`, `/book/`, `/backtest/similar`, `/attestations/rating/{mint}`, devnet RPC |
| `/wallet?address=` ([wallet.tsx](src/routes/wallet.tsx)) | Any wallet's Offerbook loans, live health and default probability for open ones, book-wide loan health. Read only | `/offerbook/loans/{wallet}`, `/watch/loans/{wallet}`, `/watch/summary`, `/book/` |
| `/alerts` ([alerts.tsx](src/routes/alerts.tsx)) | Signed-in wallet: one-click Telegram link, new-offer alert toggle, unlink | `/watch/me` (GET, PATCH), `/watch/telegram/link`, `/watch/telegram` (DELETE), with the session JWT |
| `/returns` ([returns.tsx](src/routes/returns.tsx)) | Exploratory lender returns by verdict, cohort, term and LTV band | `/backtest/lender-returns`, `/backtest/lender-returns.csv` |
| `/cases` ([cases.index.tsx](src/routes/cases.index.tsx)) | Defaulted loans the model priced below break-even, compared with generously priced ones | `/backtest/cases` |
| `/cases/$pubkey` ([cases.$pubkey.tsx](src/routes/cases.$pubkey.tsx)) | One loan as a case file | `/backtest/cases/{pubkey}` |
| `/attestations` ([attestations.tsx](src/routes/attestations.tsx)) | Published ratings on devnet, a live browser check of one, how to share a Blink | `/attestations/`, `/attestations/rating/{mint}`, devnet RPC |
| `/method` ([method.tsx](src/routes/method.tsx)) | Model, pre-registration proof, hypotheses H1 to H5, reliability, reconciliation, price audit, hurdle rate, Coingecko usage and credits | `/backtest/prereg`, `/backtest/`, `/backtest/reliability`, `/offerbook/reconcile`, `/market/price-audit`, `/market/coingecko-usage`, `/market/hurdle`, `/market/credits` |
| `/actions.json` ([actions[.]json.ts](src/routes/actions[.]json.ts)) | Solana Actions discovery: maps `/offer/*` to the API's Blink endpoint, with Actions CORS and `X-Action-Version` | none |

The root layout ([__root.tsx](src/routes/__root.tsx)) adds the nav, footer, the replay chip, the warming notice and the Show the API toggle on every page, and reads `/ready` and `/offerbook/stats` for freshness.

## Key components and libs

| Feature | What it does | Source |
|---|---|---|
| API client | `openapi-fetch` typed against the backend spec; `unwrap` turns the `{ success, data }` envelope into data or an `ApiError` carrying status, code and `Retry-After`. `getValidated` covers routes outside the spec with zod | [`client.ts:88`](src/lib/api/client.ts#L88), [`client.ts:107`](src/lib/api/client.ts#L107) |
| Show the API | A per-tab toggle that badges every card with the endpoints behind it (Coingecko, GeckoTerminal, Jupiter, Solana, Offerbook or Underwriter), opens a sources sheet, and counts calls. Card sources come from the API's provenance where it sends one | [`XrayToggle.tsx:39`](src/components/layout/XrayToggle.tsx#L39), [`xray.tsx:157`](src/lib/xray.tsx#L157), [`xraySources.ts:22`](src/lib/xraySources.ts#L22) |
| Browser-verified rating | Reads the rating PDA from devnet with `@solana/kit` and runs nine checks without trusting the API: owner, discriminator, PDA, credential, schema, nonce, not expired, signer authorized, decoded | [`sas.ts:56`](src/lib/sas.ts#L56), [`BrowserVerified.tsx:23`](src/components/offer/BrowserVerified.tsx#L23) |
| Wallet sign-in | Wallet Standard discovery, `standard:connect` then `solana:signIn` on mainnet, nonce and verify against the API. The JWT lives in memory only: a reload signs out and no script can read it from storage | [`connect.ts:124`](src/lib/wallet/connect.ts#L124), [`session.ts:3`](src/lib/wallet/session.ts#L3), [`WalletControl.tsx:164`](src/components/layout/WalletControl.tsx#L164) |
| Alerts | Fetches link status, starts a Telegram link and opens it only if it is an `https://t.me` URL, toggles offer alerts, unlinks | [`alerts.ts:83-98`](src/lib/api/alerts.ts#L83-L98), [`alerts.tsx:107`](src/routes/alerts.tsx#L107) |
| Case files | Loads `/backtest/cases` and names each token | [`cases.ts:66`](src/lib/api/cases.ts#L66), [`CaseCard.tsx:24`](src/components/cases/CaseCard.tsx#L24) |
| Loans like this one | Base rate from resolved loans: same mint when 30+ match, else the same cohort, else all token loans; LTV within 10 points and the same term bucket; Wilson 95% interval | [`similar.ts:54`](src/lib/api/similar.ts#L54), [`SimilarLoans.tsx:69`](src/components/offer/SimilarLoans.tsx#L69) |
| Freshness and replay chip | `replay` when the API reports `fixtureMode`, `stale` when a live API's last Offerbook sync is older than 30 min, never replay for a live API | [`freshness.ts:14`](src/lib/api/freshness.ts#L14), [`ReplayChip.tsx:5`](src/components/layout/ReplayChip.tsx#L5) |
| Retry on `MODEL_WARMING` | Queries retry up to 4 times on that code, waiting the API's `Retry-After` (2 to 60 s); a site-wide notice counts down to the next retry | [`retry.ts:10`](src/lib/api/retry.ts#L10), [`root-provider.tsx:15`](src/integrations/tanstack-query/root-provider.tsx#L15), [`WarmingNotice.tsx:6`](src/components/layout/WarmingNotice.tsx#L6) |
| Headline PD | One default probability everywhere: calibrated when the API has it, else the raw model value; expected loss under 0.01% says so | [`pd.ts:4`](src/lib/pd.ts#L4) |
| Blinks | Action client and our own Blink preview at `/blink/$offerId` (dial.to, the public viewer, is paused) | [`blink.ts`](src/lib/blink.ts), [`blink.$offerId.tsx`](src/routes/blink.$offerId.tsx), [`ShareBlink.tsx`](src/components/offer/ShareBlink.tsx) |

## Design system

v3, documented in [CLAUDE.md](CLAUDE.md#design-system-v3): every section is a `Panel` ([`Panel.tsx:27`](src/components/layout/Panel.tsx#L27)) in white, tint or dark tones inside a 1,080 px column, one ink colour with four text steps, pill buttons, Geist type, and motion presets in [`motion.ts`](src/lib/motion.ts). Light is the default; the theme changes only through the footer toggle. Aave and Phantom were style references only; none of their logos, art or copy is used.

## Screenshots

Captured in [design-src/screens/v3](design-src/screens/v3):

| Desktop (1440) | Mobile (390 x 844) |
|---|---|
| [Home, fold](design-src/screens/v3/home-1440-fold.png) · [Home, full](design-src/screens/v3/home-1440-full.png) | [Home](design-src/screens/v3/mobile-home.png) · [Home with Show the API](design-src/screens/v3/mobile-home-api.png) |
| [Book](design-src/screens/v3/book-1440-full.png) | [Book](design-src/screens/v3/mobile-book.png) |
| [Offer](design-src/screens/v3/offer-1440.png) | [Offer](design-src/screens/v3/mobile-offer.png) · [Offer with Show the API](design-src/screens/v3/mobile-offer-api.png) |
| [Collateral](design-src/screens/v3/collateral-1440.png) | [Collateral](design-src/screens/v3/mobile-collateral.png) |
| [Cases](design-src/screens/v3/cases-1440.png) | [Cases](design-src/screens/v3/mobile-cases.png) |
| [Wallet](design-src/screens/v3/wallet-1440.png) (1200 wide) | [Wallet](design-src/screens/v3/mobile-wallet.png) |
| [Method](design-src/screens/v3/method-1440.png) | [Alerts](design-src/screens/v3/mobile-alerts.png) |
| [Dark home](design-src/screens/v3/dark-home-1440.png) · [Dark offer](design-src/screens/v3/dark-offer-1440.png) | |

![Home](design-src/screens/v3/home-1440-fold.png)

## Security

- **Headers.** Production builds set CSP, `X-Frame-Options: DENY`, `nosniff` and `strict-origin-when-cross-origin` as Nitro `routeRules` ([`vite.config.ts:22-45`](vite.config.ts#L22-L45)). The CSP sets `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'` and a `connect-src` limited to the site, the API and the devnet RPC. It has no `script-src` yet, because the theme bootstrap and router state are inline and nonces are not wired. Captured from the local preview:

  ```
  content-security-policy: frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'; connect-src 'self' http://localhost:3700 https://api.devnet.solana.com
  x-frame-options: DENY
  ```

- **Session.** The JWT is held in memory only ([`session.ts:5`](src/lib/wallet/session.ts#L5)) and sent as a bearer header to the alerts routes. The wallet must be on mainnet, and the sign-in message names the API's `SIWS_DOMAIN`.
- **External links** open with `rel="noopener noreferrer"` ([`ExtLink.tsx:6`](src/components/ui/ExtLink.tsx#L6)). API-supplied URLs pass allow-lists first: `safeExplorerUrl`, `safeOfferbookUrl` ([`solana.ts:28`](src/lib/solana.ts#L28), [`:44`](src/lib/solana.ts#L44)) and `safeTelegramUrl` ([`alerts.ts:98`](src/lib/api/alerts.ts#L98)).
- **No secrets.** Every env var is public; API keys live only in the backend.

## Accessibility

- Skip to content link in the root layout ([`__root.tsx:70`](src/routes/__root.tsx#L70)).
- Motion follows the user's reduced-motion setting through `MotionConfig reducedMotion="user"` ([`MotionProvider.tsx:5`](src/components/motion/MotionProvider.tsx#L5)); the airbrush shader shows a static frame and pauses off screen.
- The Show the API toggle exposes its state with `aria-pressed` ([`XrayToggle.tsx:96`](src/components/layout/XrayToggle.tsx#L96)); the book's result count is an `aria-live` region ([`book.tsx:415`](src/routes/book.tsx#L415)).
- Search opens with Cmd or Ctrl+K.

## Checks

```sh
bunx tsc --noEmit        # exit 0
bun run lint             # ESLint, no findings
VITE_API_URL=http://localhost:3700 VITE_SITE_URL=http://localhost:3201 bun run build   # built in 1m 7s
```

Run on 2026-12-14. There are no web unit tests yet: `vitest` is installed but `bun test` finds zero test files. Behaviour is covered by the API's 629 tests and by manual passes recorded in the screenshots above.

After backend changes, regenerate the API types:

```sh
bunx openapi-typescript ../backend/openapi.json -o src/lib/api/schema.d.ts
```
