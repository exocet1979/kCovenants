// Création et stockage local d'un wallet HD Kaspa (BIP39 + BIP32, chemin m/44'/111111'/0').
//
// Plusieurs wallets par appareil, dont un seul est actif : toutes les opérations (adresses, signature) portent sur
// le wallet actif. Chaque wallet a sa propre phrase et son propre mot de passe.
//
// Stocké sur l'appareil (localStorage, clé kc.wallets.v2 = { active, list }) pour chaque wallet :
//   - la phrase de récupération CHIFFRÉE (voir vault-crypto.js) ;
//   - la clé publique étendue du compte (kpub) : publique, sert à dériver les adresses sans mot de passe.
// Jamais stocké, affiché hors de l'étape de sauvegarde, ni journalisé : phrase en clair, seed, xprv, clés privées.

import { loadKaspa } from '../node/kaspa.js';
import { encryptSecret, decryptSecret } from './vault-crypto.js';

const LEGACY_KEY = 'kc.wallet.v1'; // un seul wallet (versions précédentes) : migré automatiquement
const KEY = 'kc.wallets.v2';
export const MAX_WALLETS = 20;
export const ACCOUNT_INDEX = 0n;
export const DERIVATION_PATH = "m/44'/111111'/0'";

/**
 * Génère une nouvelle phrase BIP39 avec l'aléa cryptographique du navigateur (via le SDK).
 * La phrase reste en mémoire le temps du parcours de création uniquement.
 */
export async function generateMnemonic(wordCount = 24) {
  const { Mnemonic } = await loadKaspa();
  const m = Mnemonic.random(wordCount);
  try {
    return m.phrase;
  } finally {
    m.free();
  }
}

export async function isValidMnemonic(phrase) {
  const { Mnemonic } = await loadKaspa();
  return Mnemonic.validate(normalizePhrase(phrase));
}

export function normalizePhrase(phrase) {
  return phrase.trim().toLowerCase().split(/\s+/).join(' ');
}

/** Dérive la clé publique étendue du compte 0 à partir de la phrase. Les objets privés sont libérés aussitôt. */
async function deriveAccountXpub(phrase) {
  const { Mnemonic, XPrv, PublicKeyGenerator } = await loadKaspa();
  const m = new Mnemonic(phrase);
  let xprv;
  let gen;
  try {
    xprv = new XPrv(m.toSeed());
    gen = PublicKeyGenerator.fromMasterXPrv(xprv, false, ACCOUNT_INDEX);
    return gen.toString();
  } finally {
    gen?.free();
    xprv?.free();
    m.free();
  }
}

/**
 * Aperçu d'un import : dérive uniquement des données publiques (clé publique du compte et adresses)
 * pour que l'utilisateur reconnaisse son wallet avant de le chiffrer sur l'appareil.
 */
export async function previewImport(phrase, networkId, scan = 20) {
  const clean = normalizePhrase(phrase);
  if (!(await isValidMnemonic(clean))) throw new Error('Phrase invalide : un mot est mal orthographié ou la somme de contrôle ne correspond pas.');
  const accountXpub = await deriveAccountXpub(clean);
  const { PublicKeyGenerator } = await loadKaspa();
  const gen = PublicKeyGenerator.fromXPub(accountXpub);
  try {
    return {
      accountXpub,
      wordCount: clean.split(' ').length,
      receive: gen.receiveAddressAsStrings(networkId, 0, scan),
      change: gen.changeAddressAsStrings(networkId, 0, scan),
    };
  } finally {
    gen.free();
  }
}

/** Adresse de réception n° `index` pour le réseau donné, dérivée de la clé publique (aucun secret requis). */
export async function receiveAddress(wallet, networkId, index = 0) {
  const { PublicKeyGenerator } = await loadKaspa();
  const gen = PublicKeyGenerator.fromXPub(wallet.accountXpub);
  try {
    return gen.receiveAddressAsString(networkId, index);
  } finally {
    gen.free();
  }
}

