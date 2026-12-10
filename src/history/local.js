// Historique local : les envois faits depuis cette app (aucun secret, uniquement des données publiques
// de la blockchain). Sert de source unique quand l'indexeur est désactivé, et à afficher un envoi
// « en attente » tant que l'indexeur ne l'a pas encore vu.

const KEY = 'kc.history.v1';
const MAX_ENTRIES = 200;

function readAll() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

const bucketKey = (networkId, address) => `${networkId}|${address}`;

export function recordSend({ networkId, from, to, amount, fee, txid }) {
  const all = readAll();
  const k = bucketKey(networkId, from);
  const list = Array.isArray(all[k]) ? all[k] : [];
  if (!list.some((e) => e.txid === txid)) {
    list.unshift({
      txid, time: Date.now(), to, amount: String(amount), fee: String(fee),
    });
  }
  all[k] = list.slice(0, MAX_ENTRIES);
  localStorage.setItem(KEY, JSON.stringify(all));
}

/** Entrées locales au même format que `summarizeTx`. */
export function localEntries(networkId, address) {
  const list = readAll()[bucketKey(networkId, address)];
  if (!Array.isArray(list)) return [];
  return list.map((e) => ({
    txid: e.txid,
    time: e.time,
    confirmed: null, // inconnu localement
    direction: e.to === address ? 'self' : 'out',
    amount: e.to === address ? 0n : BigInt(e.amount),
    net: e.to === address ? -BigInt(e.fee) : -(BigInt(e.amount) + BigInt(e.fee)),
    fee: BigInt(e.fee),
    counterparty: e.to,
    isCoinbase: false,
    hasCovenant: false,
    source: 'local',
  }));
}

export function clearLocalHistory() {
  localStorage.removeItem(KEY);
}
