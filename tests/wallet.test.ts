// Non-régression du stockage des wallets et de la dérivation des clés (src/wallet/wallet).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  createWallet, loadWallet, listWallets, setActiveWallet, renameWallet, deleteWallet, checkPassword,
  previewImport, receiveAddress, withKeys, withReceiveKey, normalizePhrase, isValidMnemonic, generateMnemonic,
  MAX_WALLETS, DERIVATION_PATH,
} from '../src/wallet/wallet.ts';
import { encryptSecret } from '../src/wallet/vault-crypto.ts';
import { TEST_PHRASE, TEST_PASSWORD, NETWORK, GOLDEN, resetStorage } from './helpers/fixtures.ts';

beforeEach(resetStorage);

const stored = (): string => localStorage.getItem('kc.wallets.v2') ?? '';

test('normalisation et validation de la phrase', async () => {
  assert.equal(normalizePhrase('  Abandon   ABOUT\n zoo '), 'abandon about zoo');
  assert.equal(await isValidMnemonic(` ${TEST_PHRASE.toUpperCase()} `), true);
  assert.equal(await isValidMnemonic(TEST_PHRASE.replace(/about$/, 'abandon')), false);
  const fresh = await generateMnemonic();
  assert.equal(fresh.split(' ').length, 24);
  assert.equal(await isValidMnemonic(fresh), true);
  assert.equal((await generateMnemonic(12)).split(' ').length, 12);
});

test('aperçu d’import : dérivation BIP44 inchangée', async () => {
  const p = await previewImport(TEST_PHRASE, NETWORK, 3);
  assert.deepEqual(p, { accountXpub: GOLDEN.accountXpub, wordCount: 12, receive: [...GOLDEN.receive], change: [...GOLDEN.change] });
  await assert.rejects(previewImport('abandon abandon', NETWORK), /Phrase invalide/);
});

test('création : coffre chiffré, vue publique sans secret', async () => {
  const w = await createWallet({ phrase: ` ${TEST_PHRASE} `, password: TEST_PASSWORD, name: 'Principal', wordCount: 12 });
  assert.deepEqual(Object.keys(w).sort(), ['accountXpub', 'createdAt', 'derivationPath', 'id', 'name', 'origin', 'version', 'wordCount']);
  assert.equal(w.accountXpub, GOLDEN.accountXpub);
  assert.equal(w.derivationPath, DERIVATION_PATH);
  assert.equal(w.origin, 'created');
  assert.match(w.id, /^[0-9a-f]{16}$/);
  assert.ok(!stored().includes('abandon'), 'la phrase ne doit jamais être stockée en clair');
  const raw: unknown = JSON.parse(stored());
  assert.ok(typeof raw === 'object' && raw !== null && 'active' in raw && raw.active === w.id);
  assert.deepEqual(loadWallet(), w);
  assert.equal(await receiveAddress(w, NETWORK, 1), GOLDEN.receive[1]);
});

test('création : doublon, phrase invalide, nom par défaut et tronqué', async () => {
  await assert.rejects(createWallet({ phrase: 'pas une phrase', password: TEST_PASSWORD, wordCount: 3 }), /Phrase de récupération invalide/);
  const a = await createWallet({ phrase: TEST_PHRASE, password: TEST_PASSWORD, wordCount: 12, origin: 'imported' });
  assert.equal(a.name, 'Portefeuille principal');
  assert.equal(a.origin, 'imported');
  await assert.rejects(createWallet({ phrase: TEST_PHRASE, password: 'x', wordCount: 12 }), /déjà sur cet appareil \(« Portefeuille principal »\)/);
  const other = await generateMnemonic(12);
  const b = await createWallet({ phrase: other, password: TEST_PASSWORD, name: 'n'.repeat(60), wordCount: 12 });
  assert.equal(b.name.length, 40);
  assert.deepEqual(listWallets().map((w) => [w.id, w.active]), [[a.id, false], [b.id, true]]);
});

test('liste, activation, renommage, suppression', async () => {
  const a = await createWallet({ phrase: TEST_PHRASE, password: TEST_PASSWORD, wordCount: 12 });
  const b = await createWallet({ phrase: await generateMnemonic(12), password: TEST_PASSWORD, wordCount: 12 });
  assert.equal(b.name, 'Wallet 2');
  assert.equal(setActiveWallet(a.id)?.id, a.id);
  assert.throws(() => setActiveWallet('inconnu'), /Wallet introuvable/);
  renameWallet(a.id, '  Épargne  ');
  assert.equal(loadWallet()?.name, 'Épargne');
  assert.throws(() => renameWallet(a.id, '   '), /Nom vide/);
  assert.throws(() => renameWallet('inconnu', 'x'), /Wallet introuvable/);
  deleteWallet();
  assert.equal(loadWallet()?.id, b.id);
  deleteWallet(b.id);
  assert.equal(loadWallet(), null);
  assert.deepEqual(listWallets(), []);
});

