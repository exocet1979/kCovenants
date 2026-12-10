// Client de l'indexeur public Kaspa (REST). Un nœud ne fournit pas l'historique d'une adresse :
// l'indexeur le fait, mais il voit l'adresse demandée. Son usage est désactivable dans le menu.
//
// API : GET /addresses/{address}/full-transactions-page?limit&before&resolve_previous_outpoints=light
//   - transactions les plus récentes d'abord ; pagination par en-tête X-Next-Page-Before (epoch ms).

export const INDEXERS = {
  'testnet-10': 'https://api-tn10.kaspa.org',
  mainnet: 'https://api.kaspa.org',
};

export const EXPLORERS = {
  'testnet-10': 'https://explorer-tn10.kaspa.org',
  mainnet: 'https://explorer.kaspa.org',
};

export function indexerHost(networkId) {
  const url = INDEXERS[networkId];
  return url ? new URL(url).host : null;
}

export function explorerTxUrl(networkId, txid) {
  const base = EXPLORERS[networkId];
  return base && /^[0-9a-f]{64}$/.test(txid) ? `${base}/txs/${txid}` : null;
}

const AMOUNT_KEYS = new Set(['amount', 'previous_outpoint_amount']);
const TIMEOUT_MS = 12_000;

/**
 * Lit une page de transactions pour `address`.
 * @returns {Promise<{ txs: object[], nextBefore: number | null }>}
 */
export async function fetchTransactionsPage(networkId, address, { before, limit = 20 } = {}) {
  const base = INDEXERS[networkId];
  if (!base) throw new Error(`Aucun indexeur connu pour ${networkId}.`);
  const url = new URL(`${base}/addresses/${encodeURIComponent(address)}/full-transactions-page`);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('resolve_previous_outpoints', 'light');
  if (before) url.searchParams.set('before', String(before));

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, {
      signal: ctrl.signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
  } catch (err) {
    throw new Error(err?.name === 'AbortError' ? 'L’indexeur ne répond pas.' : 'Indexeur injoignable.');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`Indexeur : erreur HTTP ${res.status}.`);

  // Les montants peuvent dépasser 2^53 sompi : on les lit en BigInt depuis le texte source quand c'est possible.
  const text = await res.text();
  const data = JSON.parse(text, function reviver(key, value, context) {
    if (AMOUNT_KEYS.has(key) && value !== null) {
      return context?.source !== undefined ? BigInt(context.source) : BigInt(Math.round(value));
    }
    return value;
  });
  if (!Array.isArray(data)) throw new Error('Réponse inattendue de l’indexeur.');

  const next = Number(res.headers.get('x-next-page-before'));
  return { txs: data, nextBefore: Number.isFinite(next) && next > 0 && data.length === limit ? next : null };
}

/**
 * Résume une transaction du point de vue de `address`.
 * Les données viennent d'un service tiers : elles servent à l'affichage, jamais à une décision de signature.
 */
export function summarizeTx(tx, address) {
  let received = 0n; // sorties vers notre adresse
  let spent = 0n;    // entrées provenant de notre adresse
  let inputsTotal = 0n;
  let inputsResolved = true;
  let outputsTotal = 0n;
  let othersOut = 0n;
  let counterparty = null;

  for (const o of tx.outputs ?? []) {
    const amount = BigInt(o.amount ?? 0n);
    outputsTotal += amount;
    if (o.script_public_key_address === address) received += amount;
    else {
      othersOut += amount;
      counterparty ??= o.script_public_key_address ?? null;
    }
  }
  for (const i of tx.inputs ?? []) {
    if (i.previous_outpoint_amount == null) { inputsResolved = false; continue; }
    const amount = BigInt(i.previous_outpoint_amount);
    inputsTotal += amount;
    if (i.previous_outpoint_address === address) spent += amount;
  }

  const isCoinbase = (tx.inputs ?? []).length === 0;
  const net = received - spent;
  const direction = spent === 0n ? 'in' : othersOut > 0n ? 'out' : 'self';
  if (direction === 'in') {
    counterparty = (tx.inputs ?? []).find((i) => i.previous_outpoint_address && i.previous_outpoint_address !== address)
      ?.previous_outpoint_address ?? null;
  }
  const fee = !isCoinbase && inputsResolved ? inputsTotal - outputsTotal : null;

  return {
    txid: tx.transaction_id,
    time: tx.block_time ?? null,
    confirmed: tx.is_accepted === true,
    direction,
    // Entrant : montant reçu. Sortant : montant envoyé aux autres (hors frais). Vers soi : frais seulement.
    amount: direction === 'in' ? received : direction === 'out' ? othersOut : 0n,
    net,
    fee,
    counterparty,
    isCoinbase,
    hasCovenant: (tx.outputs ?? []).some((o) => o.covenant_id) || (tx.inputs ?? []).some((i) => i.covenant_id),
    source: 'indexer',
  };
}
