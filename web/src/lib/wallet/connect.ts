import { getWallets } from '@wallet-standard/app'
import { z } from 'zod'
import type { Wallet, WalletAccount } from '@wallet-standard/base'
import { apiBase } from '@/lib/api/client'
import { isPubkey } from '@/lib/solana'

let active: Wallet | null = null

/** Error whose message is safe to show to the user as is. */
export class WalletError extends Error {}

interface SignInInput {
  domain?: string
  address?: string
  statement?: string
  nonce?: string
  issuedAt?: string
  expirationTime?: string
  version?: string
  chainId?: string
}
interface SignInOutput {
  account: WalletAccount
  signedMessage: Uint8Array
  signature: Uint8Array
}
interface ConnectFeature {
  connect: () => Promise<{ accounts: ReadonlyArray<WalletAccount> }>
}
interface SignInFeature {
  signIn: (
    ...inputs: ReadonlyArray<SignInInput>
  ) => Promise<ReadonlyArray<SignInOutput>>
}
interface DisconnectFeature {
  disconnect: () => Promise<void>
}

const hasMethod = (f: unknown, name: string): boolean =>
  typeof f === 'object' &&
  f !== null &&
  typeof Reflect.get(f, name) === 'function'

const isConnect = (f: unknown): f is ConnectFeature => hasMethod(f, 'connect')
const isSignIn = (f: unknown): f is SignInFeature => hasMethod(f, 'signIn')
const isDisconnect = (f: unknown): f is DisconnectFeature =>
  hasMethod(f, 'disconnect')

/** Wallets that can connect and sign in with Solana. */
export function detectWallets(): Array<Wallet> {
  return getWallets()
    .get()
    .filter(
      (w) =>
        isConnect(w.features['standard:connect']) &&
        isSignIn(w.features['solana:signIn']),
    )
}

/** Wallets that are registered but lack Sign In With Solana. */
export const unsupportedWalletCount = (): number =>
  getWallets().get().length - detectWallets().length

export function onWalletsChange(cb: () => void): () => void {
  const w = getWallets()
  const offA = w.on('register', cb)
  const offB = w.on('unregister', cb)
  return () => {
    offA()
    offB()
  }
}

const b64 = (bytes: ArrayLike<number>): string =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))

const isRejection = (e: unknown): boolean => {
  if (typeof e !== 'object' || e === null) return false
  const code = 'code' in e ? e.code : undefined
  const msg = e instanceof Error ? e.message.toLowerCase() : ''
  return (
    code === 4001 ||
    msg.includes('reject') ||
    msg.includes('denied') ||
    msg.includes('cancel') ||
    msg.includes('declin')
  )
}

const nonceResponse = z.object({
  data: z.object({
    domain: z.string(),
    address: z.string(),
    statement: z.string(),
    nonce: z.string(),
    issuedAt: z.string(),
    expirationTime: z.string(),
    version: z.string(),
    chainId: z.string(),
  }),
})
const verifyResponse = z.object({
  data: z.object({ token: z.string().min(1), walletAddress: z.string() }),
})

async function post(path: string, body: unknown): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(new URL(path, `${apiBase}/`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch {
    throw new WalletError('Could not reach the Underwriter API.')
  }
  if (res.status === 429)
    throw new WalletError('Too many sign-in attempts. Try again in a minute.')
  if (!res.ok) throw new WalletError('Sign-in failed. Please try again.')
  return res.json().catch(() => null)
}

/** Connect, ask the API for a sign-in message, have the wallet sign it, and trade the signature for a token. */
export async function signInWith(
  wallet: Wallet,
): Promise<{ address: string; token: string }> {
  const connect = wallet.features['standard:connect']
  const sign = wallet.features['solana:signIn']
  if (!isConnect(connect) || !isSignIn(sign))
    throw new WalletError(
      `${wallet.name} does not support Sign In With Solana.`,
    )

  let account: WalletAccount | undefined
  try {
    const { accounts } = await connect.connect()
    account = accounts.at(0)
  } catch (e) {
    throw new WalletError(
      isRejection(e)
        ? 'You closed the connection request, so nothing was connected.'
        : `${wallet.name} could not connect.`,
    )
  }
  if (!account || !isPubkey(account.address))
    throw new WalletError(`${wallet.name} did not share an account.`)
  // The API signs messages for mainnet; a wallet pinned to another cluster would sign for the wrong chain
  if (account.chains.length > 0 && !account.chains.includes('solana:mainnet'))
    throw new WalletError(
      'Switch your wallet to Solana mainnet, then try again.',
    )

  const nonce = nonceResponse.safeParse(
    await post('/auth/nonce', { walletAddress: account.address }),
  )
  if (!nonce.success)
    throw new WalletError('The API sent an unexpected sign-in request.')

  let output: SignInOutput | undefined
  try {
    const outputs = await sign.signIn(nonce.data.data)
    output = outputs.at(0)
  } catch (e) {
    throw new WalletError(
      isRejection(e)
        ? 'You declined the sign-in, so nothing was signed.'
        : `${wallet.name} could not sign the message.`,
    )
  }
  if (!output) throw new WalletError(`${wallet.name} returned no signature.`)

  let verified: unknown
  try {
    verified = await post('/auth/verify', {
      input: nonce.data.data,
      output: {
        account: {
          address: output.account.address,
          publicKey: b64(output.account.publicKey),
        },
        signature: b64(output.signature),
        signedMessage: b64(output.signedMessage),
        signatureType: 'ed25519',
      },
    })
  } catch (e) {
    if (e instanceof WalletError && e.message.startsWith('Sign-in failed'))
      throw new WalletError(
        'The sign-in did not verify. It may have expired after 10 minutes, or the wallet was signing for another site. Try again.',
      )
    throw e
  }
  const ok = verifyResponse.safeParse(verified)
  if (!ok.success || !isPubkey(ok.data.data.walletAddress))
    throw new WalletError('The API sent an unexpected sign-in answer.')
  active = wallet
  return { address: ok.data.data.walletAddress, token: ok.data.data.token }
}

export async function disconnectWallet(): Promise<void> {
  const f = active?.features['standard:disconnect']
  active = null
  if (isDisconnect(f)) await f.disconnect().catch(() => undefined)
}
