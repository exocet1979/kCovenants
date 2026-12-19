// Gestion de la connexion à un nœud Kaspa via wRPC (SDK WASM officiel).
//
// Une connexion n'est considérée comme « établie » que si :
//   1. le WebSocket wRPC est ouvert (événement `connect`),
//   2. `getServerInfo()` répond,
//   3. le `networkId` annoncé par le nœud correspond au réseau choisi.
// Le nœud doit aussi être synchronisé pour être utilisable ; sinon l'état est « connecté, non synchronisé ».

import { loadKaspa } from './kaspa.ts';
import type { IRpcConfig, RpcClient } from '../../vendor/kaspa/kaspa.js';
import type { NodeMode } from '../settings.ts';
import { prop, toBigInt, errorMessage } from '../util/json.ts';

export const Status = Object.freeze({
  IDLE: 'idle',
  LOADING: 'loading',       // chargement du SDK WASM
  CONNECTING: 'connecting', // ouverture du WebSocket
  VERIFYING: 'verifying',   // getServerInfo + vérification du réseau
  CONNECTED: 'connected',   // vérifié et synchronisé
  UNSYNCED: 'unsynced',     // vérifié mais nœud non synchronisé
  ERROR: 'error',
});
export type ConnectionStatus = (typeof Status)[keyof typeof Status];

/** Informations vérifiées du nœud connecté. */
export interface NodeInfo {
  serverVersion: string;
  networkId: string;
  isSynced: boolean;
  hasUtxoIndex: boolean;
  rpcApiVersion: string;
  blockCount: bigint;
  difficulty: number;
}

/** État publié par la connexion (événements `change` et `ready`). */
export interface ConnectionState {
  status: ConnectionStatus;
  error?: string | null;
  info?: NodeInfo | null;
  url?: string | null;
  networkId?: string;
  mode?: NodeMode;
  latencyMs?: number | null;
  daaScore?: bigint | null;
  verifiedAt?: Date;
}

export interface ConnectConfig {
  networkId: string;
  mode: NodeMode;
  url?: string;
}

/** Événement `change` / `ready` : un CustomEvent dont le détail est l'état de la connexion. */
export class ConnectionEvent extends CustomEvent<ConnectionState> {}

const CONNECT_TIMEOUT_MS = 8_000;
const RECONNECT_GRACE_MS = 20_000;

// Serveurs « resolver » publics de Kaspa : ce sont ceux de la configuration intégrée au SDK officiel
// (rusty-kaspa v2.1.0). Le Resolver du SDK en interroge un seul, tiré au hasard ; or une partie d'entre eux
// refuse les requêtes venant d'un site web (CORS) ou ne répond pas, ce qui faisait échouer la connexion
// selon le tirage. Ici, on les interroge tous en parallèle et on garde les nœuds proposés par ceux qui répondent.
const RESOLVER_GROUPS = [
  { template: 'kaspa.stream', nodes: ['eric', 'maxim', 'sean', 'troy'] },
  { template: 'kaspa.red', nodes: ['john', 'mike', 'paul', 'alex'] },
  { template: 'kaspa.green', nodes: ['jake', 'mark', 'adam', 'liam'] },
  { template: 'kaspa.blue', nodes: ['noah', 'ryan', 'jack', 'luke'] },
];
const RESOLVE_TIMEOUT_MS = 6_000;
const RESOLVE_SETTLE_MS = 1_200; // après la première réponse, on attend un peu les suivantes

/**
 * Interroge tous les resolvers en parallèle et renvoie les URL wRPC (wss://) proposées, sans doublon,
 * dans l'ordre d'arrivée des réponses.
 */
