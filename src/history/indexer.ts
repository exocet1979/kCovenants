// Client de l'indexeur public Kaspa (REST). Un nœud ne fournit pas l'historique d'une adresse :
// l'indexeur le fait, mais il voit l'adresse demandée. Son usage est désactivable dans le menu.
//
// API : GET /addresses/{address}/full-transactions-page?limit&before&resolve_previous_outpoints=light
//   - transactions les plus récentes d'abord ; pagination par en-tête X-Next-Page-Before (epoch ms).
//
// Les réponses viennent d'un service tiers : elles sont typées `unknown` et lues champ par champ.

import { prop, isArray, toBigInt } from '../util/json.ts';

export const INDEXERS: Readonly<Partial<Record<string, string>>> = {
  'testnet-10': 'https://api-tn10.kaspa.org',
  mainnet: 'https://api.kaspa.org',
};

export const EXPLORERS: Readonly<Partial<Record<string, string>>> = {
  'testnet-10': 'https://explorer-tn10.kaspa.org',
  mainnet: 'https://explorer.kaspa.org',
};

/** Transaction résumée du point de vue du wallet (affichage uniquement). */
export interface TxSummary {
  /** Identifiant fourni par l'indexeur (non vérifié). */
  txid: unknown;
  /** Horodatage du bloc (ms) fourni par l'indexeur, ou null. */
  time: unknown;
  confirmed: boolean;
  direction: 'in' | 'out' | 'self';
  amount: bigint;
  net: bigint;
  fee: bigint | null;
  /** Adresse de la contrepartie fournie par l'indexeur, ou null. */
  counterparty: unknown;
  isCoinbase: boolean;
  hasCovenant: boolean;
  source: 'indexer';
}

export function indexerHost(networkId: string): string | null {
  const url = INDEXERS[networkId];
  return url ? new URL(url).host : null;
}

export function explorerTxUrl(networkId: string, txid: unknown): string | null {
  const base = EXPLORERS[networkId];
  return base && /^[0-9a-f]{64}$/.test(String(txid)) ? `${base}/txs/${String(txid)}` : null;
}

const AMOUNT_KEYS = new Set(['amount', 'previous_outpoint_amount']);
const TIMEOUT_MS = 12_000;

/**
 * Lit une page de transactions pour `address`.
 * @returns les transactions (non vérifiées) et le curseur de la page suivante
 */
export async function fetchTransactionsPage(
  networkId: string,
  address: string,
  { before, limit = 20 }: { before?: number | null; limit?: number } = {},
): Promise<{ txs: readonly unknown[]; nextBefore: number | null }> {
  const base = INDEXERS[networkId];
  if (!base) throw new Error(`Aucun indexeur connu pour ${networkId}.`);
  const url = new URL(`${base}/addresses/${encodeURIComponent(address)}/full-transactions-page`);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('resolve_previous_outpoints', 'light');
  if (before) url.searchParams.set('before', String(before));

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      signal: ctrl.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
  } catch (err) {
    throw new Error(prop(err, 'name') === 'AbortError' ? 'L’indexeur ne répond pas.' : 'Indexeur injoignable.');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`Indexeur : erreur HTTP ${res.status}.`);

  // Les montants peuvent dépasser 2^53 sompi : on les lit en BigInt depuis le texte source quand c'est possible.
  const text = await res.text();
  const data: unknown = JSON.parse(text, function reviver(key: string, value: unknown, context?: unknown): unknown {
    if (AMOUNT_KEYS.has(key) && value !== null) {
      const source = prop(context, 'source');
      return source !== undefined ? toBigInt(source) : BigInt(Math.round(Number(value)));
    }
    return value;
  });
  if (!isArray(data)) throw new Error('Réponse inattendue de l’indexeur.');

  const next = Number(res.headers.get('x-next-page-before'));
  return { txs: data, nextBefore: Number.isFinite(next) && next > 0 && data.length === limit ? next : null };
}

