import { describe, expect, test } from 'bun:test';
import { planFromRecorded, type BatchSpec } from './batchReplay.ts';
import { FixtureMissingError, type FixtureFile } from './fixtures.ts';

const spec: BatchSpec = { source: 'jupiter', path: '/price/v3', param: 'ids' };

const rec = (ids: string[], fetchedAt = '2026-12-08T16:00:00.000Z'): FixtureFile => ({
  key: `jupiter:/price/v3?ids=${ids.join(',')}`,
  source: 'jupiter',
  path: '/price/v3',
  query: { ids: ids.join(',') },
  sha256: ids.join(''),
  fetchedAt,
  body: {},
});

describe('planFromRecorded', () => {
  test('serves a new mix of ids from the recordings that hold them', () => {
    const plan = planFromRecorded(spec, [rec(['A', 'B']), rec(['C', 'D'])], ['A', 'D'], 50, 'replay');
    expect(plan.calls.map((c) => c.ids).sort()).toEqual([['A'], ['D']]);
    expect(plan.calls.map((c) => c.query.ids).sort()).toEqual(['A,B', 'C,D']);
    expect(plan.unrecorded).toEqual([]);
  });

  test('replay without partial: one unrecorded id fails the batch', () => {
    expect(() => planFromRecorded(spec, [rec(['A'])], ['A', 'X'], 50, 'replay')).toThrow(FixtureMissingError);
  });

  test('replay with partial: recorded ids still replay and only the gap is reported', () => {
    const plan = planFromRecorded(spec, [rec(['A', 'B'])], ['A', 'X', 'B'], 50, 'replay', true);
    expect(plan.calls).toHaveLength(1);
    expect(plan.calls[0].ids).toEqual(['A', 'B']);
    expect(plan.unrecorded).toEqual(['X']);
    expect(plan.fresh).toEqual([]);
  });

  test('fill plans new chunks for uncovered ids', () => {
    const plan = planFromRecorded(spec, [rec(['A'])], ['A', 'X', 'Y'], 50, 'fill');
    expect(plan.fresh).toEqual(['X', 'Y']);
    expect(plan.calls.at(-1)?.query.ids).toBe('X,Y');
  });

  test('the latest recording wins when two hold the same id', () => {
    const plan = planFromRecorded(spec, [rec(['A', 'B'], '2026-12-07T00:00:00.000Z'), rec(['A', 'C'], '2026-12-08T00:00:00.000Z')], ['A'], 50, 'replay');
    expect(plan.calls[0].query.ids).toBe('A,C');
  });
});
