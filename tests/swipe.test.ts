// Glissement entre onglets : décisions de sens et de changement (src/ui/swipe).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rubberBand, settleTiming, swipeAxis, swipeStep } from '../src/ui/swipe.ts';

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

test('résistance en bout de liste : suit le doigt de moins en moins, dans le même sens', () => {
  assert.equal(rubberBand(0, 428), 0);
  assert.ok(rubberBand(50, 428) > 0 && rubberBand(50, 428) < 25);
  assert.equal(rubberBand(-50, 428), -rubberBand(50, 428));
  assert.ok(rubberBand(400, 428) < 428 / 2);
  assert.ok(rubberBand(200, 428) - rubberBand(150, 428) < rubberBand(50, 428));
});

test('fin du mouvement : durée bornée, départ à la vitesse du doigt', () => {
  assert.equal(settleTiming(300, 0).duration, 460);
  assert.equal(settleTiming(300, 10).duration, 260);
  const { duration, easing } = settleTiming(300, 2);
  const [x1, y1] = easing.slice('cubic-bezier('.length).split(',').map(Number);
  assert.ok(Math.abs((y1 / x1) * 300 / duration - 2) < 0.02);
});
