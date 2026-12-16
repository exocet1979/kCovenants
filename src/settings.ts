// Préférences non sensibles (réseau, nœud). Ne JAMAIS stocker ici de clé, seed ou mot de passe.
import { parseJson, prop } from './util/json.ts';

const KEY = 'kc.settings.v1';

/** 'resolver' = nœud public via le Resolver officiel, 'url' = nœud personnalisé. */
export type NodeMode = 'resolver' | 'url';

export interface Settings {
  networkId: string;
  mode: NodeMode;
  url: string;
  autoConnect: boolean;
  /** Historique via l'indexeur public (révèle l'adresse à ce service). */
  historyIndexer: boolean;
  /** Solde masqué à l'écran (double-clic sur le solde). */
  hideBalance: boolean;
}

const DEFAULTS: Settings = {
  networkId: 'testnet-10',
  mode: 'resolver', // 'resolver' = nœud public via le Resolver officiel, 'url' = nœud personnalisé
  url: 'ws://127.0.0.1:17210',
  autoConnect: false,
  historyIndexer: true, // historique via l'indexeur public (révèle l'adresse à ce service)
  hideBalance: false,
};

export function loadSettings(): Settings {
  try {
    const raw = parseJson(localStorage.getItem(KEY) || '{}');
    // Même effet que l'accès direct `raw.x` : une valeur stockée qui n'est pas un objet donne les valeurs par défaut.
    const networkId = prop(raw, 'networkId');
    const url = prop(raw, 'url');
    return {
      networkId: typeof networkId === 'string' ? networkId : DEFAULTS.networkId,
      mode: prop(raw, 'mode') === 'url' ? 'url' : 'resolver',
      url: typeof url === 'string' ? url : DEFAULTS.url,
      autoConnect: prop(raw, 'autoConnect') === true,
      historyIndexer: prop(raw, 'historyIndexer') !== false,
      hideBalance: prop(raw, 'hideBalance') === true,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s: Settings): void {
  const { networkId, mode, url, autoConnect, historyIndexer, hideBalance } = s;
  localStorage.setItem(KEY, JSON.stringify({ networkId, mode, url, autoConnect, historyIndexer, hideBalance }));
}
