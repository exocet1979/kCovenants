// Détection de l'app native (src/platform) et biométrie par clé d'accès désactivée dans l'app.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { isNativeApp } from '../src/platform.ts';
import { biometricUnavailable } from '../src/wallet/biometric.ts';

afterEach(() => { Reflect.deleteProperty(globalThis, 'Capacitor'); });

test('app native : seulement si le pont Capacitor l’annonce', () => {
  assert.equal(isNativeApp(), false);
  assert.equal(isNativeApp({ Capacitor: { isNativePlatform: () => false } }), false, 'Capacitor sur le web');
  assert.equal(isNativeApp({ Capacitor: { isNativePlatform: 'oui' } }), false);
  assert.equal(isNativeApp({ Capacitor: { isNativePlatform: () => 1 } }), false);
  assert.equal(isNativeApp({ Capacitor: { isNativePlatform() { return this === undefined ? false : true; } } }), true);
});

test('dans l’app, Face ID par clé d’accès n’est pas proposé', async () => {
  Reflect.set(globalThis, 'Capacitor', { isNativePlatform: () => true });
  assert.match(String(await biometricUnavailable()), /app iOS/);
});
