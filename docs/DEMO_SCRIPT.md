# Underwriter: manual test and demo video (3:00)

**What runs where.** Underwriter reads Solana mainnet (Offerbook loan and offer accounts) read-only, and publishes its ratings and its backtest pre-registration on Solana devnet. Nothing in the app moves funds: wallet sign-in is one signed message, never a transaction, and the Blink only links out. The API runs in one of two modes. **Replay** (`FIXTURES=1`, the default) serves a recorded Offerbook snapshot from Dec 8, 16:47 UTC with recorded Coingecko answers, needs no keys, and shows an amber "Replay of the Dec 8, 16:47 UTC snapshot" chip. **Live** (`FIXTURES=0`) reads mainnet and calls Coingecko with a key, so every book and offer number moves.

**The product in one paragraph.** Jupiter Offerbook is a peer-to-peer lending market with fixed rates, fixed terms and no price liquidations. If the borrower does not repay, the lender keeps the collateral at whatever it is worth by then, so the lender's whole risk is the decision at origin: which LTV and which rate to accept. Underwriter prices every open offer for that decision (default probability, expected loss, max LTV, break-even APY) from Coingecko onchain data, shows the base rate of past loans like it, tests the model against every resolved Offerbook loan, and writes its ratings to Solana so anyone can check them without trusting us.