/**
 * Parmi `addresses`, renvoie celles qui ont déjà eu une transaction (découverte des wallets HD).
 */
export async function fetchActive(networkId: string, addresses: readonly string[]): Promise<string[]> {
  const base = INDEXERS[networkId];
  if (!base) throw new Error(`Aucun indexeur connu pour ${networkId}.`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${base}/addresses/active`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ addresses }),
      signal: ctrl.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`Indexeur : erreur HTTP ${res.status}.`);
    const data: unknown = await res.json();
    if (!isArray(data)) throw new Error('Réponse inattendue de l’indexeur.');
    const active: string[] = [];
    for (const x of data) {
      const address = prop(x, 'address');
      if (prop(x, 'active') === true && typeof address === 'string' && addresses.includes(address)) active.push(address);
    }
    return active;
  } finally {
    clearTimeout(timer);
  }
}

/** `v ?? []` pour une liste lue dans une réponse : un tableau, ou rien. */
function listOf(v: unknown): readonly unknown[] {
  if (v === undefined || v === null) return [];
  if (isArray(v)) return v;
  throw new TypeError('Réponse de l’indexeur : liste attendue.');
}

/**
 * Résume une transaction du point de vue de `ours` (une adresse ou un Set de nos adresses).
 * Les données viennent d'un service tiers : elles servent à l'affichage, jamais à une décision de signature.
 */
export function summarizeTx(tx: unknown, ours: string | ReadonlySet<string>): TxSummary {
  const mine: ReadonlySet<string> = typeof ours === 'string' ? new Set([ours]) : ours;
  const isMine = (a: unknown): boolean => typeof a === 'string' && mine.has(a);
  const outputs = listOf(prop(tx, 'outputs'));
  const inputs = listOf(prop(tx, 'inputs'));
  let received = 0n; // sorties vers notre adresse
  let spent = 0n;    // entrées provenant de notre adresse
  let inputsTotal = 0n;
  let inputsResolved = true;
  let outputsTotal = 0n;
  let othersOut = 0n;
  let counterparty: unknown = null;

  for (const o of outputs) {
    const amount = toBigInt(prop(o, 'amount') ?? 0n);
    outputsTotal += amount;
    if (isMine(prop(o, 'script_public_key_address'))) received += amount;
    else {
      othersOut += amount;
      counterparty ??= prop(o, 'script_public_key_address') ?? null;
    }
  }
  for (const i of inputs) {
    const prevAmount = prop(i, 'previous_outpoint_amount');
    if (prevAmount == null) { inputsResolved = false; continue; }
    const amount = toBigInt(prevAmount);
    inputsTotal += amount;
    if (isMine(prop(i, 'previous_outpoint_address'))) spent += amount;
  }

  const isCoinbase = inputs.length === 0;
  const net = received - spent;
  const direction = spent === 0n ? 'in' : othersOut > 0n ? 'out' : 'self';
  if (direction === 'in') {
    counterparty = prop(inputs.find((i) => prop(i, 'previous_outpoint_address') && !isMine(prop(i, 'previous_outpoint_address'))), 'previous_outpoint_address') ?? null;
  }
  const fee = !isCoinbase && inputsResolved ? inputsTotal - outputsTotal : null;

  return {
    txid: prop(tx, 'transaction_id'),
    time: prop(tx, 'block_time') ?? null,
    confirmed: prop(tx, 'is_accepted') === true,
    direction,
    // Entrant : montant reçu. Sortant : montant envoyé aux autres (hors frais). Vers soi : frais seulement.
    amount: direction === 'in' ? received : direction === 'out' ? othersOut : 0n,
    net,
    fee,
    counterparty,
    isCoinbase,
    hasCovenant: outputs.some((o) => prop(o, 'covenant_id')) || inputs.some((i) => prop(i, 'covenant_id')),
    source: 'indexer',
  };
}
