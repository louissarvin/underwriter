import { z } from 'zod';
import { MODEL_CONFIG } from '../model/config.ts';
import { isPubkey } from '../../utils/solanaUtils.ts';

const { limits } = MODEL_CONFIG;
export const MAX_APY_BPS = Math.round(limits.maxApy * 10_000); // on-chain Config max_apy_bps 50,000

export const pubkey = z.string().trim().refine(isPubkey, 'invalid pubkey');
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

/** GET /rate. apy in bps, ltv as a fraction, days per on-chain max_duration. */
export const RateQuery = z
  .object({
    mint: pubkey,
    days: int(limits.minDays, limits.maxDays),
    ltv: z.coerce.number().min(limits.minLtv).max(limits.maxLtv).optional(),
    apy: int(0, MAX_APY_BPS).optional(),
    principalUsd: z.coerce.number().positive().max(100_000_000).optional(),
    collateralAmount: z.string().regex(/^[1-9]\d{0,29}$/, 'base units, positive integer').optional(),
  })
  .strict();
export type RateQuery = z.infer<typeof RateQuery>;

export const CardParams = z.object({ mint: pubkey }).strict();
export const CardQuery = z.object({ principalUsd: z.coerce.number().min(10).max(10_000_000).optional() }).strict();

/** Comma separated list of allowed values, deduplicated; empty or absent means no filter. */
const csvEnum = <T extends string>(values: readonly [T, ...T[]], maxLen = 200) =>
  z
    .string()
    .max(maxLen)
    .transform((v) => [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))])
    .pipe(z.array(z.enum(values)));

const bookFilters = {
  side: z.enum(['lend', 'borrow']).default('lend'),
  mint: pubkey.optional(),
  /** profit_desc: expected dollar profit above break-even; size_desc: remaining principal USD. */
  sort: z.enum(['edge_desc', 'edge_asc', 'profit_desc', 'size_desc']).default('edge_desc'),
  verdict: csvEnum(['over_limit', 'underpriced', 'fair', 'generous']).optional(),
  /** Symbol substring or collateral mint prefix, case-insensitive. */
  q: z.string().trim().min(1).max(64).optional(),
};

export const BookQuery = z
  .object({
    ...bookFilters,
    limit: int(1, 200).default(50),
    offset: int(0, 5000).default(0),
    include: csvEnum(['provenance'], 64).optional(),
    /** Cached live gate of the collateral (stale up to 90 min); unpriced rows and mints without a round are unknown. */
    gate: csvEnum(['clean', 'partial', 'caution', 'block', 'unknown'], 64).optional(),
  })
  .strict();
export type BookQuery = z.infer<typeof BookQuery>;

/** GET /book.csv: the /book filters over the whole filtered set (no paging). */
export const BookCsvQuery = z.object(bookFilters).strict();

export const WalletParams = z.object({ wallet: pubkey }).strict();


/** POST /watch/subscribe. A chat is set only through POST /watch/telegram/link; telegram: null is accepted and ignored. */
export const SubscribeBody = z.object({ wallet: pubkey, telegram: z.null().optional() }).strict();

export const TELEGRAM_LINK_REQUIRED =
  'Raw Telegram chat ids are no longer accepted: link a chat with POST /watch/telegram/link (one-click t.me link) so only a chat you control receives alerts.';

/** True when the body tries to set a raw chat id (any non-null telegram value). */
export const setsRawTelegram = (body: unknown): boolean =>
  typeof body === 'object' && body !== null && 'telegram' in body && (body as { telegram?: unknown }).telegram !== null && (body as { telegram?: unknown }).telegram !== undefined;
