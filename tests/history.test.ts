// Historique (src/history/local, src/history/history) : envois enregistrés localement, fusion avec l'indexeur
// (fetch simulé), frontière chronologique, « Voir plus », envois en attente, erreurs, stockage corrompu.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { recordSend, localEntries, clearLocalHistory } from '../src/history/local.ts';
import { HistoryService, HistoryEvent } from '../src/history/history.ts';
import { resetStorage } from './helpers/fixtures.ts';

const realFetch = globalThis.fetch;
const realNow = Date.now;
beforeEach(resetStorage);
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; });

const KEY = 'kc.history.v1';
const raw = (): unknown => JSON.parse(localStorage.getItem(KEY) ?? 'null');

test('historique local : enregistrement, doublons, limite, lecture', () => {
  Date.now = () => 1000;
  recordSend({ networkId: 'testnet-10', from: 'w', to: 'x', amount: 5n, fee: 1n, txid: 't1' });
  Date.now = () => 2000;
  recordSend({ networkId: 'testnet-10', from: 'w', to: 'w2', amount: 7, fee: 2, txid: 't2' });
  recordSend({ networkId: 'testnet-10', from: 'w', to: 'y', amount: 9n, fee: 3n, txid: 't1' });
  recordSend({ networkId: 'mainnet', from: 'w', to: 'x', amount: 1n, fee: 1n, txid: 't3' });
  assert.deepEqual(raw(), {
    'testnet-10|w': [{ txid: 't2', time: 2000, to: 'w2', amount: '7', fee: '2' }, { txid: 't1', time: 1000, to: 'x', amount: '5', fee: '1' }],
    'mainnet|w': [{ txid: 't3', time: 2000, to: 'x', amount: '1', fee: '1' }],
  });
  assert.deepEqual(localEntries('testnet-10', 'w'), [
    { txid: 't2', time: 2000, confirmed: null, direction: 'out', amount: 7n, net: -9n, fee: 2n, counterparty: 'w2', isCoinbase: false, hasCovenant: false, source: 'local' },
    { txid: 't1', time: 1000, confirmed: null, direction: 'out', amount: 5n, net: -6n, fee: 1n, counterparty: 'x', isCoinbase: false, hasCovenant: false, source: 'local' },
  ]);
  // Envoi vers une de nos adresses : « self », seuls les frais comptent.
  assert.deepEqual(localEntries('testnet-10', 'w', (a) => a === 'w2')[0], { txid: 't2', time: 2000, confirmed: null, direction: 'self', amount: 0n, net: -2n, fee: 2n, counterparty: 'w2', isCoinbase: false, hasCovenant: false, source: 'local' });
  assert.deepEqual(localEntries('devnet', 'w'), []);
  for (let i = 0; i < 205; i++) recordSend({ networkId: 'devnet', from: 'w', to: 'x', amount: 1n, fee: 1n, txid: `d${i}` });
  const d = localEntries('devnet', 'w');
  assert.equal(d.length, 200);
  assert.equal(d[0].txid, 'd204');
  clearLocalHistory();
  assert.equal(localStorage.getItem(KEY), null);
});

test('historique local : stockage illisible ou corrompu', () => {
  localStorage.setItem(KEY, '{x');
  assert.deepEqual(localEntries('n', 'w'), []);
  recordSend({ networkId: 'n', from: 'w', to: 'x', amount: 1n, fee: 1n, txid: 't' });
  assert.equal(localEntries('n', 'w').length, 1);
  localStorage.setItem(KEY, JSON.stringify({ 'n|w': 'x' }));
  assert.deepEqual(localEntries('n', 'w'), []);
  localStorage.setItem(KEY, JSON.stringify({ 'n|w': [{ txid: 'a', time: 'zz', to: 3, amount: '1', fee: '0' }, 7] }));
  assert.throws(() => localEntries('n', 'w'), TypeError); // 2e entrée sans montant : BigInt(undefined)
  localStorage.setItem(KEY, JSON.stringify({ 'n|w': [{ txid: 'a', time: 'zz', to: 3, amount: '1', fee: '0' }] }));
  assert.deepEqual(localEntries('n', 'w', () => true), [{ txid: 'a', time: 'zz', confirmed: null, direction: 'self', amount: 0n, net: -0n, fee: 0n, counterparty: 3, isCoinbase: false, hasCovenant: false, source: 'local' }]);
  localStorage.setItem(KEY, JSON.stringify({ 'n|w': [null] }));
  assert.throws(() => localEntries('n', 'w'), TypeError);
  assert.throws(() => recordSend({ networkId: 'n', from: 'w', to: 'x', amount: 1n, fee: 1n, txid: 't' }), TypeError);
});

