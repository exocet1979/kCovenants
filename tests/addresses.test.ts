// Non-régression du carnet d'adresses HD (src/wallet/addresses) : suivi, rotation, rendu de monnaie, découverte.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { AddressBook, AddressBookEvent, GAP_LIMIT, branchLabel, clearAddressBook } from '../src/wallet/addresses.ts';
import { NETWORK, GOLDEN, resetStorage } from './helpers/fixtures.ts';
import { setupWallet } from './helpers/wallet-env.ts';

beforeEach(resetStorage);

test('état initial et adresses suivies', async () => {
  const { book } = await setupWallet();
  assert.equal(GAP_LIMIT, 20);
  assert.deepEqual(book.tracked(), [
    { branch: 'receive', index: 0, address: GOLDEN.receive[0] },
    { branch: 'change', index: 0, address: GOLDEN.change[0] },
  ]);
  assert.deepEqual(book.currentReceive, { branch: 'receive', index: 0, address: GOLDEN.receive[0] });
  assert.deepEqual(book.changeAddress, { branch: 'change', index: 0, address: GOLDEN.change[0] });
  assert.deepEqual(book.lookup(GOLDEN.change[0]), { branch: 'change', index: 0, address: GOLDEN.change[0] });
  assert.equal(book.lookup(GOLDEN.receive[2]), null);
  assert.equal(branchLabel({ branch: 'receive', index: 3 }), 'Réception n° 3');
  assert.equal(branchLabel({ branch: 'change', index: 1 }), 'Rendu n° 1');
});

test('nouvelle adresse, rotation automatique, rendu, persistance', async () => {
  const { wallet, book } = await setupWallet();
  const rotations: unknown[] = [];
  book.addEventListener('change', (e) => { if (e instanceof AddressBookEvent) rotations.push(e.detail.rotatedFrom); });
  assert.deepEqual(await book.newReceiveAddress(), { branch: 'receive', index: 1, address: GOLDEN.receive[1] });
  assert.equal(await book.markUsed([GOLDEN.receive[1], 'inconnue']), true);
  assert.equal(book.idx.lastUsedReceive, 1);
  assert.equal(book.currentReceive.address, GOLDEN.receive[2]);
  assert.deepEqual(rotations, [null, 1]);
  assert.equal(await book.markUsed([GOLDEN.receive[0]]), false);

  await book.commitChange();
  assert.deepEqual(book.changeAddress, { branch: 'change', index: 1, address: GOLDEN.change[1] });
  assert.equal(book.idx.lastUsedChange, 0);
  assert.deepEqual(book.trackedAddresses(), [...GOLDEN.receive, GOLDEN.change[0], GOLDEN.change[1]]);

  const again = await new AddressBook(wallet, NETWORK).init();
  assert.deepEqual(again.idx, { receiveNext: 2, changeNext: 1, lastUsedReceive: 1, lastUsedChange: 0 });
  clearAddressBook(wallet);
  assert.deepEqual(new AddressBook(wallet, NETWORK).idx, { receiveNext: 0, changeNext: 0, lastUsedReceive: -1, lastUsedChange: -1 });
});

test('limite d’écart', async () => {
  const { book } = await setupWallet();
  for (let i = 0; i < GAP_LIMIT - 2; i++) await book.newReceiveAddress();
  assert.equal(book.currentReceive.index, 18);
  assert.equal(book.canNewReceive, false);
  await assert.rejects(book.newReceiveAddress(), /Limite atteinte : 20 adresses/);
});

test('découverte : soldes du nœud, limite d’écart', async () => {
  const { book } = await setupWallet();
  const funded = new Set<string>([GOLDEN.receive[2], GOLDEN.change[1]]);
  const batches: number[] = [];
  const rpc = {
    getBalancesByAddresses: async ({ addresses }: { addresses: string[] }) => {
      batches.push(addresses.length);
      return { entries: addresses.map((address) => ({ address, balance: funded.has(address) ? 1n : 0n })) };
    },
  };
  assert.deepEqual(await book.discover({ rpc, useIndexer: false }), { receive: 2, change: 1 });
  assert.deepEqual(batches, [20, 20, 20, 20]);
  assert.deepEqual(book.idx, { receiveNext: 3, changeNext: 2, lastUsedReceive: 2, lastUsedChange: 1 });
  assert.equal(book.discovering, false);
});

test('stockage des index : partiel, corrompu ; découverte sans nœud', async () => {
  const { wallet } = await setupWallet();
  localStorage.setItem('kc.addrbook.v1', JSON.stringify({ [`${wallet.accountXpub}|${NETWORK}`]: { receiveNext: 3, lastUsedChange: 1 } }));
  assert.deepEqual(new AddressBook(wallet, NETWORK).idx, { receiveNext: 3, changeNext: 0, lastUsedReceive: -1, lastUsedChange: 1 });
  localStorage.setItem('kc.addrbook.v1', '{corrompu');
  assert.deepEqual(new AddressBook(wallet, NETWORK).idx, { receiveNext: 0, changeNext: 0, lastUsedReceive: -1, lastUsedChange: -1 });
  const book = await new AddressBook(wallet, NETWORK).init();
  await assert.rejects(book.discover({ rpc: null, useIndexer: false }), TypeError);
  assert.equal(book.discovering, false);
});
