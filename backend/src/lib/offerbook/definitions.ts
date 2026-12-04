/** What "active loans" counts on each endpoint; the three differ on purpose and each response carries its own line. */
export const ACTIVE_LOAN_DEFINITIONS = {
  stats: 'outcomes.active: loans still Active on chain and not past maturity, any collateral (tokens and NFTs). Overdue unclaimed loans are counted separately in outcomes.overdueUnclaimed.',
  reconcile: 'active: every loan still Active on chain, overdue or not (outcome active plus overdue_unclaimed), any collateral; the Offerbook API counts the same way.',
  watch: 'activeLoans: every loan still Active on chain, overdue or not, with token collateral only; NFT-collateral loans are not priced by the loan watch.',
} as const;
