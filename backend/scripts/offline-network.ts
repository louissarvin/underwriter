/**
 * Import first in offline report scripts: replaces fetch so no request leaves the machine (0 Coingecko credits).
 * Coingecko /key gets a synthetic quota so assertCreditFloor passes; every other request throws, so the read-through
 * cache serves its ApiCache row (stale rows included) or fails. The SDK captures fetch at construction, hence import order.
 */
export const offline = { keyChecks: 0, blocked: [] as string[] };

const KEY_PATH = '/api/v3/key';
const SYNTHETIC_QUOTA = 1_000_000_000;

process.env.COINGECKO_API_KEY = 'offline-no-network';

globalThis.fetch = (async (input: string | URL | Request): Promise<Response> => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.host === 'pro-api.coingecko.com' && url.pathname === KEY_PATH) {
    offline.keyChecks++;
    const body = {
      plan: 'offline-synthetic',
      rate_limit_request_per_minute: 0,
      monthly_call_credit: SYNTHETIC_QUOTA,
      current_total_monthly_calls: 0,
      current_remaining_monthly_calls: SYNTHETIC_QUOTA,
    };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  offline.blocked.push(`${url.host}${url.pathname}`);
  throw new Error(`offline: network request blocked (${url.host}${url.pathname})`);
}) as typeof fetch;