export async function resolveNodes(networkId: string): Promise<string[]> {
  const urls: string[] = [];
  const ctrl = new AbortController();
  const done = new Promise<void>((resolve) => {
    const hard = setTimeout(resolve, RESOLVE_TIMEOUT_MS);
    let armed = false;
    const settle = (): void => { if (!armed) { armed = true; setTimeout(() => { clearTimeout(hard); resolve(); }, RESOLVE_SETTLE_MS); } };
    const queries = RESOLVER_GROUPS.flatMap((g) => g.nodes.map(async (n) => {
      try {
        const res = await fetch(`https://${n}.${g.template}/v2/kaspa/${networkId}/tls/wrpc/borsh`, {
          signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
        });
        if (!res.ok) return;
        const body: unknown = await res.json();
        const url = prop(body, 'url');
        if (typeof url === 'string' && /^wss:\/\/[a-z0-9.-]+(:\d+)?\/[\w./-]*$/i.test(url) && !urls.includes(url)) {
          urls.push(url);
          settle();
        }
      } catch { /* resolver injoignable (CORS, délai, réseau) : ignoré */ }
    }));
    Promise.allSettled(queries).then(() => { clearTimeout(hard); resolve(); });
  });
  await done;
  ctrl.abort();
  return urls;
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

export class NodeConnection extends EventTarget {
  rpc: RpcClient | null;
  state: ConnectionState;
  _attempt: number;
  _config?: ConnectConfig;
  _watchdog?: ReturnType<typeof setTimeout>;

  constructor() {
    super();
    this.rpc = null;
    this.state = { status: Status.IDLE };
    this._attempt = 0;
  }

  _set(patch: Partial<ConnectionState>): void {
    this.state = { ...this.state, ...patch };
    this.dispatchEvent(new ConnectionEvent('change', { detail: this.state }));
  }

  async connect(config: ConnectConfig): Promise<void> {
    await this.disconnect();
    const attempt = ++this._attempt;
    const stale = (): boolean => attempt !== this._attempt;
    this._config = config;

    this._set({
      status: Status.LOADING, error: null, info: null, url: null,
      networkId: config.networkId, mode: config.mode, latencyMs: null, daaScore: null,
    });

    try {
      await loadKaspa();
      if (stale()) return;

      let candidates: (string | null)[];
      if (config.mode === 'resolver') {
        this._set({ status: Status.CONNECTING, error: null });
        candidates = await resolveNodes(config.networkId);
        if (stale()) return;
        // Dernier recours : le Resolver intégré au SDK (utile si aucun nœud proposé n'a répondu).
        candidates.push(null);
      } else {
        const url = (config.url || '').trim();
        if (!/^wss?:\/\/[^\s]+$/i.test(url)) {
          throw new Error('URL invalide : elle doit commencer par ws:// ou wss://');
        }
        candidates = [url];
      }

      // Essaie chaque nœud proposé jusqu'à en trouver un qui se connecte ET passe la vérification.
      const failures: string[] = [];
      for (const url of candidates) {
        try {
          await this._tryNode(url, config, attempt);
          return;
        } catch (err) {
          if (stale()) return;
          await this._teardown();
          failures.push(`${url ? hostOf(url) : 'resolver SDK'} : ${describeError(err)}`);
        }
      }
      throw new Error(candidates.length > 1
        ? `Aucun nœud joignable (${candidates.length} essayés). Dernière erreur — ${failures.at(-1)}`
        : failures[0] ?? 'Connexion impossible');
    } catch (err) {
      if (stale()) return;
      await this._teardown();
      this._set({ status: Status.ERROR, error: describeError(err) });
    }
  }

  /** Connexion + vérification d'un nœud (url = null : Resolver du SDK). Lève une erreur en cas d'échec. */
  async _tryNode(url: string | null, config: ConnectConfig, attempt: number): Promise<void> {
    const stale = (): boolean => attempt !== this._attempt;
    const { RpcClient, Resolver, Encoding, ConnectStrategy } = await loadKaspa();
    const rpcConfig: IRpcConfig = { networkId: config.networkId, encoding: Encoding.Borsh };
    if (url) rpcConfig.url = url;
    else rpcConfig.resolver = new Resolver();

    const rpc = new RpcClient(rpcConfig);
    this.rpc = rpc;
    let verified = false;

    rpc.addEventListener('connect', () => {
      // La première vérification est faite ci-dessous ; ce gestionnaire couvre les reconnexions.
      if (stale() || !verified) return;
      clearTimeout(this._watchdog);
      this._verify(rpc, config.networkId, attempt).catch(() => {});
    });
    rpc.addEventListener('disconnect', () => {
      if (stale() || !verified) return;
      if (this.state.status !== Status.IDLE) {
        this._set({ status: Status.CONNECTING, error: 'Connexion perdue, reconnexion…' });
      }
      // Nœud durablement indisponible : en mode resolver, on en cherche un autre.
      if (config.mode === 'resolver') {
        clearTimeout(this._watchdog);
        this._watchdog = setTimeout(() => {
          if (!stale() && !this.isReady) this.connect(config);
        }, RECONNECT_GRACE_MS);
      }
    });
    // Le SDK transmet { event, data } (ses déclarations annoncent seulement `data`, sans le typer) : lu comme unknown.
    rpc.addEventListener('virtual-daa-score-changed', (event: unknown) => {
      if (stale()) return;
      const score = prop(prop(event, 'data'), 'virtualDaaScore');
      if (score !== undefined) this._set({ daaScore: toBigInt(score) });
    });
    rpc.addEventListener('utxos-changed', (event: unknown) => {
      if (stale()) return;
      this.dispatchEvent(new CustomEvent('utxos-changed', { detail: prop(event, 'data') }));
    });

    this._set({ status: Status.CONNECTING, url: url ?? null });
    await rpc.connect({
      blockAsyncConnect: true,
      strategy: ConnectStrategy.Fallback,
      timeoutDuration: CONNECT_TIMEOUT_MS,
    });
    if (stale()) return;
    await this._verify(rpc, config.networkId, attempt, { quiet: true });
    verified = true;
  }

  async _verify(rpc: RpcClient, expectedNetwork: string, attempt: number, { quiet = false }: { quiet?: boolean } = {}): Promise<void> {
    const stale = (): boolean => attempt !== this._attempt;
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
      this.dispatchEvent(new ConnectionEvent('ready', { detail: this.state }));
    } catch (err) {
      if (stale()) return;
      if (!quiet) {
        await this._teardown();
        this._set({ status: Status.ERROR, error: describeError(err) });
      }
      throw err;
    }
  }

  /** Change le réseau annoncé à l'écran ; toute connexion à l'ancien réseau est d'abord fermée. */
  async selectNetwork(networkId: string): Promise<void> {
    const closing = this.disconnect();
    this._set({ networkId });
    await closing;
  }

  /** Mesure la latence aller-retour avec un ping RPC. */
  async ping(): Promise<number | null> {
    if (!this.rpc?.isConnected) return null;
    const t0 = performance.now();
    await this.rpc.ping();
    const latencyMs = Math.round(performance.now() - t0);
    this._set({ latencyMs });
    return latencyMs;
  }

  /** Connexion vérifiée et utilisable pour des requêtes. */
  get isReady(): boolean {
    return !!this.rpc?.isConnected && (this.state.status === Status.CONNECTED || this.state.status === Status.UNSYNCED);
  }

  async _teardown(): Promise<void> {
    const rpc = this.rpc;
    this.rpc = null;
    if (!rpc) return;
    try { rpc.removeAllEventListeners(); } catch { /* ignore */ }
    try { await rpc.disconnect(); } catch { /* ignore */ }
  }

  async disconnect(): Promise<void> {
    this._attempt++;
    clearTimeout(this._watchdog);
    await this._teardown();
    if (this.state.status !== Status.IDLE) {
      this._set({ status: Status.IDLE, error: null, latencyMs: null, daaScore: null, info: null, url: null });
    }
  }
}

function describeError(err: unknown): string {
  if (!err) return 'Erreur inconnue';
  if (typeof err === 'string') return err;
  return errorMessage(err);
}
