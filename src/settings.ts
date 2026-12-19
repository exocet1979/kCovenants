// Préférences non sensibles (réseau, nœud). Ne JAMAIS stocker ici de clé, seed ou mot de passe.
import { parseJson, prop } from './util/json.ts';
import { NETWORKS, networkById, defaultNodeUrl } from './node/networks.ts';

const KEY = 'kc.settings.v1';

/** 'resolver' = nœud public via le Resolver officiel, 'url' = nœud personnalisé. */
export type NodeMode = 'resolver' | 'url';

export interface Settings {
  networkId: string;
  mode: NodeMode;
  /** Nœud personnalisé du réseau courant. */
  url: string;
  /** Nœud personnalisé de chaque réseau déjà utilisé (un nœud ne sert qu'un réseau). */
  urls: Partial<Record<string, string>>;
  autoConnect: boolean;
  /** Historique via l'indexeur public (révèle l'adresse à ce service). */
  historyIndexer: boolean;
  /** Solde masqué à l'écran (double-clic sur le solde). */
  hideBalance: boolean;
}

const DEFAULTS: Settings = {
  networkId: 'testnet-10',
  mode: 'resolver', // 'resolver' = nœud public via le Resolver officiel, 'url' = nœud personnalisé
  url: defaultNodeUrl('testnet-10'),
  urls: {},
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
      networkId: typeof networkId === 'string' && networkById(networkId) ? networkId : DEFAULTS.networkId,
      mode: prop(raw, 'mode') === 'url' ? 'url' : 'resolver',
      url: typeof url === 'string' ? url : DEFAULTS.url,
      urls: readUrls(prop(raw, 'urls')),
      autoConnect: prop(raw, 'autoConnect') === true,
      historyIndexer: prop(raw, 'historyIndexer') !== false,
      hideBalance: prop(raw, 'hideBalance') === true,
    };
  } catch {
    return { ...DEFAULTS, urls: {} };
  }
}

function readUrls(raw: unknown): Settings['urls'] {
  const urls: Settings['urls'] = {};
  for (const { id } of NETWORKS) {
    const url = prop(raw, id);
    if (typeof url === 'string') urls[id] = url;
  }
  return urls;
}

/** Passe les préférences sur un autre réseau, avec le nœud personnalisé propre à ce réseau. */
export function switchNetwork(s: Settings, networkId: string): void {
  if (!networkById(networkId)) throw new Error(`Réseau inconnu : ${networkId}`);
  s.urls = { ...s.urls, [s.networkId]: s.url };
  s.networkId = networkId;
  s.url = s.urls[networkId] ?? defaultNodeUrl(networkId);
}

export function saveSettings(s: Settings): void {
  const { networkId, mode, url, urls, autoConnect, historyIndexer, hideBalance } = s;
  localStorage.setItem(KEY, JSON.stringify({ networkId, mode, url, urls, autoConnect, historyIndexer, hideBalance }));
}
