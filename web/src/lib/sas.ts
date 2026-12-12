import { env } from '@/env'

// Pinned issuer (docs/ONCHAIN_RATINGS.md). Anyone can mint look-alike credentials, so the address is the trust anchor.
const SAS_PROGRAM = '22zoJMtdu4tQc2PzL74ZUT7FrwgB1Udec8DdW4yw4BdG'
const CREDENTIAL = '3vifvM9pmhV8wFUvJC1g96DFeCTmUq4V3jRbXuRvsCcx'
const SCHEMA_V2 = '4Pie8dnkmDV9DuEALHpRisr9YFzN1hkEbde3Ln6bgVK8'

export interface BrowserRating {
  asofUnix: number
  pd7Ppm: number
  maxLtv7Bps: number
  breakEven7Bps: number | null
  pd30Ppm: number
  maxLtv30Bps: number
  breakEven30Bps: number | null
  haircutBps: number
  refLtvBps: number
  calibrated: boolean
  model: string
}

export type BrowserChecks = Record<
  | 'owner'
  | 'discriminator'
  | 'pda'
  | 'credential'
  | 'schema'
  | 'nonce'
  | 'notExpired'
  | 'signerAuthorized'
  | 'decoded',
  boolean
>

export type BrowserResult =
  | { status: 'missing'; address: string }
  | {
      status: 'read'
      address: string
      valid: boolean
      checks: BrowserChecks
      expiry: number | null
      signer: string | null
      rating: BrowserRating | null
    }

const NO_BREAK_EVEN = 4_294_967_295

const fromBase64 = (b64: string): Uint8Array =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

const same = (a: ArrayLike<number>, b: ArrayLike<number>) =>
  a.length === b.length && Array.from(a).every((v, i) => v === b[i])

/** Reads the v2 rating PDA over devnet RPC and runs the documented checks. Throws when the RPC is unreachable. */
export async function readRatingFromChain(
  mint: string,
): Promise<BrowserResult> {
  // Kit is loaded on demand so it stays out of the main bundle
  const {
    address,
    createSolanaRpc,
    getAddressDecoder,
    getAddressEncoder,
    getProgramDerivedAddress,
  } = await import('@solana/kit')
  const enc = getAddressEncoder()
  const credential = address(CREDENTIAL)
  const schema = address(SCHEMA_V2)
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(SAS_PROGRAM),
    seeds: [
      new TextEncoder().encode('attestation'),
      enc.encode(credential),
      enc.encode(schema),
      enc.encode(address(mint)),
    ],
  })
  const rpc = createSolanaRpc(env.VITE_SOLANA_RPC_URL)
  const { value } = await rpc
    .getMultipleAccounts([pda, credential], { encoding: 'base64' })
    .send()
  const [att, cred] = value
  if (!att) return { status: 'missing', address: pda }

  const data = fromBase64(att.data[0])
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const checks: BrowserChecks = {
    owner: att.owner === SAS_PROGRAM,
    discriminator: data[0] === 2,
    pda: true,
    credential: false,
    schema: false,
    nonce: false,
    notExpired: false,
    signerAuthorized: false,
    decoded: false,
  }
  let expiry: number | null = null
  let signer: string | null = null
  let rating: BrowserRating | null = null

  // Attestation: [0]=2 | nonce 32 | credential 32 | schema 32 | len u32 | data | signer 32 | expiry i64 | token 32
  if (data.length >= 101) {
    checks.nonce = same(data.subarray(1, 33), enc.encode(address(mint)))
    checks.credential = same(data.subarray(33, 65), enc.encode(credential))
    checks.schema = same(data.subarray(65, 97), enc.encode(schema))
    const len = view.getUint32(97, true)
    const end = 101 + len
    if (data.length >= end + 72) {
      const signerBytes = data.subarray(end, end + 32)
      signer = getAddressDecoder().decode(signerBytes)
      const exp = Number(view.getBigInt64(end + 32, true))
      expiry = exp === 0 ? null : exp
      // Expiry 0 means never; v2 ratings always carry an expiry, so treat 0 as invalid
      checks.notExpired = exp !== 0 && exp > Date.now() / 1000

      // Credential: [0]=0 | authority 32 | name u32+bytes | signers u32 + 32*n
      if (cred && cred.owner === SAS_PROGRAM) {
        const c = fromBase64(cred.data[0])
        const cv = new DataView(c.buffer, c.byteOffset, c.byteLength)
        if (c.length >= 37 && c[0] === 0) {
          const namesEnd = 37 + cv.getUint32(33, true)
          if (c.length >= namesEnd + 4) {
            const n = cv.getUint32(namesEnd, true)
            const start = namesEnd + 4
            if (c.length >= start + 32 * n)
              for (let i = 0; i < n; i++)
                if (
                  same(
                    c.subarray(start + 32 * i, start + 32 * (i + 1)),
                    signerBytes,
                  )
                )
                  checks.signerAuthorized = true
          }
        }
      }

      // Rating data: fixed-width fields first (docs/ONCHAIN_RATINGS.md section 3)
      if (len >= 113 + 4) {
        const d = new DataView(data.buffer, data.byteOffset + 101, len)
        const strLen = d.getUint32(113, true)
        if (len >= 117 + strLen) {
          const be = (o: number) => {
            const v = d.getUint32(o, true)
            return v === NO_BREAK_EVEN ? null : v
          }
          rating = {
            asofUnix: Number(d.getBigInt64(0, true)),
            pd7Ppm: d.getUint32(8, true),
            maxLtv7Bps: d.getUint32(12, true),
            breakEven7Bps: be(16),
            pd30Ppm: d.getUint32(20, true),
            maxLtv30Bps: d.getUint32(24, true),
            breakEven30Bps: be(28),
            haircutBps: d.getUint32(32, true),
            refLtvBps: d.getUint32(36, true),
            calibrated: d.getUint8(40) === 1,
            model: new TextDecoder().decode(
              new Uint8Array(data.buffer, data.byteOffset + 101 + 117, strLen),
            ),
          }
          checks.decoded = true
        }
      }
    }
  }
  const valid = Object.values(checks).every(Boolean)
  return { status: 'read', address: pda, valid, checks, expiry, signer, rating }
}
