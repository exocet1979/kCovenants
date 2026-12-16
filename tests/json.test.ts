// Lecture de données non fiables (src/util/json) : conversion de date identique à `new Date(v)` sur toute valeur JSON.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dateArg } from '../src/util/json.ts';

test('dateArg : même date que new Date(v) pour les valeurs JSON', () => {
  const values: unknown[] = ['2026-01-02T03:04:05.000Z', 'x', '', 1_700_000_000_000, 0, -1, NaN, null, undefined, true, false,
    [], [5], [2026, 1], ['2026-01-02'], {}, { a: 1 }, new Date(5)];
  for (const v of values) {
    const expected = Reflect.construct(Date, [v]).getTime();
    assert.deepEqual(new Date(dateArg(v)).getTime(), expected, String(v));
  }
});
