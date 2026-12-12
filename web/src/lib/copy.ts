/** Plain words for the API's haircut basis codes. */
export function haircutBasisText(basis: string): string {
  switch (basis) {
    case 'reserve-cpmm-estimate':
      return 'estimated from the pool reserves'
    case 'jupiter-no-rfq':
      return 'from Jupiter quotes without market-maker routes'
    case 'jupiter-all':
      return 'from Jupiter quotes across all routes'
    default:
      return basis.replaceAll('-', ' ')
  }
}
