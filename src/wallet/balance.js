// Suivi du solde d'une adresse via le nœud connecté.
//
// - Lecture : getBalanceByAddress (nécessite un nœud avec index UTXO, `--utxoindex`).
// - Mise à jour en direct : subscribeUtxosChanged([adresse]) ; à chaque notification, le solde est relu
//   (on ne recalcule pas le solde à partir des deltas, la source de vérité reste le nœud).
// - Les abonnements sont refaits à chaque connexion vérifiée (événement `ready`).

import { Status } from '../node/connection.js';

export const BalanceStatus = Object.freeze({
  NONE: 'none',         // pas d'adresse (pas de wallet)
  OFFLINE: 'offline',   // pas de nœud connecté
  LOADING: 'loading',
  OK: 'ok',
  NO_INDEX: 'no-index', // le nœud n'a pas d'index UTXO
  ERROR: 'error',
});

export const SOMPI_PER_KAS = 100_000_000n;

export class BalanceTracker extends EventTarget {
  constructor(connection) {
    super();
    this.connection = connection;
    this.address = null;
    this.subscribed = null; // adresse abonnée sur la connexion courante
    this.state = { status: BalanceStatus.NONE };
    this._seq = 0;
    this._timer = null;

    connection.addEventListener('ready', () => {
      this.subscribed = null; // nouvelle connexion : les anciens abonnements n'existent plus
      this.refresh();
    });
    connection.addEventListener('change', (e) => {
      const s = e.detail.status;
      if (this.address && ![Status.CONNECTED, Status.UNSYNCED].includes(s) && this.state.status !== BalanceStatus.OFFLINE) {
        // Le dernier solde connu reste affiché, marqué comme non à jour.
        this._set({ status: BalanceStatus.OFFLINE });
      }
    });
    connection.addEventListener('utxos-changed', () => {
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this.refresh(), 250);
    });
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.dispatchEvent(new CustomEvent('change', { detail: this.state }));
  }

  /** Change l'adresse suivie (null = aucune). */
  async setAddress(address) {
    if (address === this.address) return;
    const previous = this.subscribed;
    this.address = address;
    this._set({ status: address ? BalanceStatus.OFFLINE : BalanceStatus.NONE, address, sompi: null, updatedAt: null, error: null });
    if (previous && this.connection.isReady) {
      try { await this.connection.rpc.unsubscribeUtxosChanged([previous]); } catch { /* best effort */ }
    }
    this.subscribed = null;
    await this.refresh();
  }

  async refresh() {
    const address = this.address;
    if (!address) return;
    const conn = this.connection;
    if (!conn.isReady) {
      this._set({ status: BalanceStatus.OFFLINE });
      return;
    }
    if (!conn.state.info?.hasUtxoIndex) {
      this._set({ status: BalanceStatus.NO_INDEX });
      return;
    }

    const seq = ++this._seq;
    if (this.state.sompi == null) this._set({ status: BalanceStatus.LOADING });
    try {
      const rpc = conn.rpc;
      if (this.subscribed !== address) {
        await rpc.subscribeUtxosChanged([address]);
        this.subscribed = address;
      }
      const { balance } = await rpc.getBalanceByAddress({ address });
      if (seq !== this._seq || address !== this.address) return;
      this._set({
        status: BalanceStatus.OK,
        sompi: BigInt(balance),
        updatedAt: new Date(),
        partial: conn.state.status === Status.UNSYNCED,
        error: null,
      });
    } catch (err) {
      if (seq !== this._seq || address !== this.address) return;
      this._set({ status: BalanceStatus.ERROR, error: err?.message || String(err) });
    }
  }
}

/** Formate un montant en sompi (1 KAS = 10^8 sompi) en notation française, sans perte de précision. */
export function formatKas(sompi, { maxDecimals = 8 } = {}) {
  if (sompi === null || sompi === undefined) return '—';
  const v = BigInt(sompi);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / SOMPI_PER_KAS;
  let frac = (abs % SOMPI_PER_KAS).toString().padStart(8, '0').slice(0, maxDecimals).replace(/0+$/, '');
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${neg ? '-' : ''}${wholeStr}${frac ? `,${frac}` : ''}`;
}

export function unitFor(networkId) {
  return networkId?.startsWith('testnet') ? 'TKAS' : 'KAS';
}
