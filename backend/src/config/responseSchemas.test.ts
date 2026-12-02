import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import type { z } from 'zod';
import { buildApp } from '../app.ts';
import type { RatingVerification } from '../lib/solana/attest.ts';
import type { BookResult } from '../lib/underwriter/book.ts';
import type { RateCardResult } from '../lib/underwriter/engine.ts';
import { LENDER_RETURNS_FILE, readLenderReturns } from '../lib/underwriter/lenderReturns.ts';
import type { OfferView } from '../lib/underwriter/offerView.ts';
import { BookDataSchema, LenderReturnsDataSchema, OfferViewSchema, RateCardDataSchema, RatingVerificationSchema } from './responseSchemas.ts';

/** Interfaces have no implicit index signature; mapping them to plain object types lets open (loose) schemas accept them. */
type Plain<T> = T extends string | number | boolean | null | undefined
  ? T
  : T extends readonly unknown[]
    ? { [K in keyof T]: Plain<T[K]> }
    : T extends object
      ? { [K in keyof T]: Plain<T[K]> }
      : T;

/** Fails tsc (not the test run) when a handler's result type stops fitting its documented schema. */
const fits =
  <S extends z.ZodType>(_schema: S) =>
  <T extends z.input<S>>(): true =>
    true;

describe('response schemas', () => {
  test('handler result types fit their schemas (checked by tsc)', () => {
    expect(fits(BookDataSchema)<Plain<BookResult>>()).toBe(true);
    expect(fits(RateCardDataSchema)<Plain<RateCardResult>>()).toBe(true);
    expect(fits(RatingVerificationSchema)<Plain<RatingVerification>>()).toBe(true);
    expect(fits(OfferViewSchema)<Plain<OfferView>>()).toBe(true);
  });

  test.if(existsSync(LENDER_RETURNS_FILE))('the committed lender-returns report parses, summary and full', async () => {
    const report = await readLenderReturns();
    const full = LenderReturnsDataSchema.safeParse(report);
    expect(full.error?.issues ?? []).toEqual([]);
    const { loans: _loans, ...summary } = report as Record<string, unknown>;
    expect(LenderReturnsDataSchema.safeParse(summary).success).toBe(true);
  });
});

describe('OpenAPI export', () => {
  const app = buildApp();
  beforeAll(() => app.ready());
  afterAll(() => app.close());

  test('important routes carry a typed 200 schema', () => {
    const spec = app.swagger() as { paths: Record<string, Record<string, { responses?: Record<string, { content?: Record<string, { schema?: { properties?: Record<string, unknown> } }> }> }>> };
    for (const [path, field] of [
      ['/offer/{offerId}', 'pricing'],
      ['/book/', 'rows'],
      ['/rate/card/{mint}', 'terms'],
      ['/attestations/rating/{mint}', 'checks'],
      ['/backtest/lender-returns', 'headline'],
    ] as const) {
      const schema = spec.paths[path]?.get?.responses?.['200']?.content?.['application/json']?.schema;
      const data = schema?.properties?.data as { properties?: Record<string, unknown> } | undefined;
      expect(Object.keys(data?.properties ?? {})).toContain(field);
    }
  });
});
