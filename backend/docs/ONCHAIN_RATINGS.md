# On-chain ratings: verifying an Underwriter rating

Underwriter publishes the latest collateral rating for each mint as a Solana Attestation Service (SAS) attestation. Any program or client can find it from the mint alone and check it without trusting our API. Written 2026-12-08.

Tags: **[VERIFIED LIVE]** checked on devnet today. **[FROM SOURCE]** read from the SAS repo (`solana-foundation/solana-attestation-service`, `program/src`). **[DESIGN]** our choice.

## 1. TL;DR

- Cluster: **devnet** only for now. SAS program `22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG`, the same address on every cluster. [FROM SOURCE]
- Attestation PDA = `find_program_address(["attestation", credential, schema, mint], SAS)`. The nonce is the collateral mint. [DESIGN, VERIFIED LIVE]
- Valid means all of these hold: the account exists, its owner is SAS, `data[0] == 2`, `expiry` is set (not 0) and `expiry > now`, and its `signer` is still in the credential's `authorized_signers`. SAS reads `expiry = 0` as "never expires"; every v2 rating we publish carries an expiry, so treat 0 as invalid. [FROM SOURCE + DESIGN]
- Also cap the age: reject or flag a rating whose `asof_unix` is older than your own max age (we flag 48h as stale). Expiry alone can run up to 14 days. [DESIGN]
- Ratings expire `RATING_V2_TTL_HOURS` (default 36h) after `asof`, and the job refreshes them daily. A refresh never brings an existing expiry forward. If the job stops, consumers fail closed. Expiry is a per-attestation field, so one batch can carry a longer TTL (section 4). [DESIGN]
- A missing account means the rating was never issued or was revoked. Treat it as "no rating". [FROM SOURCE]
- Example: SOL rating [`5MCS8NomVrM2pcbEaWPbGBbhwUHJrj9VMHQgTDy4mSw8`](https://explorer.solana.com/address/5MCS8NomVrM2pcbEaWPbGBbhwUHJrj9VMHQgTDy4mSw8?cluster=devnet). [VERIFIED LIVE]
- REST mirror: `GET /attestations/rating/:mint` runs the same checks and returns `valid` plus a flag for each check.

## 2. Addresses (devnet)

| What | Address |
|---|---|
| Credential `underwriter` (trust anchor) | `3vifvM9pmhV8wFUvJC1g96DFeCTmUq4V3jRbXuRvsCcx` |
| Credential authority (offline key) | `DhSgXdcf5DtVVquuMPEZkXmDbfPUJfWckLQEHq9SkyTq` |
| Server signer (hot, rotatable) | `FQZwynQqt2P64VTkAk5AnAwNJdzwQ8GjFKxdCxRRZdA` |
| Schema `uw-collateral-rating-v2` (version 1) | `4Pie8dnkmDV9DuEALHpRisr9YFzN1hkEbde3Ln6bgVK8` |
| Schema `uw-collateral-rating-v1` (daily history, unchanged) | `B29GH3dMLpLLDVPJmrQXL87Ufjie71Lkr4B3j9wupC8y` |
| Schema `uw-model-prereg-v1` | `j3MQSyGp4yvg2F8XKx86dszJ6i6cgWnrKaGvSxQBf9s` |

Pin the credential **and** the schema. Anyone can create a credential and a schema with the same names, so the address you pin is the issuer you trust. [FROM SOURCE README]

## 3. Account layout

The Attestation account is written by `state/attestation.rs` `to_bytes`. [FROM SOURCE]

| Offset | Size | Field |
|---|---|---|
| 0 | 1 | discriminator: `0` Credential, `1` Schema, `2` Attestation |
| 1 | 32 | nonce (the collateral mint) |
| 33 | 32 | credential |
| 65 | 32 | schema |
| 97 | 4 | `L`, the data length (u32 LE) |
| 101 | L | data (below) |
| 101+L | 32 | signer (the key that created it) |
| 133+L | 8 | expiry (i64 unix seconds, 0 = never) |
| 141+L | 32 | token_account (all zero: not tokenized) |

The rating data uses little-endian fixed-width fields first, so a program reads them at constant offsets. [DESIGN, VERIFIED LIVE]

| Data offset | Type | Field | Unit |
|---|---|---|---|
| 0 | i64 | `asof_unix` | unix seconds when the rating was computed |
| 8 | u32 | `pd7_ppm` | 7-day default probability, parts per million |
| 12 | u32 | `max_ltv7_bps` | max LTV for 7 days; 0 means "do not lend" |
| 16 | u32 | `break_even_apy7_bps` | lender break-even APY; `4294967295` = none up to the model max |
| 20 | u32 | `pd30_ppm` | 30-day PD |
| 24 | u32 | `max_ltv30_bps` | |
| 28 | u32 | `break_even_apy30_bps` | same sentinel |
| 32 | u32 | `haircut_bps` | exit haircut applied to collateral |
| 36 | u32 | `ref_ltv_bps` | reference LTV that PD and break-even are priced at (5000 = 50%) |
| 40 | bool | `calibrated` | 1 if the live behaviour model is calibrated |
| 41 | VecU8 | `config_sha256` | u32 len (32) + sha256 of the canonical model config |
| 77 | VecU8 | `inputs_sha256` | u32 len (32) + sha256 of the sorted input provenance hashes |
| 113 | String | `model` | u32 len + UTF-8, e.g. `uw-v1.1` |

PD is in ppm because 7-day PDs are often below 1 bp. The account is 297 bytes. Rent is 0.00109 SOL on devnet and 0.00216 SOL on mainnet, and closing it refunds the rent.

## 4. Lifecycle

- **Refresh.** SAS has no update instruction, so a refresh sends `CloseAttestation` (7) and then `CreateAttestation` (6) for the same PDA in **one transaction**. This works because close zeroes the account's lamports and data, and create then takes the `CreateAccount` path for an account with zero lamports (`processor/close_attestation.rs`, `shared/pda_utils.rs`). [FROM SOURCE] On devnet, a single transaction carried instructions `[7, 6]`, the PDA verified valid afterwards with the new data, and a later close removed it ([refresh tx](https://explorer.solana.com/tx/5qU5d2ABBXUh8CQjzzmKyfbvbvkBZyryww937z4toi7y3JPvL7UR2eezniFwVq2U62GsDRC3bVZ4m2GpdSkNweJM?cluster=devnet), reproduce with `bun scripts/sas-refresh-test.ts`). [VERIFIED LIVE] Because the transaction is atomic, readers never see a gap, and if the create fails the old rating stays in place.
- **Batch TTL override (2026-12-08 batch).** `expiry` is set per attestation at create time, so the schema and older accounts are untouched. At 18:10Z on 2026-12-08, `bun scripts/ratings-once.ts --open-offers --ttl-hours=192` rated the 91 token collaterals of funded, open lender offers. `bun scripts/ratings-resign.ts --ttl-days=14` then re-signed them with the same `asof` and claim, after checking each stored payload against the live account, with no new market data. They expire 2026-12-22 about 18:07Z, after the hackathon results at 12:00Z, so they stay verifiable if the daily worker is not running. Code caps an override at 14 days. [DESIGN, VERIFIED LIVE]
- **Staleness.** Validity and freshness are separate. A rating stays `valid` until `expiry`, but readers should check `asof_unix`: the REST mirror returns `ratedAt`, `ageSec` and `stale` (older than 48h), and the Blink shows "stale, rated <date>". The daily worker re-signs each rating with a `RATING_V2_TTL_HOURS` expiry once its claim changes, but keeps a later existing expiry (capped at 14 days), so a short batch never undoes a long one. It rates the top 30 collaterals plus every open lender offer's collateral. [DESIGN]
- **Skip.** If the claim is unchanged (every field except `asof_unix`) and more than 24h of life remain, the job sends nothing.
- **Revoke.** We close the account. Consumers then find no account and treat it as no rating.
- **Key rotation.** `scripts/attester-signer-rotate.ts` removes the hot signer from the credential. Every rating it signed then fails `signerAuthorized` until the next refresh re-signs it. This check is stricter than the SAS README recipe, which does not check the signer.
- **History.** v1 (`uw-collateral-rating-v1`, nonce = sha256(`rating:model:mint:day`)) keeps one immutable attestation for each changed day. v2 holds only the current rating.

## 5. Verify from a Solana program (Rust)

This reads raw bytes, so it does not depend on a specific SAS client crate. It compiles with `solana-program = "2.2"` (resolved to 2.3.0, `cargo check` on 2026-12-08). In Anchor, pass `UncheckedAccount`s and call `.to_account_info()`.

```rust
use solana_program::{
    account_info::AccountInfo, clock::Clock, program_error::ProgramError, pubkey, pubkey::Pubkey, sysvar::Sysvar,
};

pub const SAS_PROGRAM_ID: Pubkey = pubkey!("22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG");
pub const UW_CREDENTIAL: Pubkey = pubkey!("3vifvM9pmhV8wFUvJC1g96DFeCTmUq4V3jRbXuRvsCcx");
pub const UW_RATING_V2: Pubkey = pubkey!("4Pie8dnkmDV9DuEALHpRisr9YFzN1hkEbde3Ln6bgVK8");

pub struct UwRating {
    pub asof: i64,
    pub pd7_ppm: u32,
    pub max_ltv7_bps: u32,
    pub break_even_apy7_bps: u32,
    pub pd30_ppm: u32,
    pub max_ltv30_bps: u32,
    pub break_even_apy30_bps: u32,
    pub haircut_bps: u32,
    pub ref_ltv_bps: u32,
}

fn u32_at(d: &[u8], o: usize) -> u32 {
    u32::from_le_bytes(d[o..o + 4].try_into().unwrap())
}
fn i64_at(d: &[u8], o: usize) -> i64 {
    i64::from_le_bytes(d[o..o + 8].try_into().unwrap())
}

/// Underwriter v2 rating for `mint`. Errors if missing, forged, expired or signed by a rotated-out key.
pub fn read_uw_rating(att: &AccountInfo, cred: &AccountInfo, mint: &Pubkey) -> Result<UwRating, ProgramError> {
    let bad = ProgramError::InvalidAccountData;
    let (expected, _) = Pubkey::find_program_address(
        &[b"attestation", UW_CREDENTIAL.as_ref(), UW_RATING_V2.as_ref(), mint.as_ref()],
        &SAS_PROGRAM_ID,
    );
    if *att.key != expected || *att.owner != SAS_PROGRAM_ID || *cred.key != UW_CREDENTIAL || *cred.owner != SAS_PROGRAM_ID {
        return Err(bad);
    }

    // Attestation: [0]=2 | nonce 32 | credential 32 | schema 32 | len u32 | data | signer 32 | expiry i64 | token 32
    let a = att.try_borrow_data()?;
    if a.len() < 101 || a[0] != 2 {
        return Err(bad);
    }
    let end = 101 + u32_at(&a, 97) as usize;
    if end < 101 + 41 || a.len() < end + 72 {
        return Err(bad);
    }
    let signer = &a[end..end + 32];
    let expiry = i64_at(&a, end + 32);
    // 0 means "never" in SAS; Underwriter v2 ratings always expire, so 0 is rejected
    if expiry == 0 || expiry <= Clock::get()?.unix_timestamp {
        return Err(bad);
    }
    // Optional max age: also reject when now - asof (data offset 0) exceeds your limit

    // Credential: [0]=0 | authority 32 | name u32 + bytes | signers u32 + 32 * n
    let c = cred.try_borrow_data()?;
    if c.len() < 37 || c[0] != 0 {
        return Err(bad);
    }
    let names_end = 37 + u32_at(&c, 33) as usize;
    let n = c.get(names_end..names_end + 4).map(|b| u32::from_le_bytes(b.try_into().unwrap()) as usize).ok_or(ProgramError::InvalidAccountData)?;
    let signers = c.get(names_end + 4..names_end + 4 + 32 * n).ok_or(ProgramError::InvalidAccountData)?;
    if !signers.chunks_exact(32).any(|s| s == signer) {
        return Err(bad);
    }

    let d = &a[101..end];
    Ok(UwRating {
        asof: i64_at(d, 0),
        pd7_ppm: u32_at(d, 8),
        max_ltv7_bps: u32_at(d, 12),
        break_even_apy7_bps: u32_at(d, 16),
        pd30_ppm: u32_at(d, 20),
        max_ltv30_bps: u32_at(d, 24),
        break_even_apy30_bps: u32_at(d, 28),
        haircut_bps: u32_at(d, 32),
        ref_ltv_bps: u32_at(d, 36),
    })
}
```

The checks map to Sealevel attack classes: the PDA re-derivation covers account data matching and PDA sharing; the owner check is the owner check; `data[0] == 2` stops type cosplay, since credentials, schemas and attestations share an owner; `Clock::get()` is used rather than a passed-in sysvar account; a closed account fails the owner check, so a revoked rating is rejected. Use the rating in your own policy, for example reject when `max_ltv7_bps` is below your loan's LTV.

## 6. Verify from a client (TypeScript)

`@solana/attestation` 2.1.0 with `@solana/kit` 8.

```ts
import { address, createSolanaRpc, fetchEncodedAccount, type Address } from '@solana/kit';
import {
  SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS,
  decodeAttestation,
  deserializeAttestationData,
  fetchCredential,
  fetchSchema,
  findAttestationPda,
} from '@solana/attestation';

const CREDENTIAL = address('3vifvM9pmhV8wFUvJC1g96DFeCTmUq4V3jRbXuRvsCcx');
const SCHEMA = address('4Pie8dnkmDV9DuEALHpRisr9YFzN1hkEbde3Ln6bgVK8');
// Any devnet RPC works; a Helius devnet URL (https://devnet.helius-rpc.com/?api-key=...) avoids public rate limits
const rpc = createSolanaRpc('https://api.devnet.solana.com');

export async function readUwRating(mint: Address) {
  const [pda] = await findAttestationPda({ credential: CREDENTIAL, schema: SCHEMA, nonce: mint });
  const acc = await fetchEncodedAccount(rpc, pda);
  if (!acc.exists) return null; // never issued, or revoked
  // The decoder does not check the discriminator, so check it here
  if (acc.programAddress !== SOLANA_ATTESTATION_SERVICE_PROGRAM_ADDRESS || acc.data[0] !== 2) throw new Error('not an attestation');
  const att = decodeAttestation(acc).data;
  if (att.credential !== CREDENTIAL || att.schema !== SCHEMA || att.nonce !== mint) throw new Error('wrong issuer');
  // 0 means "never" in SAS; Underwriter v2 ratings always expire, so 0 is rejected
  if (att.expiry === 0n || att.expiry <= BigInt(Math.floor(Date.now() / 1000))) throw new Error('expired or no expiry');
  const cred = await fetchCredential(rpc, CREDENTIAL);
  if (!cred.data.authorizedSigners.includes(att.signer)) throw new Error('signer rotated out');
  const schema = await fetchSchema(rpc, SCHEMA);
  const rating = deserializeAttestationData<Record<string, unknown>>(schema.data, att.data);
  // Optional max age on top of expiry, e.g. 48h
  if (Date.now() / 1000 - Number(rating.asof_unix) > 48 * 3600) throw new Error('rating too old');
  return rating;
}
```

## 7. REST mirror

`GET /attestations/rating/:mint` derives the PDA, reads the chain, and returns:

```json
{ "valid": true,
  "checks": { "owner": true, "discriminator": true, "pda": true, "credential": true, "schema": true,
              "nonce": true, "notExpired": true, "signerAuthorized": true },
  "trusted": { "credential": "3vif...", "schema": "4Pie...", "authority": "DhSg..." },
  "rating": { "asof_unix": 1796742583, "pd7_ppm": 12309, "max_ltv7_bps": 7823, "break_even_apy7": 0.0489, "...": "..." },
  "ratedAt": "2026-12-08T18:10:42.000Z", "ageSec": 3600, "stale": false,
  "expiry": 1796872183, "signer": "FQZw...", "explorer": "https://explorer.solana.com/address/...?cluster=devnet" }
```

`notExpired` is false when `expiry` is 0. It returns 404 when no account exists. The API is a convenience. The chain is the source of truth, and sections 5 and 6 need nothing from us.

## 8. Limits

- Devnet only. The devnet cluster can be reset, and its transaction-history retention is unverified.
- The live SAS binary predates program 2.0.0 (CHANGELOG: "Not yet deployed"); 2.0.0 only adds hardening. The offsets in section 3 were read back from the live SOL attestation `5MCS8NomVrM2pcbEaWPbGBbhwUHJrj9VMHQgTDy4mSw8` (297 bytes, L = 124) and match. [VERIFIED LIVE]
- A rating describes collateral risk at the reference LTV and terms. It is not a verdict on a particular loan.
