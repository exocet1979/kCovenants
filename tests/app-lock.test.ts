// Verrouillage de l'app : réglage et règle de reverrouillage (src/wallet/app-lock).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appLockEnabled, RELOCK_AFTER_MS, setAppLock, shouldRelock } from '../src/wallet/app-lock.ts';
import { resetStorage } from './helpers/fixtures.ts';

test('réglage désactivé par défaut, conservé, puis effacé', () => {
  resetStorage();
  assert.equal(appLockEnabled(), false);
  setAppLock(true);
  assert.equal(appLockEnabled(), true);
  setAppLock(false);
  assert.equal(appLockEnabled(), false);
  assert.equal(localStorage.length, 0);
});

test('reverrouillage après le délai, ou si l’horloge a reculé', () => {
  assert.equal(shouldRelock(1000, 1000), false);
  assert.equal(shouldRelock(1000, 1000 + RELOCK_AFTER_MS - 1), false);
  assert.equal(shouldRelock(1000, 1000 + RELOCK_AFTER_MS), true);
  assert.equal(shouldRelock(1000, 999), true);
});
