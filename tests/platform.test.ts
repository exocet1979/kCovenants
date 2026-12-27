// Détection de l'app native (src/platform) et Face ID par le trousseau de l'iPhone (plugin KCBiometric simulé).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { isNativeApp } from '../src/platform.ts';
import {
  BiometricError, biometricRecord, biometricUnavailable, createCredential, hasBiometric, removeBiometric, saveBiometric, sealWithCredential, unlockPassword,
} from '../src/wallet/biometric.ts';
import { TEST_PASSWORD, resetStorage } from './helpers/fixtures.ts';

beforeEach(resetStorage);

afterEach(() => { Reflect.deleteProperty(globalThis, 'Capacitor'); });

test('app native : seulement si le pont Capacitor l’annonce', () => {
  assert.equal(isNativeApp(), false);
  assert.equal(isNativeApp({ Capacitor: { isNativePlatform: () => false } }), false, 'Capacitor sur le web');
  assert.equal(isNativeApp({ Capacitor: { isNativePlatform: 'oui' } }), false);
  assert.equal(isNativeApp({ Capacitor: { isNativePlatform: () => 1 } }), false);
  assert.equal(isNativeApp({ Capacitor: { isNativePlatform() { return this === undefined ? false : true; } } }), true);
});

/** Trousseau simulé : mêmes méthodes et mêmes codes d'erreur que KCBiometricPlugin.swift. */
function fakeKeychain(status: Record<string, unknown> = { available: true }) {
  const items = new Map<string, string>();
  const state = { items, readError: '', secret: '' };
  const fail = (code: string) => Object.assign(new Error('Trousseau'), { code });
  Reflect.set(globalThis, 'Capacitor', {
    isNativePlatform: () => true,
    nativePromise: async (plugin: string, method: string, options: { id: string }) => {
      assert.equal(plugin, 'KCBiometric');
      if (method === 'status') return status;
      if (method === 'create') { items.set(options.id, Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')); return {}; }
      if (method === 'discard') { items.delete(options.id); return {}; }
      assert.equal(method, 'read');
      if (state.readError) throw fail(state.readError);
      const secret = items.get(options.id);
      if (!secret) throw fail('notFound');
      return { secret: state.secret || secret };
    },
  });
  return state;
}
const hasCode = (code: string) => (ex: unknown) => ex instanceof BiometricError && ex.code === code;
async function enable(walletId: string) {
  const credentialId = await createCredential('Wallet');
  saveBiometric(walletId, await sealWithCredential({ walletId, password: TEST_PASSWORD, credentialId }));
}

test('app : disponibilité et raisons', async () => {
  fakeKeychain();
  assert.equal(await biometricUnavailable(), null);
  fakeKeychain({ available: false, reason: 'notEnrolled' });
  assert.match(String(await biometricUnavailable()), /configuré/);
  fakeKeychain({ available: false, reason: 'lockout' });
  assert.match(String(await biometricUnavailable()), /bloquée/);
  fakeKeychain({ available: false, reason: 'notAvailable' });
  assert.match(String(await biometricUnavailable()), /Réglages/);
  Reflect.set(globalThis, 'Capacitor', { isNativePlatform: () => true });
  assert.match(String(await biometricUnavailable()), /version de l’app/, 'plugin absent');
});

test('app : activation, déverrouillage, suppression du secret', async () => {
  const keychain = fakeKeychain();
  await enable('w1');
  await enable('w2');
  assert.equal(keychain.items.size, 2, 'un secret par wallet');
  assert.equal(await unlockPassword('w1'), TEST_PASSWORD);
  const stored = localStorage.getItem('kc.biometric.v1') ?? '';
  assert.ok(!stored.includes(TEST_PASSWORD));
  for (const secret of keychain.items.values()) assert.ok(!stored.includes(secret), 'secret jamais dans le stockage web');
  const id = biometricRecord('w1')?.credentialId ?? '';
  removeBiometric('w1');
  assert.equal(hasBiometric('w1'), false);
  assert.equal(keychain.items.has(id), false);
  assert.equal(await unlockPassword('w2'), TEST_PASSWORD, 'l’autre wallet n’est pas touché');
});

test('app : refusé si annulé, secret effacé par iOS, faux secret ou réponse invalide', async () => {
  const keychain = fakeKeychain();
  await enable('w1');
  for (const code of ['cancelled', 'refused']) {
    keychain.readError = code;
    await assert.rejects(unlockPassword('w1'), hasCode('cancelled'));
  }
  keychain.readError = 'keychain';
  await assert.rejects(unlockPassword('w1'), hasCode('unsupported'));
  keychain.readError = '';
  keychain.secret = Buffer.alloc(32, 1).toString('base64');
  await assert.rejects(unlockPassword('w1'), hasCode('stale'));
  keychain.secret = Buffer.alloc(16, 1).toString('base64');
  await assert.rejects(unlockPassword('w1'), hasCode('unsupported'));
  keychain.secret = '';
  keychain.items.clear();
  await assert.rejects(unlockPassword('w1'), hasCode('stale'));
});
