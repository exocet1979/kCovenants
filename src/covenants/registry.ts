// Registre local des time-locks créés depuis ce wallet. Données publiques uniquement :
// paramètres du contrat (clé publique du propriétaire = adresse de réception n° 0, date de déblocage),
// adresse P2SH et identifiants de transaction. Aucun secret.
//
// IMPORTANT : sans la date de déblocage exacte, l'adresse du contrat ne peut pas être recalculée.
// D'où l'export de sauvegarde proposé dans l'interface.

import { isRecord, parseJson, prop } from '../util/json.ts';

/**
 * Contrat enregistré : seule l'adresse est utilisée ici (clé de fusion). Les fiches relues sont des données du
 * localStorage, donc `unknown` : les modules de covenant les revérifient (recompilation, adresse comparée).
 */
export interface StoredContract {
  readonly address: string;
}

/** Contenu d'une clé du registre : compartiments `réseau|wallet` → liste de fiches (non vérifiées). */
type Store = { [bucket: string]: unknown };

/** `v && typeof v === 'object'` : objet (ou tableau) dont les compartiments sont lus et écrits. */
const isStore = (v: unknown): v is Store => isRecord(v);
const isList = (v: unknown): v is unknown[] => Array.isArray(v);

/** `l.address` : TypeError sur null / undefined, undefined sur une autre valeur sans adresse. */
function addressOf(l: unknown): unknown {
  if (l === null || l === undefined) throw new TypeError(`Cannot read properties of ${String(l)} (reading 'address')`);
  return prop(l, 'address');
}

/** `(v ?? []).filter(...)` : TypeError si le compartiment n'est ni absent ni une liste. */
function listOrEmpty(v: unknown): unknown[] {
  const l = v ?? [];
  if (!isList(l)) throw new TypeError('(all[k] ?? []).filter is not a function');
  return l;
}

/** `{ ...prev, ...rec }` : fiche existante complétée (prev contient l'adresse, c'est donc un objet). */
const merged = (prev: unknown, rec: StoredContract): object => ({ ...(isRecord(prev) ? prev : {}), ...rec });

const KEY = 'kc.timelocks.v1';

function readAll(): Store {
  try {
    const v = parseJson(localStorage.getItem(KEY) || '{}');
    return isStore(v) ? v : {};
  } catch {
    return {};
  }
}

const bucket = (walletKey: string, networkId: string): string => `${networkId}|${walletKey}`;

export function listLocks(walletKey: string, networkId: string): unknown[] {
  const list = readAll()[bucket(walletKey, networkId)];
  return isList(list) ? list : [];
}

