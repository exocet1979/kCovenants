// Non-régression du chiffrement local de la phrase de récupération (src/wallet/vault-crypto).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptSecret, decryptSecret, WrongPasswordError } from '../src/wallet/vault-crypto.ts';

const SECRET = 'phrase de test sans valeur';
const PASSWORD = 'mot-de-passe-de-test';

test('enveloppe : format, paramètres et absence de clair', async () => {
  const env = await encryptSecret(SECRET, PASSWORD);
  assert.deepEqual(Object.keys(env).sort(), ['cipher', 'ct', 'kdf', 'v']);
  assert.equal(env.v, 1);
  assert.deepEqual({ ...env.kdf, salt: undefined }, { name: 'PBKDF2', hash: 'SHA-256', iterations: 600_000, salt: undefined });
  assert.equal(env.cipher.name, 'AES-GCM');
  assert.equal(Buffer.from(env.kdf.salt, 'base64').length, 16);
  assert.equal(Buffer.from(env.cipher.iv, 'base64').length, 12);
  // texte chiffré = clair + étiquette GCM de 16 octets
  assert.equal(Buffer.from(env.ct, 'base64').length, new TextEncoder().encode(SECRET).length + 16);
  assert.ok(!JSON.stringify(env).includes(SECRET));
});

test('aller-retour, sel et IV aléatoires', async () => {
  const a = await encryptSecret(SECRET, PASSWORD);
  const b = await encryptSecret(SECRET, PASSWORD);
  assert.notEqual(a.kdf.salt, b.kdf.salt);
  assert.notEqual(a.cipher.iv, b.cipher.iv);
  assert.equal(await decryptSecret(a, PASSWORD), SECRET);
  assert.equal(await decryptSecret(b, PASSWORD), SECRET);
});

test('mauvais mot de passe : WrongPasswordError', async () => {
  const env = await encryptSecret(SECRET, PASSWORD);
  await assert.rejects(decryptSecret(env, 'autre'), (e: unknown) => e instanceof WrongPasswordError && e.message === 'Mot de passe incorrect' && e.name === 'WrongPasswordError');
});

test('texte chiffré altéré : refusé comme mauvais mot de passe', async () => {
  const env = await encryptSecret(SECRET, PASSWORD);
  const ct = Buffer.from(env.ct, 'base64');
  ct[0] = (ct[0] ?? 0) ^ 1;
  await assert.rejects(decryptSecret({ ...env, ct: ct.toString('base64') }, PASSWORD), WrongPasswordError);
});

test('enveloppes invalides ou affaiblies refusées', async () => {
  const env = await encryptSecret(SECRET, PASSWORD);
  const bad = async (e: unknown, msg: RegExp) => assert.rejects(decryptSecret(e, PASSWORD), msg);
  await bad(null, /Format de coffre inconnu/);
  await bad({ ...env, v: 2 }, /Format de coffre inconnu/);
  await bad({ ...env, kdf: { ...env.kdf, name: 'scrypt' } }, /Format de coffre inconnu/);
  await bad({ ...env, kdf: { ...env.kdf, hash: 'SHA-1' } }, /Format de coffre inconnu/);
  await bad({ ...env, cipher: { ...env.cipher, name: 'AES-CBC' } }, /Format de coffre inconnu/);
  await bad({ ...env, kdf: { ...env.kdf, iterations: 1000 } }, /paramètres de chiffrement inattendus/);
  await bad({ ...env, kdf: { ...env.kdf, iterations: 10_000_001 } }, /paramètres de chiffrement inattendus/);
  await bad({ ...env, kdf: { ...env.kdf, iterations: '600000' } }, /paramètres de chiffrement inattendus/);
  await bad({ ...env, kdf: { ...env.kdf, salt: '%%%' } }, /données illisibles/);
  await bad({ ...env, kdf: { ...env.kdf, salt: Buffer.alloc(8).toString('base64') } }, /sel ou IV de taille inattendue/);
  await bad({ ...env, cipher: { ...env.cipher, iv: Buffer.alloc(16).toString('base64') } }, /sel ou IV de taille inattendue/);
});
