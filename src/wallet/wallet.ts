// Création et stockage local d'un wallet HD Kaspa (BIP39 + BIP32, chemin m/44'/111111'/0').
//
// Plusieurs wallets par appareil, dont un seul est actif : toutes les opérations (adresses, signature) portent sur
// le wallet actif. Chaque wallet a sa propre phrase et son propre mot de passe.
//
// Stocké sur l'appareil (localStorage, clé kc.wallets.v2 = { active, list }) pour chaque wallet :
//   - la phrase de récupération CHIFFRÉE (voir vault-crypto.js) ;
//   - la clé publique étendue du compte (kpub) : publique, sert à dériver les adresses sans mot de passe.
// Jamais stocké, affiché hors de l'étape de sauvegarde, ni journalisé : phrase en clair, seed, xprv, clés privées.

import { loadKaspa } from '../node/kaspa.ts';
import { encryptSecret, decryptSecret } from './vault-crypto.ts';
import type { VaultEnvelope } from './vault-crypto.ts';
import { removeBiometric } from './biometric.ts';
import type { PrivateKey, PrivateKeyGenerator, PublicKeyGenerator, XPrv } from '../../vendor/kaspa/kaspa.js';
import { parseJson, prop, isRecord, isArray } from '../util/json.ts';

const LEGACY_KEY = 'kc.wallet.v1'; // un seul wallet (versions précédentes) : migré automatiquement
const KEY = 'kc.wallets.v2';
export const MAX_WALLETS = 20;
export const ACCOUNT_INDEX = 0n;
export const DERIVATION_PATH = "m/44'/111111'/0'";

export type WalletOrigin = 'created' | 'imported';

/**
 * Wallet tel que relu du stockage : seuls les champs contrôlés par isValidRaw sont typés ; les autres (nom, date…)
 * viennent du stockage tels quels et sont donc `unknown`.
 */
export interface StoredWallet {
  [key: string]: unknown;
  version: 1;
  id: string;
  accountXpub: string;
  vault: unknown;
}

/** Vue publique d'un wallet stocké (sans le coffre chiffré). */
export interface WalletView {
  readonly [key: string]: unknown;
  readonly version: 1;
  readonly id: string;
  readonly accountXpub: string;
}

/** Wallet créé par cette version de l'app (tous les champs connus). */
export interface WalletRecord {
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  wordCount: number;
  origin: WalletOrigin;
  derivationPath: string;
  accountXpub: string;
  vault: VaultEnvelope;
}

/** Adresse du compte dont on dérive la clé privée (réception ou rendu). */
export interface KeyEntry { readonly branch: string; readonly index: number; readonly address: string }

/** Contenu du stockage relu : wallet actif et wallets valides. */
interface Store { active: string | null; list: StoredWallet[] }

/**
 * Génère une nouvelle phrase BIP39 avec l'aléa cryptographique du navigateur (via le SDK).
 * La phrase reste en mémoire le temps du parcours de création uniquement.
 */
export async function generateMnemonic(wordCount = 24): Promise<string> {
  const { Mnemonic } = await loadKaspa();
  const m = Mnemonic.random(wordCount);
  try {
    return m.phrase;
  } finally {
    m.free();
  }
}

export async function isValidMnemonic(phrase: string): Promise<boolean> {
  const { Mnemonic } = await loadKaspa();
  return Mnemonic.validate(normalizePhrase(phrase));
}

export function normalizePhrase(phrase: string): string {
  return phrase.trim().toLowerCase().split(/\s+/).join(' ');
}