// --- Service d'historique : indexeur simulé ------------------------------------------------------------------

/** Transaction de l'indexeur : sortie de `amount` vers `to`, entrée de `from`. */
const itx = (id: string, time: number | null, from: string, to: string, amount = 10) => ({
  transaction_id: id, block_time: time, is_accepted: true,
  inputs: [{ previous_outpoint_address: from, previous_outpoint_amount: amount + 1 }],
  outputs: [{ script_public_key_address: to, amount }],
});

/** Page pleine (20 transactions, la taille demandée) : seule une page pleine annonce une page suivante. */
const full = (txs: unknown[], prefix: string, time: number) => [...txs, ...Array.from({ length: 20 - txs.length }, (_, i) => itx(`${prefix}${i}`, time + i, 'x', 'a'))];
const noFill = (v: string[]) => v.filter((x) => !/^F/.test(x));

type Page = { txs: unknown[]; next?: number };
function mockIndexer(pages: Record<string, Page[]>, calls: string[]): void {
  globalThis.fetch = async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const addr = decodeURIComponent(url.pathname.split('/')[2]);
    const before = url.searchParams.get('before');
    calls.push(`${addr}${before ? `<${before}` : ''}`);
    if (addr === 'boom') return new Response('x', { status: 503 });
    const list = pages[addr] ?? [];
    const page = before ? list.find((p, i) => i > 0 && list[i - 1].next === Number(before)) : list[0];
    const headers: Record<string, string> = page?.next ? { 'X-Next-Page-Before': String(page.next) } : {};
    return new Response(JSON.stringify(page?.txs ?? []), { headers });
  };
}

const view = (items: readonly { txid: unknown; source: string; confirmed: unknown }[]) => items.map((e) => `${String(e.txid)}:${e.source}:${String(e.confirmed)}`);
const changes = (h: HistoryService) => {
  const seen: string[] = [];
  h.addEventListener('change', (e) => { if (e instanceof HistoryEvent) seen.push(String(e.detail.status)); });
  return seen;
};

