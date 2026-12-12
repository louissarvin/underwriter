import type { ApiSource } from '@/lib/xray'
import { uw, viaBook } from '@/lib/xray'

const offerbookLoans = (via: string): ApiSource => ({
  provider: 'Offerbook',
  endpoint: 'Offerbook loan accounts on Solana mainnet',
  note: `decoded by the API, via ${via}`,
})

const solanaRating = (via: string): ApiSource => ({
  provider: 'Solana',
  endpoint: 'Rating attestation account on devnet (RPC read)',
  note: `checked by the API, and again by your browser, via ${via}`,
})

const backtestPrices: ApiSource = {
  provider: 'GeckoTerminal',
  endpoint: '/onchain/networks/solana/pools/:address/ohlcv/:timeframe',
  note: 'pinned pool price history for the back-test, read when the report was built',
}

export const SRC = {
  book: [uw('GET /book/', 'scored offers, verdicts, live gate'), ...viaBook()],
  stats: [
    uw('GET /offerbook/stats', 'loan totals and default rate'),
    offerbookLoans('/offerbook/stats'),
    uw('GET /book/', 'offers scored'),
    uw('GET /attestations/', 'ratings attested'),
  ],
  returns: [
    uw('GET /backtest/lender-returns', 'exploratory report'),
    offerbookLoans('/backtest/lender-returns'),
    backtestPrices,
  ],
  cases: [
    uw('GET /backtest/cases', 'defaulted loans from the exploratory report'),
    offerbookLoans('/backtest/cases'),
    backtestPrices,
  ],
  attestations: [
    uw('GET /attestations/', 'published ratings'),
    solanaRating('/attestations/'),
  ],
  carousel: [
    uw('GET /book/', 'featured offer and gate counts'),
    uw('GET /offer/{offerId}', 'attestation part'),
    ...viaBook(),
    solanaRating('/offer/{offerId}'),
  ],
}

export const bookPanelSources = (route: string): Array<ApiSource> => [
  uw(route),
  ...viaBook(route),
]

export const walletSources = {
  active: [
    uw(
      'GET /watch/loans/{wallet}',
      'health and default probability per open loan',
    ),
    {
      provider: 'GeckoTerminal',
      endpoint: '/onchain/simple/networks/solana/token_price/:addresses',
      note: 'prices behind health, via /watch/loans',
    },
    offerbookLoans('/watch/loans'),
  ] satisfies Array<ApiSource>,
  history: [
    uw('GET /offerbook/loans/{wallet}', 'loan history'),
    offerbookLoans('/offerbook/loans'),
  ] satisfies Array<ApiSource>,
  health: [
    uw('GET /watch/summary', 'book-wide loan health'),
    offerbookLoans('/watch/summary'),
    {
      provider: 'GeckoTerminal',
      endpoint: '/onchain/simple/networks/solana/token_price/:addresses',
      note: 'prices behind health, via /watch/summary',
    },
  ] satisfies Array<ApiSource>,
}

export const methodSources: Record<
  'prereg' | 'reliability' | 'integrity' | 'priceAudit' | 'usage' | 'hurdle',
  Array<ApiSource>
> = {
  prereg: [
    uw('GET /backtest/prereg', 'attested hashes'),
    uw('GET /backtest/', 'back-test summary and hypotheses'),
    {
      provider: 'Solana',
      endpoint: 'Pre-registration attestations on devnet',
      note: 'linked on the card',
    },
  ] satisfies Array<ApiSource>,
  reliability: [uw('GET /backtest/reliability')],
  integrity: [
    uw('GET /offerbook/reconcile', 'our loan counts against Offerbook'),
    offerbookLoans('/offerbook/reconcile'),
  ],
  priceAudit: [
    uw(
      'GET /market/price-audit',
      'saved audit of Coingecko prices against pool prices',
    ),
    backtestPrices,
  ],
  usage: [
    uw('GET /market/coingecko-usage', 'call counts'),
    uw('GET /market/credits', 'credit balance'),
    {
      provider: 'Coingecko',
      endpoint: '/key',
      note: 'credit usage and the credit floor, via /market/credits',
    },
  ],
  hurdle: [
    uw('GET /market/hurdle', 'risk-free hurdle'),
    {
      provider: 'Jupiter',
      endpoint: 'api.jup.ag/lend/v1/earn/tokens',
      note: 'Jupiter Lend USDC earn rate, via /market/hurdle',
    },
  ] satisfies Array<ApiSource>,
}
