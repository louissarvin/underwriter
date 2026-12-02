import pino from 'pino';
import {
  ATTESTER_SIGNER_SECRET_KEY,
  COINGECKO_API_KEY,
  DATABASE_URL,
  HELIUS_API_KEY,
  JUPITER_API_KEY,
  JWT_SECRET,
  LOG_LEVEL,
  SAS_RPC_URL,
  SOLANA_RPC_URL,
  TELEGRAM_BOT_TOKEN,
} from '../config/main-config.ts';

const SECRET_PARAM = /([?&;](?:api[-_]?key|apikey|key|access[-_]?token|auth|secret|password|x[-_]cg[-_]pro[-_]api[-_]key)=)[^&#\s"'`]+/gi;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^:/?#\s@]+:)[^@/?#\s]+@/gi;
const MIN_SECRET_LEN = 8;

/** Literal secrets from config, including keys embedded in RPC URL paths (e.g. /<token>/ endpoints). */
const urlSecrets = (raw: string): string[] => {
  try {
    const u = new URL(raw);
    return [u.password, ...u.pathname.split('/'), ...[...u.searchParams.values()]].filter((v) => v.length >= 16);
  } catch {
    return [];
  }
};

export const buildSecretList = (values: string[]): string[] =>
  [...new Set(values.filter((v) => typeof v === 'string' && v.length >= MIN_SECRET_LEN))].sort((a, b) => b.length - a.length);

const SECRETS = buildSecretList([
  COINGECKO_API_KEY,
  HELIUS_API_KEY,
  JUPITER_API_KEY,
  TELEGRAM_BOT_TOKEN,
  JWT_SECRET,
  ATTESTER_SIGNER_SECRET_KEY,
  ...urlSecrets(DATABASE_URL),
  ...urlSecrets(SOLANA_RPC_URL),
  ...urlSecrets(SAS_RPC_URL),
]);

/** Removes credentials from free text: secret query params, URL passwords and known secret values. */
export const scrubSecrets = (s: string, secrets: string[] = SECRETS): string => {
  let out = s.replace(SECRET_PARAM, '$1[redacted]').replace(URL_PASSWORD, '$1[redacted]@');
  for (const v of secrets) if (out.includes(v)) out = out.split(v).join('[redacted]');
  return out;
};

const scrubDeep = (v: unknown, depth = 0, seen = new WeakSet<object>()): unknown => {
  if (typeof v === 'string') return scrubSecrets(v);
  if (v === null || typeof v !== 'object' || depth > 6) return v;
  if (seen.has(v)) return '[circular]';
  seen.add(v);
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = scrubDeep(x, depth + 1, seen);
  return out;
};

// Bun fetch errors carry the full URL (with ?api-key=) in an enumerable `path`, so scrub every serialized field
export const errSerializer = (err: unknown): unknown =>
  scrubDeep(err instanceof Error ? pino.stdSerializers.err(err) : err);

// JSON to stdout everywhere; pipe through pino-pretty locally if wanted. Bearer tokens and cookies never reach logs.
export const logger = pino({
  level: LOG_LEVEL,
  base: { service: 'underwriter-api' },
  timestamp: pino.stdTimeFunctions.isoTime,
  serializers: { err: errSerializer, error: errSerializer, reason: errSerializer },
  redact: { paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'], censor: '[redacted]' },
});
