// Glissement entre wallets : ordre des cartes (src/ui/wallet-swipe).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cycle } from '../src/ui/wallet-swipe.ts';

test('la liste des wallets boucle dans les deux sens', () => {
  assert.deepEqual([0, 1, 2].map((i) => cycle(i, 1, 3)), [1, 2, 0]);
  assert.deepEqual([0, 1, 2].map((i) => cycle(i, -1, 3)), [2, 0, 1]);
  assert.equal(cycle(0, 1, 2), cycle(0, -1, 2));
});
