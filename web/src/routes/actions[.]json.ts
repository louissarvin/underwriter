import { createFileRoute } from '@tanstack/react-router'
import { apiBase } from '@/lib/api/client'

const MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,OPTIONS',
  'access-control-allow-headers':
    'Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids',
  'access-control-expose-headers': 'X-Action-Version, X-Blockchain-Ids',
  'x-action-version': '2.4',
  'x-blockchain-ids': MAINNET,
}

// Solana Actions discovery: /offer/* on this site maps to the API's read-only action
export const Route = createFileRoute('/actions.json')({
  server: {
    handlers: {
      GET: () =>
        Response.json(
          {
            rules: [
              {
                pathPattern: '/offer/*',
                apiPath: `${apiBase}/api/actions/offer/*`,
              },
            ],
          },
          { headers: { ...cors, 'cache-control': 'public, max-age=3600' } },
        ),
      OPTIONS: () => new Response(null, { status: 204, headers: cors }),
    },
  },
})
