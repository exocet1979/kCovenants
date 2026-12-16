// Historique local : les envois faits depuis cette app (aucun secret, uniquement des données publiques
// de la blockchain). Sert de source unique quand l'indexeur est désactivé, et à afficher un envoi
// « en attente » tant que l'indexeur ne l'a pas encore vu.

import { isRecord, parseJson, prop, toBigInt } from '../util/json.ts';

/**
 * Envoi local au même format que `summarizeTx` (indexer.ts). Les champs lus du localStorage ne sont pas vérifiés :
 * ils servent à l'affichage uniquement.
 */
export interface LocalTxSummary {
  txid: unknown;
  /** Date de l'envoi (ms). */
  time: unknown;
  /** null : inconnu localement ; false : envoi en attente, pas encore vu par l'indexeur (history.ts). */
  confirmed: boolean | null;
  direction: 'out' | 'self';
  amount: bigint;
  net: bigint;
  fee: bigint;
  counterparty: unknown;
  isCoinbase: false;
  hasCovenant: false;
  source: 'local';
}

/** Contenu du stockage : compartiments `réseau|adresse` → envois (non vérifiés). */
type Store = { [bucket: string]: unknown };
const isStore = (v: unknown): v is Store => isRecord(v);
const isList = (v: unknown): v is unknown[] => Array.isArray(v);

/** `e[key]` sur une entrée relue : TypeError sur null / undefined, comme l'accès direct. */
function field(e: unknown, key: string): unknown {
  if (e === null || e === undefined) throw new TypeError(`Cannot read properties of ${String(e)} (reading '${key}')`);
  return prop(e, key);
}

const KEY = 'kc.history.v1';
const MAX_ENTRIES = 200;

function readAll(): Store {
  try {
    const v = parseJson(localStorage.getItem(KEY) || '{}');
    return isStore(v) ? v : {};
  } catch {
    return {};
  }
}

// Clé : réseau + adresse de réception n° 0 du wallet (identifiant stable du wallet).
const bucketKey = (networkId: string | null, address: string | null): string => `${networkId}|${address}`;

export function recordSend({ networkId, from, to, amount, fee, txid }: {
  networkId: string;
  /** Adresse de réception n° 0 du wallet. */
  from: string;
  to: string;
  amount: bigint | number;
  fee: bigint | number;
  txid: string;
}): void {
  const all = readAll();
  const k = bucketKey(networkId, from);
  const cur = all[k];
  const list = isList(cur) ? cur : [];
  if (!list.some((e) => field(e, 'txid') === txid)) {
    list.unshift({
      txid, time: Date.now(), to, amount: String(amount), fee: String(fee),
    });
  }
  all[k] = list.slice(0, MAX_ENTRIES);
  localStorage.setItem(KEY, JSON.stringify(all));
}

/** Entrées locales au même format que `summarizeTx`. */
export function localEntries(networkId: string | null, address: string | null, isOurs: (a: unknown) => boolean | undefined = (a) => a === address): LocalTxSummary[] {
  const list = readAll()[bucketKey(networkId, address)];
  if (!isList(list)) return [];
  // `isOurs` d'abord pour toutes les entrées, puis les montants (même ordre d'évaluation que l'original).
  return list.map((e) => ({ e, self: isOurs(field(e, 'to')) })).map(({ e, self }): LocalTxSummary => ({
    txid: prop(e, 'txid'),
    time: prop(e, 'time'),
    confirmed: null, // inconnu localement
    direction: self ? 'self' : 'out',
    amount: self ? 0n : toBigInt(prop(e, 'amount')),
    net: self ? -toBigInt(prop(e, 'fee')) : -(toBigInt(prop(e, 'amount')) + toBigInt(prop(e, 'fee'))),
    fee: toBigInt(prop(e, 'fee')),
    counterparty: prop(e, 'to'),
    isCoinbase: false,
    hasCovenant: false,
    source: 'local',
  }));
}

export function clearLocalHistory(): void {
  localStorage.removeItem(KEY);
}
