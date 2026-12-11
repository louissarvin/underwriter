import { dateOnly } from '@/utils/format'

export interface HumanCheck {
  label: string
  ok: boolean
}

const all = (checks: Record<string, boolean>, keys: Array<string>) =>
  keys.every((k) => checks[k] === true)

/** Plain-language view of the on-chain checks. The schema check also needs a rating that decoded. */
export function humanChecks(
  checks: Record<string, boolean>,
  expiry: number | null,
  decoded: boolean,
): Array<HumanCheck> {
  const until = expiry
    ? ` until ${dateOnly(new Date(expiry * 1000).toISOString())}`
    : ''
  return [
    {
      label: 'Signed by Underwriter',
      ok: all(checks, ['credential', 'signerAuthorized']),
    },
    {
      label: 'Matches the rating schema',
      ok:
        decoded &&
        all(checks, ['owner', 'discriminator', 'pda', 'schema', 'nonce']),
    },
    {
      label: `Not expired${checks.notExpired === true ? until : ''}`,
      ok: checks.notExpired === true,
    },
  ]
}