test('service : sans wallet, historique local seul, puis indexeur avec pagination et frontière', async () => {
  const h = new HistoryService();
  assert.deepEqual({ ...h.state }, { status: 'none', items: [], hasMore: false, error: null });
  assert.equal(h.networkId, null);
  const seen = changes(h);
  h.configure({ networkId: 'testnet-10', walletKey: null, addresses: ['a'], useIndexer: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(seen, ['none']);

  Date.now = () => 10_000;
  recordSend({ networkId: 'testnet-10', from: 'a', to: 'z', amount: 1n, fee: 1n, txid: 'L1' });
  recordSend({ networkId: 'testnet-10', from: 'a', to: 'z', amount: 1n, fee: 1n, txid: 'T1' });
  h.configure({ networkId: 'testnet-10', walletKey: 'a', addresses: ['a', 'a'], useIndexer: false });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.state.status, 'local');
  assert.deepEqual(view(h.state.items), ['T1:local:null', 'L1:local:null']);
  assert.deepEqual(h.addresses, ['a']);

  // Indexeur : a a deux pages (curseur 500), b une seule. Frontière = plus ancienne transaction chargée de a.
  const calls: string[] = [];
  mockIndexer({
    a: [{ txs: full([itx('T1', 9000, 'a', 'z'), itx('A2', 1000, 'x', 'a')], 'F', 2000), next: 500 }, { txs: [itx('A3', 400, 'x', 'a'), itx('A2', 1000, 'x', 'a')] }],
    b: [{ txs: [itx('B1', 5000, 'b', 'a'), itx('B0', 200, 'x', 'b'), itx('BN', null, 'x', 'b')] }],
  }, calls);
  seen.length = 0;
  h.configure({ networkId: 'testnet-10', walletKey: 'a', addresses: ['a', 'b'], useIndexer: true });
  assert.equal(h.state.status, 'loading');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seen, ['loading', 'ok']);
  assert.deepEqual(calls, ['a', 'b']);
  // L1 (local, non indexé, récent) : en attente ; T1 indexé remplace l'entrée locale ; B0 masqué (avant la frontière).
  assert.deepEqual(noFill(view(h.state.items)), ['L1:local:false', 'T1:indexer:true', 'B1:indexer:true', 'A2:indexer:true', 'BN:indexer:true']);
  assert.equal(h.state.hasMore, true);
  assert.equal(h.state.items[2].direction, 'self');

  calls.length = 0;
  const more = h.loadMore();
  assert.equal(h.state.loadingMore, true);
  await h.loadMore(); // déjà en cours : ignoré
  await more;
  assert.deepEqual(calls, ['a<500']);
  assert.equal(h.state.loadingMore, false);
  assert.equal(h.state.hasMore, false);
  assert.deepEqual(noFill(view(h.state.items)), ['L1:local:false', 'T1:indexer:true', 'B1:indexer:true', 'A2:indexer:true', 'A3:indexer:true', 'B0:indexer:true', 'BN:indexer:true']);
  calls.length = 0;
  await h.loadMore();
  assert.deepEqual(calls, []);

  // Envoi local trop ancien : plus affiché en attente.
  Date.now = () => 10_000 + 24 * 3600 * 1000;
  await h.refresh();
  assert.deepEqual(noFill(view(h.state.items)).slice(0, 2), ['T1:indexer:true', 'B1:indexer:true']);

  // Même configuration : pas de relecture.
  calls.length = 0;
  h.configure({ networkId: 'testnet-10', walletKey: 'a', addresses: ['a', 'b'], useIndexer: true });
  assert.deepEqual(calls, []);
  // Adresse retirée : relecture des adresses restantes.
  h.configure({ networkId: 'testnet-10', walletKey: 'a', addresses: ['a'], useIndexer: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, ['a']);
});

test('service : erreurs de l’indexeur, réponses obsolètes, relecture différée', async () => {
  const calls: string[] = [];
  mockIndexer({ a: [{ txs: full([itx('A1', 100, 'x', 'a')], 'F', 200), next: 50 }] }, calls);
  const h = new HistoryService();
  h.configure({ networkId: 'testnet-10', walletKey: 'a', addresses: ['a', 'boom'], useIndexer: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.state.status, 'error');
  assert.equal(h.state.error, 'Indexeur : erreur HTTP 503.');
  assert.equal(h.state.hasMore, false);

  h.configure({ networkId: 'testnet-10', walletKey: 'a', addresses: ['a'], useIndexer: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.state.status, 'ok');
  assert.equal(h.state.error, null);
  // Page suivante en erreur : l'erreur est affichée, la liste reste.
  globalThis.fetch = async () => new Response('x', { status: 500 });
  await h.loadMore();
  assert.equal(h.state.error, 'Indexeur : erreur HTTP 500.');
  assert.equal(h.state.loadingMore, false);
  assert.deepEqual(noFill(view(h.state.items)), ['A1:indexer:true']);
  assert.equal(h.state.items.length, 20);

  // Réponse obsolète : une relecture plus récente l'emporte.
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  globalThis.fetch = async () => { await gate; return new Response(JSON.stringify([itx('OLD', 1, 'x', 'a')])); };
  const stale = h.refresh();
  mockIndexer({ a: [{ txs: [itx('NEW', 2, 'x', 'a')] }] }, calls);
  await h.refresh();
  release();
  await stale;
  assert.deepEqual(view(h.state.items), ['NEW:indexer:true']);

  // Réseau sans indexeur.
  h.configure({ networkId: 'devnet', walletKey: 'a', addresses: ['a'], useIndexer: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.state.error, 'Aucun indexeur connu pour devnet.');

  calls.length = 0;
  mockIndexer({}, calls);
  h.configure({ networkId: 'testnet-10', walletKey: 'a', addresses: ['a'], useIndexer: true });
  await new Promise((r) => setTimeout(r, 20));
  calls.length = 0;
  h.refreshSoon(5);
  h.refreshSoon(5);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(calls, ['a']);
});
