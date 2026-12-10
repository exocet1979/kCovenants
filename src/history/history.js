// Historique des transactions : fusion de l'indexeur public (si activé) et de l'historique local.

import { fetchTransactionsPage, summarizeTx } from './indexer.js';
import { localEntries } from './local.js';

const PAGE = 20;
const PENDING_WINDOW_MS = 24 * 3600 * 1000; // un envoi local non indexé est affiché « en attente » pendant 24 h

export class HistoryService extends EventTarget {
  constructor() {
    super();
    this.networkId = null;
    this.address = null;
    this.useIndexer = true;
    this.state = { status: 'none', items: [], hasMore: false, error: null };
    this._indexed = [];
    this._nextBefore = null;
    this._seq = 0;
    this._timer = null;
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.dispatchEvent(new CustomEvent('change', { detail: this.state }));
  }

  configure({ networkId, address, useIndexer }) {
    const changed = networkId !== this.networkId || address !== this.address || useIndexer !== this.useIndexer;
    this.networkId = networkId;
    this.address = address;
    this.useIndexer = useIndexer;
    if (changed) {
      this._indexed = [];
      this._nextBefore = null;
      this.refresh();
    }
  }

  /** Relit la première page (après un envoi ou un changement de solde). */
  async refresh() {
    const seq = ++this._seq;
    if (!this.address) { this._set({ status: 'none', items: [], hasMore: false, error: null }); return; }
    if (!this.useIndexer) {
      this._indexed = [];
      this._nextBefore = null;
      this._set({ status: 'local', error: null, items: this._merge(), hasMore: false });
      return;
    }
    if (this._indexed.length === 0) this._set({ status: 'loading', items: this._merge() });
    try {
      const { txs, nextBefore } = await fetchTransactionsPage(this.networkId, this.address, { limit: PAGE });
      if (seq !== this._seq) return;
      this._indexed = txs.map((t) => summarizeTx(t, this.address));
      this._nextBefore = nextBefore;
      this._set({ status: 'ok', error: null, items: this._merge(), hasMore: !!nextBefore });
    } catch (err) {
      if (seq !== this._seq) return;
      this._set({ status: 'error', error: err?.message || String(err), items: this._merge(), hasMore: false });
    }
  }

  async loadMore() {
    if (!this.useIndexer || !this._nextBefore || this.state.loadingMore) return;
    const seq = this._seq;
    this._set({ loadingMore: true });
    try {
      const { txs, nextBefore } = await fetchTransactionsPage(this.networkId, this.address, { limit: PAGE, before: this._nextBefore });
      if (seq !== this._seq) return;
      const known = new Set(this._indexed.map((e) => e.txid));
      this._indexed.push(...txs.map((t) => summarizeTx(t, this.address)).filter((e) => !known.has(e.txid)));
      this._nextBefore = nextBefore;
      this._set({ loadingMore: false, items: this._merge(), hasMore: !!nextBefore, error: null });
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

  _merge() {
    const local = localEntries(this.networkId, this.address);
    if (!this.useIndexer) return local;
    const indexed = new Set(this._indexed.map((e) => e.txid));
    const now = Date.now();
    const pending = local
      .filter((e) => !indexed.has(e.txid) && now - e.time < PENDING_WINDOW_MS)
      .map((e) => ({ ...e, confirmed: false }));
    return [...pending, ...this._indexed].sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  }
}
