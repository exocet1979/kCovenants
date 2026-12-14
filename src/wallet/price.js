// Cours du KAS en dollars US, à titre indicatif.
//
// Source principale : l'API publique Kaspa (api.kaspa.org), avec CoinGecko en secours.
// Aucune donnée du wallet n'est envoyée : la requête ne contient ni adresse ni montant.
// Le cours sert uniquement à l'affichage ; il n'intervient dans aucun calcul de transaction.

const SOURCES = [
  { name: 'api.kaspa.org', url: 'https://api.kaspa.org/info/price', pick: (j) => j?.price },
  { name: 'CoinGecko', url: 'https://api.coingecko.com/api/v3/simple/price?ids=kaspa&vs_currencies=usd', pick: (j) => j?.kaspa?.usd },
];

const REFRESH_MS = 60_000;
const TIMEOUT_MS = 8_000;

/** Valide une valeur de cours : nombre fini, strictement positif et plausible. */
export function validPrice(v) {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 && n < 1_000_000 ? n : null;
}

async function fetchFrom(src, fetchImpl) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(src.url, { signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const usd = validPrice(src.pick(await res.json()));
    if (usd == null) throw new Error('réponse invalide');
    return usd;
  } finally {
    clearTimeout(t);
  }
}

/** Interroge les sources dans l'ordre ; renvoie { usd, source, at } ou lève la dernière erreur. */
export async function fetchKasPrice(fetchImpl = fetch) {
  let last;
  for (const src of SOURCES) {
    try {
      return { usd: await fetchFrom(src, fetchImpl), source: src.name, at: new Date() };
    } catch (e) {
      last = e;
    }
  }
  throw last ?? new Error('aucune source');
}

/**
 * Suit le cours : rafraîchi toutes les minutes tant que la page est visible.
 * Émet 'change' avec { usd, source, at, error } ; usd reste la dernière valeur connue en cas d'échec.
 */
export class PriceFeed extends EventTarget {
  constructor({ fetchImpl = fetch, refreshMs = REFRESH_MS } = {}) {
    super();
    this.fetchImpl = fetchImpl;
    this.refreshMs = refreshMs;
    this.state = { usd: null, source: null, at: null, error: null };
    this.timer = null;
    this.onVisible = () => { if (document.visibilityState === 'visible') this.refresh(); };
  }

  start() {
    if (this.timer) return;
    this.refresh();
    this.timer = setInterval(() => { if (document.visibilityState === 'visible') this.refresh(); }, this.refreshMs);
    document.addEventListener('visibilitychange', this.onVisible);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    document.removeEventListener('visibilitychange', this.onVisible);
  }

  async refresh() {
    try {
      const p = await fetchKasPrice(this.fetchImpl);
      this.state = { ...p, error: null };
    } catch (e) {
      this.state = { ...this.state, error: e?.message || String(e) };
    }
    this.dispatchEvent(new CustomEvent('change', { detail: this.state }));
  }
}

const usdFmt = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Montant en dollars à 2 décimales (ex. « 1 234,56 $US »). */
export function formatUsd(v) {
  return usdFmt.format(v);
}

/** Cours unitaire : 4 chiffres significatifs sous 1 $ (ex. « 0,02286 $US »), sinon 2 décimales. */
export function formatUnitPrice(v) {
  if (v >= 1) return usdFmt.format(v);
  return new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'USD', maximumSignificantDigits: 4 }).format(v);
}

/** Valeur en dollars d'un solde en sompi (bigint), ou null. */
export function sompiToUsd(sompi, usd) {
  if (sompi == null || usd == null) return null;
  const s = BigInt(sompi);
  // Partie entière et fractionnaire séparées pour ne pas perdre de précision sur les gros soldes.
  const whole = Number(s / 100_000_000n);
  const frac = Number(s % 100_000_000n) / 1e8;
  return (whole + frac) * usd;
}
