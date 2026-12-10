// Historique des transactions de toutes les adresses du wallet : fusion de l'indexeur public (si activé)
// et de l'historique local.
//
// L'indexeur pagine adresse par adresse. Chaque adresse garde son curseur ; la liste fusionnée n'affiche
// que les transactions plus récentes que la « frontière » (la plus ancienne transaction chargée parmi les
// adresses qui ont encore des pages), pour que l'ordre chronologique reste exact. « Voir plus » charge la
// page suivante des adresses situées sur cette frontière.

import { fetchTransactionsPage, summarizeTx } from './indexer.js';
import { localEntries } from './local.js';

const PAGE = 20;
const PENDING_WINDOW_MS = 24 * 3600 * 1000; // un envoi local non indexé est affiché « en attente » pendant 24 h
const CONCURRENCY = 4;

export class HistoryService extends EventTarget {
  constructor() {
    super();
    this.networkId = null;
    this.walletKey = null;    // adresse de réception n° 0 : clé de l'historique local
    this.addresses = [];      // toutes les adresses suivies
    this.useIndexer = true;
    this.state = { status: 'none', items: [], hasMore: false, error: null };
    this._per = new Map();    // adresse → { txs: résumé[], nextBefore, done }
    this._seq = 0;
    this._timer = null;
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.dispatchEvent(new CustomEvent('change', { detail: this.state }));
  }

  configure({ networkId, walletKey, addresses, useIndexer }) {
    const list = [...new Set(addresses ?? [])];
    const sameList = list.length === this.addresses.length && list.every((a, i) => a === this.addresses[i]);
    const reset = networkId !== this.networkId || walletKey !== this.walletKey || useIndexer !== this.useIndexer;
    this.networkId = networkId;
    this.walletKey = walletKey;
    this.useIndexer = useIndexer;
    this.addresses = list;
    this._ours = new Set(list);
    if (reset) this._per = new Map();
    if (reset || !sameList) {
      for (const a of [...this._per.keys()]) if (!this._ours.has(a)) this._per.delete(a);
      this.refresh();
    }
  }

  /** Relit la première page de chaque adresse (après un envoi ou un changement de solde). */
  async refresh() {
    const seq = ++this._seq;
    if (!this.walletKey) { this._set({ status: 'none', items: [], hasMore: false, error: null }); return; }
    if (!this.useIndexer) {
      this._per = new Map();
      this._set({ status: 'local', error: null, items: this._merge(), hasMore: false });
      return;
    }
    if (this._per.size === 0) this._set({ status: 'loading', items: this._merge() });
    try {
      const pages = await mapLimit(this.addresses, CONCURRENCY, (a) => fetchTransactionsPage(this.networkId, a, { limit: PAGE }));
      if (seq !== this._seq) return;
      const per = new Map();
      this.addresses.forEach((a, i) => {
        const { txs, nextBefore } = pages[i];
        per.set(a, { txs: txs.map((t) => summarizeTx(t, this._ours)), nextBefore, done: !nextBefore });
      });
      this._per = per;
      this._set({ status: 'ok', error: null, items: this._merge(), hasMore: this._hasMore() });
    } catch (err) {
      if (seq !== this._seq) return;
      this._set({ status: 'error', error: err?.message || String(err), items: this._merge(), hasMore: false });
    }
  }

  async loadMore() {
    if (!this.useIndexer || !this._hasMore() || this.state.loadingMore) return;
    const seq = this._seq;
    const frontier = this._frontier();
    const targets = [...this._per].filter(([, p]) => !p.done && oldest(p) === frontier).map(([a]) => a);
    this._set({ loadingMore: true });
    try {
      const pages = await mapLimit(targets, CONCURRENCY, (a) => fetchTransactionsPage(this.networkId, a, { limit: PAGE, before: this._per.get(a).nextBefore }));
      if (seq !== this._seq) return;
      targets.forEach((a, i) => {
        const p = this._per.get(a);
        const known = new Set(p.txs.map((e) => e.txid));
        p.txs.push(...pages[i].txs.map((t) => summarizeTx(t, this._ours)).filter((e) => !known.has(e.txid)));
        p.nextBefore = pages[i].nextBefore;
        p.done = !pages[i].nextBefore;
      });
      this._set({ loadingMore: false, items: this._merge(), hasMore: this._hasMore(), error: null });
    } catch (err) {
      if (seq !== this._seq) return;
      this._set({ loadingMore: false, error: err?.message || String(err) });
    }
  }

  /** Relecture différée (l'indexeur a quelques secondes de retard sur le nœud). */
  refreshSoon(delayMs = 2500) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.refresh(), delayMs);
  }

  _hasMore() { return [...this._per.values()].some((p) => !p.done); }

  /** Date de la plus ancienne transaction chargée parmi les adresses qui ont encore des pages. */
  _frontier() {
    let f = -Infinity;
    for (const p of this._per.values()) if (!p.done) f = Math.max(f, oldest(p));
    return f;
  }

  _merge() {
    const local = localEntries(this.networkId, this.walletKey, (a) => this._ours?.has(a));
    if (!this.useIndexer) return local;
    const byId = new Map();
    for (const p of this._per.values()) for (const e of p.txs) if (!byId.has(e.txid)) byId.set(e.txid, e);
    const frontier = this._frontier();
    const indexed = [...byId.values()].filter((e) => e.time == null || e.time >= frontier);
    const now = Date.now();
    const pending = local
      .filter((e) => !byId.has(e.txid) && now - e.time < PENDING_WINDOW_MS)
      .map((e) => ({ ...e, confirmed: false }));
    return [...pending, ...indexed].sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  }
}

function oldest(p) {
  return p.txs.length ? Math.min(...p.txs.map((e) => e.time ?? Infinity)) : Infinity;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
