import { pct } from '@/utils/format'

/** The one default probability shown everywhere: the calibrated value when the API has it, else the raw model value. */
export const headlinePd = (x: {
  pd?: number | null
  pdCalibrated?: number | null
}): number | null => x.pdCalibrated ?? x.pd ?? null

/** Expected loss is often a rounding error; say so instead of printing 0.00%. */
export const lossText = (v: number | null | undefined): string =>
  v == null ? 'n/a' : v > 0 && v < 0.0001 ? '<0.01%' : pct(v, 2)
