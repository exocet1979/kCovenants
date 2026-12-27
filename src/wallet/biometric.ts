// Déverrouillage par Face ID / biométrie : un secret gardé par l'appareil protège le mot de passe du wallet.
//
// Sur le web, ce secret vient d'une clé d'accès (passkey). Dans l'app iOS, où les clés d'accès ne fonctionnent pas,
// c'est un secret aléatoire gardé dans le trousseau de l'iPhone (ios/App/App/KCBiometricPlugin.swift), que le système
// ne livre qu'après Face ID / Touch ID. Tout le reste est identique.
//
// La biométrie n'est pas un simple « oui / non » : l'extension WebAuthn PRF fait calculer par l'authentificateur
// de l'appareil un secret de 32 octets, donné seulement après vérification de l'utilisateur. Sans ce secret, le
// mot de passe enregistré est indéchiffrable.
//
//   secret  = PRF(clé d'accès, sel aléatoire 32 o)                  (jamais stocké ; app iOS : trousseau)
//   clé     = HKDF-SHA256(secret, sel, contexte + id du wallet)     (non extractible, jamais stockée)
//   chiffre = AES-256-GCM(clé, IV aléatoire 12 o, mot de passe)     (seul élément stocké, clé kc.biometric.v1)
//
// Le coffre de la phrase (vault-crypto.ts) et la signature sont inchangés : on obtient le même mot de passe que
// s'il avait été tapé. Rien ici n'est journalisé.

import { parseJson, prop, isRecord, entriesOf } from '../util/json.ts';
import { callNative, isNativeApp } from '../platform.ts';

const KEY = 'kc.biometric.v1';
const CONTEXT = 'kcovenants/biometric/v1/';
const enc = new TextEncoder();
const dec = new TextDecoder();

type Bytes = Uint8Array<ArrayBuffer>;
const toB64 = (u8: Uint8Array): string => btoa(String.fromCharCode(...u8));
const fromB64 = (s: string): Bytes => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const random = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n));

/** Enregistrement stocké : identifiant public de la clé d'accès (ou du secret du trousseau), sel, et mot de passe chiffré. */
export interface BiometricRecord { v: 1; credentialId: string; salt: string; iv: string; ct: string }

export type BiometricErrorCode = 'cancelled' | 'unsupported' | 'stale';

export class BiometricError extends Error {
  readonly code: BiometricErrorCode;
  constructor(code: BiometricErrorCode, message: string) { super(message); this.name = 'BiometricError'; this.code = code; }
}

// --- Chiffrement du mot de passe par le secret PRF ------------------------------------

async function deriveKey(secret: Bytes, salt: Bytes, walletId: string): Promise<CryptoKey> {
  if (secret.length !== 32) throw new BiometricError('unsupported', 'Secret biométrique de taille inattendue.');
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(CONTEXT + walletId) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

/** Chiffre le mot de passe ; l'id du wallet et celui de la clé d'accès sont authentifiés avec lui. */
export async function sealPassword({ password, secret, salt, credentialId, walletId }: {
  password: string; secret: Bytes; salt: Bytes; credentialId: string; walletId: string;
}): Promise<BiometricRecord> {
  const iv = random(12);
  const key = await deriveKey(secret, salt, walletId);
  const data = enc.encode(password);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(credentialId) }, key, data));
  data.fill(0);
  return { v: 1, credentialId, salt: toB64(salt), iv: toB64(iv), ct: toB64(ct) };
}

const stale = (): BiometricError => new BiometricError('stale', 'Cet accès biométrique n’est plus valable. Saisissez le mot de passe, puis réactivez-le dans Réglages.');

export async function openPassword(record: BiometricRecord, secret: Bytes, walletId: string): Promise<string> {
  const key = await deriveKey(secret, fromB64(record.salt), walletId);
  try {
    const pt = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64(record.iv), additionalData: enc.encode(record.credentialId) }, key, fromB64(record.ct),
    ));
    const s = dec.decode(pt);
    pt.fill(0);
    return s;
  } catch {
    throw stale();
  }
}

// --- Stockage ---------------------------------------------------------------------------

const isB64 = (v: unknown, bytes?: number): v is string => {
  if (typeof v !== 'string' || !v) return false;
  try { const n = atob(v).length; return bytes === undefined || n === bytes; } catch { return false; }
};