/**
 * Chiffre la phrase, vérifie qu'elle se déchiffre correctement avec le mot de passe,
 * puis enregistre le wallet. Rien n'est écrit si une étape échoue.
 */
export async function createWallet({ phrase, password, name, wordCount, origin = 'created' }) {
  const clean = normalizePhrase(phrase);
  if (!(await isValidMnemonic(clean))) throw new Error('Phrase de récupération invalide.');

  const accountXpub = await deriveAccountXpub(clean);
  const store = readStore();
  const dup = store.list.find((w) => w.accountXpub === accountXpub);
  if (dup) throw new Error(`Ce wallet est déjà sur cet appareil (« ${dup.name} »).`);
  if (store.list.length >= MAX_WALLETS) throw new Error(`${MAX_WALLETS} wallets au maximum sur cet appareil.`);
  const vault = await encryptSecret(clean, password);

  // Contrôle aller-retour : le coffre doit se rouvrir avec ce mot de passe et redonner la même phrase.
  const roundTrip = await decryptSecret(vault, password);
  if (roundTrip !== clean) throw new Error('Échec de la vérification du chiffrement.');

  const wallet = {
    version: 1,
    id: newId(),
    name: (name || defaultName(store.list.length)).slice(0, 40),
    createdAt: new Date().toISOString(),
    wordCount,
    origin, // 'created' | 'imported'
    derivationPath: DERIVATION_PATH,
    accountXpub,
    vault,
  };
  // Relu juste avant l'écriture : le chiffrement a pris du temps.
  const fresh = readStore();
  if (fresh.list.some((w) => w.accountXpub === accountXpub)) throw new Error('Ce wallet est déjà sur cet appareil.');
  fresh.list.push(wallet);
  fresh.active = wallet.id;
  writeStore(fresh);
  // Demande au navigateur de ne pas effacer ce stockage sous pression d'espace (best effort).
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
  return publicView(wallet);
}

/** Vérifie le mot de passe sans renvoyer la phrase. */
export async function checkPassword(password) {
  const w = readRaw();
  if (!w) return false;
  try {
    await decryptSecret(w.vault, password);
    return true;
  } catch {
    return false;
  }
}

/**
 * Déchiffre la phrase avec le mot de passe, dérive la clé privée de l'adresse de réception `index`,
 * vérifie qu'elle correspond bien à `expectedAddress`, puis la passe à `fn`.
 * La clé et les objets intermédiaires sont libérés (mémoire WASM) dès que `fn` se termine.
 * La clé ne doit pas sortir de `fn`.
 */
export async function withReceiveKey(password, { index = 0, networkId, expectedAddress }, fn) {
  const w = readRaw();
  if (!w) throw new Error('Aucun wallet sur cet appareil.');
  const phrase = await decryptSecret(w.vault, password); // lève WrongPasswordError
  const { Mnemonic, XPrv, PrivateKeyGenerator } = await loadKaspa();
  const m = new Mnemonic(phrase);
  let xprv;
  let gen;
  let key;
  try {
    xprv = new XPrv(m.toSeed());
    gen = new PrivateKeyGenerator(xprv, false, ACCOUNT_INDEX);
    key = gen.receiveKey(index);
    const derived = key.toAddress(networkId).toString();
    if (derived !== expectedAddress) {
      throw new Error('La clé dérivée ne correspond pas à l’adresse du wallet. Opération annulée.');
    }
    return await fn(key);
  } finally {
    key?.free();
    gen?.free();
    xprv?.free();
    m.free();
  }
}

/**
 * Comme withReceiveKey, pour plusieurs adresses du compte (réception et rendu de monnaie).
 * `entries` : [{ branch: 'receive'|'change', index, address }]. Chaque clé dérivée est vérifiée
 * contre son adresse attendue. Toutes les clés sont libérées dès que `fn` se termine.
 */
