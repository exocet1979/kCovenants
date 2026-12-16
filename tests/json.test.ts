// Lecture de données non fiables (src/util/json) : conversion de date identique à `new Date(v)` sur toute valeur JSON,
// et vérification de forme des fiches du registre local (hasFields).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dateArg, hasFields } from '../src/util/json.ts';

// Le constructeur Date accepte n'importe quelle valeur à l'exécution (comme `new Date(v)` en JavaScript).
const DateOf: new (v: unknown) => Date = Date;

test('dateArg : même date que new Date(v) pour les valeurs JSON', () => {
  const values: unknown[] = ['2026-01-02T03:04:05.000Z', 'x', '', 1_700_000_000_000, 0, -1, NaN, null, undefined, true, false,
    [], [5], [2026, 1], ['2026-01-02'], {}, { a: 1 }, new Date(5)];
  for (const v of values) {
    const expected = new DateOf(v).getTime();
    assert.deepEqual(new Date(dateArg(v)).getTime(), expected, String(v));
  }
});

test('hasFields : champs requis, optionnels (absents ou typés) et nullables', () => {
  const req = { address: 'string', unlockAt: 'number' } as const;
  assert.equal(hasFields({ address: 'a', unlockAt: 1 }, req), true);
  assert.equal(hasFields({ address: 'a' }, req), false);
  assert.equal(hasFields({ address: 'a', unlockAt: '1' }, req), false);
  assert.equal(hasFields(null, req), false);
  assert.equal(hasFields('texte', req), false);
  // optionnel : absent ou undefined accepté, null refusé
  assert.equal(hasFields({ address: 'a', unlockAt: 1 }, req, { version: 'number' }), true);
  assert.equal(hasFields({ address: 'a', unlockAt: 1, version: undefined }, req, { version: 'number' }), true);
  assert.equal(hasFields({ address: 'a', unlockAt: 1, version: null }, req, { version: 'number' }), false);
  assert.equal(hasFields({ address: 'a', unlockAt: 1, version: '2' }, req, { version: 'number' }), false);
  // nullable : null accepté
  assert.equal(hasFields({ address: 'a', unlockAt: 1, covenantId: null }, req, {}, { covenantId: 'string' }), true);
  assert.equal(hasFields({ address: 'a', unlockAt: 1, covenantId: 3 }, req, {}, { covenantId: 'string' }), false);
  // amount : texte ou bigint
  assert.equal(hasFields({ maxFee: '10' }, { maxFee: 'amount' }), true);
  assert.equal(hasFields({ maxFee: 10n }, { maxFee: 'amount' }), true);
  assert.equal(hasFields({ maxFee: 10 }, { maxFee: 'amount' }), false);
});
