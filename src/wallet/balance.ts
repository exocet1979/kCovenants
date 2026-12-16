// Suivi du solde total d'un ensemble d'adresses (wallet HD) via le nœud connecté.
//
// - Lecture : getBalancesByAddresses (nécessite un nœud avec index UTXO, `--utxoindex`).
// - Mise à jour en direct : subscribeUtxosChanged(adresses) ; à chaque notification, les soldes sont relus
//   (on ne recalcule pas à partir des deltas, la source de vérité reste le nœud).
// - Les abonnements sont refaits à chaque connexion vérifiée (événement `ready`).

import { Status } from '../node/connection.ts';
import type { RpcClient } from '../../vendor/kaspa/kaspa.js';
import type { BalancesRpc } from './addresses.ts';
import { prop, eventDetail, errorMessage } from '../util/json.ts';

export const BalanceStatus = Object.freeze({
  NONE: 'none',         // pas d'adresse (pas de wallet)
  OFFLINE: 'offline',   // pas de nœud connecté
  LOADING: 'loading',
  OK: 'ok',
  NO_INDEX: 'no-index', // le nœud n'a pas d'index UTXO
  ERROR: 'error',
});
export type BalanceStatusValue = (typeof BalanceStatus)[keyof typeof BalanceStatus];

/** État publié par le suivi de solde (événement `change`). */
export interface BalanceState {
  status: BalanceStatusValue;
  /** Solde par adresse suivie (sompi). */
  byAddress: Map<string, bigint>;
  /** Solde total (sompi), null tant qu'il n'est pas connu. */
  sompi?: bigint | null;
  updatedAt?: Date | null;
  error?: string | null;
  /** Nœud non synchronisé : solde possiblement incomplet. */
  partial?: boolean;
}

/** Ce que le suivi de solde utilise de la connexion au nœud (NodeConnection). */
export interface BalanceSource extends EventTarget {
  readonly isReady: boolean;
  readonly state: { readonly status: string; readonly info?: { readonly hasUtxoIndex: boolean } | null };
  readonly rpc: (Pick<RpcClient, 'subscribeUtxosChanged' | 'unsubscribeUtxosChanged'> & BalancesRpc) | null;
}

/** Événement `change` du suivi de solde : un CustomEvent dont le détail est l'état. */
export class BalanceEvent extends CustomEvent<BalanceState> {}

export const SOMPI_PER_KAS = 100_000_000n;

export class BalanceTracker extends EventTarget {
  connection: BalanceSource;
  addresses: string[];
  /** Adresses abonnées sur la connexion courante. */
  subscribed: Set<string>;
  state: BalanceState;
  _seq: number;
  _timer: ReturnType<typeof setTimeout> | null;

  constructor(connection: BalanceSource) {
    super();
    this.connection = connection;
    this.addresses = [];
    this.subscribed = new Set(); // adresses abonnées sur la connexion courante
    this.state = { status: BalanceStatus.NONE, byAddress: new Map() };
    this._seq = 0;
    this._timer = null;

    connection.addEventListener('ready', () => {
      this.subscribed = new Set(); // nouvelle connexion : les anciens abonnements n'existent plus
      this.refresh();
    });
    connection.addEventListener('change', (e) => {
      const s = prop(eventDetail(e), 'status');
      if (this.addresses.length && s !== Status.CONNECTED && s !== Status.UNSYNCED && this.state.status !== BalanceStatus.OFFLINE) {
        // Le dernier solde connu reste affiché, marqué comme non à jour.
        this._set({ status: BalanceStatus.OFFLINE });
      }
    });
    connection.addEventListener('utxos-changed', () => {
      clearTimeout(this._timer ?? undefined);
      this._timer = setTimeout(() => this.refresh(), 250);
    });
  }

  _set(patch: Partial<BalanceState>): void {
    this.state = { ...this.state, ...patch };
    this.dispatchEvent(new BalanceEvent('change', { detail: this.state }));
  }

  /** Change l'ensemble des adresses suivies ([] = aucune). Le dernier solde connu est conservé si la liste s'étend. */
  async setAddresses(addresses: readonly string[]): Promise<void> {
    const next = [...new Set(addresses)];
    const same = next.length === this.addresses.length && next.every((a, i) => a === this.addresses[i]);
    if (same) return;
    const removed = [...this.subscribed].filter((a) => !next.includes(a));
    const wasEmpty = this.addresses.length === 0;
    const reset = next.length === 0 || !this.addresses.some((a) => next.includes(a));
    this.addresses = next;
    if (reset) {
      this._set({ status: next.length ? BalanceStatus.OFFLINE : BalanceStatus.NONE, sompi: null, byAddress: new Map(), updatedAt: null, error: null });
    }
    if (removed.length && this.connection.isReady) {
      try { await this.connection.rpc?.unsubscribeUtxosChanged(removed); } catch { /* best effort */ }
      removed.forEach((a) => this.subscribed.delete(a));
    }
    if (next.length || !wasEmpty) await this.refresh();
  }

  async refresh(): Promise<void> {
    const addresses = this.addresses;
    if (!addresses.length) return;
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
      // Connexion prête sans client RPC : impossible (isReady l'exige) ; traité comme une erreur du nœud.
      if (!rpc) throw new TypeError('Client RPC absent.');
      const toSubscribe = addresses.filter((a) => !this.subscribed.has(a));
      if (toSubscribe.length) {
        await rpc.subscribeUtxosChanged(toSubscribe);
        toSubscribe.forEach((a) => this.subscribed.add(a));
      }
      const { entries } = await rpc.getBalancesByAddresses({ addresses });
      if (seq !== this._seq || addresses !== this.addresses) return;
      const byAddress = new Map<string, bigint>();
      let total = 0n;
      for (const e of entries) {
        const b = BigInt(e.balance ?? 0n);
        byAddress.set(e.address?.toString?.() ?? String(e.address), b);
        total += b;
      }
      this._set({
        status: BalanceStatus.OK,
        sompi: total,
        byAddress,
        updatedAt: new Date(),
        partial: conn.state.status === Status.UNSYNCED,
        error: null,
      });
    } catch (err) {
      if (seq !== this._seq || addresses !== this.addresses) return;
      this._set({ status: BalanceStatus.ERROR, error: errorMessage(err) });
    }
  }

  /** Adresses suivies ayant actuellement des fonds. */
  fundedAddresses(): string[] {
    return [...(this.state.byAddress ?? new Map<string, bigint>())].filter(([, b]) => b > 0n).map(([a]) => a);
  }
}

/** Formate un montant en sompi (1 KAS = 10^8 sompi) en notation française, sans perte de précision. */
export function formatKas(sompi: bigint | number | string | null | undefined, { maxDecimals = 8 }: { maxDecimals?: number } = {}): string {
  if (sompi === null || sompi === undefined) return '—';
  const v = BigInt(sompi);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / SOMPI_PER_KAS;
  let frac = (abs % SOMPI_PER_KAS).toString().padStart(8, '0').slice(0, maxDecimals).replace(/0+$/, '');
  const wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f'); // espace fine insécable
  return `${neg ? '-' : ''}${wholeStr}${frac ? `,${frac}` : ''}`;
}

export function unitFor(networkId: string | null | undefined): 'TKAS' | 'KAS' {
  return networkId?.startsWith('testnet') ? 'TKAS' : 'KAS';
}
