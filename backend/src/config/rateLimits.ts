/** Per-route @fastify/rate-limit overrides (requests per minute per client IP). Longest matching prefix wins. */
const POLICY: Array<[prefix: string, max: number | false]> = [
  ['/health', false],
  ['/ready', false],
  ['/docs', false],
  // Actions routes rate limit themselves so a 429 is an ActionError with the Actions headers
  ['/actions.json', false],
  ['/api/actions', false],
  ['/offerbook', 60],
  ['/offer', 20],
  ['/attestations', 60],
  ['/backtest', 30],
  ['/rate/card', 10],
  ['/rate', 20],
  ['/book', 30],
  ['/book.csv', 10],
  ['/watch/subscribe', 10],
  ['/watch', 30],
  ['/auth', 20],
];

const SORTED = [...POLICY].sort((a, b) => b[0].length - a[0].length);

const matches = (url: string, prefix: string): boolean => url === prefix || url.startsWith(`${prefix}/`);

/** Rate limit config for a route URL, or undefined to fall back to the global limit. */
export const rateLimitFor = (url: string): { max: number; timeWindow: string } | false | undefined => {
  const hit = SORTED.find(([prefix]) => matches(url, prefix));
  if (!hit) return undefined;
  return hit[1] === false ? false : { max: hit[1], timeWindow: '1 minute' };
};