export async function withKeys(password, { networkId, entries }, fn) {
  const w = readRaw();
  if (!w) throw new Error('Aucun wallet sur cet appareil.');
  if (!entries.length) throw new Error('Aucune adresse à signer.');
  const phrase = await decryptSecret(w.vault, password); // lève WrongPasswordError
  const { Mnemonic, XPrv, PrivateKeyGenerator } = await loadKaspa();
  const m = new Mnemonic(phrase);
  let xprv;
  let gen;
  const keys = [];
  try {
    xprv = new XPrv(m.toSeed());
    gen = new PrivateKeyGenerator(xprv, false, ACCOUNT_INDEX);
    for (const e of entries) {
      const key = e.branch === 'change' ? gen.changeKey(e.index) : gen.receiveKey(e.index);
      keys.push(key);
      if (key.toAddress(networkId).toString() !== e.address) {
        throw new Error('Une clé dérivée ne correspond pas à son adresse. Opération annulée.');
      }
    }
    return await fn(keys);
  } finally {
    keys.forEach((k) => k.free());
    gen?.free();
    xprv?.free();
    m.free();
  }
}

/** Wallet actif (vue publique, sans la phrase chiffrée), ou null. */
export function loadWallet() {
  const w = readRaw();
  return w ? publicView(w) : null;
}

/** Tous les wallets de l'appareil (vues publiques), avec `active` pour le wallet actif. */
export function listWallets() {
  const { active, list } = readStore();
  return list.map((w) => ({ ...publicView(w), active: w.id === active }));
}

/** Rend `id` actif. Aucun secret n'est déchiffré : le changement de wallet ne demande pas de mot de passe. */
export function setActiveWallet(id) {
  const store = readStore();
  if (!store.list.some((w) => w.id === id)) throw new Error('Wallet introuvable.');
  store.active = id;
  writeStore(store);
  return loadWallet();
}

export function renameWallet(id, name) {
  const clean = String(name ?? '').trim().slice(0, 40);
  if (!clean) throw new Error('Nom vide.');
  const store = readStore();
  const w = store.list.find((x) => x.id === id);
  if (!w) throw new Error('Wallet introuvable.');
  w.name = clean;
  writeStore(store);
}

/** Supprime un wallet (par défaut, l'actif). Le suivant de la liste devient actif. */
export function deleteWallet(id = readStore().active) {
  const store = readStore();
  store.list = store.list.filter((w) => w.id !== id);
  if (store.active === id) store.active = store.list[0]?.id ?? null;
  writeStore(store);
}

function readRaw() {
  const { active, list } = readStore();
  return list.find((w) => w.id === active) ?? null;
}

const isValidRaw = (w) => w && w.version === 1 && typeof w.accountXpub === 'string' && w.vault && typeof w.id === 'string';

function readStore() {
  let store = null;
  try { store = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { /* ignore */ }
  if (!store || !Array.isArray(store.list)) store = migrateLegacy();
  const list = store.list.filter(isValidRaw);
  const active = list.some((w) => w.id === store.active) ? store.active : (list[0]?.id ?? null);
  return { active, list };
}

function writeStore(store) {
  localStorage.setItem(KEY, JSON.stringify({ active: store.active, list: store.list }));
}

/** Ancien format (un seul wallet sous kc.wallet.v1) → liste. L'ancienne clé n'est retirée qu'après l'écriture. */
function migrateLegacy() {
  let old = null;
  try { old = JSON.parse(localStorage.getItem(LEGACY_KEY) || 'null'); } catch { /* ignore */ }
  if (!(old && old.version === 1 && typeof old.accountXpub === 'string' && old.vault)) return { active: null, list: [] };
  const w = { ...old, id: old.id ?? newId() };
  const store = { active: w.id, list: [w] };
  writeStore(store);
  localStorage.removeItem(LEGACY_KEY);
  return store;
}

function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function defaultName(n) {
  return n === 0 ? 'Portefeuille principal' : `Wallet ${n + 1}`;
}

// Vue sans le coffre chiffré, pour l'interface.
function publicView(w) {
  const { vault, ...rest } = w;
  return rest;
}
