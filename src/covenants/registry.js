// Registre local des time-locks créés depuis ce wallet. Données publiques uniquement :
// paramètres du contrat (clé publique du propriétaire = adresse de réception n° 0, date de déblocage),
// adresse P2SH et identifiants de transaction. Aucun secret.
//
// IMPORTANT : sans la date de déblocage exacte, l'adresse du contrat ne peut pas être recalculée.
// D'où l'export de sauvegarde proposé dans l'interface.

const KEY = 'kc.timelocks.v1';

function readAll() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

const bucket = (walletKey, networkId) => `${networkId}|${walletKey}`;

export function listLocks(walletKey, networkId) {
  const list = readAll()[bucket(walletKey, networkId)];
  return Array.isArray(list) ? list : [];
}

export function saveLock(walletKey, networkId, lock) {
  const all = readAll();
  const k = bucket(walletKey, networkId);
  const list = Array.isArray(all[k]) ? all[k] : [];
  const i = list.findIndex((l) => l.address === lock.address);
  if (i >= 0) list[i] = { ...list[i], ...lock };
  else list.push(lock);
  all[k] = list;
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function removeLock(walletKey, networkId, address) {
  const all = readAll();
  const k = bucket(walletKey, networkId);
  all[k] = (all[k] ?? []).filter((l) => l.address !== address);
  localStorage.setItem(KEY, JSON.stringify(all));
}

export function clearLocks(walletKey) {
  const all = readAll();
  for (const k of Object.keys(all)) if (k.endsWith(`|${walletKey}`)) delete all[k];
  localStorage.setItem(KEY, JSON.stringify(all));
}

// --- Vaults ---------------------------------------------------------------------------
// Même principe : paramètres publics (clés publiques owner / recovery, délai, plafond de frais) et adresses.
// Un wallet de récupération y enregistre aussi les vaults importés depuis une sauvegarde.

const VAULT_KEY = 'kc.vaults.v1';

function readVaults() {
  try {
    const v = JSON.parse(localStorage.getItem(VAULT_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

export function listVaults(walletKey, networkId) {
  const list = readVaults()[bucket(walletKey, networkId)];
  return Array.isArray(list) ? list : [];
}

export function saveVault(walletKey, networkId, vault) {
  const all = readVaults();
  const k = bucket(walletKey, networkId);
  const list = Array.isArray(all[k]) ? all[k] : [];
  const i = list.findIndex((v) => v.address === vault.address);
  if (i >= 0) list[i] = { ...list[i], ...vault };
  else list.push(vault);
  all[k] = list;
  localStorage.setItem(VAULT_KEY, JSON.stringify(all));
}

export function removeVault(walletKey, networkId, address) {
  const all = readVaults();
  const k = bucket(walletKey, networkId);
  all[k] = (all[k] ?? []).filter((v) => v.address !== address);
  localStorage.setItem(VAULT_KEY, JSON.stringify(all));
}

// --- Limites de dépense ------------------------------------------------------------------
// Même principe que les vaults (paramètres publics et adresse ; un wallet de récupération y enregistre les
// limites importées depuis une sauvegarde).

const LIMIT_KEY = 'kc.limits.v1';

function readLimits() {
  try {
    const v = JSON.parse(localStorage.getItem(LIMIT_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

export function listLimits(walletKey, networkId) {
  const list = readLimits()[bucket(walletKey, networkId)];
  return Array.isArray(list) ? list : [];
}

export function saveLimit(walletKey, networkId, limit) {
  const all = readLimits();
  const k = bucket(walletKey, networkId);
  const list = Array.isArray(all[k]) ? all[k] : [];
  const i = list.findIndex((v) => v.address === limit.address);
  if (i >= 0) list[i] = { ...list[i], ...limit };
  else list.push(limit);
  all[k] = list;
  localStorage.setItem(LIMIT_KEY, JSON.stringify(all));
}

export function removeLimit(walletKey, networkId, address) {
  const all = readLimits();
  const k = bucket(walletKey, networkId);
  all[k] = (all[k] ?? []).filter((v) => v.address !== address);
  localStorage.setItem(LIMIT_KEY, JSON.stringify(all));
}

// --- Listes blanches -----------------------------------------------------------------------
// Même principe que les vaults et les limites (paramètres publics et adresse).

const WHITELIST_KEY = 'kc.whitelists.v1';

function readWhitelists() {
  try {
    const v = JSON.parse(localStorage.getItem(WHITELIST_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

export function listWhitelists(walletKey, networkId) {
  const list = readWhitelists()[bucket(walletKey, networkId)];
  return Array.isArray(list) ? list : [];
}

export function saveWhitelist(walletKey, networkId, wl) {
  const all = readWhitelists();
  const k = bucket(walletKey, networkId);
  const list = Array.isArray(all[k]) ? all[k] : [];
  const i = list.findIndex((v) => v.address === wl.address);
  if (i >= 0) list[i] = { ...list[i], ...wl };
  else list.push(wl);
  all[k] = list;
  localStorage.setItem(WHITELIST_KEY, JSON.stringify(all));
}

export function removeWhitelist(walletKey, networkId, address) {
  const all = readWhitelists();
  const k = bucket(walletKey, networkId);
  all[k] = (all[k] ?? []).filter((v) => v.address !== address);
  localStorage.setItem(WHITELIST_KEY, JSON.stringify(all));
}

// --- Dead man switches ---------------------------------------------------------------------
// Même principe (paramètres publics et adresse ; le wallet du bénéficiaire y enregistre les contrats importés
// depuis une sauvegarde).

const DEADMAN_KEY = 'kc.deadmen.v1';

function readDeadmen() {
  try {
    const v = JSON.parse(localStorage.getItem(DEADMAN_KEY) || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

export function listDeadmen(walletKey, networkId) {
  const list = readDeadmen()[bucket(walletKey, networkId)];
  return Array.isArray(list) ? list : [];
}

export function saveDeadman(walletKey, networkId, dm) {
  const all = readDeadmen();
  const k = bucket(walletKey, networkId);
  const list = Array.isArray(all[k]) ? all[k] : [];
  const i = list.findIndex((v) => v.address === dm.address);
  if (i >= 0) list[i] = { ...list[i], ...dm };
  else list.push(dm);
  all[k] = list;
  localStorage.setItem(DEADMAN_KEY, JSON.stringify(all));
}

export function removeDeadman(walletKey, networkId, address) {
  const all = readDeadmen();
  const k = bucket(walletKey, networkId);
  all[k] = (all[k] ?? []).filter((v) => v.address !== address);
  localStorage.setItem(DEADMAN_KEY, JSON.stringify(all));
}