test('limite du nombre de wallets', async () => {
  const vault = await encryptSecret('x', 'y');
  const list = Array.from({ length: MAX_WALLETS }, (_, i) => ({ version: 1, id: `id${i}`, name: `w${i}`, accountXpub: `kpub${i}`, vault }));
  localStorage.setItem('kc.wallets.v2', JSON.stringify({ active: 'id0', list }));
  await assert.rejects(createWallet({ phrase: TEST_PHRASE, password: TEST_PASSWORD, wordCount: 12 }), /20 wallets au maximum/);
});

test('stockage : entrées invalides ignorées, actif corrigé, ancien format migré', async () => {
  const vault = await encryptSecret(TEST_PHRASE, TEST_PASSWORD);
  localStorage.setItem('kc.wallets.v2', JSON.stringify({ active: 'absent', list: [{ version: 2, id: 'a' }, { version: 1, id: 'b', accountXpub: 'kpubB', vault, name: 'B' }] }));
  assert.deepEqual(listWallets(), [{ version: 1, id: 'b', accountXpub: 'kpubB', name: 'B', active: true }]);

  localStorage.clear();
  localStorage.setItem('kc.wallet.v1', JSON.stringify({ version: 1, accountXpub: GOLDEN.accountXpub, vault, name: 'Ancien' }));
  const w = loadWallet();
  assert.equal(w?.name, 'Ancien');
  assert.match(w?.id ?? '', /^[0-9a-f]{16}$/);
  assert.equal(localStorage.getItem('kc.wallet.v1'), null);
  assert.ok(stored().includes('Ancien'));

  localStorage.clear();
  localStorage.setItem('kc.wallets.v2', '{corrompu');
  assert.equal(loadWallet(), null);
});

test('mot de passe et clés : vérification contre les adresses attendues', async () => {
  assert.equal(await checkPassword(TEST_PASSWORD), false); // aucun wallet
  await createWallet({ phrase: TEST_PHRASE, password: TEST_PASSWORD, wordCount: 12 });
  assert.equal(await checkPassword(TEST_PASSWORD), true);
  assert.equal(await checkPassword('faux'), false);

  const entries = [
    { branch: 'receive', index: 0, address: GOLDEN.receive[0] },
    { branch: 'change', index: 2, address: GOLDEN.change[2] },
  ];
  const addrs = await withKeys(TEST_PASSWORD, { networkId: NETWORK, entries }, async (keys) => keys.map((k) => k.toAddress(NETWORK).toString()));
  assert.deepEqual(addrs, [GOLDEN.receive[0], GOLDEN.change[2]]);
  await assert.rejects(withKeys('faux', { networkId: NETWORK, entries }, async () => 1), /Mot de passe incorrect/);
  await assert.rejects(withKeys(TEST_PASSWORD, { networkId: NETWORK, entries: [] }, async () => 1), /Aucune adresse à signer/);
  await assert.rejects(
    withKeys(TEST_PASSWORD, { networkId: NETWORK, entries: [{ branch: 'change', index: 0, address: GOLDEN.receive[0] }] }, async () => 1),
    /ne correspond pas à son adresse/,
  );
  const a1 = await withReceiveKey(TEST_PASSWORD, { index: 1, networkId: NETWORK, expectedAddress: GOLDEN.receive[1] }, async (k) => k.toAddress(NETWORK).toString());
  assert.equal(a1, GOLDEN.receive[1]);
  await assert.rejects(withReceiveKey(TEST_PASSWORD, { index: 0, networkId: NETWORK, expectedAddress: GOLDEN.receive[1] }, async () => 1), /ne correspond pas à l’adresse du wallet/);
  localStorage.clear();
  await assert.rejects(withKeys(TEST_PASSWORD, { networkId: NETWORK, entries }, async () => 1), /Aucun wallet/);
  await assert.rejects(withReceiveKey(TEST_PASSWORD, { networkId: NETWORK, expectedAddress: '' }, async () => 1), /Aucun wallet/);
});
