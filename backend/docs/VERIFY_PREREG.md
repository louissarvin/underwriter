# Verifying the pre-registration

The backtest was registered on Solana devnet before it ran. A "pre" attestation fixed the model config and the evaluation plan, the final backtest ran, then a "post" attestation fixed the sha256 of the results file. You can check all of it with a devnet RPC and this repository. You need no database, API or keys.

## One command

```sh
cd backend
bun install
bun run verify:prereg
```

It uses `SAS_RPC_URL` from your shell, or the public devnet endpoint if none is set. The public endpoint is rate limited, so if it answers 429, use a Helius devnet URL (`https://devnet.helius-rpc.com/?api-key=<your key>`). Bun also reads `backend/.env` if one exists. Only the RPC host is printed, never the URL.

The script prints one row per check and ends with `PASS` or `FAIL`. Its exit code is non-zero on any failure.

## What it checks

For each version (v1 and v1.1):

1. **Config hash.** It recomputes `configHash()` from that version's `config.ts` and compares the result with `configSha256` in the plan. For v1 it uses the archived copy in `reports/code-v1/`.
2. **Pinned code.** It hashes every file listed in the plan's `codeSha256`: v1 against `reports/code-v1/`, v1.1 against the live `src/`.
3. **Report binding.** It confirms the final report names the plan hash and config hash, and that its mode is `final`.
4. **Attestations.** It derives the prereg attestation PDA from the public credential authority and the nonce `sha256("prereg:<phase>:<config sha256>")`, reads it, and checks that `eval_plan_sha256` matches the plan file, that `results_sha256` is empty for pre and equals the report file's sha256 for post, and that the credential belongs to authority `DhSgXdcf5DtVVquuMPEZkXmDbfPUJfWckLQEHq9SkyTq`.
5. **Ordering.** It finds the creation transaction (the oldest successful signature on the PDA) and its block time, then asserts that the pre block time < the report's `generatedAt` < the post block time. If the pre account has any transaction after `generatedAt` (a close and recreate), the check fails.

The hard guarantee comes from block times. The plan hash was on chain before the run, and the results hash was on chain minutes after it. `generatedAt` is the report's own claim and sits between the two.

## Versions

- **v1 (`uw-v1`)** is the primary pre-registration.
- **v1.1 (`uw-v1.1`)** is a disclosed rerun, registered after the v1 results were known. H1 to H5 and their thresholds are unchanged. It pins the history pools and switches the rug draw to conditional scenarios, both for variance and reproducibility; the plan's `disclosure.v1_1` lists every change. Read v1 as the test and v1.1 as a follow-up.

## Known creation transactions (devnet)

Read via RPC on 2026-12-09 with `bun run verify:prereg`.

| Version | Phase | Attestation | Creation tx | Block time (UTC) |
|---|---|---|---|---|
| v1 | pre | [`8Gd97kpcU2hVYnfkbm9ATC9Qf2AsTXNg7c1bsZeY8EyT`](https://explorer.solana.com/address/8Gd97kpcU2hVYnfkbm9ATC9Qf2AsTXNg7c1bsZeY8EyT?cluster=devnet) | [`fvhes9mi...uxNjaEvNiS`](https://explorer.solana.com/tx/fvhes9mi9mtUmokkhmTHCho7pyis6YLr7LpeTkpeR96PquPUZny7N36QAhYQ9nZKP9eyTzQjGPXEYuxNjaEvNiS?cluster=devnet) | 2026-12-08 05:52:51 |
| v1 | results | report `generatedAt` | | 2026-12-08 05:56:52 |
| v1 | post | [`4Q6jHr4R7Q5MeXNdDu3WV4SLixCEdGkSdiA28StedwAJ`](https://explorer.solana.com/address/4Q6jHr4R7Q5MeXNdDu3WV4SLixCEdGkSdiA28StedwAJ?cluster=devnet) | [`4Pvjf1GP...hvLcbGrz`](https://explorer.solana.com/tx/4Pvjf1GPzsbKuuoHRCsATeRebLDpgnLzJ1AmBYkEUrLXGFXCWWSbL2dvTNKaJuCdp4zmnkC9ARTvzzhrrtcLbGrz?cluster=devnet) | 2026-12-08 05:57:09 |
| v1.1 | pre | [`FKFg8yhNtvgq7PaYaMHk5T9PXSRTcy5Lm8exepJepDbA`](https://explorer.solana.com/address/FKFg8yhNtvgq7PaYaMHk5T9PXSRTcy5Lm8exepJepDbA?cluster=devnet) | [`5kTpFHYc...Zanw5XEBZns`](https://explorer.solana.com/tx/5kTpFHYccad69LmBRBvphcj345eXBSvvieSXQekJaLwDYRXqHcR2qeE45wqsApNHWW68XtcdUPwg4Zanw5XEBZns?cluster=devnet) | 2026-12-08 06:14:40 |
| v1.1 | results | report `generatedAt` | | 2026-12-08 06:17:57 |
| v1.1 | post | [`E7591mvoLTUrg6eo71gprwocUkpgbNu55XFRv5dZjdUf`](https://explorer.solana.com/address/E7591mvoLTUrg6eo71gprwocUkpgbNu55XFRv5dZjdUf?cluster=devnet) | [`4oEtQaXx...ipdGs6Pv93`](https://explorer.solana.com/tx/4oEtQaXxsT2Vgdg76pLgUAWZeG93uxBfKUrrsjTeSQKos7SStAq8zggQVzmLMDkt5YdX51kMckEBDuipdGs6Pv93?cluster=devnet) | 2026-12-08 06:18:05 |

Hashes: v1 plan `a8cd51f0...`, results `73602e37...`; v1.1 plan `081b76e4...`, results `26dc78a5...`. The full values are in the attestations and in `reports/seed-records.json`.

## By hand

```sh
sha256sum reports/eval-plan.json reports/backtest-6233811c.json        # v1 plan, v1 results
sha256sum reports/eval-plan-v1.1.json reports/backtest-692b9df2.json   # v1.1 plan, v1.1 results
```

Compare the output with `eval_plan_sha256` and `results_sha256` on the attestation pages above (Explorer shows the account data), and compare the creation block times with `generatedAt` inside each report.

## Limits

- Devnet can be reset, and how long it keeps transaction history is unverified. The table above records what the RPC returned on 2026-12-09.
- Any signer authorized on the credential can close an attestation. Closing and recreating one would add a later transaction to the PDA, which the ordering check flags. The creation signatures above are published so a recreated account cannot pass as the original.
