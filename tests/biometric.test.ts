// Accès biométrique : chiffrement du mot de passe par le secret PRF, stockage et suppression (src/wallet/biometric).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  BiometricError, biometricName, biometricRecord, hasBiometric, openPassword, removeBiometric, saveBiometric, sealPassword,
} from '../src/wallet/biometric.ts';
import { deleteWallet } from '../src/wallet/wallet.ts';
import { setupWallet } from './helpers/wallet-env.ts';
import { TEST_PASSWORD, resetStorage } from './helpers/fixtures.ts';

const bytes = (n: number, fill: number) => new Uint8Array(n).fill(fill);
const CRED = Buffer.from('cle-acces').toString('base64');
const seal = (walletId = 'w1') => sealPassword({ password: TEST_PASSWORD, secret: bytes(32, 7), salt: bytes(32, 9), credentialId: CRED, walletId });
const isStale = (ex: unknown) => ex instanceof BiometricError && ex.code === 'stale';

beforeEach(resetStorage);

test('aller-retour, sans clair ni secret dans l’enregistrement', async () => {
  const rec = await seal();
  assert.equal(await openPassword(rec, bytes(32, 7), 'w1'), TEST_PASSWORD);
  const json = JSON.stringify(rec);
  assert.ok(!json.includes(TEST_PASSWORD));
  assert.ok(!json.includes(Buffer.from(TEST_PASSWORD).toString('base64')));
  assert.ok(!json.includes(Buffer.from(bytes(32, 7)).toString('base64')));
  assert.deepEqual(Object.keys(rec).sort(), ['credentialId', 'ct', 'iv', 'salt', 'v']);
});

test('refusé : autre secret, autre wallet, autre clé d’accès, sel ou chiffre modifié', async () => {
  const rec = await seal();
  await assert.rejects(openPassword(rec, bytes(32, 8), 'w1'), isStale);
  await assert.rejects(openPassword(rec, bytes(32, 7), 'w2'), isStale);
  await assert.rejects(openPassword({ ...rec, credentialId: Buffer.from('autre').toString('base64') }, bytes(32, 7), 'w1'), isStale);
  await assert.rejects(openPassword({ ...rec, salt: Buffer.from(bytes(32, 1)).toString('base64') }, bytes(32, 7), 'w1'), isStale);
  const ct = Buffer.from(rec.ct, 'base64');
  ct[0] ^= 1;
  await assert.rejects(openPassword({ ...rec, ct: ct.toString('base64') }, bytes(32, 7), 'w1'), isStale);
});

test('un secret PRF de mauvaise taille est refusé', async () => {
  await assert.rejects(sealPassword({ password: TEST_PASSWORD, secret: bytes(16, 1), salt: bytes(32, 9), credentialId: CRED, walletId: 'w1' }), BiometricError);
});

test('stockage par wallet, suppression, données illisibles ignorées', async () => {
  const rec = await seal();
  saveBiometric('w1', rec);
  saveBiometric('w2', rec);
  assert.deepEqual(biometricRecord('w1'), rec);
  removeBiometric('w1');
  assert.equal(hasBiometric('w1'), false);
  assert.equal(hasBiometric('w2'), true);
  removeBiometric('w2');
  assert.equal(localStorage.getItem('kc.biometric.v1'), null);
  for (const bad of ['{', '[]', 'null', '{"w1":{"v":2}}', JSON.stringify({ w1: { ...rec, iv: 'AAAA' } }), JSON.stringify({ w1: { ...rec, ct: '***' } })]) {
    localStorage.setItem('kc.biometric.v1', bad);
    assert.equal(hasBiometric('w1'), false, bad);
  }
});

test('supprimer un wallet efface son accès biométrique', async () => {
  const { wallet } = await setupWallet();
  saveBiometric(wallet.id, await seal(wallet.id));
  saveBiometric('autre', await seal('autre'));
  deleteWallet(wallet.id);
  assert.equal(hasBiometric(wallet.id), false);
  assert.equal(hasBiometric('autre'), true);
});

test('nom affiché selon l’appareil', () => {
  assert.equal(biometricName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)'), 'Face ID');
  assert.equal(biometricName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), 'Touch ID');
  assert.equal(biometricName('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), 'la biométrie');
});