export function saveLock(walletKey: string, networkId: string, lock: StoredContract): void {
  const all = readAll();
  const k = bucket(walletKey, networkId);
  const cur = all[k];
  const list = isList(cur) ? cur : [];
  const i = list.findIndex((l) => addressOf(l) === lock.address);
  if (i >= 0) list[i] = merged(list[i], lock);
  else list.push(lock);
  all[k] = list;
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function removeLock(walletKey: string, networkId: string, address: string): void {
  const all = readAll();
  const k = bucket(walletKey, networkId);
  all[k] = listOrEmpty(all[k]).filter((l) => addressOf(l) !== address);
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function clearLocks(walletKey: string): void {
  const all = readAll();
  for (const k of Object.keys(all)) if (k.endsWith(`|${walletKey}`)) delete all[k];
  localStorage.setItem(KEY, JSON.stringify(all));
}

// --- Vaults ---------------------------------------------------------------------------
// Même principe : paramètres publics (clés publiques owner / recovery, délai, plafond de frais) et adresses.
// Un wallet de récupération y enregistre aussi les vaults importés depuis une sauvegarde.

const VAULT_KEY = 'kc.vaults.v1';

function readVaults(): Store {
  try {
    const v = parseJson(localStorage.getItem(VAULT_KEY) || '{}');
    return isStore(v) ? v : {};
  } catch {
    return {};
  }
}

export function listVaults(walletKey: string, networkId: string): unknown[] {
  const list = readVaults()[bucket(walletKey, networkId)];
  return isList(list) ? list : [];
}

export function saveVault(walletKey: string, networkId: string, vault: StoredContract): void {
  const all = readVaults();
  const k = bucket(walletKey, networkId);
  const cur = all[k];
  const list = isList(cur) ? cur : [];
  const i = list.findIndex((v) => addressOf(v) === vault.address);
  if (i >= 0) list[i] = merged(list[i], vault);
  else list.push(vault);
  all[k] = list;
  localStorage.setItem(VAULT_KEY, JSON.stringify(all));
}

export function removeVault(walletKey: string, networkId: string, address: string): void {
  const all = readVaults();
  const k = bucket(walletKey, networkId);
  all[k] = listOrEmpty(all[k]).filter((v) => addressOf(v) !== address);
  localStorage.setItem(VAULT_KEY, JSON.stringify(all));
}

// --- Limites de dépense ------------------------------------------------------------------
// Même principe que les vaults (paramètres publics et adresse ; un wallet de récupération y enregistre les
// limites importées depuis une sauvegarde).

const LIMIT_KEY = 'kc.limits.v1';

function readLimits(): Store {
  try {
    const v = parseJson(localStorage.getItem(LIMIT_KEY) || '{}');
    return isStore(v) ? v : {};
  } catch {
    return {};
  }
}

export function listLimits(walletKey: string, networkId: string): unknown[] {
  const list = readLimits()[bucket(walletKey, networkId)];
  return isList(list) ? list : [];
}

export function saveLimit(walletKey: string, networkId: string, limit: StoredContract): void {
  const all = readLimits();
  const k = bucket(walletKey, networkId);
  const cur = all[k];
  const list = isList(cur) ? cur : [];
  const i = list.findIndex((v) => addressOf(v) === limit.address);
  if (i >= 0) list[i] = merged(list[i], limit);
  else list.push(limit);
  all[k] = list;
  localStorage.setItem(LIMIT_KEY, JSON.stringify(all));
}

export function removeLimit(walletKey: string, networkId: string, address: string): void {
  const all = readLimits();
  const k = bucket(walletKey, networkId);
  all[k] = listOrEmpty(all[k]).filter((v) => addressOf(v) !== address);
  localStorage.setItem(LIMIT_KEY, JSON.stringify(all));
}

// --- Listes blanches -----------------------------------------------------------------------
// Même principe que les vaults et les limites (paramètres publics et adresse).

const WHITELIST_KEY = 'kc.whitelists.v1';

function readWhitelists(): Store {
  try {
    const v = parseJson(localStorage.getItem(WHITELIST_KEY) || '{}');
    return isStore(v) ? v : {};
  } catch {
    return {};
  }
}

export function listWhitelists(walletKey: string, networkId: string): unknown[] {
  const list = readWhitelists()[bucket(walletKey, networkId)];
  return isList(list) ? list : [];
}

export function saveWhitelist(walletKey: string, networkId: string, wl: StoredContract): void {
  const all = readWhitelists();
  const k = bucket(walletKey, networkId);
  const cur = all[k];
  const list = isList(cur) ? cur : [];
  const i = list.findIndex((v) => addressOf(v) === wl.address);
  if (i >= 0) list[i] = merged(list[i], wl);
  else list.push(wl);
  all[k] = list;
  localStorage.setItem(WHITELIST_KEY, JSON.stringify(all));
}

export function removeWhitelist(walletKey: string, networkId: string, address: string): void {
  const all = readWhitelists();
  const k = bucket(walletKey, networkId);
  all[k] = listOrEmpty(all[k]).filter((v) => addressOf(v) !== address);
  localStorage.setItem(WHITELIST_KEY, JSON.stringify(all));
}

// --- Dead man switches ---------------------------------------------------------------------
// Même principe (paramètres publics et adresse ; le wallet du bénéficiaire y enregistre les contrats importés
// depuis une sauvegarde).

const DEADMAN_KEY = 'kc.deadmen.v1';

function readDeadmen(): Store {
  try {
    const v = parseJson(localStorage.getItem(DEADMAN_KEY) || '{}');
    return isStore(v) ? v : {};
  } catch {
    return {};
  }
}

export function listDeadmen(walletKey: string, networkId: string): unknown[] {
  const list = readDeadmen()[bucket(walletKey, networkId)];
  return isList(list) ? list : [];
}

export function saveDeadman(walletKey: string, networkId: string, dm: StoredContract): void {
  const all = readDeadmen();
  const k = bucket(walletKey, networkId);
  const cur = all[k];
  const list = isList(cur) ? cur : [];
  const i = list.findIndex((v) => addressOf(v) === dm.address);
  if (i >= 0) list[i] = merged(list[i], dm);
  else list.push(dm);
  all[k] = list;
  localStorage.setItem(DEADMAN_KEY, JSON.stringify(all));
}

export function removeDeadman(walletKey: string, networkId: string, address: string): void {
  const all = readDeadmen();
  const k = bucket(walletKey, networkId);
  all[k] = listOrEmpty(all[k]).filter((v) => addressOf(v) !== address);
  localStorage.setItem(DEADMAN_KEY, JSON.stringify(all));
}
