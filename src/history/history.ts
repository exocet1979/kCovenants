// Historique des transactions de toutes les adresses du wallet : fusion de l'indexeur public (si activé)
// et de l'historique local.
//
// L'indexeur pagine adresse par adresse. Chaque adresse garde son curseur ; la liste fusionnée n'affiche
// que les transactions plus récentes que la « frontière » (la plus ancienne transaction chargée parmi les
// adresses qui ont encore des pages), pour que l'ordre chronologique reste exact. « Voir plus » charge la
// page suivante des adresses situées sur cette frontière.

import { fetchTransactionsPage, summarizeTx } from './indexer.ts';
import type { TxSummary } from './indexer.ts';
import { localEntries } from './local.ts';
import type { LocalTxSummary } from './local.ts';
import { errorMessage } from '../util/json.ts';

/** Élément affiché : transaction de l'indexeur, ou envoi local (inconnu de l'indexeur ou indexeur désactivé). */
export type HistoryItem = TxSummary | LocalTxSummary;

/** none : pas de wallet ; local : indexeur désactivé ; loading / ok / error : lecture de l'indexeur. */
export type HistoryStatus = 'none' | 'local' | 'loading' | 'ok' | 'error';

/** Événement `change` du service d'historique : un CustomEvent dont le détail est l'état. */
export class HistoryEvent extends CustomEvent<HistoryState> {}

export interface HistoryState {
  status: HistoryStatus;
  items: HistoryItem[];
  hasMore: boolean;
  error: string | null;
  /** « Voir plus » en cours (absent tant qu'il n'a jamais été utilisé). */
  loadingMore?: boolean;
}

/** Pages chargées d'une adresse : résumés, curseur de la page suivante, fin atteinte. */
interface AddressPages {
  txs: TxSummary[];
  nextBefore: number | null;
  done: boolean;
}

/** `per.get(a).<reading>` : TypeError si l'adresse n'a pas (ou plus) de pages, comme l'accès direct. */
function pagesOf(per: ReadonlyMap<string, AddressPages>, a: string, reading: string): AddressPages {
  const p = per.get(a);
  if (!p) throw new TypeError(`Cannot read properties of undefined (reading '${reading}')`);
  return p;
}

/** Nos adresses pour summarizeTx : TypeError avant le premier configure, comme `ours.has` sur undefined. */
function oursOf(ours: ReadonlySet<string> | undefined): ReadonlySet<string> {
  if (!ours) throw new TypeError("Cannot read properties of undefined (reading 'has')");
  return ours;
}

const PAGE = 20;
const PENDING_WINDOW_MS = 24 * 3600 * 1000; // un envoi local non indexé est affiché « en attente » pendant 24 h
const CONCURRENCY = 4;

export class HistoryService extends EventTarget {
  declare networkId: string | null;
  declare walletKey: string | null;
  declare addresses: string[];
  declare useIndexer: boolean;
  declare state: HistoryState;
  declare _per: Map<string, AddressPages>;
  declare _seq: number;
  declare _timer: ReturnType<typeof setTimeout> | null;
  /** Nos adresses (posé par configure). */
  declare _ours: Set<string> | undefined;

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

  _set(patch: Partial<HistoryState>): void {
    this.state = { ...this.state, ...patch };
    this.dispatchEvent(new HistoryEvent('change', { detail: this.state }));
  }

