import type { BookData } from '@/lib/api/queries'

type Counts = BookData['counts']

export interface GateScope {
  counts: { clean: number; caution: number; block: number }
  /** Short scope text for the label. */
  scope: string
  /** True while no overlay has answered yet, so zeros would mean nothing. */
  pending: boolean
}

const MAX_UNKNOWN_SHARE = 0.2

/** Whole-book gate counts when most overlays are cached; otherwise the loaded page, labelled as such. */
export function gateScope(counts: Counts, rowsLoaded: number): GateScope {
  const b = counts.liveGatesBook
  if (b) {
    const total = b.clean + b.partial + b.caution + b.block + b.unknown
    if (total > 0 && b.unknown / total < MAX_UNKNOWN_SHARE)
      return {
        counts: b,
        scope: `of ${total.toLocaleString('en-US')} offers`,
        pending: false,
      }
  }
  const n = counts.liveGatesRows ?? rowsLoaded
  return {
    counts: counts.liveGates,
    scope: `of the ${n.toLocaleString('en-US')} shown`,
    pending:
      counts.liveGates.clean +
        counts.liveGates.caution +
        counts.liveGates.block ===
      0,
  }
}
