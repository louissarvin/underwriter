const NA = 'n/a'

/** Fractions in, "12.9%" out. Null means unknown, never zero. */
export const pct = (
  v: number | null | undefined,
  digits = 1,
  signed = false,
): string => {
  if (v == null || !Number.isFinite(v)) return NA
  const s = (v * 100).toFixed(digits)
  return `${signed && v > 0 ? '+' : ''}${s.replace('-', '−')}%`
}

/** APY values past 1000% read better as a multiple. */
export const apyText = (v: number | null | undefined): string => {
  if (v == null || !Number.isFinite(v)) return NA
  return v >= 10
    ? `${Math.round(v * 100).toLocaleString('en-US')}%`
    : pct(v, v >= 1 ? 0 : 1)
}

export const usd = (v: number | null | undefined, compact = false): string => {
  if (v == null || !Number.isFinite(v)) return NA
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    notation: compact ? 'compact' : 'standard',
    maximumFractionDigits: compact || Math.abs(v) >= 1000 ? 0 : 2,
  }).format(v)
}

export const int = (v: number): string =>
  new Intl.NumberFormat('en-US').format(v)

export const ci = (lo: number, hi: number): string =>
  `[${pct(lo, 1)}, ${pct(hi, 1)}]`

export const dateTime = (iso: string | null | undefined): string => {
  if (!iso) return NA
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return NA
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  }).format(d)
}

export const dateOnly = (iso: string | null | undefined): string => {
  if (!iso) return NA
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return NA
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(d)
}

export const age = (sec: number | null | undefined): string => {
  if (sec == null) return NA
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} min`
  if (sec < 172_800) return `${Math.round(sec / 3600)} h`
  return `${Math.round(sec / 86_400)} d`
}

export const edgeText = (v: number | null | undefined): string => {
  if (v == null || !Number.isFinite(v)) return NA
  return `${v > 0 ? '+' : ''}${apyText(v)}`
}

/** "Dec 8, 16:47 UTC", 24 hour clock. */
export const utcStamp = (iso: string | null | undefined): string => {
  if (!iso) return NA
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return NA
  return `${new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  }).format(d)} UTC`
}

/** Token price: two decimals from $1, four significant digits below. */
export const price = (v: number | null | undefined): string => {
  if (v == null || !Number.isFinite(v)) return NA
  if (v >= 1000) return usd(v)
  if (v >= 1) return `$${v.toFixed(2)}`
  return `$${Number(v.toPrecision(4)).toString()}`
}

/** Compact dollars with two decimals, for values that sit close together ($2.49M, $1.98M). */
export const usdCompact = (v: number | null | undefined): string => {
  if (v == null || !Number.isFinite(v)) return NA
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    notation: 'compact',
    maximumFractionDigits: 2,
  }).format(v)
}

/** API definition strings start with their field name ("activeLoans: ..."); drop it. */
export const withoutFieldName = (s: string): string =>
  s.replace(/^[\w.]+:\s*/, '')