  configure({ networkId, walletKey, addresses, useIndexer }: {
    networkId: string;
    /** Adresse de réception n° 0, ou null sans wallet. */
    walletKey: string | null;
    addresses?: readonly string[] | null;
    useIndexer: boolean;
  }): void {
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
  async refresh(): Promise<void> {
    const seq = ++this._seq;
    if (!this.walletKey) { this._set({ status: 'none', items: [], hasMore: false, error: null }); return; }
    if (!this.useIndexer) {
      this._per = new Map();
      this._set({ status: 'local', error: null, items: this._merge(), hasMore: false });
      return;
    }
    if (this._per.size === 0) this._set({ status: 'loading', items: this._merge() });
    try {
      const pages = await mapLimit(this.addresses, CONCURRENCY, (a) => fetchTransactionsPage(String(this.networkId), a, { limit: PAGE }));
      if (seq !== this._seq) return;
      const per = new Map<string, AddressPages>();
      this.addresses.forEach((a, i) => {
        const { txs, nextBefore } = pages[i];
        per.set(a, { txs: txs.map((t) => summarizeTx(t, oursOf(this._ours))), nextBefore, done: !nextBefore });
      });
      this._per = per;
      this._set({ status: 'ok', error: null, items: this._merge(), hasMore: this._hasMore() });
    } catch (err) {
      if (seq !== this._seq) return;
      this._set({ status: 'error', error: errorMessage(err), items: this._merge(), hasMore: false });
    }
  }

  async loadMore(): Promise<void> {
    if (!this.useIndexer || !this._hasMore() || this.state.loadingMore) return;
    const seq = this._seq;
    const frontier = this._frontier();
    const targets = [...this._per].filter(([, p]) => !p.done && oldest(p) === frontier).map(([a]) => a);
    this._set({ loadingMore: true });
    try {
      const pages = await mapLimit(targets, CONCURRENCY, (a) => fetchTransactionsPage(String(this.networkId), a, { limit: PAGE, before: pagesOf(this._per, a, 'nextBefore').nextBefore }));
      if (seq !== this._seq) return;
      targets.forEach((a, i) => {
        const p = pagesOf(this._per, a, 'txs');
        const known = new Set(p.txs.map((e) => e.txid));
        p.txs.push(...pages[i].txs.map((t) => summarizeTx(t, oursOf(this._ours))).filter((e) => !known.has(e.txid)));
        p.nextBefore = pages[i].nextBefore;
        p.done = !pages[i].nextBefore;
      });
      this._set({ loadingMore: false, items: this._merge(), hasMore: this._hasMore(), error: null });
    } catch (err) {
      if (seq !== this._seq) return;
      this._set({ loadingMore: false, error: errorMessage(err) });
    }
  }

  /** Relecture différée (l'indexeur a quelques secondes de retard sur le nœud). */
  refreshSoon(delayMs = 2500): void {
    clearTimeout(this._timer ?? undefined);
    this._timer = setTimeout(() => this.refresh(), delayMs);
  }

  _hasMore(): boolean { return [...this._per.values()].some((p) => !p.done); }

  /** Date de la plus ancienne transaction chargée parmi les adresses qui ont encore des pages. */
  _frontier(): number {
    let f = -Infinity;
    for (const p of this._per.values()) if (!p.done) f = Math.max(f, oldest(p));
    return f;
  }

  // Les dates viennent de l'indexeur ou du localStorage (`unknown`) : Number() est la conversion que les
  // comparaisons et soustractions appliquaient implicitement.
  _merge(): HistoryItem[] {
    const local = localEntries(this.networkId, this.walletKey, (a) => typeof a === 'string' && this._ours?.has(a));
    if (!this.useIndexer) return local;
    const byId = new Map<unknown, TxSummary>();
    for (const p of this._per.values()) for (const e of p.txs) if (!byId.has(e.txid)) byId.set(e.txid, e);
    const frontier = this._frontier();
    const indexed = [...byId.values()].filter((e) => e.time == null || Number(e.time) >= frontier);
    const now = Date.now();
    const pending = local
      .filter((e) => !byId.has(e.txid) && now - Number(e.time) < PENDING_WINDOW_MS)
      .map((e): LocalTxSummary => ({ ...e, confirmed: false }));
    return [...pending, ...indexed].sort((a, b) => Number(b.time ?? 0) - Number(a.time ?? 0));
  }
}

function oldest(p: AddressPages): number {
  return p.txs.length ? Math.min(...p.txs.map((e) => Number(e.time ?? Infinity))) : Infinity;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