| What | Where |
|---|---|
| Web app | Hosted: https://underwriter-web.vercel.app (replay of the Dec 8 snapshot). Local production build: http://localhost:3201 |
| API | Hosted: https://underwriter-api.vercel.app (replay; scales to zero after 5 idle minutes, so open it once before recording). Local: http://localhost:3700, Swagger UI at `/docs` |
| SAS credential `underwriter` (devnet) | `3vifvM9pmhV8wFUvJC1g96DFeCTmUq4V3jRbXuRvsCcx` |
| Credential authority (offline key) | `DhSgXdcf5DtVVquuMPEZkXmDbfPUJfWckLQEHq9SkyTq` |
| Rating schema `uw-collateral-rating-v2` | `4Pie8dnkmDV9DuEALHpRisr9YFzN1hkEbde3Ln6bgVK8` |
| Pre-registration schema `uw-model-prereg-v1` | `j3MQSyGp4yvg2F8XKx86dszJ6i6cgWnrKaGvSxQBf9s` |
| Example rating PDA (SOL) | [`5MCS8NomVrM2pcbEaWPbGBbhwUHJrj9VMHQgTDy4mSw8`](https://explorer.solana.com/address/5MCS8NomVrM2pcbEaWPbGBbhwUHJrj9VMHQgTDy4mSw8?cluster=devnet) |
| SAS program | `22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG` |
| Offerbook program (mainnet) | `offerbkFMvVfpQhL8ZQ5iromnjct5rz3r52B9ewu3ie` |

Specs behind these: [`backend/docs/ONCHAIN_RATINGS.md`](../backend/docs/ONCHAIN_RATINGS.md) and [`backend/docs/VERIFY_PREREG.md`](../backend/docs/VERIFY_PREREG.md).

# Part 1. Test it by hand

| Role | Needs | What to try |
|---|---|---|
| Visitor | A browser, no wallet | `/`, `/book`, `/offer/<id>`, `/collateral/<mint>`, `/cases`, `/method`, `/attestations`, the **Show the API** switch |
| Lender | Phantom, Solflare or Backpack (Wallet Standard with `solana:signIn`) | **Connect** (one signed message, never a transaction), **My loans** at `/wallet`, `/alerts` Telegram link. Alerts need `TELEGRAM_BOT_TOKEN` on the server |
| Verifier | A terminal and this repo, no keys | `cd backend && bun run verify:prereg`, a devnet `getAccountInfo` on a rating PDA, the `/backtest/cases` hash check |
| Blink user | Any Blink client | **Share as Blink**, **Preview the Blink** (`/blink/<offer id>`), `/actions.json` |

Values below were read from the local replay preview (http://localhost:3201 against the API on :3700, `FIXTURES=1`) on 2026-12-14. In replay they are fixed. Values marked *(moves)* change in live mode, so read them from your screen.

## No wallet: check real data (2 minutes)

1. Open `/`. The hero reads "Price the risk before you lend." with "Past loans called generous earned 30.8% and underpriced ones −25.3%. Exploratory."
   See: the "Verdicts on the book" card: 663 priced offers, Over limit 118, Generous 544, Fair 1, Underpriced 0 *(moves)*. Footer attribution "Data provided by Coingecko · On-chain data provided by GeckoTerminal".
2. Click **Open the book** (`/book`).
   See: the sort reads "Expected profit, high to low". The line "Showing 50 of 545 generous, fair and underpriced offers, largest expected profit first. 663 priced of 826 open." *(moves)*. The warning "118 offers lend more than the collateral can cover at expiry. They are hidden below." with a **Show them** button *(moves)*. Each row has a **Live gate** chip (Clean, Caution, Block, Partial) and a filter for it.
3. Open the SOL offer `FMLW3VSKLiKTUQK6KBQRtntgxKZaKobuZB7k82YnrnKd` (replay; in live mode pick any SOL offer from the book).
   See: "$3K for 7 days", verdict **Generous**, Offered APY 42%, Break-even APY 8.2%, Default prob. 2.69%, Expected loss 0.08%, Max LTV 78%, Offer LTV 77%.
4. Scroll to **Loans like this one**.
   See: "Of 195 past loans like this (same token, LTV 67% to 87%, 3 to 7 days), 7 defaulted: 3.6% (95% 1.7% to 7.2%)." and "This offer pays more than 97% of similar loans, where the median offered APY was 14.0%." *(moves with the offer)*.
5. Scroll to **Price check**.
   See: "Do independent sources agree on the price?" with Jupiter $59.78, Top verified pool $59.52, "Within 5%", "Largest gap 0.45%" *(moves)*. In replay the Coingecko aggregated row says "Not in the recorded data", because none was recorded at the snapshot time. In live mode it shows a price.
6. Scroll to **On-chain rating**.
   See: "Valid", "devnet", PD 7 day 1.23%, Max LTV 7 day 78.6%, then the block "Verified by your browser on Solana devnet" with "All checks pass" and eight checks (owned by the SAS program, is an attestation account, issued under the Underwriter credential, uses the v2 rating schema, belongs to this collateral mint, signer is authorized, not expired, rating fields decoded). This check runs in your browser, not on our server. The age and "Stale" tag move as days pass; the ratings expire Dec 22, 06:10 PM UTC.
7. Click **Sources (23)** near the bottom.
   See: which provider fed what, and the note "Underwriter model estimate, not a Coingecko field, not financial advice".
8. Turn on **Show the API** (bottom right).
   See: every data card gets an "API ×N" badge (the top card shows "API ×15"). Click it: a panel "SOL rate card, 15 calls feed this card" lists each endpoint, labelled Coingecko, GeckoTerminal, Jupiter or Underwriter. The counter beside the switch reads "4,420 recorded Coingecko answers" in replay *(moves)*, or "N Coingecko calls today" in live mode.
9. Click **All SOL loans and offers** (`/collateral/So11111111111111111111111111111111111111112`).
   See: under **Market**, "Verified pool liquidity $23M" and, under Top pools, "Reported $5B, 3 pools excluded" *(moves)*: spoofed pools that report liquidity they do not hold are screened out. **Loan history**: 706 loans, 60 of 700 resolved defaulted, 8.6% *(moves)*.
10. Open `/cases`.
    See: "What the model said before loans failed." Called underpriced at origin −25.3% (963 loans, 77 defaults), called generous +30.8% (3,737 loans, 131 defaults), the "Exploratory" tag, and "sha256 ee41…cd54", "Back-test hash 26dc…4223", "Verified".
11. Open `/method`.
    See: "Pre-registered Dec 8, 06:14 AM UTC", "Report generated Dec 8, 06:17 AM UTC", "Results attested Dec 8, 06:18 AM UTC". H1 to H5: only H4 reads **Holds**, the other four **Not supported**. Under **Coingecko usage**, one row per endpoint with its count. In live mode a line reads "N credits left of M this month. Uncached lookups pause below F."
12. Open `/attestations`.
    See: 91 Ratings attested, devnet, 3 of 3 Checks passed, the schema, credential, authority and signer addresses read live from the chain, and the same browser check block.

## Connect a wallet (2 minutes)

Needs Phantom, Solflare or Backpack in the browser. These steps were not run in the automated check (no wallet in a headless browser); the labels come from the running app and `web/src/components/layout/WalletControl.tsx`.

1. Click **Connect** in the nav.
   See: "Connect a wallet. You sign one message to prove the address is yours. No transaction, no funds." Without a wallet it says "No Solana wallet found in this browser. Install Phantom, Solflare or Backpack, then reload."
2. Pick your wallet and approve the sign-in message (Sign In With Solana: domain, nonce, expiry). There is no transaction to approve.
3. Open the account menu, click **My loans**.
   See: `/wallet?address=<your address>` with "Active loans" (owed, collateral value, health, default probability, live gate) and "Loan history". With no Offerbook history the tables are empty. To see a full page without a wallet, use **Try a lender from the book** on `/wallet` (in replay: 53 loans as lender, one active $COLLAT loan at 1.91x health).
4. Open **Alerts** (`/alerts`).
   See: a **Telegram** card. With `TELEGRAM_BOT_TOKEN` set: **Connect Telegram**, then **Open Telegram** ("This link works once and expires in 10 minutes"), press Start in the chat, and the card shows **Linked**. Without the token: an "Unavailable" tag and "Telegram alerts are not set up on this server yet, so there is nothing to link."
5. **Disconnect** from the same menu. The session JWT lives in memory only, so a reload also signs you out.

## Verify it yourself from a terminal (2 minutes)

No database, API or keys. Uses `SAS_RPC_URL` if set, else public devnet. The public endpoint rate limits; on a 429, set `SAS_RPC_URL` to your own devnet RPC. Only the RPC host is printed.

**Pre-registration order.**

```sh
cd backend
bun install
bun run verify:prereg
```

Captured on 2026-12-14 (excerpt):

```
RPC host: api.devnet.solana.com  credential: 3vifvM9pmhV8wFUvJC1g96DFeCTmUq4V3jRbXuRvsCcx  schema: j3MQSyGp4yvg2F8XKx86dszJ6i6cgWnrKaGvSxQBf9s

VERSION   CHECK                              RESULT  DETAIL
uw-v1     config hash recomputed             PASS    6233811c9ecb... vs plan 6233811c9ecb...
uw-v1     pinned code files                  PASS    13 files match under reports/code-v1
uw-v1     pre creation tx                    PASS    fvhes9mi9mtUmokkhmTHCho7pyis6YLr7LpeTkpeR96PquPUZny7N36QAhYQ9nZKP9eyTzQjGPXEYuxNjaEvNiS at 2026-12-08T05:52:51.000Z
uw-v1     pre < report generatedAt           PASS    2026-12-08T05:52:51.000Z < 2026-12-08T05:56:52.041Z
uw-v1     report generatedAt < post          PASS    2026-12-08T05:56:52.041Z < 2026-12-08T05:57:09.000Z
uw-v1.1   pre < report generatedAt           PASS    2026-12-08T06:14:40.000Z < 2026-12-08T06:17:57.749Z
uw-v1.1   report generatedAt < post          PASS    2026-12-08T06:17:57.749Z < 2026-12-08T06:18:05.000Z
both      v1.1 registered after v1 results   INFO    v1 post 2026-12-08T05:57:09.000Z, v1.1 pre 2026-12-08T06:14:40.000Z (disclosed rerun)

PASS: every check passed
```

**Read a rating account yourself.**

```sh
curl -s https://api.devnet.solana.com -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"getAccountInfo","params":["5MCS8NomVrM2pcbEaWPbGBbhwUHJrj9VMHQgTDy4mSw8",{"encoding":"base64"}]}'
```

Captured: `"owner":"22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG"` (the SAS program), `"space":297`, and data starting `Ag...` (first byte `2`, the attestation discriminator). Field offsets are in `ONCHAIN_RATINGS.md`.

**Case files bind to the attested backtest.**

```sh
curl -s http://localhost:3700/backtest/cases | jq '.data.source | {sha256, backtest: .backtestReport}'
shasum -a 256 backend/reports/lender-returns.json backend/reports/backtest-692b9df2.json
```

Captured: the API reports `sha256` `ee4153d1640f550245f08864ee05d05f090a7c5e4d9e3dc08b90a00a92e3cd54` and backtest report `26dc78a580e3a9007bae9565d10f57652ba1fdc4619687ef2590237cd3424223` with `verified: true`; `shasum` prints the same two hashes, and `26dc78a5...` is the `results_sha256` attested on devnet for v1.1.

## Run it locally

One command, replay mode, no keys:

```sh
JWT_SECRET=$(openssl rand -hex 32) docker compose up --build
```

That gives Postgres and the API on http://localhost:3700 (Swagger at `/docs`). Then the web app:

```sh
cd web && bun install && bun dev      # http://localhost:3200
```

- **Live mode:** add `FIXTURES=0 COINGECKO_API_KEY=...` to the compose command (optionally `HELIUS_API_KEY`, `JUPITER_API_KEY`). The full boot warm-up takes about 9 minutes with keyless Jupiter and about 4.5 minutes with `JUPITER_API_KEY`. `/ready` turns 200 at its 240 s deadline even if warm-up is still running, so check `data.warmup.state` is `done` before testing (`disabled` in replay).
- **Previewing on another port:** the API only allows `CORS_ORIGIN` (default `http://localhost:3200`) and checks sign-in against `SIWS_DOMAIN` (default `localhost:3200`). For the 3201 production preview set `CORS_ORIGIN=http://localhost:3201 SIWS_DOMAIN=localhost:3201`.
- **Production web build:** `VITE_API_URL=http://localhost:3700 VITE_SITE_URL=http://localhost:3201 bun run build`, then `PORT=3201 node .output/server/index.mjs`.
- **Telegram alerts:** set `TELEGRAM_BOT_TOKEN` in your shell before `docker compose up` (compose passes it through), or run the backend from `backend/.env` with the token set. Without it, `/alerts` says alerts are unavailable.

# Part 2. The demo video (3:00 max)

## What the hackathon asks for

From the Long Tail rules and the Trading & Financial Markets listing:

- A demo video of **up to 3 minutes**, on YouTube, Loom or X, viewable by anyone with the link.
- Judged on five criteria: **Usefulness**, **Coingecko data at work**, **Execution**, **Solana integration**, **Design and demo** ("a clear 3-minute story").
- The Trading track lens: **"Are the numbers right, and is the risk handled?"**
- No slides, mock-ups or concept video in place of a working build.

Our own recommendations, not rules: record at 1440x900, speak in your own voice, show your face at the start and end, and keep it under 3:00 with a few seconds spare.

**The one complete moment.** A lender opens a real offer, sees its default risk, expected loss and the base rate of loans like it, checks the rating on Solana from the browser, and sees every Coingecko call behind the numbers.

## Links you need

Open these as tabs, left to right, before recording.

| Tab | URL | Used at |
|---|---|---|
| 1 Home | `https://underwriter-web.vercel.app/` | 0:15, 2:52 |
| 2 Book | `https://underwriter-web.vercel.app/book` | 0:27 |
| 3 Offer | `https://underwriter-web.vercel.app/offer/<offer id>` | 0:45, 1:20, 1:50 |
| 4 Collateral | `https://underwriter-web.vercel.app/collateral/So11111111111111111111111111111111111111112` | 1:35 |
| 5 Case files | `https://underwriter-web.vercel.app/cases` | 2:10 |
| 6 Method | `https://underwriter-web.vercel.app/method` | 2:25 |
| 7 Alerts | `https://underwriter-web.vercel.app/alerts` | 2:40 |

`<offer id>`: pick a SOL offer from the book with a clean live gate and a Generous verdict on the day. In replay use `FMLW3VSKLiKTUQK6KBQRtntgxKZaKobuZB7k82YnrnKd`.

## What the tour covers

| Feature | Where | Why it matters |
|---|---|---|
| Problem framing | FACE, `/` hero | Usefulness: a lender's risk sits in one decision |
| Scored book, over limit warning | `/book` | Usefulness and risk handled |
| Default probability with expected loss | `/offer` | The numbers, stated honestly |
| Loans like this one | `/offer` | A base rate from real resolved loans |
| Price check and Sources | `/offer` | Are the numbers right |
| Show the API | any page | Coingecko data at work, call by call |
| Spoofed pool screen | `/collateral/<SOL>` | Coingecko data used with care |
| Browser-verified rating, Blink | `/offer` | Solana integration |
| Case files | `/cases` | Track record, labelled exploratory |
| Pre-registration and H1 to H5 | `/method` | Honesty: only H4 held |
| Wallet sign-in, My loans, Alerts | nav menu, `/alerts` | Solana wallets, a reason to come back |

## Shots

| Shot | What is on screen |
|---|---|
| FACE | You on camera, nothing else |
| SCREEN + BUBBLE | The browser, with your camera in a small corner bubble |
| SCREEN | The browser only, voice over |

## Before you hit record

- [ ] Browser window 1440x900, zoom 100%, light theme, bookmarks bar hidden.
- [ ] Hosted API awake: open https://underwriter-web.vercel.app and click through Book, the demo offer, Collateral and Case files once (it scales to zero after 5 idle minutes). The amber replay chip stays in frame; say once that it is a replay of the Dec 8 mainnet snapshot.
- [ ] **Show the API** is off at the start.
- [ ] Wallet extension installed and unlocked, already approved for the site once so the prompt is quick.
- [ ] Telegram: if `TELEGRAM_BOT_TOKEN` is not set on the server, skip the alerts beat and end the wallet segment on **My loans**.
- [ ] Reload every tab just before recording so the numbers are fresh, then read values off the screen, not from this script.
- [ ] Check credits on `/method` (Coingecko usage): above the floor shown there.
- [ ] Waits are cuts. Never film a spinner; cut to the loaded page.
- [ ] Nothing private on screen: no `.env`, no dashboard, no RPC URL with a key, no email.

## Recorded screen clips

Recorded on 2026-12-14 from the hosted app (https://underwriter-web.vercel.app, replay of the Dec 8 snapshot), 1440x810 at 30 fps, no browser chrome, loading frames trimmed. They are local files in `demo-recordings/trimmed/` (gitignored), ready to cut under your voice over. `underwriter-broll-all.mp4` is every clip in order; `underwriter-broll-script-order.mp4` follows the script below, so cut each segment down to its time.

| Clip | Length | What it shows | Use in segment |
|---|---|---|---|
| `01_home_book_offer.mp4` | 0:50 | Hero and its three cards, Open the book, the table sorted by expected profit with live gates, then the SOL offer address typed into Rate an offer and its rate card | 0:15 Home, 0:27 Book, 0:45 Offer |
| `02_show_api.mp4` | 0:28 | Show the API on, the rate card's calls panel (GeckoTerminal, Jupiter, Underwriter; the hosted badge reads 16, of which 15 are fetched), then Loans like this one, the clean live gate and the price check | 1:20 Offer |
| `03_onchain_rating.mp4` | 0:29 | The on-chain rating with all eight browser checks passing, then View on Solana Explorer: the SAS attestation account, its credential, schema, signer and four successful devnet transactions | 1:50 Offer |
| `04_prereg_tx.mp4` | 0:48 | Method: pre-registered 06:14, report 06:17, results attested 06:18 with the hashes, then the devnet transaction on Explorer (Success, Finalized, Create Attestation, program logs) | 2:25 Method |
| `05_collateral.mp4` | 0:23 | SOL as collateral: price chart, open offers, loan history, market, price check, break-even grid | 1:35 Collateral |
| `06_case_files.mp4` | 0:32 | Case files: underpriced against generous returns, the largest losses, one defaulted loan opened | 2:10 Case files |
| `07_wallet_check.mp4` | 0:26 | Check a wallet: a real lender address typed in, active loans with health, default probability and live gate, then loan history | 2:40 (when Telegram is not set) |
| `08_returns.mp4` | 0:18 | Lender returns: realized APY against break-even, by verdict, by term and by cohort | 0:15 Home (track record) or 2:25 Method |
| `09_book_beats.mp4` | 0:18 | The book's sort "Expected profit, high to low", two live gate chips hovered, the over-limit line | 0:27 Book |
| `10_price_sources.mp4` | 0:21 | Price check (Jupiter and the top verified pool, largest gap), then **Sources** opened: every input with its fetch time and sha256 | 0:45 Offer |
| `11_collateral_pools.mp4` | 0:16 | Market: verified pool liquidity, Top pools, "Reported $5B, 3 pools excluded" | 1:35 Collateral |
| `12_share_blink.mp4` | 0:10 | **Share as Blink** clicked, "Link copied" (the offer link, which `actions.json` turns into a Blink), then the **Preview the Blink** button | 1:50 Offer |
| `13_method_hypotheses.mp4` | 0:16 | Pre-registration, then H1 to H5 with H4 **Holds** and the rest Not supported | 2:25 Method |
| `14_alerts.mp4` | 0:13 | Alerts: "Connect a wallet to set up alerts", one message and no transaction, pointing at Connect | 2:40 Alerts |
| `15_wallet_signin.mp4` | 0:28 | Connect, Phantom, the Sign In request (Cancel or Confirm), signed in with the menu (My loans, Alerts, Disconnect), then My loans and a lender's active loans and history. Recorded by hand in Chrome with Phantom on mainnet | 2:40 Alerts |
| `16_verify_prereg.mp4` | 0:13 | `bun run verify:prereg` against Solana devnet: 22 PASS, 0 FAIL, "PASS: every check passed". Replayed from a real run on 2026-12-15 with its real timing | 2:25 Method ("anyone can check that with one command") |
| `17_blink_preview.mp4` | 0:29 | Offer page, **Preview the Blink**, then the Blink card rendered from the Action: icon, host, title, description, the three buttons and the Action URL | 1:50 Offer |
| `18_telegram_alerts.mp4` | 0:58 | Sign in, Alerts, **Connect Telegram**, the bot chat in Telegram with **Start**, the bot's reply "Linked wallet ... to this chat", then the Alerts card turning **Linked** by itself with the default alert on. The web part uses a recording-only "Demo wallet" (a fresh keypair that signs the real sign-in message); the Telegram part is the real @UnderwriterAlertsBot | 2:40 Alerts |

Every beat below now has footage. Only the two FACE shots (0:00 and 2:52) are yours to film. To re-take the wallet clip: macOS **Cmd+Shift+5**, Record Selected Portion over the Chrome page, then Connect, Phantom, sign, My loans, Alerts. Phantom must be on mainnet: with Testnet Mode on it refuses the mainnet sign-in and the app shows "Phantom could not sign the message". dial.to is paused by its owner, so the Blink beat uses clips 12 and 17.

## The script

Values in [brackets] are read from the screen on the day.

### 0:00 to 0:15. FACE

"Jupiter Offerbook lets you lend USDC against almost any Solana token. There are no liquidations. If the borrower doesn't pay you back, you keep the collateral, whatever it's worth by then. So your whole risk is one call, made at the start."

### 0:15 to 0:27. SCREEN + BUBBLE. Tab 1 Home

1. Do: land on the hero, then let the "Verdicts on the book" card sit.
   You'll see: "Price the risk before you lend.", Over limit [118] of [663] priced offers.

"Underwriter prices that call for every open offer. Right now [118] offers lend more than their collateral can cover at expiry."

### 0:27 to 0:45. SCREEN. Tab 2 Book

1. Do: point at the sort, "Expected profit, high to low".
2. Do: hover one row's **Live gate** chip.
3. Do: scroll to the over limit line.
   You'll see: "[118] offers lend more than the collateral can cover at expiry. They are hidden below."

"The book is sorted by what a lender actually stands to earn above break-even. Each offer gets a live check on liquidity and holders. The ones that lend too much are pulled out, not buried."

### 0:45 to 1:20. SCREEN + BUBBLE. Tab 3 Offer

1. Do: rest on the top card.
   You'll see: [SOL], [$3K for 7 days], **Generous**, Offered APY [42%], Break-even APY [8.2%], Default prob. [2.69%], Expected loss [0.08%].
2. Do: scroll to **Loans like this one**.
   You'll see: "Of [195] past loans like this ... [7] defaulted: [3.6%]".
3. Do: scroll to **Price check**, then open **Sources**.
   You'll see: Jupiter and the top verified pool side by side, "Within 5%", largest gap [0.45%]. In replay the Coingecko aggregated price reads "Not in the recorded data"; live, it is the third source.

"Here's one offer. It pays [42] percent, and it needs [8.2] to break even. The chance of default is [2.7] percent, but most defaults are people who forget to repay, so the expected loss is just [0.08]. Of [195] past loans like this one, [7] defaulted. And Jupiter and the top verified pool agree within half a percent."

### 1:20 to 1:35. SCREEN. Tab 3 Offer

1. Do: turn on **Show the API**.
2. Do: click the "API ×[N]" badge on the top card.
   You'll see: "[N] calls feed this card", with GeckoTerminal and Jupiter endpoints listed, and the counter "[N] recorded Coingecko answers" (live: "Coingecko calls today").

"Every card shows the calls behind it: Coingecko onchain prices, pools, holders and token info, plus Jupiter quotes."

### 1:35 to 1:50. SCREEN. Tab 4 Collateral

1. Do: scroll to **Market**, then Top pools.
   You'll see: "Verified pool liquidity [$23M]" and "Reported [$5B], [3] pools excluded".

"Some Solana pools claim liquidity they don't have. Pools that report more than fifty times their daily volume are dropped. Here that's [three] pools and about [five] billion dollars that isn't real."

### 1:50 to 2:10. SCREEN + BUBBLE. Tab 3 Offer

1. Do: turn **Show the API** off, scroll to **On-chain rating**.
   You'll see: "Verified by your browser on Solana devnet", "All checks pass", eight green checks.
2. Do: scroll up, click **Share as Blink**.
   You'll see: "Link copied".

"The rating lives on Solana. Your browser reads it from devnet and checks it itself: right program, right issuer, right schema, signer still authorized, not expired. And any offer can be shared as a Blink. It's read only. We never touch funds."

### 2:10 to 2:25. SCREEN. Tab 5 Case files

1. Do: rest on the two numbers, keep "Exploratory" in frame.
   You'll see: "Called underpriced at origin −25.3%", "Called generous at origin +30.8%".

"Did it work on past loans? Loans it called generous earned thirty-one percent a year. Underpriced ones lost twenty-five, though that range is wide. That's after the fact, so we label it exploratory."

### 2:25 to 2:40. SCREEN + BUBBLE. Tab 6 Method

1. Do: show the pre-registration timeline, then scroll to H1 to H5.
   You'll see: "Pre-registered Dec 8, 06:14 AM UTC", "Results attested Dec 8, 06:18 AM UTC", H4 **Holds**, the rest **Not supported**.

"The real test we wrote to Solana before running it. Five hypotheses. One held: our default odds are better calibrated than a plain volatility model. The other four didn't. Anyone can check that with one command."

### 2:40 to 2:52. SCREEN. Tab 7 Alerts

1. Do: click **Connect**, pick the wallet, approve the one message.
2. Do: open the menu, click **My loans**, then **Alerts**.
   You'll see: your loans, then the Telegram card with **Connect Telegram**.

"Lenders sign in with one message, no transaction, see their own loans, and get a Telegram ping when one gets close to default."

The bot is live as @UnderwriterAlertsBot on the hosted API (standalone mode, `TELEGRAM_STANDALONE=1`). If it is ever down, stop at **My loans** and drop the last half of the line.

### 2:52 to 3:00. FACE

"Underwriter. Know the risk before you lend. The code is open and the claims are on chain."

### Timing

| Segment | Start | End | Length |
|---|---|---|---|
| FACE: the problem | 0:00 | 0:15 | 15 s |
| Home | 0:15 | 0:27 | 12 s |
| Book | 0:27 | 0:45 | 18 s |
| Offer: risk, base rate, price check | 0:45 | 1:20 | 35 s |
| Show the API | 1:20 | 1:35 | 15 s |
| Collateral: spoofed pools | 1:35 | 1:50 | 15 s |
| Browser-verified rating, Blink | 1:50 | 2:10 | 20 s |
| Case files | 2:10 | 2:25 | 15 s |
| Method | 2:25 | 2:40 | 15 s |
| Wallet, My loans, Alerts | 2:40 | 2:52 | 12 s |
| FACE: close | 2:52 | 3:00 | 8 s |
| **Total** | | | **180 s** |

## What each shot shows the judges

| Criterion | Where in the video |
|---|---|
| Usefulness | 0:00 problem, 0:15 home, 0:27 book sorted by expected profit, 2:40 alerts |
| Coingecko data at work | 0:45 price check and Sources, 1:20 Show the API, 1:35 spoofed pool screen |
| Execution | The whole tour runs on the working app, 0:15 to 2:52 |
| Solana integration | 0:27 Offerbook decoded from mainnet, 1:50 browser-verified devnet rating and Blink, 2:25 pre-registration on devnet, 2:40 wallet sign-in |
| Design and demo | One story from problem to proof in 3:00 |
| Trading lens: are the numbers right, is the risk handled? | 0:27 over limit pulled out, 0:45 expected loss and base rate, 0:45 price check, 2:10 case files, 2:25 only H4 held |

## If something goes wrong

| Problem | What to do |
|---|---|
| Numbers differ from this script | Say what the screen says. This script's values are from the Dec 8 replay |
| An offer page shows "model warming" or a 503 | The model is building after a restart; it answers `503 MODEL_WARMING` with `Retry-After: 30` and the web retries. Wait, then cut |
| Book still pricing, gates unknown | Warm-up is not done. Check `/ready` until `warmup.state` is `done` (about 9 min keyless, 4.5 min with a Jupiter key) |
| Browser rating check fails or is slow | Public devnet RPC rate limits (429). Reload, or build the web with `VITE_SOLANA_RPC_URL` set to your own devnet RPC |
| `verify:prereg` gets a 429 | Set `SAS_RPC_URL` to your own devnet RPC |
| Coingecko calls stop, cards show "Market data budget exhausted" | The credit floor tripped. Check `/method`; record in replay if needed and say so |
| Connect says "Your wallet does not support Sign In With Solana" | Use Phantom, Solflare or Backpack |
| Sign-in fails on a preview port | `SIWS_DOMAIN` and `CORS_ORIGIN` must match the web origin |
| Alerts card says "Unavailable" | `TELEGRAM_BOT_TOKEN` is not set on the server. Skip the alerts beat |
| No public Blink viewer | dial.to shows "This Deployment is paused by the owner" and blinks.xyz is a parked domain (checked 2026-12-15) | Use **Preview the Blink** on the offer page: it renders the card from the same Action GET and POST |

# Part 3. The Superteam Earn submission

Deadline **2026-12-15 23:59 UTC**. Winners announced **2026-12-22**. Match these to the form fields by meaning; the form's exact labels may differ.

| Field | What to paste |
|---|---|
| Project name | Underwriter |
| Short description | Credit risk for Jupiter Offerbook loans. Offerbook has no liquidations, so a lender's whole risk is the decision at origin. Underwriter prices every open offer (default probability, expected loss, max LTV, break-even APY) from Coingecko onchain data, shows the base rate of similar past loans, and writes its ratings to Solana so anyone can verify them. |
| Track | Trading & Financial Markets |
| Live app | `https://underwriter-web.vercel.app` |
| GitHub repo (public) | https://github.com/louissarvin/underwriter |
| Demo video (up to 3 min) | https://youtu.be/QnJVC9S8ba4 (2:58, YouTube, unlisted) |

README sections the rules ask for (all in the root [README](../README.md)):

- Setup steps and `.env.example` (`backend/.env.example`, `web/.env.example`)
- How Coingecko API is used
- How Solana is used
- 2 to 4 screenshots or GIFs
- What was built from Dec 1 ("Built during the hackathon")
- Attribution wherever Coingecko data is shown ("Data provided by Coingecko", "On-chain data provided by GeckoTerminal")

### Pre-submit checklist

- [ ] No keys committed: `git ls-files | grep -i env` lists only `.env.example` files, and `git grep -n -i -E "api[_-]?key|secret|token"` shows only variable names and empty values.
- [ ] `backend/.env.example` is present and has no real values.
- [ ] Coingecko attribution visible on every page that shows its data (footer, and next to the Market, Price check and Sources cards).
- [ ] Computed numbers say they are Underwriter estimates, not Coingecko fields (the app labels this on each card).
- [ ] Hosted app loads in a private window, no wallet needed for the visitor path.
- [ ] Video link opens logged out and is 3:00 or less.
- [ ] One project, one track: submitted to Trading & Financial Markets only.