/** Dérive la clé publique étendue du compte 0 à partir de la phrase. Les objets privés sont libérés aussitôt. */
async function deriveAccountXpub(phrase: string): Promise<string> {
  const { Mnemonic, XPrv, PublicKeyGenerator } = await loadKaspa();
  const m = new Mnemonic(phrase);
  let xprv: XPrv | undefined;
  let gen: PublicKeyGenerator | undefined;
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
export async function previewImport(phrase: string, networkId: string, scan = 20): Promise<{ accountXpub: string; wordCount: number; receive: string[]; change: string[] }> {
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
export async function receiveAddress(wallet: { readonly accountXpub: string }, networkId: string, index = 0): Promise<string> {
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
export async function createWallet({ phrase, password, name, wordCount, origin = 'created' }: {
  phrase: string;
  password: string;
  name?: string;
  wordCount: number;
  origin?: WalletOrigin;
}): Promise<Omit<WalletRecord, 'vault'>> {
  const clean = normalizePhrase(phrase);
  if (!(await isValidMnemonic(clean))) throw new Error('Phrase de récupération invalide.');

  const accountXpub = await deriveAccountXpub(clean);
  const store = readStore();
  const dup = store.list.find((w) => w.accountXpub === accountXpub);
  if (dup) throw new Error(`Ce wallet est déjà sur cet appareil (« ${String(dup.name)} »).`);
  if (store.list.length >= MAX_WALLETS) throw new Error(`${MAX_WALLETS} wallets au maximum sur cet appareil.`);
  const vault = await encryptSecret(clean, password);

  // Contrôle aller-retour : le coffre doit se rouvrir avec ce mot de passe et redonner la même phrase.
  const roundTrip = await decryptSecret(vault, password);
  if (roundTrip !== clean) throw new Error('Échec de la vérification du chiffrement.');

  const wallet: WalletRecord = {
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
  fresh.list.push({ ...wallet });
  fresh.active = wallet.id;
  writeStore(fresh);
  // Demande au navigateur de ne pas effacer ce stockage sous pression d'espace (best effort).
  try { await navigator.storage?.persist?.(); } catch { /* ignore */ }
  return publicView(wallet);
}

/** Vérifie le mot de passe sans renvoyer la phrase. */
export async function checkPassword(password: string): Promise<boolean> {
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
export async function withReceiveKey<T>(
  password: string,
  { index = 0, networkId, expectedAddress }: { index?: number; networkId: string; expectedAddress: string },
  fn: (key: PrivateKey) => Promise<T> | T,
): Promise<T> {
  const w = readRaw();
  if (!w) throw new Error('Aucun wallet sur cet appareil.');
  const phrase = await decryptSecret(w.vault, password); // lève WrongPasswordError
  const { Mnemonic, XPrv, PrivateKeyGenerator } = await loadKaspa();
  const m = new Mnemonic(phrase);
  let xprv: XPrv | undefined;
  let gen: PrivateKeyGenerator | undefined;
  let key: PrivateKey | undefined;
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
export async function withKeys<T>(
  password: string,
  { networkId, entries }: { networkId: string; entries: readonly KeyEntry[] },
  fn: (keys: PrivateKey[]) => Promise<T> | T,
): Promise<T> {
  const w = readRaw();
  if (!w) throw new Error('Aucun wallet sur cet appareil.');
  if (!entries.length) throw new Error('Aucune adresse à signer.');
  const phrase = await decryptSecret(w.vault, password); // lève WrongPasswordError
  const { Mnemonic, XPrv, PrivateKeyGenerator } = await loadKaspa();
  const m = new Mnemonic(phrase);
  let xprv: XPrv | undefined;
  let gen: PrivateKeyGenerator | undefined;
  const keys: PrivateKey[] = [];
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
export function loadWallet(): WalletView | null {
  const w = readRaw();
  return w ? publicView(w) : null;
}

/** Tous les wallets de l'appareil (vues publiques), avec `active` pour le wallet actif. */
export function listWallets(): (WalletView & { readonly active: boolean })[] {
  const { active, list } = readStore();
  return list.map((w) => ({ ...publicView(w), active: w.id === active }));
}

/** Rend `id` actif. Aucun secret n'est déchiffré : le changement de wallet ne demande pas de mot de passe. */
export function setActiveWallet(id: string): WalletView | null {
  const store = readStore();
  if (!store.list.some((w) => w.id === id)) throw new Error('Wallet introuvable.');
  store.active = id;
  writeStore(store);
  return loadWallet();
}

export function renameWallet(id: string, name: unknown): void {
  const clean = String(name ?? '').trim().slice(0, 40);
  if (!clean) throw new Error('Nom vide.');
  const store = readStore();
  const w = store.list.find((x) => x.id === id);
  if (!w) throw new Error('Wallet introuvable.');
  w.name = clean;
  writeStore(store);
}

/** Supprime un wallet (par défaut, l'actif). Le suivant de la liste devient actif. */
export function deleteWallet(id: string | null = readStore().active): void {
  const store = readStore();
  store.list = store.list.filter((w) => w.id !== id);
  if (store.active === id) store.active = store.list[0]?.id ?? null;
  writeStore(store);
  if (id) removeBiometric(id);
}

function readRaw(): StoredWallet | null {
  const { active, list } = readStore();
  return list.find((w) => w.id === active) ?? null;
}

/** Exactement les contrôles de l'enregistrement d'un wallet stocké (les autres champs restent non vérifiés). */
const isValidRaw = (w: unknown): w is StoredWallet => isRecord(w) && w.version === 1 && typeof w.accountXpub === 'string' && !!w.vault && typeof w.id === 'string';

function readStore(): Store {
  let parsed: unknown = null;
  try { parsed = parseJson(localStorage.getItem(KEY) || 'null'); } catch { /* ignore */ }
  const rawList = prop(parsed, 'list');
  const store = parsed && isArray(rawList) ? { active: prop(parsed, 'active'), list: rawList } : migrateLegacy();
  const list = store.list.filter(isValidRaw);
  const current = list.find((w) => w.id === store.active);
  const active = current ? current.id : (list[0]?.id ?? null);
  return { active, list };
}

function writeStore(store: { readonly active: unknown; readonly list: readonly unknown[] }): void {
  localStorage.setItem(KEY, JSON.stringify({ active: store.active, list: store.list }));
}

/** Ancien format (un seul wallet sous kc.wallet.v1) → liste. L'ancienne clé n'est retirée qu'après l'écriture. */
function migrateLegacy(): { active: unknown; list: readonly unknown[] } {
  let old: unknown = null;
  try { old = parseJson(localStorage.getItem(LEGACY_KEY) || 'null'); } catch { /* ignore */ }
  if (!(isRecord(old) && old.version === 1 && typeof old.accountXpub === 'string' && old.vault)) return { active: null, list: [] };
  const w = { ...old, id: old.id ?? newId() };
  const store = { active: w.id, list: [w] };
  writeStore(store);
  localStorage.removeItem(LEGACY_KEY);
  return store;
}

function newId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function defaultName(n: number): string {
  return n === 0 ? 'Portefeuille principal' : `Wallet ${n + 1}`;
}

// Vue sans le coffre chiffré, pour l'interface.
function publicView(w: WalletRecord): Omit<WalletRecord, 'vault'>;
function publicView(w: StoredWallet): WalletView;
function publicView(w: WalletRecord | StoredWallet): Omit<WalletRecord, 'vault'> | WalletView {
  const { vault, ...rest } = w;
  return rest;
}
