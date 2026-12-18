// Glissement entre onglets : décisions de sens et de changement (src/ui/swipe).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { swipeAxis, swipeStep } from '../src/ui/swipe.ts';

test('sens : indécis au début, horizontal seulement s’il l’est nettement', () => {
  assert.equal(swipeAxis(5, 5), null);
  assert.equal(swipeAxis(-20, 4), 'x');
  assert.equal(swipeAxis(20, 18), 'y');
  assert.equal(swipeAxis(2, 30), 'y');
});

test('changement : geste long ou vif, dans les deux sens', () => {
  assert.equal(swipeStep(-120, 0, 428), 1);
  assert.equal(swipeStep(120, 0, 428), -1);
  assert.equal(swipeStep(-40, -0.8, 428), 1);
  assert.equal(swipeStep(40, 0.8, 428), -1);
});

test('annulé : trop court, trop lent, ou retour en sens inverse', () => {
  assert.equal(swipeStep(-60, -0.1, 428), 0);
  assert.equal(swipeStep(-15, -2, 428), 0);
  assert.equal(swipeStep(-200, 0.6, 428), 0);
  assert.equal(swipeStep(200, -0.6, 428), 0);
});