function parseRecord(v: unknown): BiometricRecord | null {
  if (!isRecord(v) || v.v !== 1) return null;
  const { credentialId, salt, iv, ct } = v;
  if (!isB64(credentialId) || !isB64(salt, 32) || !isB64(iv, 12) || !isB64(ct)) return null;
  return { v: 1, credentialId, salt, iv, ct };
}

function readAll(): Map<string, BiometricRecord> {
  const out = new Map<string, BiometricRecord>();
  let raw: unknown = null;
  try { raw = parseJson(localStorage.getItem(KEY) ?? 'null'); } catch { /* stockage illisible : aucun accès biométrique */ }
  for (const [id, v] of entriesOf(raw)) {
    const rec = parseRecord(v);
    if (rec) out.set(id, rec);
  }
  return out;
}

function writeAll(all: Map<string, BiometricRecord>): void {
  if (all.size) localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(all)));
  else localStorage.removeItem(KEY);
}

export const biometricRecord = (walletId: string): BiometricRecord | null => readAll().get(walletId) ?? null;
export const hasBiometric = (walletId: string): boolean => biometricRecord(walletId) !== null;

export function saveBiometric(walletId: string, record: BiometricRecord): void {
  const all = readAll();
  all.set(walletId, record);
  writeAll(all);
}

/** Efface le mot de passe chiffré, et le secret du trousseau dans l'app. Une clé d'accès restée dans l'appareil ne protège alors plus rien. */
export function removeBiometric(walletId: string): void {
  const all = readAll();
  const record = all.get(walletId);
  if (!record) return;
  all.delete(walletId);
  writeAll(all);
  discardCredential(record.credentialId);
}

/** Efface du trousseau un secret devenu inutile (app iOS). Sans effet sur le web, où seul l'utilisateur supprime une clé d'accès. */
export function discardCredential(credentialId: string): void {
  // Un échec est sans conséquence : sans le mot de passe chiffré, ce secret ne protège plus rien.
  if (isNativeApp()) callNative(PLUGIN, 'discard', { id: credentialId }).catch(() => {});
}

// --- Trousseau de l'iPhone (app iOS) --------------------------------------------------------

const PLUGIN = 'KCBiometric';

async function nativeUnavailable(): Promise<string | null> {
  try {
    const status = await callNative(PLUGIN, 'status');
    if (prop(status, 'available') === true) return null;
    switch (prop(status, 'reason')) {
      case 'notEnrolled': return 'Aucun déverrouillage biométrique n’est configuré sur cet appareil.';
      case 'lockout': return 'Biométrie bloquée après trop d’essais : déverrouillez l’iPhone avec son code, puis réessayez.';
      default: return 'Biométrie indisponible. Vérifiez qu’elle est autorisée pour kCovenants dans les Réglages de l’iPhone.';
    }
  } catch {
    return 'Cette version de l’app ne permet pas d’utiliser la biométrie.';
  }
}

function toNativeError(ex: unknown): BiometricError {
  if (ex instanceof BiometricError) return ex;
  switch (prop(ex, 'code')) {
    case 'cancelled':
    case 'refused': return new BiometricError('cancelled', 'Vérification annulée ou refusée. Réessayez ou saisissez le mot de passe.');
    // Secret effacé par iOS : visage ou empreinte modifié, ou code de l'iPhone retiré.
    case 'notFound': return stale();
    default: return new BiometricError('unsupported', 'Le trousseau de l’iPhone a refusé l’opération. Le mot de passe reste nécessaire.');
  }
}

async function nativeCreate(): Promise<string> {
  const id = toB64(random(16));
  try {
    await callNative(PLUGIN, 'create', { id });
    return id;
  } catch (ex) {
    throw toNativeError(ex);
  }
}

async function nativeSecret(credentialId: string): Promise<Bytes> {
  try {
    const secret = prop(await callNative(PLUGIN, 'read', { id: credentialId, prompt: 'Confirmer avec votre wallet Kaspa.' }), 'secret');
    if (!isB64(secret, 32)) throw new BiometricError('unsupported', 'Réponse inattendue du trousseau de l’iPhone.');
    return fromB64(secret);
  } catch (ex) {
    throw toNativeError(ex);
  }
}

// --- WebAuthn -----------------------------------------------------------------------------

/** Nom courant de la biométrie sur cet appareil. */
export function biometricName(userAgent: string = navigator.userAgent): string {
  if (/iPhone/.test(userAgent)) return 'Face ID';
  if (/Macintosh/.test(userAgent)) return 'Touch ID';
  return 'la biométrie';
}

