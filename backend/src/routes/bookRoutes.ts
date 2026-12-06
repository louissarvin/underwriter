import type { FastifyInstance, FastifyPluginCallback, FastifyReply, FastifyRequest } from 'fastify';
import { DATA_SOURCE_HEADER, dataSourceValue } from '../config/httpCache.ts';
import { bookRowsFiltered, scoreBook, type BookRow } from '../lib/underwriter/book.ts';
import { engineError, invalid, ok } from '../lib/underwriter/http.ts';
import { BookCsvQuery, BookQuery } from '../lib/underwriter/validation.ts';
import { sendCsv, toCsv, type CsvCell } from '../utils/csv.ts';

const CSV_COLUMNS: Array<[string, (r: BookRow) => CsvCell]> = [
  ['offer', (r) => r.offer],
  ['side', (r) => r.side],
  ['symbol', (r) => r.symbol],
  ['collateral_mint', (r) => r.collateralMint],
  ['principal_mint', (r) => r.principalMint],
  ['principal_ui', (r) => r.principalUi],
  ['remaining_ui', (r) => r.remainingUi],
  ['principal_usd', (r) => r.principalUsd],
  ['collateral_usd', (r) => r.collateralUsd],
  ['term_days', (r) => r.termDays],
  ['apy', (r) => r.apy],
  ['implied_ltv', (r) => r.impliedLtv],
  ['status', (r) => r.status],
  ['verdict', (r) => r.verdict],
  ['price_verdict', (r) => r.priceVerdict],
  ['break_even_apy', (r) => r.breakEvenApy],
  ['edge', (r) => r.edge],
  ['max_ltv', (r) => r.maxLtv],
  ['pd', (r) => r.pd],
  ['pd_calibrated', (r) => r.pdCalibrated],
  ['expected_loss_annual', (r) => r.expectedLossAnnual],
  ['remaining_principal_usd', (r) => r.remainingPrincipalUsd],
  ['expected_profit_usd', (r) => r.expectedProfitUsd],
  ['expected_loss_usd', (r) => r.expectedLossUsd],
  ['haircut', (r) => r.haircut],
  ['risk_flags', (r) => r.riskFlags.join(' ')],
  ['fee_profile', (r) => r.feeProfile],
  ['expires_at', (r) => r.expiresAt],
  ['deep_link', (r) => r.deepLink],
];

/** Scored Offerbook order book. Register with prefix /book. Rate limited by the global policy (config/rateLimits.ts). */
export const bookRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/', async (request: FastifyRequest, reply: FastifyReply) => {
    const q = BookQuery.safeParse(request.query);
    if (!q.success) return invalid(reply, q.error);
    const { include, ...rest } = q.data;
    try {
      const book = await scoreBook({ ...rest, includeProvenance: include?.includes('provenance') ?? false });
      reply.header(DATA_SOURCE_HEADER, dataSourceValue(book.offersSource));
      return ok(reply, book);
    } catch (err) {
      return engineError(reply, err, { route: 'book', side: q.data.side, mint: q.data.mint ?? null });
    }
  });

  done();
};

/** GET /book.csv: the filtered, sorted book without paging. Register without a prefix. */
export const bookCsvRoutes: FastifyPluginCallback = (app: FastifyInstance, _opts, done) => {
  app.get('/book.csv', async (request: FastifyRequest, reply: FastifyReply) => {
    const q = BookCsvQuery.safeParse(request.query);
    if (!q.success) return invalid(reply, q.error);
    try {
      const book = await bookRowsFiltered(q.data);
      reply.header(DATA_SOURCE_HEADER, dataSourceValue(book.source));
      const body = toCsv(
        CSV_COLUMNS.map(([h]) => h),
        book.rows.map((r) => CSV_COLUMNS.map(([, f]) => f(r)))
      );
      return sendCsv(reply, `underwriter-book-${q.data.side}-${book.snapshotAt.slice(0, 19).replace(/:/g, '')}.csv`, body);
    } catch (err) {
      return engineError(reply, err, { route: 'book.csv', side: q.data.side, mint: q.data.mint ?? null });
    }
  });

  done();
};
