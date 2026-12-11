/** Why a default is not a loss. Shown wherever a default probability is. */
export function PdNote({ className }: { className?: string }) {
  return (
    <p className={className ?? 't-meta text-ink-3'}>
      Most Offerbook defaults are borrowers who forget to repay while the
      collateral is still worth more than the loan, so a default usually is not
      a loss. Expected loss is what the lender stands to lose.
    </p>
  )
}