/** Raison pour laquelle la biométrie est indisponible ici, ou null si elle peut être proposée. */
export async function biometricUnavailable(): Promise<string | null> {
  if (isNativeApp()) return nativeUnavailable();
  if (!globalThis.isSecureContext || typeof PublicKeyCredential === 'undefined') {
    return 'Ce navigateur ne propose pas les clés d’accès sur cette page.';
  }
  try {
    if (!(await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())) {
      return 'Aucun déverrouillage biométrique n’est configuré sur cet appareil.';
    }
  } catch {
    return 'Ce navigateur ne permet pas de vérifier la biométrie.';
  }
  return null;
}

function toBiometricError(ex: unknown): BiometricError {
  if (ex instanceof BiometricError) return ex;
  const name = prop(ex, 'name');
  if (name === 'NotAllowedError' || name === 'AbortError') {
    return new BiometricError('cancelled', 'Vérification annulée ou refusée. Réessayez ou saisissez le mot de passe.');
  }
  return new BiometricError('unsupported', `La biométrie a échoué sur cet appareil (${typeof name === 'string' ? name : 'erreur inconnue'}).`);
}

/** Crée la clé d'accès (ou le secret du trousseau) sur l'appareil. À appeler depuis un clic. Renvoie son identifiant (public). */
export async function createCredential(label: string): Promise<string> {
  if (isNativeApp()) return nativeCreate();
  try {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: random(32),
        rp: { name: 'kCovenants' },
        // Identifiant aléatoire : aucune donnée du wallet (adresse, clé publique) n'est confiée à la clé d'accès.
        user: { id: random(16), name: `kCovenants · ${label}`, displayName: `kCovenants · ${label}` },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
        attestation: 'none',
        extensions: { prf: {} },
      },
    });
    if (!(cred instanceof PublicKeyCredential)) throw new BiometricError('unsupported', 'Aucune clé d’accès n’a été créée.');
    if (cred.getClientExtensionResults().prf?.enabled !== true) {
      throw new BiometricError('unsupported', 'Cet appareil ne sait pas chiffrer avec une clé d’accès (extension PRF absente). Le mot de passe reste nécessaire.');
    }
    return toB64(new Uint8Array(cred.rawId));
  } catch (ex) {
    throw toBiometricError(ex);
  }
}

/** Demande la biométrie et renvoie le secret PRF de cette clé d'accès pour ce sel. */
async function prfSecret(credentialId: string, salt: Bytes): Promise<Bytes> {
  try {
    const cred = await navigator.credentials.get({
      publicKey: {
        challenge: random(32),
        allowCredentials: [{ type: 'public-key', id: fromB64(credentialId), transports: ['internal'] }],
        userVerification: 'required',
        extensions: { prf: { eval: { first: salt } } },
      },
    });
    if (!(cred instanceof PublicKeyCredential)) throw new BiometricError('unsupported', 'Aucune réponse de la clé d’accès.');
    const first = cred.getClientExtensionResults().prf?.results?.first;
    if (!first) throw new BiometricError('unsupported', 'Cet appareil ne sait pas chiffrer avec une clé d’accès (extension PRF absente). Le mot de passe reste nécessaire.');
    const view = ArrayBuffer.isView(first) ? new Uint8Array(first.buffer, first.byteOffset, first.byteLength) : new Uint8Array(first);
    return new Uint8Array(view);
  } catch (ex) {
    throw toBiometricError(ex);
  }
}

/** Demande la biométrie et renvoie le secret : trousseau dans l'app iOS, clé d'accès sur le web. */
const readSecret = (credentialId: string, salt: Bytes): Promise<Bytes> => (isNativeApp() ? nativeSecret(credentialId) : prfSecret(credentialId, salt));

/** Seconde étape de l'activation : lit le secret et chiffre le mot de passe (déjà vérifié par l'appelant). */
export async function sealWithCredential({ walletId, password, credentialId }: { walletId: string; password: string; credentialId: string }): Promise<BiometricRecord> {
  const salt = random(32);
  const secret = await readSecret(credentialId, salt);
  try {
    return await sealPassword({ password, secret, salt, credentialId, walletId });
  } finally {
    secret.fill(0);
  }
}

/** Demande la biométrie et renvoie le mot de passe du wallet. À appeler depuis un clic. */
export async function unlockPassword(walletId: string): Promise<string> {
  const record = biometricRecord(walletId);
  if (!record) throw stale();
  const secret = await readSecret(record.credentialId, fromB64(record.salt));
  try {
    return await openPassword(record, secret, walletId);
  } finally {
    secret.fill(0);
  }
}
