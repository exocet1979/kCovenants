// Gestion de la connexion à un nœud Kaspa via wRPC (SDK WASM officiel).
//
// Une connexion n'est considérée comme « établie » que si :
//   1. le WebSocket wRPC est ouvert (événement `connect`),
//   2. `getServerInfo()` répond,
//   3. le `networkId` annoncé par le nœud correspond au réseau choisi.
// Le nœud doit aussi être synchronisé pour être utilisable ; sinon l'état est « connecté, non synchronisé ».

import { loadKaspa } from './kaspa.js';

export const NETWORKS = [
  { id: 'testnet-10', label: 'Testnet 10', defaultPort: 17210 },
];

export const Status = Object.freeze({
  IDLE: 'idle',
  LOADING: 'loading',       // chargement du SDK WASM
  CONNECTING: 'connecting', // ouverture du WebSocket
  VERIFYING: 'verifying',   // getServerInfo + vérification du réseau
  CONNECTED: 'connected',   // vérifié et synchronisé
  UNSYNCED: 'unsynced',     // vérifié mais nœud non synchronisé
  ERROR: 'error',
});

const CONNECT_TIMEOUT_MS = 10_000;

export class NodeConnection extends EventTarget {
  constructor() {
    super();
    this.rpc = null;
    this.state = { status: Status.IDLE };
    this._attempt = 0;
  }

  _set(patch) {
    this.state = { ...this.state, ...patch };
    this.dispatchEvent(new CustomEvent('change', { detail: this.state }));
  }

  /**
   * @param {{ networkId: string, mode: 'resolver' | 'url', url?: string }} config
   */
  async connect(config) {
    await this.disconnect();
    const attempt = ++this._attempt;
    const stale = () => attempt !== this._attempt;

    this._set({
      status: Status.LOADING, error: null, info: null, url: null,
      networkId: config.networkId, mode: config.mode, latencyMs: null, daaScore: null,
    });

    try {
      const { RpcClient, Resolver, Encoding, ConnectStrategy } = await loadKaspa();
      if (stale()) return;

      const rpcConfig = { networkId: config.networkId, encoding: Encoding.Borsh };
      if (config.mode === 'resolver') {
        rpcConfig.resolver = new Resolver();
      } else {
        const url = (config.url || '').trim();
        if (!/^wss?:\/\/[^\s]+$/i.test(url)) {
          throw new Error('URL invalide : elle doit commencer par ws:// ou wss://');
        }
        rpcConfig.url = url;
      }

      const rpc = new RpcClient(rpcConfig);
      this.rpc = rpc;

      rpc.addEventListener('connect', () => {
        if (stale()) return;
        // Les abonnements doivent être refaits à chaque (re)connexion.
        this._verify(rpc, config.networkId, attempt).catch(() => {});
      });
      rpc.addEventListener('disconnect', () => {
        if (stale()) return;
        if (this.state.status !== Status.IDLE) {
          this._set({ status: Status.CONNECTING, error: 'Connexion perdue, reconnexion…' });
        }
      });
      rpc.addEventListener('virtual-daa-score-changed', (event) => {
        if (stale()) return;
        const score = event?.data?.virtualDaaScore;
        if (score !== undefined) this._set({ daaScore: BigInt(score) });
      });
      rpc.addEventListener('utxos-changed', (event) => {
        if (stale()) return;
        this.dispatchEvent(new CustomEvent('utxos-changed', { detail: event?.data }));
      });

      this._set({ status: Status.CONNECTING });
      await rpc.connect({
        blockAsyncConnect: true,
        strategy: ConnectStrategy.Fallback,
        timeoutDuration: CONNECT_TIMEOUT_MS,
      });
      if (stale()) return;
      // Si l'événement `connect` a déjà été traité, _verify est en cours ou terminé.
      if (this.state.status === Status.CONNECTING) {
        await this._verify(rpc, config.networkId, attempt);
      }
    } catch (err) {
      if (stale()) return;
      await this._teardown();
      this._set({ status: Status.ERROR, error: describeError(err) });
    }
  }

  async _verify(rpc, expectedNetwork, attempt) {
    const stale = () => attempt !== this._attempt;
    if (this.state.status === Status.VERIFYING) return;
    this._set({ status: Status.VERIFYING, url: rpc.url ?? null, error: null });
    try {
      const t0 = performance.now();
      const info = await rpc.getServerInfo();
      const latencyMs = Math.round(performance.now() - t0);
      if (stale()) return;

      if (info.networkId !== expectedNetwork) {
        throw new Error(
          `Réseau inattendu : le nœud est sur « ${info.networkId} », attendu « ${expectedNetwork} ». Connexion refusée.`,
        );
      }

      const dag = await rpc.getBlockDagInfo();
      if (stale()) return;

      await rpc.subscribeVirtualDaaScoreChanged();
      if (stale()) return;

      this._set({
        status: info.isSynced ? Status.CONNECTED : Status.UNSYNCED,
        url: rpc.url ?? null,
        latencyMs,
        daaScore: BigInt(info.virtualDaaScore),
        verifiedAt: new Date(),
        info: {
          serverVersion: info.serverVersion,
          networkId: info.networkId,
          isSynced: info.isSynced,
          hasUtxoIndex: info.hasUtxoIndex,
          rpcApiVersion: Array.isArray(info.rpcApiVersion) ? info.rpcApiVersion.join('.') : String(info.rpcApiVersion),
          blockCount: BigInt(dag.blockCount),
          difficulty: dag.difficulty,
        },
      });
      // Connexion vérifiée (aussi après chaque reconnexion) : les modules peuvent (re)faire leurs abonnements.
      this.dispatchEvent(new CustomEvent('ready', { detail: this.state }));
    } catch (err) {
      if (stale()) return;
      await this._teardown();
      this._set({ status: Status.ERROR, error: describeError(err) });
      throw err;
    }
  }

  /** Mesure la latence aller-retour avec un ping RPC. */
  async ping() {
    if (!this.rpc?.isConnected) return null;
    const t0 = performance.now();
    await this.rpc.ping();
    const latencyMs = Math.round(performance.now() - t0);
    this._set({ latencyMs });
    return latencyMs;
  }

  /** Connexion vérifiée et utilisable pour des requêtes. */
  get isReady() {
    return !!this.rpc?.isConnected && (this.state.status === Status.CONNECTED || this.state.status === Status.UNSYNCED);
  }

  async _teardown() {
    const rpc = this.rpc;
    this.rpc = null;
    if (!rpc) return;
    try { rpc.removeAllEventListeners(); } catch { /* ignore */ }
    try { await rpc.disconnect(); } catch { /* ignore */ }
  }

  async disconnect() {
    this._attempt++;
    await this._teardown();
    if (this.state.status !== Status.IDLE) {
      this._set({ status: Status.IDLE, error: null, latencyMs: null, daaScore: null, info: null, url: null });
    }
  }
}

function describeError(err) {
  if (!err) return 'Erreur inconnue';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}
