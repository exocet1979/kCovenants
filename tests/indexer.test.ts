// Client de l'indexeur (src/history/indexer) : lecture des montants en BigInt, résumé des transactions,
// requêtes (fetch simulé : aucune requête réseau réelle).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { indexerHost, explorerTxUrl, fetchTransactionsPage, fetchActive, summarizeTx, INDEXERS, EXPLORERS } from '../src/history/indexer.ts';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const requests: { url: string; init: RequestInit | undefined }[] = [];
function mockFetch(body: string, init: ResponseInit = {}): void {
  requests.length = 0;
  globalThis.fetch = async (url: string | URL | Request, req?: RequestInit) => {
    requests.push({ url: String(url), init: req });
    return new Response(body, init);
  };
}

test('hôtes et liens explorateur', () => {
  assert.deepEqual(Object.keys(INDEXERS), ['testnet-10', 'mainnet']);
  assert.deepEqual(Object.keys(EXPLORERS), ['testnet-10', 'mainnet']);
  assert.equal(indexerHost('testnet-10'), 'api-tn10.kaspa.org');
  assert.equal(indexerHost('devnet'), null);
  assert.equal(explorerTxUrl('mainnet', 'ab'.repeat(32)), `https://explorer.kaspa.org/txs/${'ab'.repeat(32)}`);
  assert.equal(explorerTxUrl('mainnet', 'AB'.repeat(32)), null);
  assert.equal(explorerTxUrl('devnet', 'ab'.repeat(32)), null);
});

test('page de transactions : montants exacts au-delà de 2^53, pagination', async () => {
  const big = '123456789012345678901';
  mockFetch(`[{"transaction_id":"t1","outputs":[{"amount":${big}}],"inputs":[{"previous_outpoint_amount":5}],"x":{"amount":null}}]`, { headers: { 'X-Next-Page-Before': '1700' } });
  const page = await fetchTransactionsPage('testnet-10', 'kaspatest:qq', { limit: 1, before: 99 });
  assert.equal(page.nextBefore, 1700);
  assert.deepEqual(page.txs, [{ transaction_id: 't1', outputs: [{ amount: BigInt(big) }], inputs: [{ previous_outpoint_amount: 5n }], x: { amount: null } }]);
  assert.equal(requests[0]?.url, 'https://api-tn10.kaspa.org/addresses/kaspatest%3Aqq/full-transactions-page?limit=1&resolve_previous_outpoints=light&before=99');
  assert.equal(requests[0]?.init?.credentials, 'omit');
  assert.equal(requests[0]?.init?.referrerPolicy, 'no-referrer');

  mockFetch('[]', { headers: { 'X-Next-Page-Before': '1700' } });
  assert.deepEqual(await fetchTransactionsPage('testnet-10', 'a'), { txs: [], nextBefore: null });
  assert.equal(requests[0]?.url.includes('before='), false);
  mockFetch('{}');
  await assert.rejects(fetchTransactionsPage('testnet-10', 'a'), /Réponse inattendue/);
  mockFetch('err', { status: 500 });
  await assert.rejects(fetchTransactionsPage('testnet-10', 'a'), /erreur HTTP 500/);
  globalThis.fetch = async () => { throw new TypeError('réseau'); };
  await assert.rejects(fetchTransactionsPage('testnet-10', 'a'), /Indexeur injoignable/);
  await assert.rejects(fetchTransactionsPage('devnet', 'a'), /Aucun indexeur connu pour devnet/);
});

test('adresses actives', async () => {
  mockFetch('[{"address":"a","active":true},{"address":"b","active":false},{"address":"z","active":true},null]');
  assert.deepEqual(await fetchActive('mainnet', ['a', 'b']), ['a']);
  assert.equal(requests[0]?.url, 'https://api.kaspa.org/addresses/active');
  assert.equal(requests[0]?.init?.method, 'POST');
  assert.equal(requests[0]?.init?.body, '{"addresses":["a","b"]}');
  mockFetch('{"x":1}');
  await assert.rejects(fetchActive('mainnet', ['a']), /Réponse inattendue/);
  await assert.rejects(fetchActive('devnet', ['a']), /Aucun indexeur/);
});

test('résumé d’une transaction', () => {
  const tx = {
    transaction_id: 't', block_time: 1700, is_accepted: true,
    inputs: [{ previous_outpoint_amount: 1000n, previous_outpoint_address: 'moi' }],
    outputs: [{ amount: 600n, script_public_key_address: 'autre' }, { amount: 390n, script_public_key_address: 'moi' }],
  };
  assert.deepEqual(summarizeTx(tx, 'moi'), {
    txid: 't', time: 1700, confirmed: true, direction: 'out', amount: 600n, net: -610n, fee: 10n,
    counterparty: 'autre', isCoinbase: false, hasCovenant: false, source: 'indexer',
  });
  const incoming = { transaction_id: 'u', inputs: [{ previous_outpoint_amount: 50n, previous_outpoint_address: 'x' }, { previous_outpoint_amount: null }], outputs: [{ amount: 40n, script_public_key_address: 'moi', covenant_id: 'c' }] };
  assert.deepEqual(summarizeTx(incoming, new Set(['moi'])), {
    txid: 'u', time: null, confirmed: false, direction: 'in', amount: 40n, net: 40n, fee: null,
    counterparty: 'x', isCoinbase: false, hasCovenant: true, source: 'indexer',
  });
  const self = { transaction_id: 's', inputs: [{ previous_outpoint_amount: 100n, previous_outpoint_address: 'moi' }], outputs: [{ amount: 98n, script_public_key_address: 'moi2' }] };
  assert.equal(summarizeTx(self, new Set(['moi', 'moi2'])).direction, 'self');
  const coinbase = summarizeTx({ transaction_id: 'cb', outputs: [{ amount: 5 }] }, 'moi');
  assert.deepEqual([coinbase.isCoinbase, coinbase.direction, coinbase.fee, coinbase.counterparty, coinbase.amount], [true, 'in', null, null, 0n]);
});
