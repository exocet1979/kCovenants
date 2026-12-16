// Environnement de test : wallet de test chiffré dans le localStorage en mémoire, carnet d'adresses, UTXO fictives.
import { createWallet, loadWallet } from '../../src/wallet/wallet.ts';
import { AddressBook } from '../../src/wallet/addresses.ts';
import { loadKaspa } from '../../src/node/kaspa.ts';
import { TEST_PHRASE, TEST_PASSWORD, NETWORK, resetStorage, txid } from './fixtures.ts';
import { sdkUtxo } from './sdk-fakes.ts';

export async function setupWallet() {
  resetStorage();
  await createWallet({ phrase: TEST_PHRASE, password: TEST_PASSWORD, name: 'Test', wordCount: 12 });
  const wallet = loadWallet();
  if (!wallet) throw new Error('wallet de test absent');
  const book = await new AddressBook(wallet, NETWORK).init();
  return { wallet, book };
}

/** UTXO P2PK fictive (format IUtxoEntry du SDK), sur l'adresse donnée. */
export async function utxo(n: number, amount: bigint, address: string, index = 0) {
  const k = await loadKaspa();
  return sdkUtxo({ address, outpoint: { transactionId: txid(n), index }, amount, scriptPublicKey: k.payToAddressScript(address), blockDaaScore: 1000n, isCoinbase: false });
}
