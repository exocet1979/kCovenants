// Préférences non sensibles (réseau, nœud). Ne JAMAIS stocker ici de clé, seed ou mot de passe.
const KEY = 'kc.settings.v1';

const DEFAULTS = {
  networkId: 'testnet-10',
  mode: 'resolver', // 'resolver' = nœud public via le Resolver officiel, 'url' = nœud personnalisé
  url: 'ws://127.0.0.1:17210',
  autoConnect: false,
  historyIndexer: true, // historique via l'indexeur public (révèle l'adresse à ce service)
};

export function loadSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '{}');
    return {
      networkId: typeof raw.networkId === 'string' ? raw.networkId : DEFAULTS.networkId,
      mode: raw.mode === 'url' ? 'url' : 'resolver',
      url: typeof raw.url === 'string' ? raw.url : DEFAULTS.url,
      autoConnect: raw.autoConnect === true,
      historyIndexer: raw.historyIndexer !== false,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(s) {
  const { networkId, mode, url, autoConnect, historyIndexer } = s;
  localStorage.setItem(KEY, JSON.stringify({ networkId, mode, url, autoConnect, historyIndexer }));
}
