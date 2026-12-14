/**
 * Centralized configuration. Every env var is read here and validated at startup.
 * Secrets (Coingecko, Helius, Jupiter, attester key) live only in the backend env, never in the web bundle.
 */

const requiredEnvVars: string[] = ['DATABASE_URL', 'JWT_SECRET'];

for (const envVar of requiredEnvVars) {
  if (!process.env[envVar]) {
    console.error(`FATAL: Missing required environment variable: ${envVar}`);
    process.exit(1);
  }
}

const bool = (v: string | undefined): boolean => v === '1' || v === 'true';
const num = (v: string | undefined, fallback: number): number => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback);

// Set before poolPins.ts reads it: anonymous requests must never rewrite the attested pin file
if (!process.env.HISTORY_PIN_MODE) process.env.HISTORY_PIN_MODE = 'readonly';
export const HISTORY_PIN_MODE: 'write' | 'readonly' = process.env.HISTORY_PIN_MODE === 'write' ? 'write' : 'readonly';

// HS256 needs a 256 bit secret (OWASP JWT cheat sheet); refuse the .env.example placeholder in production
if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
  const secret = process.env.JWT_SECRET as string;
  if (secret.length < 32 || secret.startsWith('change-me')) {
    console.error('FATAL: JWT_SECRET must be at least 32 characters outside development (e.g. openssl rand -hex 32)');
    process.exit(1);
  }
}

