// Cours du KAS en dollars US, à titre indicatif.
//
// Source principale : l'API publique Kaspa (api.kaspa.org), avec CoinGecko en secours.
// Aucune donnée du wallet n'est envoyée : la requête ne contient ni adresse ni montant.
// Le cours sert uniquement à l'affichage ; il n'intervient dans aucun calcul de transaction.

import { errorMessage, prop } from '../util/json.ts';

/** Source de cours : la réponse (non fiable) est lue par `pick`, puis validée par validPrice. */
interface PriceSource {
  readonly name: string;
  readonly url: string;
  readonly pick: (j: unknown) => unknown;
}

/** `fetch`, ou un substitut (tests). */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Cours obtenu : valeur, source, date. */
export interface KasPrice {
  usd: number;
  source: string;
  at: Date;
}

/** État du suivi : dernière valeur connue (null avant la première), dernière erreur. */
/** Événement `change` du cours : un CustomEvent dont le détail est l'état. */
export class PriceEvent extends CustomEvent<PriceState> {}

export interface PriceState {
  usd: number | null;
  source: string | null;
  at: Date | null;
  error: string | null;
}

const SOURCES: readonly PriceSource[] = [
  { name: 'api.kaspa.org', url: 'https://api.kaspa.org/info/price', pick: (j) => prop(j, 'price') },
  { name: 'CoinGecko', url: 'https://api.coingecko.com/api/v3/simple/price?ids=kaspa&vs_currencies=usd', pick: (j) => prop(prop(j, 'kaspa'), 'usd') },
];

const REFRESH_MS = 60_000;
const TIMEOUT_MS = 8_000;

/** Valide une valeur de cours : nombre fini, strictement positif et plausible. */
export function validPrice(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 && n < 1_000_000 ? n : null;
}

async function fetchFrom(src: PriceSource, fetchImpl: FetchLike): Promise<number> {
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
export async function fetchKasPrice(fetchImpl: FetchLike = fetch): Promise<KasPrice> {
  let last: unknown;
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
  declare fetchImpl: FetchLike;
  declare refreshMs: number;
  declare state: PriceState;
  declare timer: ReturnType<typeof setInterval> | null;
  declare onVisible: () => void;

  constructor({ fetchImpl = fetch, refreshMs = REFRESH_MS }: { fetchImpl?: FetchLike; refreshMs?: number } = {}) {
    super();
    this.fetchImpl = fetchImpl;
    this.refreshMs = refreshMs;
    this.state = { usd: null, source: null, at: null, error: null };
    this.timer = null;
    this.onVisible = () => { if (document.visibilityState === 'visible') this.refresh(); };
  }

  start(): void {
    if (this.timer) return;
    this.refresh();
    this.timer = setInterval(() => { if (document.visibilityState === 'visible') this.refresh(); }, this.refreshMs);
    document.addEventListener('visibilitychange', this.onVisible);
  }

  stop(): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
    document.removeEventListener('visibilitychange', this.onVisible);
  }

  async refresh(): Promise<void> {
    try {
      const p = await fetchKasPrice(this.fetchImpl);
      this.state = { ...p, error: null };
    } catch (e) {
      this.state = { ...this.state, error: errorMessage(e) };
    }
    this.dispatchEvent(new PriceEvent('change', { detail: this.state }));
  }
}

const usdFmt = new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Montant en dollars à 2 décimales (ex. « 1 234,56 $US »). */
export function formatUsd(v: number): string {
  return usdFmt.format(v);
}

/** Cours unitaire : 4 chiffres significatifs sous 1 $ (ex. « 0,02286 $US »), sinon 2 décimales. */
export function formatUnitPrice(v: number): string {
  if (v >= 1) return usdFmt.format(v);
  return new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'USD', maximumSignificantDigits: 4 }).format(v);
}

/** Valeur en dollars d'un solde en sompi (bigint), ou null. */
export function sompiToUsd(sompi: bigint | number | string | null | undefined, usd: number | null | undefined): number | null {
  if (sompi == null || usd == null) return null;
  const s = BigInt(sompi);
  // Partie entière et fractionnaire séparées pour ne pas perdre de précision sur les gros soldes.
  const whole = Number(s / 100_000_000n);
  const frac = Number(s % 100_000_000n) / 1e8;
  return (whole + frac) * usd;
}