// App. PORT is injected by Railway and wins over APP_PORT.
export const APP_PORT: number = Number(process.env.PORT || process.env.APP_PORT) || 3700;
// Unset NODE_ENV counts as production so error details are never exposed by accident
export const NODE_ENV: string = process.env.NODE_ENV || 'production';
export const IS_DEV: boolean = NODE_ENV === 'development';
export const IS_PROD: boolean = NODE_ENV === 'production';
export const IS_TEST: boolean = NODE_ENV === 'test';
export const CORS_ORIGIN: string = process.env.CORS_ORIGIN || '*';
export const LOG_LEVEL: string = process.env.LOG_LEVEL || (IS_TEST ? 'silent' : 'info');
// Comma separated CIDRs of the reverse proxy directly in front of us; empty trusts no proxy headers
export const TRUST_PROXY_CIDRS: string[] = (process.env.TRUST_PROXY_CIDRS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// Rate limit applied to every route without its own override (requests per minute per IP)
export const RATE_LIMIT_GLOBAL_MAX: number = Number(process.env.RATE_LIMIT_GLOBAL_MAX) || 120;

// Database
export const DATABASE_URL: string = process.env.DATABASE_URL as string;

// Auth (Sign In With Solana -> JWT)
export const JWT_SECRET: string = process.env.JWT_SECRET as string;
export const JWT_EXPIRES_IN: string = process.env.JWT_EXPIRES_IN || '24h';
export const JWT_ISSUER = 'underwriter-api';
export const JWT_AUDIENCE = 'underwriter-web';
export const SIWS_DOMAIN: string = process.env.SIWS_DOMAIN || 'localhost:3200';
// Public origin used in Blink metadata; falls back to the request host when unset
export const PUBLIC_BASE_URL: string = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');

/** Only absolute http(s) origins are accepted; anything else falls back, so a bad env cannot inject links. */
export const safeOrigin = (v: string | undefined, fallback: string): string => {
  try {
    const u = new URL(v ?? '');
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fallback;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return fallback;
  }
};
// Public web app origin, used for "View full analysis" links in Blinks
export const WEB_BASE_URL: string = safeOrigin(process.env.WEB_BASE_URL, 'http://localhost:3200');

// Coingecko (Analyst key for the hackathon, server side only)
export const COINGECKO_API_KEY: string = process.env.COINGECKO_API_KEY || '';
// Serve recorded Coingecko responses from fixtures/ instead of the live API (judges can run after keys expire)
export const FIXTURES: boolean = bool(process.env.FIXTURES);
// Stop batch jobs when remaining monthly credits fall below this
export const CREDIT_FLOOR: number = Number(process.env.CREDIT_FLOOR) || 25_000;
// Anonymous traffic stops at a higher floor so workers keep their reserve
export const ANON_CREDIT_FLOOR: number = Math.max(CREDIT_FLOOR, num(process.env.ANON_CREDIT_FLOOR, 2 * CREDIT_FLOOR));
// Estimated credits that HTTP requests may spend on uncached market data per hour, all callers combined
export const COLD_CREDITS_PER_HOUR: number = num(process.env.COLD_CREDITS_PER_HOUR, 1_200);
// Signed-in users may price mints outside the Offerbook set, up to this many per hour each
export const USER_COLD_MINTS_PER_HOUR: number = num(process.env.USER_COLD_MINTS_PER_HOUR, 10);

// Solana: Offerbook lives on mainnet only, reads are read-only
export const SOLANA_RPC_URL: string = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
// Optional: enables getProgramAccountsV2 (1 credit, changedSinceSlot) instead of plain gPA
export const HELIUS_API_KEY: string = process.env.HELIUS_API_KEY || '';

// Solana Attestation Service: writes go to devnet unless SAS_CLUSTER=mainnet
export const SAS_CLUSTER: 'devnet' | 'mainnet' = process.env.SAS_CLUSTER === 'mainnet' ? 'mainnet' : 'devnet';
export const SAS_RPC_URL: string =
  process.env.SAS_RPC_URL ||
  (SAS_CLUSTER === 'mainnet' ? 'https://api.mainnet-beta.solana.com' : 'https://api.devnet.solana.com');
// Credential authority pubkey; its secret stays offline so a leaked server key can be rotated out
export const SAS_CREDENTIAL_AUTHORITY: string =
  process.env.SAS_CREDENTIAL_AUTHORITY || (SAS_CLUSTER === 'devnet' ? 'DhSgXdcf5DtVVquuMPEZkXmDbfPUJfWckLQEHq9SkyTq' : '');
// Hot signer: JSON array of 64 secret key bytes, authorized on the credential, holds only enough SOL for attestations
export const ATTESTER_SIGNER_SECRET_KEY: string = process.env.ATTESTER_SIGNER_SECRET_KEY || '';
// v2 rating expiry set by the daily worker, in hours; clamped to the SAS publish bounds [2h, 14d]
export const RATING_V2_TTL_HOURS: number = Math.max(2, Math.min(336, Math.floor(num(process.env.RATING_V2_TTL_HOURS, 36))));
if (process.env.ATTESTER_SECRET_KEY) {
  console.warn('[config] ATTESTER_SECRET_KEY is set but unused: keep the credential authority key offline and remove it from env');
}

// Jupiter (keyless works at 0.5 RPS; a free key gives 1 RPS)
export const JUPITER_API_KEY: string = process.env.JUPITER_API_KEY || '';
// Longest a Jupiter call may wait for a rate slot before failing fast
export const JUPITER_MAX_QUEUE_MS: number = num(process.env.JUPITER_MAX_QUEUE_MS, 20_000);

// Telegram alerts (optional)
export const TELEGRAM_BOT_TOKEN: string = process.env.TELEGRAM_BOT_TOKEN || '';
// Replay hosts run no workers; this starts only the bot (linking and offer alerts), with no worker lease
export const TELEGRAM_STANDALONE: boolean = process.env.TELEGRAM_STANDALONE === '1';

// Workers can be disabled for one-off scripts and tests
export const WORKERS_ENABLED: boolean = process.env.WORKERS_ENABLED !== '0';

// Railway marks a deploy failed if the healthcheck is not 2xx within this many seconds (docs: default 300)
export const RAILWAY_HEALTHCHECK_TIMEOUT_SEC: number = num(process.env.RAILWAY_HEALTHCHECK_TIMEOUT_SEC, 300);
// /ready waits for the boot book warm-up at most this long, kept 60 s inside the Railway timeout
export const READY_WARM_DEADLINE_SEC: number = Math.max(0, Math.min(num(process.env.READY_WARM_DEADLINE_SEC, 240), RAILWAY_HEALTHCHECK_TIMEOUT_SEC - 60));
// Book keep-warm cadence in minutes; 0 disables it (the book then re-warms on demand, 25 mints per request)
export const BOOK_KEEP_WARM_MIN: number = Math.max(0, Math.min(59, Math.floor(num(process.env.BOOK_KEEP_WARM_MIN, 20))));

// Error Log
export const ERROR_LOG_MAX_RECORDS: number = 10000;
export const ERROR_LOG_CLEANUP_INTERVAL: string = '0 * * * *';

if (!COINGECKO_API_KEY && !FIXTURES) {
  console.warn('[config] COINGECKO_API_KEY is empty and FIXTURES is off: Coingecko calls will fail');
}

export default {
  APP_PORT,
  NODE_ENV,
  IS_DEV,
  IS_PROD,
  IS_TEST,
  CORS_ORIGIN,
  LOG_LEVEL,
  TRUST_PROXY_CIDRS,
  RATE_LIMIT_GLOBAL_MAX,
  DATABASE_URL,
  JWT_SECRET,
  JWT_EXPIRES_IN,
  JWT_ISSUER,
  JWT_AUDIENCE,
  SIWS_DOMAIN,
  PUBLIC_BASE_URL,
  WEB_BASE_URL,
  HISTORY_PIN_MODE,
  COINGECKO_API_KEY,
  FIXTURES,
  CREDIT_FLOOR,
  ANON_CREDIT_FLOOR,
  COLD_CREDITS_PER_HOUR,
  USER_COLD_MINTS_PER_HOUR,
  SOLANA_RPC_URL,
  HELIUS_API_KEY,
  SAS_CLUSTER,
  SAS_RPC_URL,
  SAS_CREDENTIAL_AUTHORITY,
  ATTESTER_SIGNER_SECRET_KEY,
  RATING_V2_TTL_HOURS,
  JUPITER_API_KEY,
  JUPITER_MAX_QUEUE_MS,
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_STANDALONE,
  WORKERS_ENABLED,
  RAILWAY_HEALTHCHECK_TIMEOUT_SEC,
  READY_WARM_DEADLINE_SEC,
  BOOK_KEEP_WARM_MIN,
  ERROR_LOG_MAX_RECORDS,
  ERROR_LOG_CLEANUP_INTERVAL,
};
